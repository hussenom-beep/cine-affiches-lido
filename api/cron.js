// GET /api/cron — lancé automatiquement par Vercel toutes les 15 minutes (« schedules » dans vercel.json ;
// offre gratuite : départ dans une fenêtre de 15 minutes). Le rappel part au premier passage
// après l'heure choisie par le principal (Réglages → Notifications, par demi-heure, heure de Paris),
// donc en général moins de 30 minutes après, et une seule fois par jour.
// Protégé par CRON_SECRET : Vercel envoie « Authorization: Bearer <CRON_SECRET> ».
//   1) Réservations : rappel quotidien « client(s) à prévenir » à tous les administrateurs,
//      tant que personne n'a touché « Client prévenu » ;
//   2) Ventes jamais signalées (appli fermée trop vite, réseau…) : résumé au principal ;
//   3) Le 1er du mois : bilan du mois précédent (statistiques) pour le principal.
import { bearer, env, handleError, HttpError, json, selectAsService } from './_lib/supabase.js'
import { claimDailyReminder, claimMonthlyReport, flushSales, monthlyReportMessage, parisDay, parisMinutes, previousMonth, pushSubject, reservationMessage, reservationsToNotify, sendAll, subscriptionsFor, vapidKeys } from './_lib/notify.js'

const clock = (m) => `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`

export async function GET(request) {
  try {
    const secret = env('CRON_SECRET')
    if (!secret) throw new HttpError(503, 'CRON_SECRET n’est pas configuré sur le serveur.')
    if (bearer(request) !== secret) throw new HttpError(401, 'Accès refusé.')
    if (!vapidKeys()) return json({ ok: true, skipped: 'Clés de notification absentes (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY).' })
    const subject = pushSubject(request)

    const settings = (await selectAsService('app_settings?select=reservation_notify_hour,reservation_notify_minute&limit=1'))?.[0] || {}
    const target = (Number.isInteger(settings.reservation_notify_hour) ? settings.reservation_notify_hour : 9) * 60 + (settings.reservation_notify_minute === 30 ? 30 : 0)
    const now = parisMinutes()
    // Fenêtre d'une heure après l'heure choisie (tolère le décalage de Vercel ; jamais en pleine nuit)
    if (now < target || now >= target + 60) return json({ ok: true, skipped: `Rappel prévu à ${clock(target)} (il est ${clock(now)} à Paris).` })
    // Le 1er du mois, à la même heure : bilan du mois précédent pour le principal (une seule fois)
    let report = null
    const today = parisDay()
    if (today.endsWith('-01') && (await claimMonthlyReport(previousMonth(today).key))) {
      const r = await monthlyReportMessage(today)
      report = { month: r.month, sent: await sendAll(await subscriptionsFor('report'), r.message, subject) }
    }
    // Une seule fois par jour, même si Vercel déclenche deux fois (réservation atomique du jour)
    if (!(await claimDailyReminder(today))) return json({ ok: true, report, skipped: 'Rappel déjà envoyé aujourd’hui.' })

    const rows = await selectAsService('reservations?status=eq.active&notified_at=is.null&select=id,number,status,notified_at,created_at,visual:poster_visuals(available_from,reference_code,film:films(title))')
    const due = reservationsToNotify(rows)
    let resaSent = 0
    if (due.length) resaSent = await sendAll(await subscriptionsFor('reservations'), reservationMessage(due), subject)

    const sales = await flushSales({ subject, maxAgeMinutes: null, summary: true })
    return json({ ok: true, report, reservations: due.length, reservationNotifications: resaSent, salesSummary: sales })
  } catch (err) {
    return handleError(err, 'api/cron')
  }
}
