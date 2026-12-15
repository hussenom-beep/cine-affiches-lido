// Tests des fonctions serveur /api/* : contrôles d'accès, validation, enchaînement des appels.
// Supabase et TMDB sont simulés (fetch remplacé) : on vérifie ce que le serveur envoie et refuse.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const SB = 'https://projet.supabase.co'
Object.assign(process.env, { SUPABASE_URL: SB, SUPABASE_ANON_KEY: 'anon-key', SUPABASE_SERVICE_ROLE_KEY: 'service-secret', TMDB_READ_ACCESS_TOKEN: 'tmdb-token', SETUP_CODE: 'code-secret-123' })

const { GET: configGET } = await import('../../api/config.js')
const { GET: tmdbGET, sortPosters } = await import('../../api/tmdb.js')
const { POST: adminsPOST } = await import('../../api/admins.js')
const { GET: setupGET, POST: setupPOST } = await import('../../api/setup.js')
const { GET: imageGET, isAllowedImageUrl } = await import('../../api/image.js')
const { GET: maintGET, POST: maintPOST } = await import('../../api/maintenance.js')
const { POST: accountPOST } = await import('../../api/account.js')

let calls = []
let routes = []
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  let body
  if (init.body) { try { body = JSON.parse(init.body) } catch { body = init.body } }   // notifications : octets chiffrés
  const call = { url: u, method: init.method || 'GET', headers: Object.fromEntries(new Headers(init.headers || {}).entries()), body }
  calls.push(call)
  for (const [match, fn] of routes) if (match(call)) return fn(call)
  return reply({ message: `route non simulée ${call.method} ${u}` }, 500)
}
beforeEach(() => { calls = []; routes = [] })
const on = (method, re, fn) => routes.push([(c) => c.method === method && re.test(c.url), fn])
const req = (path, { method = 'GET', token, body } = {}) => new Request(`https://affiches-lelido.fr${path}`, {
  method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
})
const json = async (r) => ({ status: r.status, body: await r.json() })

// Simulation des droits : jeton → rôle
const ROLES = { owner: { id: '11111111-1111-1111-1111-111111111111', admin: true, owner: true, manager: true }, manager: { id: '22222222-2222-2222-2222-222222222222', admin: true, owner: false, manager: true },
  admin: { id: '33333333-3333-3333-3333-333333333333', admin: true, owner: false, manager: false }, nobody: { id: '44444444-4444-4444-4444-444444444444', admin: false, owner: false, manager: false } }
function mockAuth() {
  on('GET', /\/auth\/v1\/user$/, (c) => { const r = ROLES[c.headers.authorization?.slice(7)]; return r ? reply({ id: r.id, email: 'x@x.fr' }) : reply({ msg: 'invalid' }, 401) })
  on('POST', /\/rest\/v1\/rpc\/is_admin$/, (c) => reply(ROLES[c.headers.authorization?.slice(7)]?.admin === true))
  on('POST', /\/rest\/v1\/rpc\/is_owner$/, (c) => reply(ROLES[c.headers.authorization?.slice(7)]?.owner === true))
  on('POST', /\/rest\/v1\/rpc\/is_manager$/, (c) => reply(ROLES[c.headers.authorization?.slice(7)]?.manager === true))
}

test('config : ne renvoie que des paramètres publics', async () => {
  const r = await json(configGET())
  assert.deepEqual(r.body, { configured: true, supabaseUrl: SB, supabaseAnonKey: 'anon-key', pushPublicKey: null })
  assert.ok(!JSON.stringify(r.body).includes('service-secret') && !JSON.stringify(r.body).includes('tmdb-token'))
})

test('tmdb : refusé sans session, et pour un compte non administrateur', async () => {
  mockAuth()
  assert.equal((await tmdbGET(req('/api/tmdb?action=search&q=mario'))).status, 401)
  assert.equal((await tmdbGET(req('/api/tmdb?action=search&q=mario', { token: 'nobody' }))).status, 403)
  assert.ok(!calls.some((c) => c.url.includes('themoviedb')), 'TMDB ne doit pas être appelé')
})

test('tmdb : recherche et galerie complète pour un administrateur (clé jamais renvoyée)', async () => {
  mockAuth()
  on('GET', /api\.themoviedb\.org\/3\/search\/movie/, () => reply({ page: 1, total_pages: 1, results: [{ id: 27205, title: 'Inception', original_title: 'Inception', release_date: '2010-07-16', poster_path: '/p.jpg' }] }))
  on('GET', /api\.themoviedb\.org\/3\/movie\/27205\/images/, () => reply({ posters: [{ file_path: '/en.jpg', iso_639_1: 'en', vote_count: 9 }, { file_path: '/fr.jpg', iso_639_1: 'fr', vote_count: 1 }, { file_path: '/xx.jpg', iso_639_1: null }, { file_path: '/de.jpg', iso_639_1: 'de' }] }))
  on('GET', /api\.themoviedb\.org\/3\/movie\/27205\?/, () => reply({ id: 27205, title: 'Inception', original_title: 'Inception', release_date: '2010-07-16', genres: [{ name: 'Action' }], runtime: 148, poster_path: '/p.jpg', credits: { crew: [{ job: 'Director', name: 'Christopher Nolan' }] } }))
  const s = await json(await tmdbGET(req('/api/tmdb?action=search&q=Incep', { token: 'admin' })))
  assert.equal(s.status, 200)
  assert.equal(s.body.results[0].title, 'Inception')
  const tmdbCall = calls.find((c) => c.url.includes('themoviedb'))
  assert.equal(tmdbCall.headers.authorization, 'Bearer tmdb-token')
  assert.match(tmdbCall.url, /language=fr-FR/)
  const m = await json(await tmdbGET(req('/api/tmdb?action=movie&id=27205', { token: 'admin' })))
  assert.deepEqual(m.body.posters.map((p) => p.iso_639_1), ['fr', null, 'en', 'de'])
  assert.equal(m.body.director, 'Christopher Nolan')
  const imagesCall = calls.find((c) => c.url.includes('/images'))
  assert.ok(!/language=/.test(imagesCall.url), 'toutes les langues doivent être demandées')
  assert.ok(!JSON.stringify(m.body).includes('tmdb-token'))
})

