// GET /api/config — paramètres PUBLICS nécessaires au navigateur.
// La clé « anon » de Supabase est publique par conception : la sécurité repose
// sur les règles Row Level Security de la base. Aucune clé secrète n'est renvoyée ici.
import { env, json } from './_lib/supabase.js'
import { vapidKeys } from './_lib/webpush.js'

export function GET() {
  const supabaseUrl = env('SUPABASE_URL', '').replace(/\/+$/, '')
  const supabaseAnonKey = env('SUPABASE_ANON_KEY', '')
  return json(
    // pushPublicKey : clé PUBLIQUE des notifications (null tant que les deux clés VAPID ne sont pas en place)
    { configured: Boolean(supabaseUrl && supabaseAnonKey), supabaseUrl, supabaseAnonKey, pushPublicKey: vapidKeys()?.publicKey || null },
    200,
    { 'cache-control': 'public, max-age=60, s-maxage=300' },
  )
}
