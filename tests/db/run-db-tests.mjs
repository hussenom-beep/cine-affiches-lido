/**
 * Tests de la base de données sur un VRAI PostgreSQL (paquet embedded-postgres) :
 * schéma, rôles, sécurité RLS, vitrine publique, opérations atomiques, simultanéité.
 *
 *   npm i --no-save embedded-postgres pg && npm run test:db
 */
import EmbeddedPostgres from 'embedded-postgres'
import pg from 'pg'
import { readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const DATA_DIR = `/var/tmp/le-lido-db-test-${process.pid}`
const PORT = 56000 + (process.pid % 1000)

const ME = '11111111-1111-1111-1111-111111111111' // vous (premier principal)
const LIDO = '22222222-2222-2222-2222-222222222222' // compte du cinéma (invité)
const EMPLOYEE = '33333333-3333-3333-3333-333333333333' // administrateur ordinaire
const STRANGER = '44444444-4444-4444-4444-444444444444' // compte sans droits

let passed = 0
let failed = 0
const failures = []
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failed++
    failures.push(`${name} → ${err.message}`)
    console.log(`  ✗ ${name}\n      ${err.message}`)
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}
async function as(c, who) {
  await c.query('reset role')
  if (who === 'owner-db') return
  if (who === 'anon') {
    await c.query(`select set_config('request.jwt.claims', '', false)`)
    await c.query('set role anon')
    return
  }
  if (who === 'service') {
    await c.query(`select set_config('request.jwt.claims', '', false)`)
    await c.query('set role service_role')
    return
  }
  // « uuid:aal1 » = session sans double authentification validée ; par défaut : validée (aal2)
  const [sub, aal = 'aal2'] = who.split(':')
  await c.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub, role: 'authenticated', aal })])
  await c.query('set role authenticated')
}
async function expectError(p, codeOrText) {
  try {
    await p
  } catch (err) {
    if (err.code === codeOrText || err.message?.includes(codeOrText)) return
    throw new Error(`Erreur inattendue : ${err.code} ${err.message}`, { cause: err })
  }
  throw new Error(`Une erreur « ${codeOrText} » était attendue`)
}

const server = new EmbeddedPostgres({ databaseDir: DATA_DIR, user: 'postgres', password: 'test', port: PORT, persistent: false, onLog: () => {}, onError: () => {} })
rmSync(DATA_DIR, { recursive: true, force: true })
await server.initialise()
await server.start()
const cfg = { host: 'localhost', port: PORT, user: 'postgres', password: 'test', database: 'postgres' }
const c = new pg.Client(cfg)
await c.connect()

