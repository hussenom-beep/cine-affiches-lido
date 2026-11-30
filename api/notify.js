// POST /api/notify — notifications envoyées par le serveur (clé VAPID privée côté serveur uniquement).
//   { type: 'sales' } : après une vente, prévient le principal et les administrateurs (ventes des 15 dernières minutes
//                       pas encore signalées ; chaque vente n'est signalée qu'une fois) ;
//   { type: 'test' }  : notification d'essai sur MES appareils ;
//   { type: 'reservations-test' } : (administrateur ou principal) le rappel « clients à prévenir » d'aujourd'hui, sur MES appareils seulement.
// Réservé aux administrateurs actifs (double authentification comprise).
import { getUser, handleError, HttpError, json, readJson, requireAdmin, requireManager, selectAsService } from './_lib/supabase.js'
import { flushSales, pushSubject, reservationMessage, reservationsToNotify, sendAll, vapidKeys } from './_lib/notify.js'

export async function POST(request) {
  try {
    const token = await requireAdmin(request)
    const body = await readJson(request)
    if (!vapidKeys()) return json({ ok: false, configured: false, sent: 0 })
    const subject = pushSubject(request)
    if (body.type === 'test') {
      const user = await getUser(token)
      const subs = await selectAsService(`push_subscriptions?user_id=eq.${encodeURIComponent(user.id)}&select=endpoint,p256dh,auth,user_id`)
      const sent = await sendAll(subs, { title: 'Notifications activées', body: 'Cet appareil recevra les alertes d’Affiches Le Lido.', url: '/espace-interne/reglages', tag: 'test' }, subject)
      return json({ ok: true, sent })
    }
    if (body.type === 'reservations-test') {
      const { user } = await requireManager(request)
      const rows = await selectAsService('reservations?status=eq.active&notified_at=is.null&select=id,number,status,notified_at,created_at,visual:poster_visuals(available_from,reference_code,film:films(title))')
      const due = reservationsToNotify(rows)
      const subs = await selectAsService(`push_subscriptions?user_id=eq.${encodeURIComponent(user.id)}&select=endpoint,p256dh,auth,user_id`)
      const msg = due.length ? reservationMessage(due) : { title: 'Aucun client à prévenir', body: 'Le rappel du jour serait vide : rien à faire pour le moment.', url: '/espace-interne/reservations', tag: 'resa-daily' }
      return json({ ok: true, due: due.length, sent: await sendAll(subs, msg, subject) })
    }
    if (body.type === 'sales') return json({ ok: true, ...(await flushSales({ subject, maxAgeMinutes: 15 })) })
    throw new HttpError(400, 'Type de notification inconnu.')
  } catch (err) {
    return handleError(err, 'api/notify')
  }
}
