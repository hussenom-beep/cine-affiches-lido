// GET /api/cron — lancé automatiquement par Vercel une fois par jour (voir « crons » dans vercel.json).
// Protégé par CRON_SECRET : Vercel envoie « Authorization: Bearer <CRON_SECRET> ».
//   1) Réservations : rappel quotidien « client(s) à prévenir » à tous les administrateurs,
//      tant que personne n'a touché « Client prévenu » ;
//   2) Ventes jamais signalées (appli fermée trop vite, réseau…) : résumé au principal.
import { bearer, env, handleError, HttpError, json, selectAsService } from './_lib/supabase.js'
import { flushSales, pushSubject, reservationMessage, reservationsToNotify, sendAll, subscriptionsFor, vapidKeys } from './_lib/notify.js'

export async function GET(request) {
  try {
    const secret = env('CRON_SECRET')
    if (!secret) throw new HttpError(503, 'CRON_SECRET n’est pas configuré sur le serveur.')
    if (bearer(request) !== secret) throw new HttpError(401, 'Accès refusé.')
    if (!vapidKeys()) return json({ ok: true, skipped: 'Clés de notification absentes (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY).' })
    const subject = pushSubject(request)

    const rows = await selectAsService('reservations?status=eq.active&notified_at=is.null&select=id,number,status,notified_at,created_at,visual:poster_visuals(available_from,reference_code,film:films(title))')
    const due = reservationsToNotify(rows)
    let resaSent = 0
    if (due.length) resaSent = await sendAll(await subscriptionsFor('reservations'), reservationMessage(due), subject)

    const sales = await flushSales({ subject, maxAgeMinutes: null, summary: true })
    return json({ ok: true, reservations: due.length, reservationNotifications: resaSent, salesSummary: sales })
  } catch (err) {
    return handleError(err, 'api/cron')
  }
}