try {
  console.log('\nInstallation')
  await c.query(readFileSync(join(here, 'supabase-stubs.sql'), 'utf8'))
  await c.query('grant usage on schema public to service_role')
  const schema = readFileSync(join(root, 'supabase/01_schema.sql'), 'utf8')
  const storage = readFileSync(join(root, 'supabase/02_storage.sql'), 'utf8')
  await c.query(schema)
  await c.query(storage)
  await c.query(schema) // rejouable
  await c.query(storage)
  console.log('  ✓ scripts appliqués deux fois sans erreur')

  for (const [id, email] of [[ME, 'moi@exemple.fr'], [LIDO, 'contact@lido.example'], [EMPLOYEE, 'employe@lido.example'], [STRANGER, 'inconnu@exemple.fr']]) {
    await c.query('insert into auth.users (id, email) values ($1, $2)', [id, email])
  }
  const fmt = (await c.query('select id, code from public.formats order by sort_order')).rows
  const SMALL = fmt.find((r) => r.code === 'small').id
  const LARGE = fmt.find((r) => r.code === 'large').id

  // ─────────────────────────────────────────────────────────────────
  console.log('\nTest 1 — Initialisation du premier administrateur')
  await as(c, 'anon')
  await test('avant initialisation : is_initialized() = false (visible du public)', async () => {
    assert((await c.query('select public.is_initialized() i')).rows[0].i === false, 'devrait être false')
  })
  await test('un visiteur ne peut pas s\'initialiser lui-même', () =>
    expectError(c.query('select public.bootstrap_first_owner($1, $2)', [STRANGER, 'x@x.fr']), '42501'))
  await as(c, STRANGER)
  await test('un compte connecté ne peut pas s\'initialiser non plus', () =>
    expectError(c.query('select public.bootstrap_first_owner($1, $2)', [STRANGER, 'x@x.fr']), '42501'))
  await as(c, 'service')
  await test('clé serveur : création du principal avec votre adresse', async () => {
    await c.query('select public.bootstrap_first_owner($1, $2, $3)', [ME, 'Moi@Exemple.fr', 'Matthias'])
  })
  await test('une seconde initialisation est refusée', () =>
    expectError(c.query('select public.bootstrap_first_owner($1, $2)', [STRANGER, 'x@x.fr']), 'déjà initialisée'))
  await as(c, ME)
  await test('vous êtes principal actif', async () => {
    const r = (await c.query('select * from public.my_admin_profile()')).rows[0]
    assert(r.role === 'owner' && r.status === 'active' && r.email === 'moi@exemple.fr', JSON.stringify(r))
    assert((await c.query('select public.is_owner() o')).rows[0].o === true, 'is_owner')
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nVisiteur anonyme (Test 12)')
  await as(c, 'anon')
  for (const t of ['stocks', 'stock_movements', 'locations', 'films', 'poster_visuals', 'app_settings', 'admin_profiles', 'prices', 'formats']) {
    await test(`ne peut pas lire public.${t}`, () => expectError(c.query(`select * from public.${t}`), '42501'))
  }
  await test('ne peut pas modifier le stock (adjust_stock)', () =>
    expectError(c.query(`select public.adjust_stock(gen_random_uuid(), 1, gen_random_uuid(), 1, 'sale')`), '42501'))
  await test('ne peut pas appeler la fonction interne', () =>
    expectError(c.query(`select public._apply_stock_delta(gen_random_uuid(), 1, gen_random_uuid(), 1, 'sale', null)`), '42501'))
  await test('ne peut pas lire son profil ni inviter', () =>
    expectError(c.query(`select public.admin_record_invitation(gen_random_uuid(), 'a@b.fr')`), '42501'))
  await test('ne peut pas déposer de fichier', () =>
    expectError(c.query(`insert into storage.objects (bucket_id, name) values ('posters', 'x.jpg')`), 'row-level security'))

  // ─────────────────────────────────────────────────────────────────
  console.log('\nTest 2 — Invitation du cinéma et d\'un employé')
  await as(c, ME)
  await test('invitation du Lido (statut « invité »)', async () => {
    const r = await c.query(`select public.admin_record_invitation($1, $2) s`, [LIDO, 'Contact@Lido.example'])
    assert(r.rows[0].s === 'invited', r.rows[0].s)
  })
  await test('renvoi d\'invitation : même ligne, date mise à jour', async () => {
    const r = await c.query(`select public.admin_record_invitation($1, $2) s`, [LIDO, 'contact@lido.example'])
    assert(r.rows[0].s === 'invited', 'statut')
    assert((await c.query('select count(*)::int n from public.admin_profiles')).rows[0].n === 2, 'doublon')
  })
  await c.query(`select public.admin_record_invitation($1, $2)`, [EMPLOYEE, 'employe@lido.example'])
  await as(c, LIDO)
  await test('invité non activé : aucun droit', async () => {
    assert((await c.query('select public.is_admin() a')).rows[0].a === false, 'is_admin devrait être false')
    assert((await c.query('select * from public.films')).rowCount === 0, 'voit des films')
  })
  await test('le rôle principal est refusé tant que le compte n\'est pas activé', async () => {
    await as(c, ME)
    await expectError(c.query(`select public.transfer_ownership($1)`, [LIDO]), 'accepter son invitation')
    await expectError(c.query(`select public.admin_set_role($1, 'owner')`, [LIDO]), 'activé')
  })
  await as(c, `${LIDO}:aal1`)
  await test('activation par l\'invité AVANT la double authentification (nom enregistré, aucune erreur)', async () => {
    await expectError(c.query(`select public.update_my_display_name('X')`), '42501')
    const r = await c.query(`select public.activate_my_account('  Cinéma Le Lido  ') s`)
    assert(r.rows[0].s === 'active', r.rows[0].s)
    assert((await c.query('select display_name from public.my_admin_profile()')).rows[0].display_name === 'Cinéma Le Lido', 'nom non enregistré')
    assert((await c.query('select public.is_admin() a')).rows[0].a === false, 'données accessibles sans double authentification')
  })
  await as(c, LIDO)
  await test('activation par l\'invité', async () => {
    const r = await c.query('select public.activate_my_account() s')
    assert(r.rows[0].s === 'active', r.rows[0].s)
    assert((await c.query('select public.is_admin() a')).rows[0].a === true, 'is_admin')
    assert((await c.query('select public.is_owner() o')).rows[0].o === false, 'ne doit pas être principal')
  })
  await as(c, EMPLOYEE)
  await c.query('select public.activate_my_account()')
  await as(c, STRANGER)
  await test('compte non invité : activation impossible', () => expectError(c.query('select public.activate_my_account()'), '42501'))
  await test('compte non invité : aucune donnée visible', async () => {
    assert((await c.query('select * from public.stocks')).rowCount === 0, 'stocks visibles')
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nAdministrateur ordinaire (Test 12)')
  await as(c, EMPLOYEE)
  await test('ne peut pas s\'attribuer le rôle principal (RPC)', () => expectError(c.query(`select public.admin_set_role($1, 'owner')`, [EMPLOYEE]), '42501'))
  await test('ne peut pas modifier admin_profiles directement', () =>
    expectError(c.query(`update public.admin_profiles set role = 'owner' where user_id = $1`, [EMPLOYEE]), '42501'))
  await test('ne peut pas s\'insérer un second profil', () =>
    expectError(c.query(`insert into public.admin_profiles (user_id, email, role, status) values ($1, 'x@x.fr', 'owner', 'active')`, [STRANGER]), '42501'))
  await test('ne peut pas transférer la propriété', () => expectError(c.query(`select public.transfer_ownership($1)`, [EMPLOYEE]), '42501'))
  await test('ne peut pas inviter', () => expectError(c.query(`select public.admin_record_invitation($1, 'x@x.fr')`, [STRANGER]), '42501'))
  await test('ne peut pas retirer ni désactiver le principal', async () => {
    await expectError(c.query(`select public.admin_remove($1)`, [ME]), '42501')
    await expectError(c.query(`select public.admin_set_status($1, false)`, [ME]), '42501')
  })
  await test('ne voit que son propre profil', async () => {
    const r = await c.query('select user_id from public.admin_profiles')
    assert(r.rowCount === 1 && r.rows[0].user_id === EMPLOYEE, JSON.stringify(r.rows))
  })
  await test('ne peut pas modifier les réglages généraux', async () => {
    const r = await c.query(`update public.app_settings set catalog_name = 'Piraté'`)
    assert(r.rowCount === 0, 'réglages modifiés')
  })
  await test('peut modifier son nom affiché', async () => {
    await c.query(`select public.update_my_display_name('Julie (caisse)')`)
    assert((await c.query('select display_name from public.my_admin_profile()')).rows[0].display_name === 'Julie (caisse)', 'nom')
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nTests 4 à 6 — Affiches, visuels, stocks')
  await as(c, EMPLOYEE)
  const locA = (await c.query(`insert into public.locations (name) values ('Réserve A') returning id`)).rows[0].id
  const locB = (await c.query(`insert into public.locations (name) values ('Carton 2') returning id`)).rows[0].id
  const film = { tmdb_id: 157336, title: 'Interstellar', original_title: 'Interstellar', release_date: '2014-11-05', release_year: 2014, genres: ['Science-Fiction'], director: 'Christopher Nolan' }
  const create = async (p) => (await c.query('select public.create_poster($1::jsonb) r', [JSON.stringify(p)])).rows[0].r
  let vA, vB, filmId
  await test('création visuel A (petit 4 en Réserve A, grand 2 en Carton 2)', async () => {
    const r = await create({ film, visual: { source: 'tmdb', tmdb_file_path: '/a.jpg', label: 'Affiche FR' },
      stock: [{ format_id: SMALL, location_id: locA, quantity: 4 }, { format_id: LARGE, location_id: locB, quantity: 2 }] })
    assert(r.status === 'created', JSON.stringify(r))
    vA = r.visual_id
    filmId = r.film_id
  })
  await test('visuel déjà enregistré → « duplicate », pas de doublon ni de stock ajouté', async () => {
    const r = await create({ film, visual: { source: 'tmdb', tmdb_file_path: '/a.jpg' }, stock: [{ format_id: SMALL, location_id: locA, quantity: 9 }] })
    assert(r.status === 'duplicate' && r.visual_id === vA, JSON.stringify(r))
    assert((await c.query('select sum(quantity)::int s from public.stocks where visual_id = $1', [vA])).rows[0].s === 6, 'stock modifié')
  })
  await test('visuel B du même film : fiche film réutilisée, stocks indépendants', async () => {
    const r = await create({ film: { id: filmId, title: 'x' }, visual: { source: 'tmdb', tmdb_file_path: '/b.jpg', label: 'Teaser' },
      stock: [{ format_id: LARGE, location_id: locA, quantity: 3 }], prices: [{ format_id: LARGE, price_cents: 1500 }] })
    vB = r.visual_id
    assert(r.film_id === filmId, 'nouveau film créé')
    assert((await c.query('select count(*)::int n from public.films')).rows[0].n === 1, 'films')
    const q = await c.query('select visual_id, format_id, sum(quantity)::int q from public.stocks group by 1, 2')
    const m = Object.fromEntries(q.rows.map((x) => [`${x.visual_id === vA ? 'A' : 'B'}:${x.format_id === SMALL ? 'P' : 'G'}`, x.q]))
    assert(m['A:P'] === 4 && m['A:G'] === 2 && m['B:G'] === 3 && m['B:P'] === undefined, JSON.stringify(m))
  })
  await test('Test 5 : film absent de TMDB + photo personnelle', async () => {
    const r = await create({ film: { title: 'Ève et le cinéma', release_year: 1987 }, visual: { source: 'photo', image_path: 'visuals/x/full.jpg', thumb_path: 'visuals/x/thumb.jpg' },
      stock: [{ format_id: SMALL, location_id: locB, quantity: 1 }] })
    assert(r.status === 'created', JSON.stringify(r))
  })
  await test('quantité sans emplacement refusée', () =>
    expectError(create({ film: { id: filmId, title: 'x' }, visual: { source: 'photo', image_path: 'p.jpg' }, stock: [{ format_id: SMALL, quantity: 1 }] }), 'emplacement'))
  await test('historique : auteur enregistré (nom + e-mail)', async () => {
    const r = (await c.query('select actor_id, actor_name, actor_email, reason from public.stock_movements where visual_id = $1 order by id limit 1', [vA])).rows[0]
    assert(r.actor_id === EMPLOYEE && r.actor_name === 'Julie (caisse)' && r.actor_email === 'employe@lido.example' && r.reason === 'stock_in', JSON.stringify(r))
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nVitrine publique')
  const catalog = async () => {
    await as(c, 'anon')
    const r = (await c.query('select * from public.get_public_catalog()')).rows
    await as(c, EMPLOYEE)
    return r
  }
  await test('aucune quantité, aucun emplacement, aucun compte exposé', async () => {
    const json = JSON.stringify(await catalog())
    assert(!/quantity|location|Réserve|Carton|actor|@/i.test(json), 'information privée exposée')
  })
  await test('formats par visuel, sans aucun prix (prix réservés au catalogue papier)', async () => {
    await as(c, EMPLOYEE)
    await c.query('update public.formats set default_price_cents = 800 where id = $1', [SMALL])
    await c.query('update public.app_settings set show_prices = true')
    const rows = await catalog()
    const a = rows.find((r) => r.visual_id === vA)
    const b = rows.find((r) => r.visual_id === vB)
    assert(a.formats.map((f) => f.code).join() === 'small,large', JSON.stringify(a.formats))
    assert(b.formats.length === 1, JSON.stringify(b.formats))
    assert(!/price/i.test(JSON.stringify(rows)), 'un prix est envoyé à la vitrine : ' + JSON.stringify(a.formats))
    // Les prix restent bien enregistrés pour l'espace interne
    const p = (await c.query('select price_cents from public.prices where visual_id = $1', [vB])).rows[0]
    assert(p && p.price_cents === 1500, 'prix personnalisé perdu')
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nTests 7 à 10 — Vente, rupture, retour, déplacement')
  await as(c, EMPLOYEE)
  await test('Test 7 : vente −1 au bon format et emplacement + historique', async () => {
    const q = (await c.query(`select public.sell_stock($1, $2, $3, 1, 0, 'customer', 'cash', 'test', 'Client') q`, [vA, SMALL, locA])).rows[0].q
    assert(q === 3, `reste ${q}`)
    const m = (await c.query('select * from public.stock_movements order by id desc limit 1')).rows[0]
    assert(m.quantity_before === 4 && m.delta === -1 && m.quantity_after === 3 && m.reason === 'sale' && m.location_name === 'Réserve A' && m.format_label === 'Petit format', JSON.stringify(m))
  })
  await test('jamais de stock négatif (refus, aucune trace)', async () => {
    const n1 = (await c.query('select count(*)::int n from public.stock_movements')).rows[0].n
    await expectError(c.query(`select public.sell_stock($1, $2, $3, 50, 0, 'customer', 'cash', 'test', null)`, [vA, SMALL, locA]), '23514')
    assert((await c.query('select count(*)::int n from public.stock_movements')).rows[0].n === n1, 'trace créée')
  })
  await test('Test 8 : dernier exemplaire → disparaît de la vitrine, reste en admin', async () => {
    await c.query(`select public.sell_stock($1, $2, $3, 3, 0, 'customer', 'cash', 'test', null)`, [vB, LARGE, locA])
    assert(!(await catalog()).some((r) => r.visual_id === vB), 'encore visible')
    assert((await c.query('select status from public.poster_visuals where id = $1', [vB])).rows[0].status === 'published', 'statut changé')
  })
  await test('Test 9 : retour en stock → réapparaît', async () => {
    await c.query(`select public.adjust_stock($1, $2, $3, 2, 'return')`, [vB, LARGE, locA])
    assert((await catalog()).some((r) => r.visual_id === vB), 'non réapparu')
  })
  await test('masquée : invisible même en stock ; archivée : historique conservé', async () => {
    await c.query(`update public.poster_visuals set status = 'hidden' where id = $1`, [vB])
    assert(!(await catalog()).some((r) => r.visual_id === vB), 'masquée visible')
    await c.query(`update public.poster_visuals set status = 'archived' where id = $1`, [vB])
    assert((await c.query('select count(*)::int n from public.stock_movements where visual_id = $1', [vB])).rows[0].n > 0, 'historique perdu')
    await c.query(`update public.poster_visuals set status = 'published' where id = $1`, [vB])
  })
  await test('réservation interne déduit le stock', async () => {
    const q = (await c.query(`select public.adjust_stock($1, $2, $3, -1, 'internal_reservation', 'M. Martin') q`, [vB, LARGE, locA])).rows[0].q
    assert(q === 1, `reste ${q}`)
  })
  await test('le motif « transfert » est réservé à la fonction de déplacement', () =>
    expectError(c.query(`select public.adjust_stock($1, $2, $3, 1, 'transfer')`, [vA, SMALL, locA]), 'déplacement'))
  await test('Test 10 : déplacer 3 affiches de Réserve A vers Carton 2, total inchangé', async () => {
    const before = (await c.query('select sum(quantity)::int s from public.stocks where visual_id = $1 and format_id = $2', [vA, SMALL])).rows[0].s
    await c.query('select public.transfer_stock($1, $2, $3, $4, 3)', [vA, SMALL, locA, locB])
    const r = await c.query('select location_id, quantity from public.stocks where visual_id = $1 and format_id = $2', [vA, SMALL])
    const m = Object.fromEntries(r.rows.map((x) => [x.location_id === locA ? 'A' : 'B', x.quantity]))
    const after = r.rows.reduce((s, x) => s + x.quantity, 0)
    assert(m.A === 0 && m.B === 3 && before === after, JSON.stringify({ m, before, after }))
    const mv = (await c.query(`select reason, delta, note from public.stock_movements where reason = 'transfer' order by id`)).rows
    assert(mv.length === 2 && mv[0].delta === -3 && mv[1].delta === 3 && mv[0].note === 'vers Carton 2', JSON.stringify(mv))
  })
  await test('déplacer plus que le stock : refusé, rien ne bouge', () =>
    expectError(c.query('select public.transfer_stock($1, $2, $3, $4, 5)', [vA, SMALL, locA, locB]), '23514'))
  await test('correction d\'inventaire (quantité exacte)', async () => {
    const q = (await c.query('select public.set_stock_quantity($1, $2, $3, 7) q', [vA, LARGE, locB])).rows[0].q
    const m = (await c.query('select delta, reason from public.stock_movements order by id desc limit 1')).rows[0]
    assert(q === 7 && m.delta === 5 && m.reason === 'inventory_correction', JSON.stringify(m))
  })
  await test('stock et historique non modifiables directement', async () => {
    await expectError(c.query('update public.stocks set quantity = 999'), '42501')
    await expectError(c.query('delete from public.stock_movements'), '42501')
    await expectError(c.query('delete from public.poster_visuals where id = $1', [vA]), '42501')
  })
  await test('emplacement utilisé : suppression bloquée', () => expectError(c.query('delete from public.locations where id = $1', [locA]), 'RESTRICT'))

  // ─────────────────────────────────────────────────────────────────
  console.log('\nTest 2 (suite) — Transfert de l\'administration au Lido')
  await as(c, ME)
  await test('le principal voit tous les administrateurs', async () => {
    assert((await c.query('select * from public.admin_profiles')).rowCount === 3, 'liste')
  })
  await test('impossible de se désactiver en étant le dernier principal', () =>
    expectError(c.query('select public.admin_set_status($1, false)', [ME]), 'au moins un administrateur principal'))
  await test('impossible de se retirer en étant le dernier principal', () =>
    expectError(c.query('select public.admin_remove($1)', [ME]), 'au moins un administrateur principal'))
  await test('transfert atomique : Lido Principal, vous Administrateur', async () => {
    await c.query('select public.transfer_ownership($1)', [LIDO])
    await as(c, 'owner-db')
    const r = Object.fromEntries((await c.query('select user_id, role from public.admin_profiles')).rows.map((x) => [x.user_id, x.role]))
    assert(r[LIDO] === 'owner' && r[ME] === 'manager', JSON.stringify(r))
    await as(c, ME)
  })
  await test('après transfert, vous ne pouvez plus gérer les comptes', () =>
    expectError(c.query('select public.admin_set_role($1, \'owner\')', [ME]), '42501'))
  await test('Administrateur : rôle « manager » (caisse, réglages) sans être principal', async () => {
    const r = (await c.query('select public.is_manager() m, public.is_owner() o, public.is_admin() a')).rows[0]
    assert(r.m === true && r.o === false && r.a === true, JSON.stringify(r))
  })
  await test('Administrateur : modifie les réglages de la vitrine', async () => {
    const n = (await c.query(`update public.app_settings set tagline = 'Par l’administrateur' where true`)).rowCount
    assert(n === 1, 'réglages non modifiables')
  })
  await test('Administrateur : ne peut pas changer la double authentification obligatoire', () =>
    expectError(c.query('update public.app_settings set require_mfa = false where true'), 'Seul le principal'))
  await test('Administrateur : ne peut ni inviter, ni changer un rôle, ni transférer', async () => {
    await expectError(c.query(`select public.admin_record_invitation($1, 'x@y.fr', 'admin')`, [STRANGER]), '42501')
    await expectError(c.query(`select public.admin_set_role($1, 'manager')`, [EMPLOYEE]), '42501')
    await expectError(c.query('select public.transfer_ownership($1)', [EMPLOYEE]), '42501')
  })
  await test('Administrateur : ne voit pas la liste des comptes (seulement le sien)', async () =>
    assert((await c.query('select count(*)::int n from public.admin_profiles')).rows[0].n === 1, 'liste visible'))
  await as(c, `${ME}:aal1`)
  await test('Administrateur sans double authentification : aucun droit', async () =>
    assert((await c.query('select public.is_manager() m')).rows[0].m === false, 'aal1'))
  await as(c, EMPLOYEE)
  await test('Employé : ni caisse ni réglages', async () => {
    assert((await c.query('select public.is_manager() m')).rows[0].m === false, 'employé = manager ?')
    const n = (await c.query(`update public.app_settings set tagline = 'Employé' where true`)).rowCount
    assert(n === 0, 'réglages modifiés par un employé')
  })
  await as(c, LIDO)
  await test('Principal : choisit le rôle (Employé ↔ Administrateur), jamais Principal à l’invitation', async () => {
    await c.query(`select public.admin_set_role($1, 'manager')`, [EMPLOYEE])
    await c.query(`select public.admin_set_role($1, 'admin')`, [EMPLOYEE])
    await c.query(`select public.admin_record_invitation($1, 'nouveau@lido.fr', 'owner')`, [STRANGER])
    await as(c, 'owner-db')
    const r = (await c.query('select role::text r from public.admin_profiles where user_id = $1', [STRANGER])).rows[0].r
    await c.query('delete from public.admin_profiles where user_id = $1', [STRANGER])
    await as(c, LIDO)
    assert(r === 'admin', r)
    await c.query(`select public.admin_record_invitation($1, 'nouveau@lido.fr', 'manager')`, [STRANGER])
    await as(c, 'owner-db')
    const r2 = (await c.query('select role::text r from public.admin_profiles where user_id = $1', [STRANGER])).rows[0].r
    await c.query('delete from public.admin_profiles where user_id = $1', [STRANGER])
    await as(c, LIDO)
    assert(r2 === 'manager', r2)
  })
  await as(c, ME)
  await as(c, LIDO)
  await test('le Lido désactive votre compte : données intactes', async () => {
    const before = (await c.query('select (select count(*) from public.films) f, (select count(*) from public.poster_visuals) v, (select count(*) from public.stock_movements) m, (select sum(quantity) from public.stocks) q')).rows[0]
    await c.query('select public.admin_set_status($1, false)', [ME])
    const after = (await c.query('select (select count(*) from public.films) f, (select count(*) from public.poster_visuals) v, (select count(*) from public.stock_movements) m, (select sum(quantity) from public.stocks) q')).rows[0]
    assert(JSON.stringify(before) === JSON.stringify(after), JSON.stringify({ before, after }))
  })
  await as(c, ME)
  await test('compte désactivé : accès révoqué immédiatement', async () => {
    assert((await c.query('select public.is_admin() a')).rows[0].a === false, 'toujours admin')
    assert((await c.query('select * from public.stocks')).rowCount === 0, 'voit le stock')
    await expectError(c.query(`select public.adjust_stock($1, $2, $3, 1, 'stock_in')`, [vA, SMALL, locA]), '42501')
    const p = (await c.query('select status from public.my_admin_profile()')).rows[0]
    assert(p.status === 'disabled', 'statut')
  })
  await as(c, LIDO)
  await test('l\'historique garde votre nom après désactivation', async () => {
    assert((await c.query(`select count(*)::int n from public.stock_movements where actor_email = 'employe@lido.example'`)).rows[0].n > 0, 'auteur perdu')
  })
  await test('réactivation possible', async () => {
    const s = (await c.query('select public.admin_set_status($1, true) s', [ME])).rows[0].s
    assert(s === 'active', s)
  })
  await test('deux principaux puis retrait : toujours au moins un principal', async () => {
    await c.query(`select public.admin_set_role($1, 'owner')`, [ME])
    await c.query(`select public.admin_set_role($1, 'admin')`, [LIDO])
    await as(c, ME)
    await expectError(c.query(`select public.admin_set_role($1, 'admin')`, [ME]), 'au moins un administrateur principal')
    await c.query('select public.transfer_ownership($1)', [LIDO])
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nTest 13 — Simultanéité (2 connexions, 50 ventes pour 30 exemplaires + déplacements croisés)')
  await as(c, LIDO)
  await c.query(`select public.set_stock_quantity($1, $2, $3, 30)`, [vA, LARGE, locA])
  await c.query(`select public.set_stock_quantity($1, $2, $3, 20)`, [vA, LARGE, locB])
  const startId = (await c.query('select max(id)::int m from public.stock_movements')).rows[0].m
  const c1 = new pg.Client(cfg)
  const c2 = new pg.Client(cfg)
  await c1.connect()
  await c2.connect()
  await as(c1, LIDO)
  await as(c2, EMPLOYEE)
  let ok = 0
  let refused = 0
  const sell = async (cl) => {
    for (let i = 0; i < 25; i++) {
      try {
        await cl.query(`select public.sell_stock($1, $2, $3, 1, 0, 'customer', 'cash', 'test', null)`, [vA, LARGE, locA])
        ok++
      } catch (e) {
        if (e.code === '23514') refused++
        else throw e
      }
    }
  }
  const shuffle = async (cl, from, to) => {
    for (let i = 0; i < 10; i++) await cl.query('select public.transfer_stock($1, $2, $3, $4, 1)', [vA, SMALL, from, to]).catch((e) => { if (e.code !== '23514') throw e })
  }
  await c.query(`select public.set_stock_quantity($1, $2, $3, 10)`, [vA, SMALL, locA])
  await c.query(`select public.set_stock_quantity($1, $2, $3, 10)`, [vA, SMALL, locB])
  await Promise.all([sell(c1), sell(c2), shuffle(c1, locA, locB), shuffle(c2, locB, locA)])
  await c1.end()
  await c2.end()
  await test('exactement 30 ventes acceptées et 20 refusées', async () => assert(ok === 30 && refused === 20, `acceptées ${ok}, refusées ${refused}`))
  await test('stock final grand format Réserve A = 0', async () => {
    assert((await c.query('select quantity from public.stocks where visual_id = $1 and format_id = $2 and location_id = $3', [vA, LARGE, locA])).rows[0].quantity === 0, 'stock')
  })
  await test('déplacements croisés : total petit format conservé (20)', async () => {
    assert((await c.query('select sum(quantity)::int s from public.stocks where visual_id = $1 and format_id = $2', [vA, SMALL])).rows[0].s === 20, 'total')
  })
  await test('historique des ventes chaîné sans trou', async () => {
    const r = (await c.query(`select quantity_before b, quantity_after a from public.stock_movements where id > $1 and format_id = $2 and location_id = $3 and reason = 'sale' order by id`, [startId, LARGE, locA])).rows
    let exp = 30
    for (const m of r) {
      assert(m.b === exp && m.a === exp - 1, JSON.stringify(m))
      exp--
    }
    assert(r.length === 30, `${r.length} lignes`)
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nDouble authentification (appliquée par la base)')
  await as(c, 'owner-db')
  const ownerNow = (await c.query(`select user_id from public.admin_profiles where role = 'owner' and status = 'active' limit 1`)).rows[0].user_id
  await as(c, `${LIDO}:aal1`)
  await test('session sans code : aucune donnée de stock lisible', async () => {
    assert((await c.query('select count(*)::int n from public.stocks')).rows[0].n === 0, 'stocks visibles sans double authentification')
  })
  await test('session sans code : aucune modification possible', () => expectError(c.query(`select public.set_stock_quantity($1, $2, $3, 1)`, [vA, SMALL, locA]), '42501'))
  await test('session sans code : le profil indique que le code est exigé', async () => {
    const p = (await c.query('select * from public.my_admin_profile()')).rows[0]
    assert(p.status === 'active' && p.mfa_required === true, JSON.stringify(p))
  })
  await as(c, `${ownerNow}:aal1`)
  await test('le principal sans code ne peut pas désactiver l’obligation', async () => {
    const r = await c.query('update public.app_settings set require_mfa = false where id')
    assert(r.rowCount === 0, 'modifié sans double authentification')
  })
  await as(c, ownerNow)
  await test('réglage « facultative » (principal avec code) : une session sans code accède alors aux données', async () => {
    await c.query('update public.app_settings set require_mfa = false where id')
    await as(c, `${LIDO}:aal1`)
    const n = (await c.query('select count(*)::int n from public.stocks')).rows[0].n
    await as(c, ownerNow)
    await c.query('update public.app_settings set require_mfa = true where id')
    assert(n > 0, 'accès refusé alors que la double authentification est facultative')
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nAffiches à venir et réservations clients')
  await as(c, LIDO)
  await c.query(`update public.poster_visuals set available_from = public.paris_today() + 5 where id = $1`, [vB])
  await c.query(`select public.set_stock_quantity($1, $2, $3, 4)`, [vB, SMALL, locA])
  // Affiche de test : uniquement 4 petits formats à la Réserve A
  for (const st of (await c.query('select format_id, location_id, quantity from public.stocks where visual_id = $1', [vB])).rows) {
    if (!(st.format_id === SMALL && st.location_id === locA) && st.quantity > 0) await c.query(`select public.set_stock_quantity($1, $2, $3, 0, 'Préparation du test')`, [vB, st.format_id, st.location_id])
  }
  await test('à venir : vente refusée avant la date', () => expectError(c.query(`select public.sell_stock($1, $2, $3, 1, 0, 'customer', 'cash', 'test', null)`, [vB, SMALL, locA]), 'à partir du'))
  const pubRow = async () => { await as(c, 'anon'); const r = (await c.query('select * from public.get_public_catalog() where visual_id = $1', [vB])).rows[0]; await as(c, LIDO); return r }
  await test('vitrine : affiche à venir signalée (upcoming), exemplaires libres', async () => {
    const r = await pubRow()
    assert(r && r.upcoming === true && r.formats.some((f) => f.free === true), JSON.stringify(r?.formats))
    assert(!JSON.stringify(r).includes('"quantity"'), 'aucune quantité publique')
  })
  let res1, res2
  await test('réservation : création (téléphone nettoyé)', async () => {
    res1 = (await c.query(`select public.create_reservation($1, $2, $3, 3, 'Jean Dupont', '06 12 34 56 78', 'Appeler après 18h') r`, [vB, SMALL, locA])).rows[0].r
    const row = (await c.query('select * from public.reservations where id = $1', [res1.id])).rows[0]
    assert(row.customer_phone === '0612345678' && row.status === 'active' && res1.number > 0, JSON.stringify(row))
  })
  await test('réservation : impossible de réserver plus que les exemplaires libres', () =>
    expectError(c.query(`select public.create_reservation($1, $2, $3, 2, 'Marie', '0611111111')`, [vB, SMALL, locA]), 'Plus que 1'))
  await test('réservation : numéro de téléphone invalide refusé', () =>
    expectError(c.query(`select public.create_reservation($1, $2, $3, 1, 'Marie', 'abc')`, [vB, SMALL, locA]), 'téléphone'))
  await test('réservation : nom obligatoire', () =>
    expectError(c.query(`select public.create_reservation($1, $2, $3, 1, '  ', '0611111111')`, [vB, SMALL, locA]), 'nom'))
  await test('réservations : aucune écriture directe dans la table', () =>
    expectError(c.query(`update public.reservations set customer_name = 'X'`), '42501'))
  await as(c, STRANGER)
  await test('compte sans droits : aucune réservation lisible', async () => {
    assert((await c.query('select count(*)::int n from public.reservations')).rows[0].n === 0, 'visible')
  })
  await test('compte sans droits : création refusée', () =>
    expectError(c.query(`select public.create_reservation($1, $2, $3, 1, 'X', '0611111111')`, [vB, SMALL, locA]), '42501'))
  await as(c, 'anon')
  await test('visiteur : table des réservations inaccessible', () => expectError(c.query('select * from public.reservations'), '42501'))
  await as(c, `${LIDO}:aal1`)
  await test('administrateur sans code validé : réservations invisibles', async () => {
    assert((await c.query('select count(*)::int n from public.reservations')).rows[0].n === 0, 'visible sans double authentification')
  })
  await as(c, LIDO)
  await test('réservation du dernier exemplaire libre', async () => {
    res2 = (await c.query(`select public.create_reservation($1, $2, $3, 1, 'Marie Martin', '+33611111111') r`, [vB, SMALL, locA])).rows[0].r
  })
  await test('vitrine : affiche à venir toute réservée toujours affichée, sans exemplaire libre', async () => {
    const r = await pubRow()
    assert(r && r.upcoming === true && r.formats.every((f) => f.free === false), JSON.stringify(r?.formats))
  })
  await test('exemplaires réservés : correction d’inventaire en dessous refusée', () =>
    expectError(c.query(`select public.set_stock_quantity($1, $2, $3, 2)`, [vB, SMALL, locA]), 'réservé'))
  await test('exemplaires réservés : déplacement refusé', () =>
    expectError(c.query(`select public.transfer_stock($1, $2, $3, $4, 1)`, [vB, SMALL, locA, locB]), 'réservé'))
  await test('retrait par le client refusé avant la date de disponibilité', () =>
    expectError(c.query(`select public.complete_reservation($1, 800, 'cash')`, [res1.id]), 'à partir du'))
  await c.query(`update public.poster_visuals set available_from = public.paris_today() - 1 where id = $1`, [vB])
  await test('retrait : la réservation devient une vente ; l’historique ne contient ni nom ni téléphone', async () => {
    await expectError(c.query(`select public.complete_reservation($1, 500, 'card')`, [res1.id]), 'indiquez pourquoi')
    await c.query(`select public.complete_reservation($1, 800, 'card')`, [res1.id])
    const st = (await c.query('select quantity from public.stocks where visual_id = $1 and format_id = $2 and location_id = $3', [vB, SMALL, locA])).rows[0].quantity
    const m = (await c.query('select * from public.stock_movements order by id desc limit 1')).rows[0]
    assert(st === 1 && m.reason === 'sale' && m.delta === -3 && m.note === `Réservation n° ${res1.number}`, JSON.stringify({ st, m }))
    await as(c, 'owner-db')
    const sale = (await c.query('select * from public.sales where movement_id = $1', [m.id])).rows[0]
    await as(c, LIDO)
    assert(sale && sale.total_cents === 2400 && sale.unit_price_cents === 800 && sale.buyer === 'customer' && sale.payment === 'card', JSON.stringify(sale))
    assert(!JSON.stringify(m).includes('Dupont') && !JSON.stringify(m).includes('0612345678'), 'données personnelles dans l’historique')
  })
  await test('réservation terminée : plus modifiable', () =>
    expectError(c.query(`select public.update_reservation($1, '{"note":"x"}')`, [res1.id]), 'terminée'))
  await test('vitrine : en vente mais dernier exemplaire réservé → non affichée', async () => assert(!(await pubRow()), 'affichée'))
  await test('annulation : l’exemplaire redevient disponible sur la vitrine', async () => {
    await c.query(`select public.cancel_reservation($1)`, [res2.id])
    const r = await pubRow()
    assert(r && r.upcoming === false && r.formats.some((f) => f.free), JSON.stringify(r))
  })
  await test('effacement automatique : nom et téléphone effacés 30 jours après la clôture seulement', async () => {
    await as(c, 'owner-db')
    await c.query(`update public.reservations set closed_at = now() - interval '31 days' where id = $1`, [res1.id])
    await as(c, LIDO)
    const n = (await c.query('select public.purge_reservations() n')).rows[0].n
    const rows = (await c.query('select id, customer_name, customer_phone, note from public.reservations where id in ($1, $2)', [res1.id, res2.id])).rows
    const r1 = rows.find((r) => r.id === res1.id); const r2 = rows.find((r) => r.id === res2.id)
    assert(n === 1 && r1.customer_name === null && r1.customer_phone === null && r1.note === null && r2.customer_name === 'Marie Martin', JSON.stringify(rows))
  })
  await test('effacement immédiat sur demande du client', async () => {
    await c.query('select public.purge_reservations($1)', [res2.id])
    assert((await c.query('select customer_phone from public.reservations where id = $1', [res2.id])).rows[0].customer_phone === null, 'non effacé')
  })
  await test('réservation en cours : jamais effacée', async () => {
    const r = (await c.query(`select public.create_reservation($1, $2, $3, 1, 'Paul', '0622222222') r`, [vB, SMALL, locA])).rows[0].r
    await as(c, 'owner-db')
    await c.query(`update public.reservations set created_at = now() - interval '90 days' where id = $1`, [r.id])
    await as(c, LIDO)
    await c.query('select public.purge_reservations()')
    await c.query('select public.purge_reservations($1)', [r.id])
    assert((await c.query('select customer_name from public.reservations where id = $1', [r.id])).rows[0].customer_name === 'Paul', 'effacée')
    await c.query('select public.cancel_reservation($1)', [r.id])
  })
  await as(c, EMPLOYEE)
  await test('délai de retrait et rappel : modifiables par un administrateur', async () => {
    await c.query('select public.set_reservation_settings(14, 2)')
    const st = (await c.query('select pickup_days, reminder_days from public.app_settings')).rows[0]
    assert(st.pickup_days === 14 && st.reminder_days === 2, JSON.stringify(st))
  })
  await test('délai de retrait invalide refusé', () => expectError(c.query('select public.set_reservation_settings(0, 2)'), 'entre 1 et 90'))

  // ─────────────────────────────────────────────────────────────────
  console.log('\nClasseur papier')
  await as(c, LIDO)
  await test('classeur : pages marquées ajoutées puis retirées par un administrateur', async () => {
    const n = (await c.query('select public.set_binder($1, true) n', [[vA, vB]])).rows[0].n
    const inBinder = (await c.query('select count(*)::int n from public.poster_visuals where binder_added_at is not null')).rows[0].n
    await c.query('select public.set_binder($1, false)', [[vA]])
    const after = (await c.query('select binder_added_at from public.poster_visuals where id = $1', [vA])).rows[0].binder_added_at
    assert(n === 2 && inBinder === 2 && after === null, JSON.stringify({ n, inBinder, after }))
  })
  await as(c, STRANGER)
  await test('classeur : refusé à un compte sans droits', () => expectError(c.query('select public.set_binder($1, true)', [[vA]]), '42501'))
  await as(c, 'anon')
  await test('classeur : refusé aux visiteurs', () => expectError(c.query('select public.set_binder($1, true)', [[vA]]), '42501'))

  // ─────────────────────────────────────────────────────────────────
  console.log('\nVitrine en direct (signal Realtime)')
  await as(c, 'owner-db')
  await c.query('delete from realtime.messages')
  await as(c, LIDO)
  const stA = (await c.query('select visual_id, format_id, location_id from public.stocks where quantity > 0 limit 1')).rows[0]
  await c.query(`select public.adjust_stock($1, $2, $3, 1, 'return')`, [stA.visual_id, stA.format_id, stA.location_id])
  await as(c, 'owner-db')
  await test('mouvement de stock : un signal « catalogue » est envoyé sur le canal privé « vitrine »', async () => {
    const m = (await c.query('select * from realtime.messages')).rows
    assert(m.length >= 1 && m.every((x) => x.topic === 'vitrine' && x.event === 'catalogue' && x.private === true), JSON.stringify(m))
    assert(m.every((x) => Object.keys(x.payload).join() === 'at'), 'le signal ne doit contenir aucune donnée')
  })
  await test('un seul signal par opération (pas un par ligne)', async () => {
    await c.query('delete from realtime.messages')
    await as(c, LIDO)
    await c.query(`update public.poster_visuals set label = label where true`)
    await as(c, 'owner-db')
    assert((await c.query('select count(*)::int n from realtime.messages')).rows[0].n === 1, 'plusieurs signaux')
  })
  await as(c, 'anon')
  await test('visiteur : peut écouter le canal « vitrine »', async () => {
    await c.query(`select set_config('realtime.topic', 'vitrine', false)`)
    assert((await c.query('select count(*)::int n from realtime.messages')).rows[0].n >= 1, 'canal illisible')
  })
  await test('visiteur : ne peut écouter aucun autre canal', async () => {
    await c.query(`select set_config('realtime.topic', 'ca-stock', false)`)
    assert((await c.query('select count(*)::int n from realtime.messages')).rows[0].n === 0, 'autre canal lisible')
  })
  await test('visiteur : ne peut pas émettre de faux signal', () =>
    expectError(c.query(`insert into realtime.messages (topic, event, payload) values ('vitrine', 'catalogue', '{}')`), 'row-level security'))
  await as(c, 'owner-db')
  await c.query(`alter function realtime.send(jsonb, text, text, boolean) rename to send_off`)
  await as(c, LIDO)
  await test('temps réel indisponible : la vente fonctionne quand même', async () => {
    await c.query(`select public.adjust_stock($1, $2, $3, -1, 'damaged', 'Déchirée')`, [stA.visual_id, stA.format_id, stA.location_id])
  })
  await as(c, 'owner-db')
  await c.query(`alter function realtime.send_off(jsonb, text, text, boolean) rename to send`)

  // ─────────────────────────────────────────────────────────────────
  console.log('\nVentes encaissées et sorties à vérifier')
  await as(c, 'owner-db')
  const boss = (await c.query(`select user_id from public.admin_profiles where role = 'owner' and status = 'active' limit 1`)).rows[0].user_id
  const clerk = (await c.query(`select user_id from public.admin_profiles where role = 'admin' and status = 'active' limit 1`)).rows[0].user_id
  await as(c, boss)
  const vS = (await c.query(`select public.create_poster($1) r`, [JSON.stringify({ film: { tmdb_id: 777001, title: 'Film des ventes' }, visual: { source: 'tmdb', tmdb_file_path: '/ventes.jpg' },
    stock: [{ format_id: SMALL, location_id: locA, quantity: 8 }, { format_id: LARGE, location_id: locA, quantity: 2 }], prices: [{ format_id: SMALL, price_cents: 1200 }] })])).rows[0].r.visual_id
  const sellS = (qty, price, buyer, pay, priceNote = null, fmt = SMALL) =>
    c.query(`select public.sell_stock($1, $2, $3, $4, $5, $6, $7, $8, null) q`, [vS, fmt, locA, qty, price, buyer, pay, priceNote])
  const lastMove = async () => (await c.query('select * from public.stock_movements order by id desc limit 1')).rows[0]
  const saleOf = async (id) => { await as(c, boss); const r = (await c.query('select * from public.sales where movement_id = $1', [id])).rows[0]; await as(c, clerk); return r }
  await as(c, clerk)
  await test('vente au prix prévu : montant enregistré (prix prévu, client, espèces)', async () => {
    await sellS(1, 1200, 'customer', 'cash')
    const m = await lastMove(); const s = await saleOf(m.id)
    assert(m.reason === 'sale' && m.delta === -1 && s.total_cents === 1200 && s.list_price_cents === 1200 && s.price_note === null && s.buyer === 'customer' && s.payment === 'cash', JSON.stringify(s))
  })
  await test('prix changé sans motif : refusé, rien n’est vendu', async () => {
    const n = (await c.query('select count(*)::int n from public.stock_movements')).rows[0].n
    await expectError(sellS(1, 900, 'employee', 'card'), 'indiquez pourquoi')
    await expectError(sellS(1, 900, 'employee', 'card', '   '), 'indiquez pourquoi')
    assert((await c.query('select count(*)::int n from public.stock_movements')).rows[0].n === n, 'mouvement créé')
  })
  await test('prix changé avec motif : vente employé, carte, 2 × 9 € = 18 €, écart conservé', async () => {
    await sellS(2, 900, 'employee', 'card', 'Prix employé')
    const s = await saleOf((await lastMove()).id)
    assert(s.quantity === 2 && s.total_cents === 1800 && s.list_price_cents === 1200 && s.price_note === 'Prix employé' && s.buyer === 'employee' && s.payment === 'card', JSON.stringify(s))
  })
  await test('format sans prix prévu : prix libre, sans motif', async () => {
    await sellS(1, 2000, 'customer', 'cash', null, LARGE)
    const s = await saleOf((await lastMove()).id)
    assert(s.list_price_cents === null && s.total_cents === 2000, JSON.stringify(s))
  })
  await test('vente sans moyen de paiement ou sans prix : refusée', async () => {
    await expectError(sellS(1, 1200, 'customer', null), 'paiement')
    await expectError(sellS(1, null, 'customer', 'cash'), 'prix')
    await expectError(sellS(1, -5, 'customer', 'cash'), 'prix')
  })
  await test('vente « en douce » par adjust_stock (sans prix) : refusée', () =>
    expectError(c.query(`select public.adjust_stock($1, $2, $3, -1, 'sale', 'x')`, [vS, SMALL, locA]), 'moyen de paiement'))
  await test('vente au-delà du stock : refusée, aucun montant enregistré', async () => {
    await expectError(sellS(50, 1200, 'customer', 'cash'), '23514')
    await as(c, boss)
    assert((await c.query('select count(*)::int n from public.sales where movement_id in (select id from public.stock_movements where visual_id = $1)', [vS])).rows[0].n === 3, 'montant orphelin')
    await as(c, clerk)
  })
  await test('administrateur : ne voit AUCUN montant (table des ventes vide pour lui)', async () => {
    assert((await c.query('select count(*)::int n from public.sales')).rows[0].n === 0, 'montants visibles')
    assert((await c.query(`select count(*)::int n from public.stock_movements where reason = 'sale'`)).rows[0].n > 0, 'historique invisible')
  })
  await test('administrateur : ne peut ni créer, ni modifier, ni effacer un montant', async () => {
    const id = (await lastMove()).id
    await expectError(c.query('insert into public.sales (movement_id, quantity, unit_price_cents, buyer, payment) values ($1, 1, 0, $2, $3)', [id, 'customer', 'cash']), '42501')
    await expectError(c.query('update public.sales set unit_price_cents = 0'), '42501')
    await expectError(c.query('delete from public.sales where true'), '42501')
  })
  await test('administrateur : ne peut ni modifier ni effacer l’historique', async () => {
    await expectError(c.query('update public.stock_movements set note = $1 where true', ['effacé']), '42501')
    await expectError(c.query('delete from public.stock_movements where true'), '42501')
  })
  await as(c, 'anon')
  await test('visiteur : aucun accès aux montants', () => expectError(c.query('select * from public.sales'), '42501'))
  await as(c, boss + ':aal1')
  await test('principal sans code de double authentification : aucun montant', async () =>
    assert((await c.query('select count(*)::int n from public.sales')).rows[0].n === 0, 'montants visibles en aal1'))
  await as(c, boss)
  await test('principal : voit tous les montants et le total encaissé', async () => {
    const t = (await c.query(`select sum(total_cents)::int t, sum(total_cents) filter (where payment = 'cash')::int cash from public.sales s join public.stock_movements m on m.id = s.movement_id where m.visual_id = $1`, [vS])).rows[0]
    assert(t.t === 1200 + 1800 + 2000 && t.cash === 3200, JSON.stringify(t))
  })
  await test('Administrateur (rôle intermédiaire) : voit aussi les montants ; redevenu Employé : plus rien', async () => {
    await c.query(`select public.admin_set_role($1, 'manager')`, [clerk])
    await as(c, clerk)
    const asManager = (await c.query('select count(*)::int n from public.sales')).rows[0].n
    await as(c, boss)
    await c.query(`select public.admin_set_role($1, 'admin')`, [clerk])
    await as(c, clerk)
    const asEmployee = (await c.query('select count(*)::int n from public.sales')).rows[0].n
    assert(asManager >= 3 && asEmployee === 0, JSON.stringify({ asManager, asEmployee }))
  })
  await as(c, clerk)
  let toReview = []
  await test('sortie sans vente (abîmée) sans motif : refusée', () =>
    expectError(c.query(`select public.adjust_stock($1, $2, $3, -1, 'damaged')`, [vS, SMALL, locA]), 'motif'))
  await test('correction d’inventaire à la baisse sans motif : refusée', () =>
    expectError(c.query(`select public.set_stock_quantity($1, $2, $3, 1)`, [vS, SMALL, locA]), 'motif'))
  await test('sorties sans vente avec motif : enregistrées, à vérifier par le principal', async () => {
    await c.query(`select public.adjust_stock($1, $2, $3, -1, 'damaged', 'Déchirée au déballage')`, [vS, SMALL, locA])
    toReview.push((await lastMove()).id)
    await c.query(`select public.set_stock_quantity($1, $2, $3, 2, 'Inventaire')`, [vS, SMALL, locA])
    toReview.push((await lastMove()).id)
    const r = (await c.query('select reviewed_at from public.stock_movements where id = any($1)', [toReview])).rows
    assert(r.length === 2 && r.every((x) => x.reviewed_at === null), JSON.stringify(r))
  })
  await test('entrée de stock : aucun motif exigé, rien à vérifier', async () => {
    await c.query(`select public.adjust_stock($1, $2, $3, 1, 'stock_in')`, [vS, SMALL, locA])
    const m = await lastMove()
    assert(m.delta === 1 && m.reviewed_at === null, JSON.stringify(m))
  })
  await test('administrateur : ne peut pas valider les sorties', () => expectError(c.query('select public.review_movements($1)', [toReview]), '42501'))
  await as(c, 'owner-db')
  await c.query(schema)
  await as(c, boss)
  await test('schéma réexécuté : les sorties à vérifier le restent', async () =>
    assert((await c.query('select count(*)::int n from public.stock_movements where id = any($1) and reviewed_at is null', [toReview])).rows[0].n === 2, 'validées par la mise à jour'))
  await test('sortie faite par le principal lui-même : déjà vérifiée', async () => {
    await c.query(`select public.adjust_stock($1, $2, $3, -1, 'other', 'Offerte au projectionniste')`, [vS, LARGE, locA])
    const m = await lastMove()
    assert(m.reviewed_at !== null && m.reviewed_by_name, JSON.stringify(m))
  })
  await test('principal : valide les sorties vérifiées (une seule fois, jamais une vente)', async () => {
    const saleId = (await c.query(`select id from public.stock_movements where reason = 'sale' order by id desc limit 1`)).rows[0].id
    const n = (await c.query('select public.review_movements($1) n', [[...toReview, saleId]])).rows[0].n
    const again = (await c.query('select public.review_movements($1) n', [toReview])).rows[0].n
    const r = (await c.query('select reviewed_at, reviewed_by_name from public.stock_movements where id = any($1)', [toReview])).rows
    const sale = (await c.query('select reviewed_at from public.stock_movements where id = $1', [saleId])).rows[0]
    assert(n === 2 && again === 0 && r.every((x) => x.reviewed_at && x.reviewed_by_name) && sale.reviewed_at === null, JSON.stringify({ n, again, r, sale }))
  })

  await test('mise à jour d’une base existante : les anciennes sorties ne déclenchent pas d’alerte', async () => {
    await as(c, clerk)
    await c.query(`select public.adjust_stock($1, $2, $3, -1, 'damaged', 'Avant mise à jour')`, [vS, SMALL, locA])
    await as(c, 'owner-db')
    await c.query('alter table public.stock_movements drop column reviewed_at cascade, drop column reviewed_by_name')
    await c.query(schema)
    const n = (await c.query(`select count(*)::int n from public.stock_movements where delta < 0 and reason not in ('sale', 'transfer') and reviewed_at is null`)).rows[0].n
    const old = (await c.query(`select reviewed_by_name from public.stock_movements where note = 'Avant mise à jour'`)).rows[0]
    assert(n === 0 && old.reviewed_by_name === 'Avant le suivi des sorties', JSON.stringify({ n, old }))
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nStatistiques (principal uniquement)')
  await as(c, boss)
  await test('nouveau film TMDB : date de sortie en France enregistrée', async () => {
    const r = (await c.query(`select public.create_poster($1) r`, [JSON.stringify({ film: { tmdb_id: 777002, title: 'Film stats', release_date: '2026-03-01', release_date_fr: '2026-03-18', genres: ['Animation', 'Comédie'] },
      visual: { source: 'tmdb', tmdb_file_path: '/stats.jpg' }, stock: [{ format_id: SMALL, location_id: locA, quantity: 1 }] })])).rows[0].r
    const f = (await c.query('select f.release_date_fr::text d, f.tmdb_synced_at is not null s, f.genres from public.films f join public.poster_visuals v on v.film_id = f.id where v.id = $1', [r.visual_id])).rows[0]
    assert(f.d === '2026-03-18' && f.s === true && f.genres[0] === 'Animation', JSON.stringify(f))
  })
  await test('genres corrigés à la main : conservés quand on ajoute un autre visuel TMDB du film', async () => {
    await c.query(`update public.films set genres = '{Comédie,Animation}' where tmdb_id = 777002`)
    await c.query(`select public.create_poster($1)`, [JSON.stringify({ film: { tmdb_id: 777002, title: 'Film stats', genres: ['Animation', 'Comédie'] },
      visual: { source: 'tmdb', tmdb_file_path: '/stats-2.jpg' }, stock: [{ format_id: SMALL, location_id: locA, quantity: 1 }] })])
    const g = (await c.query('select genres from public.films where tmdb_id = 777002')).rows[0].genres
    assert(g.join() === 'Comédie,Animation', g.join())
  })
  await test('vitrine : date de sortie en France transmise (tri « plus récents »)', async () => {
    await as(c, 'anon')
    const r = (await c.query(`select release_date_fr::text d, genres from public.get_public_catalog() where title = 'Film stats' limit 1`)).rows[0]
    await as(c, boss)
    assert(r?.d === '2026-03-18' && r.genres[0] === 'Comédie', JSON.stringify(r))
  })
  await as(c, 'anon')
  await test('vitrine : ouvrir une fiche compte une vue (sans donnée personnelle)', async () => {
    await c.query('select public.record_view($1)', [vS])
    await c.query('select public.record_view($1)', [vS])
    await as(c, 'owner-db')
    const r = (await c.query('select views, day::text d from public.visual_views where visual_id = $1', [vS])).rows
    const cols = (await c.query(`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'visual_views' order by 1`)).rows.map((x) => x.column_name)
    assert(r.length === 1 && r[0].views === 2 && cols.join() === 'day,views,visual_id', JSON.stringify({ r, cols }))
    await as(c, 'anon')
  })
  await test('vitrine : fiche masquée ou inconnue → rien n’est compté', async () => {
    await c.query('select public.record_view($1)', ['00000000-0000-0000-0000-00000000abcd'])
    await as(c, 'owner-db')
    assert((await c.query('select count(*)::int n from public.visual_views')).rows[0].n === 1, 'vue fantôme')
    await as(c, 'anon')
  })
  await test('visiteur : ne peut ni lire ni écrire les vues directement', async () => {
    await expectError(c.query('select * from public.visual_views'), '42501')
    await expectError(c.query('insert into public.visual_views (visual_id, day, views) values ($1, current_date, 999)', [vS]), '42501')
  })
  await as(c, clerk)
  await test('employé : aucune vue visible', async () =>
    assert((await c.query('select count(*)::int n from public.visual_views')).rows[0].n === 0, 'vues visibles'))
  await as(c, boss)
  await c.query(`select public.admin_set_role($1, 'manager')`, [clerk])
  await as(c, clerk)
  await test('administrateur : aucune vue visible (statistiques = principal seul)', async () =>
    assert((await c.query('select count(*)::int n from public.visual_views')).rows[0].n === 0, 'vues visibles'))
  await as(c, boss)
  await c.query(`select public.admin_set_role($1, 'admin')`, [clerk])
  await test('principal : voit les vues', async () =>
    assert((await c.query('select sum(views)::int n from public.visual_views')).rows[0].n === 2, 'vues invisibles'))

  // ─────────────────────────────────────────────────────────────────
  console.log('\nNotifications (appareils enregistrés)')
  const EP = 'https://fcm.googleapis.com/fcm/send/abc-123'
  const P256 = 'B' + 'x'.repeat(86), AUTH = 'a'.repeat(22)
  await as(c, clerk)
  await test('administrateur : enregistre son appareil (préférences comprises)', async () => {
    await c.query('select public.save_push_subscription($1, $2, $3, $4, false, true, false)', [EP, P256, AUTH, 'Android · Chrome'])
    const r = (await c.query('select * from public.push_subscriptions')).rows
    assert(r.length === 1 && r[0].user_id === clerk && r[0].notify_sales === false && r[0].notify_reservations === true && r[0].notify_report === false && r[0].device === 'Android · Chrome', JSON.stringify(r))
  })
  await test('adresse d’envoi hors services officiels : refusée', async () => {
    await expectError(c.query('select public.save_push_subscription($1, $2, $3)', ['https://evil.example/fcm.googleapis.com/x', P256, AUTH]), '23514')
    await expectError(c.query('select public.save_push_subscription($1, $2, $3)', ['http://fcm.googleapis.com/fcm/send/x', P256, AUTH]), '23514')
    await expectError(c.query('select public.save_push_subscription($1, $2, $3)', [EP, 'court', AUTH]), '23514')
  })
  await test('Apple, Mozilla et Microsoft acceptés', async () => {
    for (const e of ['https://web.push.apple.com/QWx', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
      await c.query('select public.save_push_subscription($1, $2, $3)', [e, P256, AUTH])
      await c.query('select public.delete_push_subscription($1)', [e])
    }
  })
  await test('administrateur : écriture directe refusée', () =>
    expectError(c.query('insert into public.push_subscriptions (endpoint, user_id, p256dh, auth) values ($1, $2, $3, $4)', ['https://fcm.googleapis.com/fcm/send/z', clerk, P256, AUTH]), '42501'))
  await as(c, boss)
  await test('chacun ne voit que SES appareils', async () =>
    assert((await c.query('select count(*)::int n from public.push_subscriptions')).rows[0].n === 0, 'appareils d’un autre visibles'))
  await test('un autre compte ne peut pas retirer l’appareil d’autrui', async () => {
    await c.query('select public.delete_push_subscription($1)', [EP])
    await as(c, 'owner-db')
    assert((await c.query('select count(*)::int n from public.push_subscriptions')).rows[0].n === 1, 'appareil retiré par un autre')
  })
  await as(c, 'anon')
  await test('visiteur : aucun accès', async () => {
    await expectError(c.query('select * from public.push_subscriptions'), '42501')
    await expectError(c.query('select public.save_push_subscription($1, $2, $3)', [EP, P256, AUTH]), '42501')
  })
  await as(c, clerk)
  await test('administrateur : retire son appareil', async () => {
    await c.query('select public.delete_push_subscription($1)', [EP])
    await as(c, 'owner-db')
    assert((await c.query('select count(*)::int n from public.push_subscriptions')).rows[0].n === 0, 'toujours présent')
  })
  await test('heure du rappel : 9 h par défaut, modifiable par le principal seulement (0 à 23 h)', async () => {
    await as(c, 'owner-db')
    assert((await c.query('select reservation_notify_hour h from public.app_settings')).rows[0].h === 9, 'défaut')
    await as(c, clerk)
    await c.query('update public.app_settings set reservation_notify_hour = 6 where true')
    await as(c, boss)
    await c.query('update public.app_settings set reservation_notify_hour = 18 where true')
    await expectError(c.query('update public.app_settings set reservation_notify_hour = 24 where true'), '23514')
    await c.query('update public.app_settings set reservation_notify_minute = 30 where true')
    await expectError(c.query('update public.app_settings set reservation_notify_minute = 15 where true'), '23514')
    await as(c, 'owner-db')
    assert((await c.query('select reservation_notify_hour h from public.app_settings')).rows[0].h === 18, 'administrateur a pu changer l’heure')
  })
  await test('ventes : « à signaler » tant que la notification n’est pas partie', async () => {
    const n = (await c.query('select count(*)::int n from public.sales where notified_at is null')).rows[0].n
    assert(n > 0, 'ventes non marquées')
  })

  // ─────────────────────────────────────────────────────────────────
  console.log('\nRemise à zéro (période de test) — 03_maintenance.sql')
  await as(c, 'owner-db')
  const maint = readFileSync(join(root, 'supabase/03_maintenance.sql'), 'utf8')
  await c.query(maint)
  await c.query(maint)
  const ownerId = (await c.query(`select user_id from public.admin_profiles where role = 'owner' and status = 'active' limit 1`)).rows[0].user_id
  const plainAdmin = (await c.query(`select user_id from public.admin_profiles where role = 'admin' and status = 'active' limit 1`)).rows[0]?.user_id
  const counts = async () => (await c.query(`select (select count(*) from public.stock_movements)::int m, (select coalesce(sum(quantity), 0) from public.stocks)::int q,
    (select count(*) from public.poster_visuals)::int v, (select count(*) from public.films)::int f, (select count(*) from public.locations)::int l,
    (select count(*) from public.formats)::int fo, (select count(*) from public.admin_profiles)::int a`)).rows[0]
  const before = await counts()
  await test('données présentes avant la remise à zéro', async () => assert(before.m > 0 && before.q > 0 && before.v > 0, JSON.stringify(before)))
  for (const who of ['anon', ownerId, ...(plainAdmin ? [plainAdmin] : [])]) {
    await as(c, who)
    await test(`${who === 'anon' ? 'visiteur' : who === ownerId ? 'principal connecté (sans passer par le serveur)' : 'administrateur'} : exécution directe refusée`, () =>
      expectError(c.query(`select public.maintenance_reset($1, 'all')`, [ownerId]), '42501'))
  }
  await as(c, 'service')
  if (plainAdmin) await test('clé serveur mais compte non principal : refusé', () => expectError(c.query(`select public.maintenance_reset($1, 'history')`, [plainAdmin]), 'réservée'))
  await test('type inconnu refusé', () => expectError(c.query(`select public.maintenance_reset($1, 'tout')`, [ownerId]), 'inconnu'))
  await test('« history » : historique vidé, stock intact', async () => {
    const r = (await c.query(`select public.maintenance_reset($1, 'history') r`, [ownerId])).rows[0].r
    const n = await counts()
    assert(r.movements === before.m && n.m === 0 && n.q === before.q && n.v === before.v, JSON.stringify({ r, n }))
    await as(c, 'owner-db')
    assert((await c.query('select count(*)::int n from public.sales')).rows[0].n === 0, 'montants conservés')
    await as(c, 'service')
  })
  await as(c, 'owner-db')
  await c.query(`select set_config('request.jwt.claims', $1, false)`, [JSON.stringify({ sub: ownerId, role: 'authenticated' })])
  await as(c, ownerId)
  const anyStock = (await c.query('select visual_id, format_id, location_id from public.stocks where quantity > 0 limit 1')).rows[0]
  await c.query(`select public.sell_stock($1, $2, $3, 1, 0, 'customer', 'cash', 'test', null)`, [anyStock.visual_id, anyStock.format_id, anyStock.location_id])
  await as(c, 'service')
  await test('« stock » : toutes les quantités à 0, historique vidé, affiches conservées', async () => {
    await c.query(`select public.maintenance_reset($1, 'stock')`, [ownerId])
    const n = await counts()
    assert(n.m === 0 && n.q === 0 && n.v === before.v && n.f === before.f, JSON.stringify(n))
  })
  await test('« all » : films, affiches, stocks effacés ; réglages, formats, emplacements, administrateurs conservés', async () => {
    const r = (await c.query(`select public.maintenance_reset($1, 'all') r`, [ownerId])).rows[0].r
    const n = await counts()
    assert(n.v === 0 && n.f === 0 && n.m === 0 && n.l === before.l && n.fo === before.fo && n.a === before.a, JSON.stringify(n))
    assert(Array.isArray(r.paths), 'liste des photos à supprimer')
    assert((await c.query('select count(*)::int n from public.app_settings')).rows[0].n === 1, 'réglages')
  })
  await as(c, ownerId)
  await test('après « all » : la prochaine affiche repart à AF-0001', async () => {
    const out = (await c.query(`select public.create_poster($1) r`, [JSON.stringify({ film: { tmdb_id: 999001, title: 'Test après remise à zéro' }, visual: { source: 'tmdb', tmdb_file_path: '/apres.jpg' }, stock: [] })])).rows[0].r
    const ref = (await c.query('select reference_code from public.poster_visuals')).rows[0].reference_code
    assert(ref === 'AF-0001', `${ref} ${JSON.stringify(out)}`)
  })
  await as(c, 'owner-db')
  await c.query(readFileSync(join(root, 'supabase/04_retirer_remise_a_zero.sql'), 'utf8'))
  await as(c, 'service')
  await test('04_retirer_remise_a_zero.sql : la fonction n’existe plus', () => expectError(c.query(`select public.maintenance_enabled()`), '42883'))
} finally {
  await c.end().catch(() => {})
  await server.stop()
  rmSync(DATA_DIR, { recursive: true, force: true })
}

console.log(`\n${passed} réussis, ${failed} échoués`)
if (failed) {
  console.log(failures.map((f) => ` - ${f}`).join('\n'))
  process.exit(1)
}