test('tmdb : ordre de la galerie', () => {
  assert.deepEqual(sortPosters([{ iso_639_1: 'it' }, { iso_639_1: 'en' }, { iso_639_1: 'xx' }, { iso_639_1: 'fr' }]).map((p) => p.iso_639_1), ['fr', 'xx', 'en', 'it'])
})

test('admins : seul le principal peut inviter (administrateur ordinaire refusé)', async () => {
  mockAuth()
  const r = await adminsPOST(req('/api/admins', { method: 'POST', token: 'admin', body: { action: 'invite', email: 'a@b.fr' } }))
  assert.equal(r.status, 403)
  assert.ok(!calls.some((c) => c.url.includes('/invite')), 'aucune invitation envoyée')
  assert.equal((await adminsPOST(req('/api/admins', { method: 'POST', body: { action: 'invite', email: 'a@b.fr' } }))).status, 401)
})

test('admins : invitation par le principal (clé serveur uniquement côté serveur)', async () => {
  mockAuth()
  on('GET', /\/rest\/v1\/admin_profiles\?/, () => reply([]))
  on('POST', /\/auth\/v1\/invite\?redirect_to=/, () => reply({ id: '22222222-2222-2222-2222-222222222222', email: 'contact@lido.example' }))
  on('POST', /\/rest\/v1\/rpc\/admin_record_invitation$/, () => reply('invited'))
  const r = await json(await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'invite', email: ' Contact@Lido.example ' } })))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const invite = calls.find((c) => c.url.includes('/auth/v1/invite'))
  assert.equal(invite.headers.apikey, 'service-secret')
  assert.equal(invite.body.email, 'contact@lido.example')
  assert.match(decodeURIComponent(invite.url), /redirect_to=https:\/\/affiches-lelido\.fr\/espace-interne\/activation/)
  const record = calls.find((c) => c.url.endsWith('/rpc/admin_record_invitation'))
  assert.equal(record.headers.authorization, 'Bearer owner', 'la base revérifie le rôle avec le jeton du principal')
  assert.ok(!JSON.stringify(r.body).includes('service-secret'))
})

test('admins : adresse invalide et compte déjà administrateur refusés', async () => {
  mockAuth()
  assert.equal((await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'invite', email: 'pas-une-adresse' } }))).status, 400)
  on('GET', /\/rest\/v1\/admin_profiles\?/, () => reply([{ user_id: 'x', email: 'a@b.fr', status: 'active' }]))
  assert.equal((await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'invite', email: 'a@b.fr' } }))).status, 409)
})

test('admins : renvoi d’invitation (repli par lien de mot de passe si le lien a déjà été ouvert)', async () => {
  mockAuth()
  const id = '22222222-2222-2222-2222-222222222222'
  on('GET', /\/rest\/v1\/admin_profiles\?/, () => reply([{ user_id: id, email: 'contact@lido.example', status: 'invited' }]))
  on('POST', /\/auth\/v1\/invite/, () => reply({ error_code: 'email_exists', msg: 'A user with this email address has already been registered' }, 422))
  on('POST', /\/auth\/v1\/recover/, () => reply({}))
  on('POST', /\/rpc\/admin_record_invitation$/, () => reply('invited'))
  const r = await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'resend', userId: id } }))
  assert.equal(r.status, 200)
  assert.ok(calls.some((c) => c.url.includes('/auth/v1/recover')))
})

test('admins : désactivation = droits coupés en base + connexion bloquée', async () => {
  mockAuth()
  const id = '22222222-2222-2222-2222-222222222222'
  on('POST', /\/rpc\/admin_set_status$/, () => reply('disabled'))
  on('PUT', /\/auth\/v1\/admin\/users\//, () => reply({}))
  const r = await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'disable', userId: id } }))
  assert.equal(r.status, 200)
  const status = calls.find((c) => c.url.endsWith('/rpc/admin_set_status'))
  assert.deepEqual(status.body, { p_user_id: id, p_enabled: false })
  assert.equal(calls.find((c) => c.method === 'PUT').body.ban_duration, '876000h')
})

test('admins : la base refuse de désactiver le dernier principal → erreur transmise, aucun blocage appliqué', async () => {
  mockAuth()
  on('POST', /\/rpc\/admin_set_status$/, () => reply({ code: '23514', message: 'Impossible : il doit toujours rester au moins un administrateur principal actif.' }, 400))
  const r = await json(await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'disable', userId: ROLES.owner.id } })))
  assert.equal(r.status, 409)
  assert.match(r.body.error, /au moins un administrateur principal/)
  assert.ok(!calls.some((c) => c.method === 'PUT'))
})

test('admins : impossible de retirer son propre compte', async () => {
  mockAuth()
  const r = await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'remove', userId: ROLES.owner.id } }))
  assert.equal(r.status, 409)
})

test('setup : code obligatoire, une seule fois', async () => {
  on('POST', /\/rpc\/is_initialized$/, () => reply(false))
  const g = await json(await setupGET())
  assert.deepEqual(g.body, { initialized: false, setupEnabled: true })
  const bad = await setupPOST(req('/api/setup', { method: 'POST', body: { setupCode: 'faux', email: 'moi@exemple.fr', password: 'motdepasse1' } }))
  assert.equal(bad.status, 403)
  assert.ok(!calls.some((c) => c.url.includes('/admin/users')))
})

test('setup : création du compte principal personnel', async () => {
  on('POST', /\/rpc\/is_initialized$/, () => reply(false))
  on('POST', /\/auth\/v1\/admin\/users$/, () => reply({ id: '11111111-1111-1111-1111-111111111111' }))
  on('POST', /\/rpc\/bootstrap_first_owner$/, () => reply(null))
  const r = await setupPOST(req('/api/setup', { method: 'POST', body: { setupCode: 'code-secret-123', email: 'Moi@Exemple.fr', password: 'motdepasse1', displayName: 'Matthias' } }))
  assert.equal(r.status, 200)
  const create = calls.find((c) => c.url.endsWith('/auth/v1/admin/users'))
  assert.deepEqual(create.body, { email: 'moi@exemple.fr', password: 'motdepasse1', email_confirm: true })
  const boot = calls.find((c) => c.url.endsWith('/rpc/bootstrap_first_owner'))
  assert.equal(boot.headers.apikey, 'service-secret')
})

