// Notifications des administrateurs : ventes (principal) et clients à prévenir (tous).
// Lecture des appareils avec la clé serveur, APRÈS contrôle des droits par l'appelant.
// Les messages ne contiennent jamais le nom ni le téléphone d'un client (écran verrouillé).
import { env, keyHeaders, selectAsService, serviceKey, siteOrigin, supabaseUrl } from './supabase.js'
import { PUSH_HOST, sendPush, vapidKeys } from './webpush.js'

const EURO = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' })
export const euro = (c) => EURO.format((c || 0) / 100)
const PAY = { cash: 'Espèces', card: 'Carte' }
const PARIS_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' })
export const parisDay = (d = new Date()) => PARIS_DAY.format(new Date(d))
const PARIS_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
/** Minutes écoulées depuis minuit, heure de Paris (été / hiver compris). */
export const parisMinutes = (d = new Date()) => { const [h, m] = PARIS_TIME.format(new Date(d)).split(':').map(Number); return (h % 24) * 60 + m }

/** Marque le rappel du jour comme envoyé ; false s'il l'était déjà (deux appels simultanés : un seul gagne). */
export async function claimDailyReminder(day) {
  const rows = await rest('PATCH', `app_settings?or=(reservation_notified_on.is.null,reservation_notified_on.lt.${day})&select=reservation_notified_on`,
    { reservation_notified_on: day }, 'return=representation')
  return Array.isArray(rows) && rows.length > 0
}

export function pushSubject(request) {
  const s = env('VAPID_SUBJECT')
  if (s && /^(mailto:|https:\/\/)/.test(s)) return s
  const origin = siteOrigin(request)
  return origin.startsWith('https://') ? origin : 'https://affiches-le-lido.invalid'
}

