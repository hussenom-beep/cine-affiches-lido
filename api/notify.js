// POST /api/notify — notifications envoyées par le serveur (clé VAPID privée côté serveur uniquement).
//   { type: 'sales' } : après une vente, prévient l'administrateur principal (ventes des 15 dernières minutes
//                       pas encore signalées ; chaque vente n'est signalée qu'une fois) ;
//   { type: 'test' }  : notification d'essai sur MES appareils.
// Réservé aux administrateurs actifs (double authentification comprise).
import { getUser, handleError, HttpError, json, readJson, requireAdmin, selectAsService } from './_lib/supabase.js'
import { flushSales, pushSubject, sendAll, vapidKeys } from './_lib/notify.js'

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
    if (body.type === 'sales') return json({ ok: true, ...(await flushSales({ subject, maxAgeMinutes: 15 })) })
    throw new HttpError(400, 'Type de notification inconnu.')
  } catch (err) {
    return handleError(err, 'api/notify')
  }
}