test('setup : refusé si déjà initialisé ; annulation propre si la base refuse', async () => {
  on('POST', /\/rpc\/is_initialized$/, () => reply(true))
  assert.equal((await setupPOST(req('/api/setup', { method: 'POST', body: { setupCode: 'code-secret-123', email: 'moi@exemple.fr', password: 'motdepasse1' } }))).status, 409)
  routes = []
  on('POST', /\/rpc\/is_initialized$/, () => reply(false))
  on('POST', /\/auth\/v1\/admin\/users$/, () => reply({ id: '11111111-1111-1111-1111-111111111111' }))
  on('POST', /\/rpc\/bootstrap_first_owner$/, () => reply({ code: '42501', message: 'L’application est déjà initialisée.' }, 400))
  on('DELETE', /\/auth\/v1\/admin\/users\//, () => reply({}))
  const r = await setupPOST(req('/api/setup', { method: 'POST', body: { setupCode: 'code-secret-123', email: 'moi@exemple.fr', password: 'motdepasse1' } }))
  assert.equal(r.status, 403)
  assert.ok(calls.some((c) => c.method === 'DELETE'), 'le compte créé doit être supprimé')
})

test('nouvelles clés Supabase (sb_secret_…) : en-tête apikey seul, jamais en Authorization', async () => {
  const { keyHeaders } = await import('../../api/_lib/supabase.js')
  assert.deepEqual(keyHeaders('sb_secret_abc'), { apikey: 'sb_secret_abc' })
  assert.deepEqual(keyHeaders('sb_publishable_abc', 'jwt-user'), { apikey: 'sb_publishable_abc', authorization: 'Bearer jwt-user' })
  assert.deepEqual(keyHeaders('eyJ.legacy.jwt'), { apikey: 'eyJ.legacy.jwt', authorization: 'Bearer eyJ.legacy.jwt' })
  const saved = process.env.SUPABASE_SERVICE_ROLE_KEY
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_nouvelle'
  on('POST', /\/rpc\/is_initialized$/, () => reply(false))
  on('POST', /\/auth\/v1\/admin\/users$/, () => reply({ id: '11111111-1111-1111-1111-111111111111' }))
  on('POST', /\/rpc\/bootstrap_first_owner$/, () => reply(null))
  await setupPOST(req('/api/setup', { method: 'POST', body: { setupCode: 'code-secret-123', email: 'moi@exemple.fr', password: 'motdepasse1' } }))
  const create = calls.find((c) => c.url.endsWith('/auth/v1/admin/users'))
  assert.equal(create.headers.apikey, 'sb_secret_nouvelle')
  assert.equal(create.headers.authorization, undefined)
  process.env.SUPABASE_SERVICE_ROLE_KEY = saved
})

test('setup : désactivé sans SETUP_CODE', async () => {
  const saved = process.env.SETUP_CODE
  process.env.SETUP_CODE = ''
  on('POST', /\/rpc\/is_initialized$/, () => reply(false))
  assert.equal((await json(await setupGET())).body.setupEnabled, false)
  assert.equal((await setupPOST(req('/api/setup', { method: 'POST', body: {} }))).status, 503)
  process.env.SETUP_CODE = saved
})

test('image (relais PDF) : réservé aux administrateurs, limité à TMDB et au stockage du projet', async () => {
  mockAuth()
  const tmdbUrl = 'https://image.tmdb.org/t/p/w185/abc123.jpg'
  on('GET', /image\.tmdb\.org/, () => new Response(new Uint8Array([255, 216, 255, 0]), { headers: { 'content-type': 'image/jpeg' } }))
  const path = (src) => `/api/image?src=${encodeURIComponent(src)}`
  assert.equal((await imageGET(req(path(tmdbUrl)))).status, 401)
  assert.equal((await imageGET(req(path(tmdbUrl), { token: 'nobody' }))).status, 403)
  assert.ok(!calls.some((c) => c.url.includes('image.tmdb.org')), 'aucune image chargée sans droits')
  const ok = await imageGET(req(path(tmdbUrl), { token: 'admin' }))
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'image/jpeg')
  assert.equal((await ok.arrayBuffer()).byteLength, 4)
  for (const bad of ['https://evil.example/x.jpg', 'http://image.tmdb.org/t/p/w185/a.jpg', 'https://image.tmdb.org/3/movie/1?api_key=x', 'https://autre.supabase.co/storage/v1/object/public/posters/a.jpg', 'https://projet.supabase.co/rest/v1/stocks', 'file:///etc/passwd']) {
    assert.equal(isAllowedImageUrl(bad, SB), false, bad)
    assert.equal((await imageGET(req(path(bad), { token: 'admin' }))).status, 400, bad)
  }
  assert.equal(isAllowedImageUrl(`${SB}/storage/v1/object/public/posters/photos/a-thumb.jpg`, SB), true)
})

test('image (relais PDF) : refuse ce qui n’est pas une image', async () => {
  mockAuth()
  on('GET', /image\.tmdb\.org/, () => new Response('<html>', { headers: { 'content-type': 'text/html' } }))
  const r = await imageGET(req(`/api/image?src=${encodeURIComponent('https://image.tmdb.org/t/p/w185/abc.jpg')}`, { token: 'admin' }))
  assert.equal(r.status, 502)
})

