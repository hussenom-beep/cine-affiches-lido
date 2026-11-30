// Envoi de notifications « Web Push » (RFC 8030 / 8291 / 8292), sans dépendance :
// chiffrement aes128gcm du message + signature VAPID, avec le module crypto de Node.
//
// Clés VAPID (variables d'environnement Vercel) :
//   VAPID_PUBLIC_KEY  : publique (65 octets, base64url) — aussi envoyée aux navigateurs ;
//   VAPID_PRIVATE_KEY : SECRÈTE (32 octets, base64url) — ne quitte jamais le serveur.
import crypto from 'node:crypto'
import { env } from './supabase.js'

const b64u = (buf) => Buffer.from(buf).toString('base64url')
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url')

/** Clés VAPID valides ? (sinon les notifications sont désactivées, sans erreur) */
export function vapidKeys() {
  const publicKey = env('VAPID_PUBLIC_KEY', '')
  const privateKey = env('VAPID_PRIVATE_KEY', '')
  const pub = fromB64u(publicKey), priv = fromB64u(privateKey)
  if (pub.length !== 65 || pub[0] !== 4 || priv.length !== 32) return null
  return { publicKey, privateKey, pub, priv }
}

function vapidHeader(endpoint, keys, subject) {
  const { origin } = new URL(endpoint)
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
  const claims = b64u(JSON.stringify({ aud: origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }))
  const key = crypto.createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', d: b64u(keys.priv), x: b64u(keys.pub.subarray(1, 33)), y: b64u(keys.pub.subarray(33, 65)) },
  })
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${keys.publicKey}`
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest()

/** Chiffre le message pour un appareil (RFC 8291, contenu « aes128gcm »). */
export function encrypt(payload, p256dh, authSecret, { salt = crypto.randomBytes(16), ecdh } = {}) {
  const uaPublic = fromB64u(p256dh), auth = fromB64u(authSecret)
  if (uaPublic.length !== 65 || auth.length !== 16) throw new Error('Clés d’abonnement invalides')
  if (!ecdh) { ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys() }  // clé éphémère, une par message
  const asPublic = ecdh.getPublicKey()
  const shared = ecdh.computeSecret(uaPublic)
  const prkKey = hmac(auth, shared)
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]))
  const prk = hmac(salt, ikm)
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16)
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12)
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce)
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096)
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body])
}

/**
 * Envoie une notification à un appareil.
 * Résultat : { ok: true } | { gone: true } (appareil désabonné : à supprimer) | { ok: false, status }
 */
export async function sendPush(sub, message, { subject, ttl = 24 * 3600, urgency = 'normal' } = {}) {
  const keys = vapidKeys()
  if (!keys) return { ok: false, status: 503 }
  const body = encrypt(JSON.stringify(message), sub.p256dh, sub.auth)
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      authorization: vapidHeader(sub.endpoint, keys, subject),
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: String(ttl),
      urgency,
      ...(message.tag ? { topic: String(message.tag).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}),
    },
    body,
  }).catch(() => null)
  if (!res) return { ok: false, status: 0 }
  if (res.status === 404 || res.status === 410) return { gone: true, status: res.status }
  return { ok: res.ok, status: res.status }
}

/** Adresses autorisées (mêmes règles que la base) : seuls les services officiels de notification. */
export const PUSH_HOST = /^https:\/\/(fcm\.googleapis\.com|android\.googleapis\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)\//