async function rest(method, path, body, prefer) {
  const res = await fetch(`${supabaseUrl()}/rest/v1/${path}`, {
    method,
    headers: { ...keyHeaders(serviceKey()), 'content-type': 'application/json', ...(prefer ? { prefer } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`Supabase ${res.status} ${data?.message || ''}`)
  return data
}

/** Appareils à notifier. kind : 'sales' (Principal et Administrateurs actifs) | 'reservations' (tous) | 'report' (Principal). */
export async function subscriptionsFor(kind) {
  const base = 'push_subscriptions?select=endpoint,p256dh,auth,user_id,admin_profiles!inner(role,status)&admin_profiles.status=eq.active'
  if (kind === 'sales') return selectAsService(`${base}&notify_sales=is.true&admin_profiles.role=in.(owner,manager)`)
  if (kind === 'report') return selectAsService(`${base}&notify_report=is.true&admin_profiles.role=eq.owner`)
  return selectAsService(`${base}&notify_reservations=is.true`)
}

/** Envoie à une liste d'appareils ; retire ceux qui se sont désabonnés. */
export async function sendAll(subs, message, subject) {
  let sent = 0
  for (const s of subs || []) {
    if (!PUSH_HOST.test(s.endpoint)) continue
    const r = await sendPush(s, message, { subject, urgency: message.urgency || 'normal' })
    if (r.ok) sent++
    else if (r.gone) await rest('DELETE', `push_subscriptions?endpoint=eq.${encodeURIComponent(s.endpoint)}`).catch(() => {})
    else console.warn('[notify] envoi refusé', r.status, new URL(s.endpoint).host)
  }
  return sent
}

export function saleMessage(sale, mv) {
  const changed = sale.list_price_cents !== null && sale.list_price_cents !== undefined && sale.unit_price_cents !== sale.list_price_cents
  const lines = [
    `${mv?.film_title || 'Affiche'}${mv?.visual_ref ? ` (${mv.visual_ref})` : ''} · ${sale.quantity > 1 ? `${sale.quantity} × ` : ''}${mv?.format_label || ''}`,
    `${sale.buyer === 'employee' ? 'Vente employé · ' : ''}${mv?.actor_name ? `par ${mv.actor_name}` : ''}`.trim(),
  ]
  if (changed) lines.push(`Prix modifié (prévu ${euro(sale.list_price_cents)})${sale.price_note ? ` : « ${sale.price_note} »` : ''}`)
  return {
    title: `${changed ? '⚠️ ' : ''}Vente : ${euro(sale.total_cents)} · ${PAY[sale.payment] || ''}`,
    body: lines.filter(Boolean).join('\n'),
    url: '/espace-interne/caisse',
    tag: `sale-${sale.movement_id}`,
  }
}

/**
 * Réserve (une seule fois) les ventes pas encore signalées, puis les envoie au principal.
 * maxAgeMinutes : uniquement les ventes récentes (après une vente) ; null : toutes (envoi quotidien → résumé).
 */
export async function flushSales({ subject, maxAgeMinutes = 15, summary = false } = {}) {
  let filter = 'notified_at=is.null'
  if (maxAgeMinutes) filter += `&created_at=gte.${encodeURIComponent(new Date(Date.now() - maxAgeMinutes * 60_000).toISOString())}`
  // « Réservation » atomique : deux appels simultanés ne peuvent pas envoyer deux fois la même vente.
  const sales = await rest('PATCH', `sales?${filter}&select=*`, { notified_at: new Date().toISOString() }, 'return=representation')
  if (!sales?.length) return { sales: 0, sent: 0 }
  const subs = await subscriptionsFor('sales')
  if (!subs?.length) return { sales: sales.length, sent: 0 }
  const ids = sales.map((s) => s.movement_id).join(',')
  const moves = await selectAsService(`stock_movements?id=in.(${ids})&select=id,film_title,visual_ref,format_label,actor_id,actor_name`)
  const byId = new Map((moves || []).map((m) => [m.id, m]))
  let sent = 0
  if (summary) {
    const total = sales.reduce((t, s) => t + s.total_cents, 0)
    sent = await sendAll(subs, { title: `${sales.length} vente${sales.length > 1 ? 's' : ''} sans notification`,
      body: `Total ${euro(total)} · détail dans Caisse.`, url: '/espace-interne/caisse', tag: 'sales-summary' }, subject)
    return { sales: sales.length, sent }
  }
  for (const sale of sales) {
    const mv = byId.get(sale.movement_id)
    // Le vendeur n'est pas notifié de sa propre vente
    sent += await sendAll(subs.filter((s) => s.user_id !== mv?.actor_id), saleMessage(sale, mv), subject)
  }
  return { sales: sales.length, sent }
}

/** Réservations dont l'affiche est disponible et dont le client n'a pas encore été prévenu. */
export function reservationsToNotify(rows, today = parisDay()) {
  return (rows || []).filter((r) => {
    const from = r.visual?.available_from
    return r.status === 'active' && !r.notified_at && from && from <= today && from > parisDay(r.created_at)
  })
}

export function reservationMessage(due) {
  const label = (r) => `${r.visual?.film?.title || 'Affiche'} (n° ${r.number})`
  if (due.length === 1) {
    return { title: 'Client à prévenir', url: '/espace-interne/reservations', tag: 'resa-daily',
      body: `${label(due[0])} : l’affiche réservée est disponible. Appelez le client puis touchez « Client prévenu ».` }
  }
  const names = due.slice(0, 4).map(label).join(', ') + (due.length > 4 ? '…' : '')
  return { title: `${due.length} clients à prévenir`, url: '/espace-interne/reservations', tag: 'resa-daily',
    body: `${names}. Appelez-les puis touchez « Client prévenu ».` }
}

export { vapidKeys }

const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre']
/** Mois précédent (heure de Paris) : { key: 'AAAA-MM', label: 'novembre', from, to } en jours AAAA-MM-JJ. */
export function previousMonth(today = parisDay()) {
  let [y, m] = today.split('-').map(Number)
  m -= 1; if (m === 0) { m = 12; y -= 1 }
  const pad = (n) => String(n).padStart(2, '0')
  const nextY = m === 12 ? y + 1 : y, nextM = m === 12 ? 1 : m + 1
  return { key: `${y}-${pad(m)}`, label: MONTHS[m - 1], from: `${y}-${pad(m)}-01`, to: `${nextY}-${pad(nextM)}-01` }
}
/** Minuit (heure de Paris) d'un jour, en instant UTC. */
export function parisMidnight(day) {
  for (const h of [-1, -2, 0, 1]) {
    const d = new Date(Date.parse(`${day}T00:00:00Z`) + h * 3600_000)
    if (parisDay(d) === day && parisDay(new Date(d.getTime() - 1)) !== day) return d.toISOString()
  }
  return `${day}T00:00:00Z`
}

/** Bilan du mois précédent, pour la notification du 1er (Principal). Sans montant par vendeur. */
export async function monthlyReportMessage(today = parisDay()) {
  const pm = previousMonth(today)
  const sales = await selectAsService(`sales?created_at=gte.${encodeURIComponent(parisMidnight(pm.from))}&created_at=lt.${encodeURIComponent(parisMidnight(pm.to))}&select=movement_id,quantity,total_cents`)
  const copies = (sales || []).reduce((t, s) => t + s.quantity, 0)
  const total = (sales || []).reduce((t, s) => t + s.total_cents, 0)
  let top = ''
  if (sales?.length) {
    const moves = await selectAsService(`stock_movements?id=in.(${sales.map((s) => s.movement_id).join(',')})&select=id,film_title`)
    const byId = new Map((moves || []).map((m) => [m.id, m.film_title]))
    const count = new Map()
    for (const s of sales) { const t = byId.get(s.movement_id) || 'Affiche'; count.set(t, (count.get(t) || 0) + s.quantity) }
    const [title, n] = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'fr'))[0]
    top = `\nN° 1 : ${title} (${n})`
  }
  return {
    month: pm.key,
    message: { title: `Bilan de ${pm.label}`, url: `/espace-interne/statistiques?periode=lastmonth`, tag: `report-${pm.key}`,
      body: copies ? `${copies} affiche${copies > 1 ? 's' : ''} vendue${copies > 1 ? 's' : ''} · ${euro(total)}${top}\nTouchez pour voir les statistiques.` : 'Aucune vente ce mois-ci. Touchez pour voir les statistiques.' },
  }
}

/** Réserve (une seule fois) l'envoi du bilan du mois ; false s'il est déjà parti. */
export async function claimMonthlyReport(monthKey) {
  const rows = await rest('PATCH', `app_settings?or=(report_notified_month.is.null,report_notified_month.lt.${monthKey})&select=report_notified_month`,
    { report_notified_month: monthKey }, 'return=representation')
  return Array.isArray(rows) && rows.length > 0
}