function mockMaintenance({ enabled = true, password = 'bon-mot-de-passe' } = {}) {
  mockAuth()
  on('GET', /\/auth\/v1\/user$/, (c) => { const r = ROLES[c.headers.authorization?.slice(7)]; return r ? reply({ id: r.id, email: 'principal@exemple.fr' }) : reply({ msg: 'invalid' }, 401) })
  routes.unshift(routes.pop())
  on('POST', /\/rest\/v1\/rpc\/maintenance_enabled$/, () => (enabled ? reply(true) : reply({ code: 'PGRST202', message: 'not found' }, 404)))
  on('POST', /\/auth\/v1\/token\?grant_type=password$/, (c) => (c.body.password === password && c.body.email === 'principal@exemple.fr'
    ? reply({ access_token: 'temp-session', user: { id: ROLES.owner.id } }) : reply({ error_code: 'invalid_credentials' }, 400)))
  on('POST', /\/auth\/v1\/logout/, () => new Response(null, { status: 204 }))
  on('POST', /\/rest\/v1\/rpc\/maintenance_reset$/, (c) => reply({ scope: c.body.p_scope, movements: 12, stocks: 4, visuals: 3, films: 2, paths: ['photos/a.jpg', 'photos/a-thumb.jpg'] }))
  on('DELETE', /\/storage\/v1\/object\/posters$/, () => reply([]))
}
const resetBody = (o = {}) => ({ scope: 'history', password: 'bon-mot-de-passe', confirm: 'EFFACER', ...o })

test('remise à zéro : réservée au principal, mot de passe obligatoire et vérifié côté serveur', async () => {
  mockMaintenance()
  assert.equal((await maintPOST(req('/api/maintenance', { method: 'POST', body: resetBody() }))).status, 401)
  assert.equal((await maintPOST(req('/api/maintenance', { method: 'POST', token: 'admin', body: resetBody() }))).status, 403)
  assert.equal((await maintPOST(req('/api/maintenance', { method: 'POST', token: 'owner', body: resetBody({ password: '' }) }))).status, 400)
  assert.equal((await maintPOST(req('/api/maintenance', { method: 'POST', token: 'owner', body: resetBody({ confirm: 'oui' }) }))).status, 400)
  assert.equal((await maintPOST(req('/api/maintenance', { method: 'POST', token: 'owner', body: resetBody({ scope: 'tout' }) }))).status, 400)
  const bad = await json(await maintPOST(req('/api/maintenance', { method: 'POST', token: 'owner', body: resetBody({ password: 'mauvais' }) })))
  assert.equal(bad.status, 403)
  assert.match(bad.body.error, /Mot de passe incorrect/)
  assert.ok(!calls.some((c) => c.url.includes('maintenance_reset')), 'rien effacé sans le bon mot de passe')
})

test('remise à zéro : avec le bon mot de passe, effacement par la clé serveur et session temporaire refermée', async () => {
  mockMaintenance()
  const r = await json(await maintPOST(req('/api/maintenance', { method: 'POST', token: 'owner', body: resetBody({ scope: 'all', confirm: 'effacer' }) })))
  assert.equal(r.status, 200)
  assert.equal(r.body.visuals, 3)
  assert.equal(r.body.photos, 2)
  const rpc = calls.find((c) => c.url.endsWith('/rpc/maintenance_reset'))
  assert.deepEqual(rpc.body, { p_actor: ROLES.owner.id, p_scope: 'all' })
  assert.equal(rpc.headers.apikey, 'service-secret')
  assert.ok(calls.some((c) => c.url.includes('/auth/v1/logout') && c.headers.authorization === 'Bearer temp-session'), 'session de vérification refermée')
  const del = calls.find((c) => c.method === 'DELETE')
  assert.deepEqual(del.body, { prefixes: ['photos/a.jpg', 'photos/a-thumb.jpg'] })
  assert.ok(!JSON.stringify(r.body).includes('service-secret'))
})

test('remise à zéro : invisible et refusée une fois retirée (04_retirer_remise_a_zero.sql)', async () => {
  mockMaintenance({ enabled: false })
  const g = await json(await maintGET(req('/api/maintenance', { token: 'owner' })))
  assert.equal(g.body.enabled, false)
  assert.equal((await maintGET(req('/api/maintenance', { token: 'admin' }))).status, 403)
  assert.equal((await maintPOST(req('/api/maintenance', { method: 'POST', token: 'owner', body: resetBody() }))).status, 410)
  assert.ok(!calls.some((c) => c.url.includes('grant_type=password')), 'mot de passe non testé si la fonction est retirée')
})

test('double authentification : réinitialisation par le principal uniquement', async () => {
  mockAuth()
  const target = '33333333-3333-3333-3333-333333333333'
  on('GET', /\/rest\/v1\/admin_profiles\?/, () => reply([{ user_id: target, email: 'employe@lido.example', role: 'admin', status: 'active' }]))
  on('GET', /\/auth\/v1\/admin\/users\/[^/]+\/factors$/, () => reply([{ id: 'f1', factor_type: 'totp', status: 'verified' }, { id: 'f2', factor_type: 'totp', status: 'unverified' }]))
  on('DELETE', /\/auth\/v1\/admin\/users\/[^/]+\/factors\/[^/]+$/, () => reply({}))
  assert.equal((await adminsPOST(req('/api/admins', { method: 'POST', token: 'admin', body: { action: 'reset-mfa', userId: target } }))).status, 403)
  assert.ok(!calls.some((c) => c.method === 'DELETE'), 'rien supprimé par un administrateur ordinaire')
  const self = await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'reset-mfa', userId: ROLES.owner.id } }))
  assert.equal(self.status, 409)
  const r = await json(await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'reset-mfa', userId: target } })))
  assert.equal(r.status, 200)
  assert.equal(r.body.removed, 2)
  const dels = calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/').pop())
  assert.deepEqual(dels, ['f1', 'f2'])
  assert.ok(calls.filter((c) => c.method === 'DELETE').every((c) => c.headers.apikey === 'service-secret'))
})

test('compte : vérification du mot de passe actuel côté serveur (sans toucher à la session)', async () => {
  mockAuth()
  on('GET', /\/auth\/v1\/user$/, (c) => { const r = ROLES[c.headers.authorization?.slice(7)]; return r ? reply({ id: r.id, email: 'employe@lido.example' }) : reply({ msg: 'invalid' }, 401) })
  routes.unshift(routes.pop())
  on('POST', /\/auth\/v1\/token\?grant_type=password$/, (c) => (c.body.password === 'bon' ? reply({ access_token: 'tmp', user: { id: ROLES.admin.id } }) : reply({ error_code: 'invalid_credentials' }, 400)))
  on('POST', /\/auth\/v1\/logout/, () => new Response(null, { status: 204 }))
  assert.equal((await accountPOST(req('/api/account', { method: 'POST', body: { action: 'check-password', password: 'bon' } }))).status, 401)
  assert.equal((await accountPOST(req('/api/account', { method: 'POST', token: 'nobody', body: { action: 'check-password', password: 'bon' } }))).status, 403)
  assert.equal((await accountPOST(req('/api/account', { method: 'POST', token: 'admin', body: { action: 'check-password', password: 'faux' } }))).status, 403)
  const ok = await json(await accountPOST(req('/api/account', { method: 'POST', token: 'admin', body: { action: 'check-password', password: 'bon' } })))
  assert.equal(ok.status, 200)
  assert.ok(calls.some((c) => c.url.includes('/auth/v1/logout') && c.headers.authorization === 'Bearer tmp'), 'session temporaire refermée')
})


// ───────────────────────── Notifications (Web Push) ─────────────────────────
import crypto from 'node:crypto'
const { encrypt, vapidKeys } = await import('../../api/_lib/webpush.js')
const { POST: notifyPOST } = await import('../../api/notify.js')
const { GET: cronGET } = await import('../../api/cron.js')
const { reservationsToNotify, saleMessage, parisMinutes, parisDay, previousMonth, parisMidnight, monthlyReportMessage } = await import('../../api/_lib/notify.js')
const { POST: filmsSyncPOST } = await import('../../api/films-sync.js')
const { frenchReleaseDate } = await import('../../api/_lib/tmdb.js')

const sp = (t) => String(t).replace(/[\u00a0\u202f]/g, ' ')   // espaces insécables du format français
function newVapid() {
  const e = crypto.createECDH('prime256v1'); e.generateKeys()
  return { pub: e.getPublicKey().toString('base64url'), priv: e.getPrivateKey().toString('base64url') }
}
function newDevice(endpoint, user_id) {
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys()
  const auth = crypto.randomBytes(16)
  return { ua, authBuf: auth, row: { endpoint, user_id, p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } }
}
// Déchiffrement côté appareil (RFC 8291), pour vérifier ce que le serveur envoie
function decrypt(buf, ua, auth) {
  const salt = buf.subarray(0, 16), idlen = buf[20], asPublic = buf.subarray(21, 21 + idlen), ct = buf.subarray(21 + idlen)
  const h = (k, d) => crypto.createHmac('sha256', k).update(d).digest()
  const prkKey = h(auth, ua.computeSecret(asPublic))
  const ikm = h(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic, Buffer.from([1])]))
  const prk = h(salt, ikm)
  const d = crypto.createDecipheriv('aes-128-gcm', h(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16), h(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12))
  d.setAuthTag(ct.subarray(ct.length - 16))
  const out = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()])
  assert.equal(out[out.length - 1], 2, 'délimiteur du dernier enregistrement')
  return JSON.parse(out.subarray(0, -1).toString())
}
function verifyVapid(header, pubB64u, endpoint) {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(header)
  assert.ok(m, header)
  assert.equal(m[2], pubB64u)
  const [h, c, sig] = m[1].split('.')
  const claims = JSON.parse(Buffer.from(c, 'base64url'))
  assert.equal(claims.aud, new URL(endpoint).origin)
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp < Date.now() / 1000 + 24 * 3600 + 5)
  const pub = Buffer.from(pubB64u, 'base64url')
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') } })
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), 'signature VAPID valide')
  return claims
}

test('notifications : chiffrement aes128gcm lisible par l’appareil (et par lui seul)', () => {
  const d = newDevice('https://fcm.googleapis.com/fcm/send/x', 'u')
  const msg = { title: 'Vente : 12,00 €', body: 'Dune · é' }
  const out = encrypt(JSON.stringify(msg), d.row.p256dh, d.row.auth)
  assert.deepEqual(decrypt(out, d.ua, d.authBuf), msg)
  const other = newDevice('https://fcm.googleapis.com/fcm/send/y', 'u')
  assert.throws(() => decrypt(out, other.ua, other.authBuf))
})

test('notifications : config publique = clé PUBLIQUE seulement, et seulement si les deux clés sont valides', async () => {
  const k = newVapid()
  Object.assign(process.env, { VAPID_PUBLIC_KEY: k.pub, VAPID_PRIVATE_KEY: 'trop-court' })
  assert.equal((await json(configGET())).body.pushPublicKey, null)
  process.env.VAPID_PRIVATE_KEY = k.priv
  const r = await json(configGET())
  assert.equal(r.body.pushPublicKey, k.pub)
  assert.ok(!JSON.stringify(r.body).includes(k.priv), 'clé privée exposée')
  delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY
})

const OWNER_ID = '11111111-1111-1111-1111-111111111111', ADMIN_ID = '33333333-3333-3333-3333-333333333333'
test('notify : refusé sans session ou sans droits ; sans clés → rien n’est envoyé', async () => {
  mockAuth()
  assert.equal((await notifyPOST(req('/api/notify', { method: 'POST', body: { type: 'sales' } }))).status, 401)
  assert.equal((await notifyPOST(req('/api/notify', { method: 'POST', token: 'nobody', body: { type: 'sales' } }))).status, 403)
  const r = await json(await notifyPOST(req('/api/notify', { method: 'POST', token: 'admin', body: { type: 'sales' } })))
  assert.equal(r.body.configured, false)
  assert.ok(!calls.some((c) => c.url.includes('/sales')), 'aucune lecture des ventes')
})

test('notify : vente → principal prévenu (pas le vendeur), une seule fois, appareil désabonné retiré', async () => {
  const k = newVapid()
  Object.assign(process.env, { VAPID_PUBLIC_KEY: k.pub, VAPID_PRIVATE_KEY: k.priv })
  mockAuth()
  const bossPhone = newDevice('https://fcm.googleapis.com/fcm/send/boss', OWNER_ID)
  const bossOld = newDevice('https://web.push.apple.com/old-iphone', OWNER_ID)
  const sellerOwnPhone = newDevice('https://fcm.googleapis.com/fcm/send/seller', ADMIN_ID)
  let claimed = false
  on('PATCH', /\/rest\/v1\/sales\?notified_at=is\.null&created_at=gte\./, (c) => {
    assert.ok(c.body.notified_at && c.headers['prefer'] === 'return=representation')
    if (claimed) return reply([])
    claimed = true
    return reply([{ movement_id: 41, quantity: 2, unit_price_cents: 900, list_price_cents: 1200, total_cents: 1800, buyer: 'employee', payment: 'card', price_note: 'Prix employé' }])
  })
  on('GET', /\/rest\/v1\/push_subscriptions\?.*notify_sales=is\.true&admin_profiles\.role=in\.\(owner,manager\)/, () => reply([bossPhone.row, bossOld.row, { ...sellerOwnPhone.row, user_id: ADMIN_ID }]))
  on('GET', /\/rest\/v1\/stock_movements\?id=in\.\(41\)/, () => reply([{ id: 41, film_title: 'Dune', visual_ref: 'AF-0003', format_label: 'Petit format', actor_id: ADMIN_ID, actor_name: 'Léa' }]))
  on('POST', /fcm\.googleapis\.com\/fcm\/send\/boss$/, () => new Response(null, { status: 201 }))
  on('POST', /web\.push\.apple\.com\/old-iphone$/, () => new Response(null, { status: 410 }))
  on('DELETE', /\/rest\/v1\/push_subscriptions\?endpoint=eq\./, () => reply([]))
  const r = await json(await notifyPOST(req('/api/notify', { method: 'POST', token: 'admin', body: { type: 'sales' } })))
  assert.equal(r.status, 200)
  assert.equal(r.body.sent, 1)
  const push = calls.find((c) => c.url.endsWith('/fcm/send/boss'))
  assert.equal(push.headers['content-encoding'], 'aes128gcm')
  assert.equal(push.headers.ttl, '86400')
  verifyVapid(push.headers.authorization, k.pub, push.url)
  const msg = decrypt(Buffer.from(push.body), bossPhone.ua, bossPhone.authBuf)
  assert.equal(sp(msg.title), '⚠️ Vente : 18,00 € · Carte')
  msg.body = sp(msg.body)
  assert.match(msg.body, /Dune \(AF-0003\) · 2 × Petit format/)
  assert.match(msg.body, /Vente employé · par Léa/)
  assert.match(msg.body, /Prix modifié \(prévu 12,00 €\) : « Prix employé »/)
  assert.equal(msg.url, '/espace-interne/caisse')
  assert.ok(!calls.some((c) => c.url.endsWith('/fcm/send/seller')), 'le vendeur ne doit pas être notifié de sa propre vente')
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.includes(encodeURIComponent('https://web.push.apple.com/old-iphone'))), 'appareil désabonné retiré')
  // second appel : déjà signalée → rien
  calls = []
  const again = await json(await notifyPOST(req('/api/notify', { method: 'POST', token: 'admin', body: { type: 'sales' } })))
  assert.equal(again.body.sent, 0)
  assert.ok(!calls.some((c) => c.url.includes('fcm.googleapis')))
  delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY
})

test('notify : adresse d’envoi hors services officiels → jamais contactée', async () => {
  const k = newVapid()
  Object.assign(process.env, { VAPID_PUBLIC_KEY: k.pub, VAPID_PRIVATE_KEY: k.priv })
  mockAuth()
  const evil = newDevice('https://evil.example/fcm.googleapis.com/x', OWNER_ID)
  on('GET', /\/rest\/v1\/push_subscriptions\?user_id=eq\./, () => reply([evil.row]))
  const r = await json(await notifyPOST(req('/api/notify', { method: 'POST', token: 'owner', body: { type: 'test' } })))
  assert.equal(r.body.sent, 0)
  assert.ok(!calls.some((c) => c.url.includes('evil.example')))
  delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY
})

test('cron : protégé par CRON_SECRET', async () => {
  delete process.env.CRON_SECRET
  assert.equal((await cronGET(req('/api/cron'))).status, 503)
  process.env.CRON_SECRET = 'cron-secret-123'
  assert.equal((await cronGET(req('/api/cron', { token: 'mauvais' }))).status, 401)
  assert.equal((await cronGET(req('/api/cron'))).status, 401)
})

test('cron : rappel quotidien « clients à prévenir » à tous les administrateurs, sans nom ni téléphone', async () => {
  const k = newVapid()
  Object.assign(process.env, { VAPID_PUBLIC_KEY: k.pub, VAPID_PRIVATE_KEY: k.priv, CRON_SECRET: 'cron-secret-123' })
  const a = newDevice('https://fcm.googleapis.com/fcm/send/a', ADMIN_ID), o = newDevice('https://fcm.googleapis.com/fcm/send/o', OWNER_ID)
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10)
  on('GET', /\/rest\/v1\/reservations\?status=eq\.active&notified_at=is\.null/, () => reply([
    { id: 'r1', number: 12, status: 'active', notified_at: null, created_at: new Date(Date.now() - 10 * 864e5).toISOString(), visual: { available_from: day(-1), reference_code: 'AF-0003', film: { title: 'Dune' } } },
    { id: 'r2', number: 13, status: 'active', notified_at: null, created_at: new Date(Date.now() - 10 * 864e5).toISOString(), visual: { available_from: day(5), film: { title: 'Alien' } } },
    { id: 'r3', number: 14, status: 'active', notified_at: null, created_at: new Date().toISOString(), visual: { available_from: null, film: { title: 'Cars' } } },
  ]))
  on('GET', /\/rest\/v1\/push_subscriptions\?.*notify_reservations=is\.true/, () => reply([a.row, o.row]))
  on('PATCH', /\/rest\/v1\/sales\?notified_at=is\.null&select/, () => reply([]))
  const nowM = parisMinutes()   // heure choisie = la demi-heure en cours
  on('GET', /\/rest\/v1\/app_settings\?select=reservation_notify_hour/, () => reply([{ reservation_notify_hour: Math.floor(nowM / 60), reservation_notify_minute: nowM % 60 >= 30 ? 30 : 0 }]))
  on('PATCH', /\/rest\/v1\/app_settings\?or=\(report_notified_month/, () => reply([]))   // le 1er du mois : bilan déjà parti
  let sentToday = null
  on('PATCH', /\/rest\/v1\/app_settings\?or=\(reservation_notified_on\.is\.null,reservation_notified_on\.lt\./, (c) => {
    if (sentToday === c.body.reservation_notified_on) return reply([])
    sentToday = c.body.reservation_notified_on
    return reply([{ reservation_notified_on: sentToday }])
  })
  on('POST', /fcm\.googleapis\.com\/fcm\/send\//, () => new Response(null, { status: 201 }))
  const r = await json(await cronGET(req('/api/cron', { token: 'cron-secret-123' })))
  assert.equal(r.status, 200)
  assert.equal(r.body.reservations, 1)
  assert.equal(r.body.reservationNotifications, 2)
  const msg = decrypt(Buffer.from(calls.find((c) => c.url.endsWith('/send/a')).body), a.ua, a.authBuf)
  assert.equal(msg.title, 'Client à prévenir')
  assert.match(msg.body, /Dune \(n° 12\)/)
  assert.equal(msg.url, '/espace-interne/reservations')
  assert.equal(sentToday, parisDay())
  // Deuxième déclenchement le même jour : rien n'est renvoyé
  calls = []
  const again = await json(await cronGET(req('/api/cron', { token: 'cron-secret-123' })))
  assert.match(again.body.skipped, /déjà envoyé/)
  assert.ok(!calls.some((c) => c.url.includes('fcm.googleapis')))
  delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY
})

test('cron : rien avant l’heure choisie, ni plus d’une heure après', async () => {
  const k = newVapid()
  Object.assign(process.env, { VAPID_PUBLIC_KEY: k.pub, VAPID_PRIVATE_KEY: k.priv, CRON_SECRET: 'cron-secret-123' })
  for (const shift of [+60, -90]) {   // heure choisie dans 1 h, puis il y a 1 h 30
    calls = []; routes = []
    const t = (parisMinutes() + shift + 1440) % 1440
    on('GET', /\/rest\/v1\/app_settings\?select=reservation_notify_hour/, () => reply([{ reservation_notify_hour: Math.floor(t / 60), reservation_notify_minute: t % 60 >= 30 ? 30 : 0 }]))
    const r = await json(await cronGET(req('/api/cron', { token: 'cron-secret-123' })))
    assert.equal(r.status, 200)
    assert.match(r.body.skipped, /Rappel prévu à/)
    assert.ok(!calls.some((c) => c.url.includes('/reservations') || c.method === 'PATCH'), 'rien ne doit être lu ni marqué hors du créneau')
  }
  delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY
})

test('cron : vercel.json lance /api/cron toutes les 15 minutes (Schedules, limite de l’offre gratuite)', async () => {
  const { readFileSync } = await import('node:fs')
  const v = JSON.parse(readFileSync(new URL('../../vercel.json', import.meta.url)))
  assert.ok(!v.crons, 'anciennes tâches à retirer (sinon double exécution)')
  const sch = Object.values(v.schedules)
  assert.equal(sch.length, 1)
  assert.deepEqual(sch[0], { schedule: '*/15 * * * *', timezone: 'Europe/Paris', path: '/api/cron', requestMethod: 'GET' })
  assert.equal(parisMinutes(new Date('2026-01-15T08:30:00Z')), 9 * 60 + 30)    // hiver : UTC+1
  assert.equal(parisMinutes(new Date('2026-07-15T08:30:00Z')), 10 * 60 + 30)   // été : UTC+2
})

test('notifications : messages de vente et règle « à prévenir »', () => {
  const m = saleMessage({ movement_id: 1, quantity: 1, unit_price_cents: 1500, list_price_cents: 1500, total_cents: 1500, buyer: 'customer', payment: 'cash' }, { film_title: 'Mario', visual_ref: 'AF-0004', format_label: 'Grand format', actor_name: 'Tom' })
  assert.equal(sp(m.title), 'Vente : 15,00 € · Espèces')
  assert.equal(m.body, 'Mario (AF-0004) · Grand format\npar Tom')
  const created = '2026-11-01T10:00:00Z'
  const rows = [
    { status: 'active', notified_at: null, created_at: created, visual: { available_from: '2026-11-20' } },
    { status: 'active', notified_at: '2026-11-21T08:00:00Z', created_at: created, visual: { available_from: '2026-11-20' } },
    { status: 'sold', notified_at: null, created_at: created, visual: { available_from: '2026-11-20' } },
    { status: 'active', notified_at: null, created_at: created, visual: { available_from: '2026-12-20' } },
    { status: 'active', notified_at: null, created_at: '2026-11-25T10:00:00Z', visual: { available_from: '2026-11-20' } },
  ]
  assert.equal(reservationsToNotify(rows, '2026-11-30').length, 1)
})


test('admins : un Administrateur (rôle intermédiaire) ne gère pas les comptes', async () => {
  mockAuth()
  const r = await adminsPOST(req('/api/admins', { method: 'POST', token: 'manager', body: { action: 'invite', email: 'a@b.fr' } }))
  assert.equal(r.status, 403)
  assert.ok(!calls.some((c) => c.url.includes('/auth/v1/invite')))
})

test('admins : invitation avec le rôle choisi (Employé par défaut, Administrateur, jamais Principal)', async () => {
  for (const [asked, expected] of [[undefined, 'admin'], ['manager', 'manager'], ['owner', 'admin']]) {
    calls = []; routes = []
    mockAuth()
    on('GET', /\/rest\/v1\/admin_profiles\?/, () => reply([]))
    on('POST', /\/auth\/v1\/invite/, () => reply({ id: '55555555-5555-5555-5555-555555555555', email: 'n@b.fr' }))
    on('POST', /\/rest\/v1\/rpc\/admin_record_invitation$/, () => reply('invited'))
    const r = await adminsPOST(req('/api/admins', { method: 'POST', token: 'owner', body: { action: 'invite', email: 'n@b.fr', role: asked } }))
    assert.equal(r.status, 200, asked)
    assert.equal(calls.find((c) => c.url.endsWith('/rpc/admin_record_invitation')).body.p_role, expected)
  }
})

test('notify : aperçu du rappel réservé aux Administrateurs et au Principal', async () => {
  const k = newVapid()
  Object.assign(process.env, { VAPID_PUBLIC_KEY: k.pub, VAPID_PRIVATE_KEY: k.priv })
  mockAuth()
  assert.equal((await notifyPOST(req('/api/notify', { method: 'POST', token: 'admin', body: { type: 'reservations-test' } }))).status, 403)
  on('GET', /\/rest\/v1\/reservations\?/, () => reply([]))
  on('GET', /\/rest\/v1\/push_subscriptions\?user_id=eq\./, () => reply([]))
  const r = await json(await notifyPOST(req('/api/notify', { method: 'POST', token: 'manager', body: { type: 'reservations-test' } })))
  assert.equal(r.status, 200)
  assert.equal(r.body.due, 0)
  delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY
})


test('statistiques : date de sortie en France (TMDB), sinon date principale', () => {
  const m = { release_date: '2024-02-27', release_dates: { results: [
    { iso_3166_1: 'US', release_dates: [{ type: 3, release_date: '2024-03-01T00:00:00.000Z' }] },
    { iso_3166_1: 'FR', release_dates: [{ type: 1, release_date: '2024-02-15T00:00:00.000Z' }, { type: 3, release_date: '2024-02-28T00:00:00.000Z' }, { type: 4, release_date: '2024-06-01T00:00:00.000Z' }] },
  ] } }
  assert.equal(frenchReleaseDate(m), '2024-02-28')
  assert.equal(frenchReleaseDate({ release_date: '2001-04-25' }), '2001-04-25')
  assert.equal(frenchReleaseDate({}), null)
})

test('films-sync : principal seulement ; complète par lots ; film retiré de TMDB ignoré', async () => {
  mockAuth()
  assert.equal((await filmsSyncPOST(req('/api/films-sync', { method: 'POST', token: 'manager', body: {} }))).status, 403)
  process.env.TMDB_READ_ACCESS_TOKEN = 'tmdb-token'
  let left = 2
  on('GET', /\/rest\/v1\/films\?tmdb_id=not\.is\.null&tmdb_synced_at=is\.null&select=id,tmdb_id,genres/, () => reply([{ id: 'f1', tmdb_id: 11, genres: [] }, { id: 'f2', tmdb_id: 22, genres: ['Drame'] }]))
  on('GET', /api\.themoviedb\.org\/3\/movie\/11/, () => reply({ release_date: '2020-01-01', genres: [{ name: 'Animation' }], release_dates: { results: [{ iso_3166_1: 'FR', release_dates: [{ type: 3, release_date: '2020-02-05T00:00:00Z' }] }] } }))
  on('GET', /api\.themoviedb\.org\/3\/movie\/22/, () => new Response('{}', { status: 404 }))
  on('PATCH', /\/rest\/v1\/films\?id=eq\./, () => { left--; return reply([]) })
  on('GET', /\/rest\/v1\/films\?tmdb_id=not\.is\.null&tmdb_synced_at=is\.null&select=id$/, () => reply([]))
  const r = await json(await filmsSyncPOST(req('/api/films-sync', { method: 'POST', token: 'owner', body: {} })))
  assert.equal(r.status, 200)
  assert.deepEqual([r.body.updated, r.body.remaining], [2, 0])
  const p1 = calls.find((c) => c.method === 'PATCH' && c.url.includes('id=eq.f1')).body
  assert.equal(p1.release_date_fr, '2020-02-05'); assert.deepEqual(p1.genres, ['Animation']); assert.ok(p1.tmdb_synced_at)
  const p2 = calls.find((c) => c.method === 'PATCH' && c.url.includes('id=eq.f2')).body
  assert.deepEqual(Object.keys(p2), ['tmdb_synced_at'])   // 404 : marqué, rien d'autre
  assert.ok(!calls.some((c) => c.url.includes('themoviedb') && !c.headers.authorization?.includes('tmdb-token')))
})

test('bilan du mois : mois précédent (heure de Paris), message sans montant par vendeur', async () => {
  assert.deepEqual(previousMonth('2026-12-01'), { key: '2026-11', label: 'novembre', from: '2026-11-01', to: '2026-12-01' })
  assert.deepEqual(previousMonth('2027-01-01'), { key: '2026-12', label: 'décembre', from: '2026-12-01', to: '2027-01-01' })
  assert.equal(parisMidnight('2026-11-01'), '2026-10-31T23:00:00.000Z')
  assert.equal(parisMidnight('2026-07-01'), '2026-06-30T22:00:00.000Z')
  on('GET', /\/rest\/v1\/sales\?created_at=gte\.2026-10-31T23%3A00%3A00\.000Z&created_at=lt\.2026-11-30T23%3A00%3A00\.000Z/, () => reply([
    { movement_id: 1, quantity: 2, total_cents: 3000 }, { movement_id: 2, quantity: 1, total_cents: 1500 }, { movement_id: 3, quantity: 1, total_cents: 800 }]))
  on('GET', /\/rest\/v1\/stock_movements\?id=in\.\(1,2,3\)/, () => reply([{ id: 1, film_title: 'Dune' }, { id: 2, film_title: 'Dune' }, { id: 3, film_title: 'Cars' }]))
  const r = await monthlyReportMessage('2026-12-01')
  assert.equal(r.month, '2026-11')
  assert.equal(r.message.title, 'Bilan de novembre')
  assert.match(sp(r.message.body), /^4 affiches vendues · 53,00 €\nN° 1 : Dune \(3\)/)
  assert.equal(r.message.url, '/espace-interne/statistiques?periode=lastmonth')
})
