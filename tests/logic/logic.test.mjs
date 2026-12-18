import { test } from 'node:test'
import assert from 'node:assert/strict'
import { L } from './load-logic.mjs'

const SMALL = { id: 1, code: 'small', label: 'Petit format', default_price_cents: 800, sort_order: 1, is_active: true }
const LARGE = { id: 2, code: 'large', label: 'Grand format', default_price_cents: null, sort_order: 2, is_active: true }
const RA = { id: 'la', name: 'Réserve A', sort_order: 0, is_active: true }
const C2 = { id: 'lb', name: 'Carton 2', sort_order: 1, is_active: true }
const film = (o = {}) => ({ id: 'f1', tmdb_id: 1, title: 'Interstellar', original_title: 'Interstellar', release_year: 2014, ...o })
const vis = (id, f, stocks, o = {}) => ({ id, film_id: f.id, film: f, reference_code: `AF-${id}`, label: null, status: 'published', prices: [],
  stocks: stocks.map(([format_id, location_id, quantity], i) => ({ id: `${id}${i}`, visual_id: id, format_id, location_id, quantity })), ...o })
const pub = (o) => ({ visual_id: 'v', film_id: 'f', title: 'T', original_title: null, release_date: null, release_year: null, label: null, added_at: '2026-01-01', formats: [{ format_id: 1, code: 'small', label: 'Petit format', price_cents: null }], ...o })

test('recherche : partielle, accents, majuscules', () => {
  assert.equal(L.normalize('  Ève  ET le CINÉMA '), 'eve et le cinema')
  assert.ok(L.matchesQuery('Super Mario Bros. le film 2023', 'MARIO'))
  assert.ok(L.matchesQuery('Super Mario Bros. le film 2023', 'mario 2023'))
  assert.ok(!L.matchesQuery('Super Mario Bros. le film 2023', 'mario 2019'))
  assert.ok(L.matchesQuery('Le Fabuleux Destin d’Amélie Poulain', "d'amelie"))
  assert.ok(L.matchesQuery('Cœur de pirate', 'coeur'))
})

const items = [
  pub({ visual_id: 'a', film_id: 'mario', title: 'Super Mario Bros. le film', original_title: 'The Super Mario Bros. Movie', release_date: '2023-04-05', release_year: 2023, added_at: '2026-03-01' }),
  pub({ visual_id: 'b', film_id: 'mario', title: 'Super Mario Bros. le film', label: 'Teaser', release_date: '2023-04-05', release_year: 2023, added_at: '2026-05-01', formats: [{ format_id: 2, code: 'large', label: 'Grand format', price_cents: 1200 }] }),
  pub({ visual_id: 'c', film_id: 'amelie', title: 'Le Fabuleux Destin d’Amélie Poulain', release_date: '2001-04-25', release_year: 2001, added_at: '2026-01-01' }),
  pub({ visual_id: 'd', film_id: 'eve', title: 'Ève', added_at: '2026-02-01' }),
]
const ids = (l) => l.map((v) => v.visual_id)
test('vitrine : recherche titre français / original / année', () => {
  assert.deepEqual(ids(L.filterCatalog(items, { query: 'mario' })), ['a', 'b'])
  assert.deepEqual(ids(L.filterCatalog(items, { query: 'movie' })), ['a'])
  assert.deepEqual(ids(L.filterCatalog(items, { query: '2001' })), ['c'])
})
test('vitrine : filtre format combiné à la recherche et au tri', () => {
  assert.deepEqual(ids(L.filterCatalog(items, { query: 'mario', format: 'large' })), ['b'])
  assert.equal(L.filterCatalog(items, { format: 'small' }).length, 3)
})
test('vitrine : 5 tris', () => {
  assert.deepEqual(ids(L.filterCatalog(items, { sort: 'title-asc' })), ['d', 'c', 'a', 'b'])
  assert.deepEqual(ids(L.filterCatalog(items, { sort: 'title-desc' })), ['b', 'a', 'c', 'd'])
  assert.deepEqual(ids(L.filterCatalog(items, { sort: 'release-desc' })).slice(0, 3), ['a', 'b', 'c'])
  assert.deepEqual(ids(L.filterCatalog(items, { sort: 'release-asc' })), ['c', 'a', 'b', 'd'])
  assert.deepEqual(ids(L.filterCatalog(items, { sort: 'added-desc' })), ['b', 'a', 'd', 'c'])
  assert.deepEqual(ids(L.recentlyAdded(items, 2)), ['b', 'a'])
  assert.deepEqual(ids(L.otherVisualsOfFilm(items, items[0])), ['b'])
  assert.deepEqual(L.catalogFormats(items).map((f) => f.code), ['small', 'large'])
})

const I = film(), D = film({ id: 'f2', title: 'Dune', original_title: null, release_year: 2024 })
const A = vis('A', I, [[1, 'la', 4], [2, 'la', 2]], { label: 'Affiche FR' })
const B = vis('B', I, [[1, 'la', 0], [2, 'lb', 3]], { prices: [{ format_id: 2, price_cents: 1500 }] })
const C = vis('C', D, [])
const H = vis('H', film({ id: 'f3', title: 'Masquée', original_title: null }), [[1, 'lb', 5]], { status: 'hidden' })
const Z = vis('Z', film({ id: 'f4', title: 'Archivée', original_title: null }), [[1, 'lb', 1]], { status: 'archived' })
const ALL = [A, B, C, H, Z]

test('stocks : visuels et formats jamais mélangés', () => {
  assert.equal(L.totalQuantity(A), 6)
  assert.equal(L.quantityByFormat(A, 1), 4)
  assert.equal(L.quantityByFormat(A, 2), 2)
  assert.equal(L.quantityByFormat(B, 1), 0)
  assert.equal(L.quantityByFormat(B, 2), 3)
})
test('statuts : épuisée calculée, masquée, archivée', () => {
  assert.deepEqual([A, C, H, Z].map(L.availability), ['available', 'soldout', 'hidden', 'archived'])
})
test('rupture puis retour en stock : visibilité publique', () => {
  const active = new Set([1, 2])
  let l = L.applyQuantity([A], 'A', 1, 'la', 0)
  l = L.applyQuantity(l, 'A', 2, 'la', 0)
  assert.equal(L.isPubliclyVisible(l[0], active), false)
  assert.equal(L.availability(l[0]), 'soldout')
  l = L.applyQuantity(l, 'A', 2, 'lb', 2)
  assert.equal(L.isPubliclyVisible(l[0], active), true)
  assert.equal(L.isPubliclyVisible(H, active), false)
})
test('prix : personnalisé sinon défaut', () => {
  assert.equal(L.effectivePrice(A, SMALL), 800)
  assert.equal(L.effectivePrice(A, LARGE), null)
  assert.equal(L.effectivePrice(B, LARGE), 1500)
  assert.equal(L.parsePriceToCents('12,50'), 1250)
  assert.equal(L.parsePriceToCents(' 8 € '), 800)
  assert.equal(L.parsePriceToCents(''), null)
  assert.ok(Number.isNaN(L.parsePriceToCents('-3')))
  assert.equal(L.centsToInput(1250), '12,50')
  assert.equal(L.formatPrice(1250).replace(/\s/g, ' '), '12,50 €')
  assert.equal(L.formatPriceShort(1500).replace(/\s/g, ' '), '15 €')
  assert.equal(L.formatPriceShort(1250).replace(/\s/g, ' '), '12,50 €')
  assert.equal(L.formatPriceShort(null), '')
})
test('tableau de bord', () => {
  assert.deepEqual(L.dashboardStats(ALL), { totalCopies: 14, availableRefs: 3, films: 2, soldOutRefs: 1 })
})
test('recherche administrateur : films, visuels, références, formats, emplacements, statuts', () => {
  const f = (q, o = {}) => L.filterAdminVisuals(ALL, { query: q, ...o }, [SMALL, LARGE], [RA, C2]).map((v) => v.id)
  assert.deepEqual(f('interstel'), ['A', 'B'])
  assert.deepEqual(f('AF-B'), ['B'])
  assert.deepEqual(f('affiche fr'), ['A'])
  assert.deepEqual(f('carton'), ['B', 'H'])
  assert.deepEqual(f('grand format'), ['A', 'B'])
  assert.deepEqual(f('épuisée'), ['C'])
  assert.deepEqual(f('masquee'), ['H'])
  assert.deepEqual(f('', { status: 'all' }).includes('Z'), true)
  assert.deepEqual(f(''), ['C', 'A', 'B', 'H'])
  assert.deepEqual(f('', { locationId: 'lb' }), ['B', 'H'])
  assert.deepEqual(f('', { formatId: 2 }), ['A', 'B'])
})
test('lignes de stock par format puis emplacement', () => {
  const r = L.stockRows([A, B], [SMALL, LARGE], [RA, C2]).map((x) => `${x.visual.id}:${x.format.code}:${x.location.name}:${x.stock.quantity}`)
  assert.deepEqual(r, ['A:small:Réserve A:4', 'A:large:Réserve A:2', 'B:large:Carton 2:3'])
})
test('inventaire : complet / disponibles / emplacement / tri / prix', () => {
  const o = { thumbnails: true, prices: true, sort: 'alpha' }
  const all = L.buildInventoryRows(ALL, [SMALL, LARGE], [RA, C2], { ...o, scope: 'all' })
  assert.equal(all[0].title, 'Dune')
  assert.ok(all.find((r) => r.key === 'C:soldout').soldOut)
  assert.ok(!all.some((r) => r.visualId === 'Z'))
  assert.equal(L.buildInventoryRows(ALL, [SMALL, LARGE], [RA, C2], { ...o, scope: 'available' }).length, 4)
  const loc = L.buildInventoryRows(ALL, [SMALL, LARGE], [RA, C2], { ...o, scope: 'location', locationId: 'lb' })
  assert.deepEqual(loc.map((r) => r.key), ['B:2:lb', 'H:1:lb'])
  assert.equal(loc[0].reserved, 0)
  assert.deepEqual(L.buildInventoryRows(ALL, [SMALL, LARGE], [RA, C2], { ...o, scope: 'available', sort: 'location' }).map((r) => r.location), ['Réserve A', 'Réserve A', 'Carton 2', 'Carton 2'])
  assert.ok(L.buildInventoryRows(ALL, [SMALL, LARGE], [RA, C2], { ...o, scope: 'all' }).every((r) => !('price' in r)), 'plus aucun prix dans la liste de stock')
})
test('galerie TMDB : français, sans texte, anglais, autres', () => {
  const p = (l) => ({ file_path: `/${l}.jpg`, iso_639_1: l })
  const g = L.groupPosters([p('de'), p('en'), p(null), p('fr'), p('xx'), p('de'), p('es')])
  assert.equal(g.fr.length, 1); assert.equal(g.none.length, 2); assert.equal(g.en.length, 1)
  assert.deepEqual(g.others.map(([l, list]) => [l, list.length]), [['de', 2], ['es', 1]])
})
test('adresses : vitrine, /espace-interne et pages de compte', () => {
  assert.deepEqual(L.matchRoute('/'), { area: 'public', name: 'catalog', params: {} })
  assert.deepEqual(L.matchRoute('/affiche/abc'), { area: 'public', name: 'catalog', params: { visualId: 'abc' } })
  assert.equal(L.matchRoute('/espace-interne').name, 'dashboard')
  assert.equal(L.matchRoute('/espace-interne/').name, 'dashboard')
  assert.deepEqual(L.matchRoute('/espace-interne/affiche/x-1').params, { id: 'x-1' })
  assert.equal(L.matchRoute('/espace-interne/emplacements/z').name, 'location')
  assert.equal(L.matchRoute('/espace-interne/administrateurs').name, 'admins')
  assert.equal(L.matchRoute('/espace-interne/activation').name, 'activation')
  assert.equal(L.matchRoute('/espace-interne/nouveau-mot-de-passe').name, 'recovery')
  assert.equal(L.matchRoute('/espace-interne/inconnu').redirect, '/espace-interne')
  assert.equal(L.matchRoute('/admin').area, 'public', '/admin n’est pas une adresse d’administration')
})
test('mot de passe et libellés', () => {
  assert.match(L.passwordProblem('court', 'court'), /8 caractères/)
  assert.match(L.passwordProblem('assez-long-1', 'x'), /correspondent/)
  assert.equal(L.passwordProblem('assez-long-1', 'assez-long-1'), null)
  assert.equal(L.languageName('de'), 'Allemand')
  assert.equal(L.defaultVisualLabel('tmdb', 'fr'), 'Affiche française')
  assert.equal(L.REASONS.transfer, "Transfert d'emplacement")
})

test('réservations : état, délai de retrait qui démarre à la mise en vente, rappels', () => {
  const st = { pickup_days: 10, reminder_days: 3 }
  const r = { status: 'active', created_at: '2026-11-01T10:00:00Z', notified_at: null, reminded_at: null, due_date: null }
  const v = { available_from: '2026-11-20' }
  assert.equal(L.reservationInfo(r, v, st, '2026-11-10').state, 'waiting')
  const a = L.reservationInfo(r, v, st, '2026-11-20')
  assert.equal(a.state, 'to_notify'); assert.equal(a.due, '2026-11-30')
  assert.equal(L.reservationInfo({ ...r, notified_at: 'x' }, v, st, '2026-11-25').state, 'ready')
  assert.equal(L.reservationInfo({ ...r, notified_at: 'x' }, v, st, '2026-11-27').state, 'to_remind')
  assert.equal(L.reservationInfo({ ...r, notified_at: 'x', reminded_at: 'y' }, v, st, '2026-11-27').state, 'ready')
  assert.equal(L.reservationInfo({ ...r, notified_at: 'x' }, v, st, '2026-12-01').state, 'overdue')
  assert.equal(L.reservationInfo({ ...r, notified_at: 'x', due_date: '2026-12-10' }, v, st, '2026-12-01').state, 'ready')
  // affiche déjà en vente : délai depuis la réservation, pas de « client à prévenir »
  const b = L.reservationInfo(r, {}, st, '2026-11-02')
  assert.equal(b.state, 'ready'); assert.equal(b.due, '2026-11-11')
  assert.equal(L.reservationInfo({ ...r, status: 'sold' }, v, st, '2026-11-02').state, 'sold')
})

test('réservations : téléphone masqué / formaté, recherche, exemplaires réservés', () => {
  assert.equal(L.maskPhone('0612345678'), '06 •• •• 56 78')
  assert.equal(L.formatPhone('0612345678'), '06 12 34 56 78')
  assert.equal(L.formatPhone('+33611111111'), '+33 6 11 11 11 11')
  const r = { customer_name: 'Jean Dupont', customer_phone: '0612345678', number: 12 }
  assert.ok(L.reservationMatches(r, { film: { title: 'Dune' }, reference_code: 'AF-0003' }, 'dupont'))
  assert.ok(L.reservationMatches(r, null, '06 12 34'))
  assert.ok(L.reservationMatches(r, { film: { title: 'Dune' } }, 'dune'))
  assert.ok(!L.reservationMatches(r, null, 'martin'))
  const list = [{ status: 'active', stock_id: 's1', quantity: 2 }, { status: 'sold', stock_id: 's1', quantity: 1 }, { status: 'active', stock_id: 's2', quantity: 1 }]
  assert.equal(L.reservedQty(list, 's1'), 2)
  assert.equal(L.addDays('2026-12-28', 7), '2027-01-04')
  assert.equal(L.availability({ status: 'published', available_from: '2026-12-01', stocks: [{ quantity: 2 }] }, '2026-11-20'), 'upcoming')
  assert.ok(L.isPubliclyVisible({ status: 'published', stocks: [{ id: 's1', quantity: 2, format_id: 1 }] }, new Set([1]), list) === false)
})

test('catalogue papier et classeur : pages à ajouter / à retirer', () => {
  const F = (t) => ({ id: t, title: t, release_year: 2020 })
  const mk = (id, title, qty, o = {}) => ({ id, film: F(title), reference_code: `AF-${id}`, status: 'published', prices: [], stocks: [{ id: `s${id}`, format_id: 1, location_id: 'l', quantity: qty }], binder_added_at: null, ...o })
  const list = [mk('1', 'Zorro', 2), mk('2', 'Alien', 0, { binder_added_at: 'x' }), mk('3', 'Barbie', 3, { binder_added_at: 'x' }), mk('4', 'Cars', 1, { status: 'hidden', binder_added_at: 'x' }), mk('5', 'Dune', 0)]
  assert.deepEqual(L.catalogueVisuals(list).map((v) => v.film.title), ['Barbie', 'Zorro'])
  const t = L.binderTodo(list)
  assert.deepEqual(t.toAdd.map((v) => v.id), ['1'])
  assert.deepEqual(t.toRemove.map((v) => v.id), ['2', '4'])
  const fm = [{ id: 1, label: 'Petit format', sort_order: 1, default_price_cents: 800 }, { id: 2, label: 'Grand format', sort_order: 2, default_price_cents: 1500 }]
  assert.deepEqual(L.catalogueFormats(mk('9', 'X', 1, { prices: [{ format_id: 1, price_cents: 1000 }] }), fm), [{ label: 'Petit format', price: 1000 }])
  // Tout est réservé → pas de page au catalogue, et la page déjà au classeur est à retirer
  const resa = [{ status: 'active', stock_id: 's3', quantity: 3 }, { status: 'active', stock_id: 's1', quantity: 1 }, { status: 'sold', stock_id: 's1', quantity: 1 }]
  assert.deepEqual(L.catalogueVisuals(list, resa).map((v) => v.film.title), ['Zorro'])
  assert.ok(!L.inCatalogue(list[2], resa) && L.inCatalogue(list[0], resa))
  assert.deepEqual(L.binderTodo(list, resa).toRemove.map((v) => v.id), ['2', '3', '4'])
  const two = mk('8', 'Y', 0, { stocks: [{ id: 'a', format_id: 1, quantity: 1 }, { id: 'b', format_id: 2, quantity: 2 }] })
  assert.deepEqual(L.catalogueFormats(two, fm, [{ status: 'active', stock_id: 'a', quantity: 1 }]), [{ label: 'Grand format', price: 1500 }])
})

test('caisse : totaux, espèces / carte, employés, prix modifiés, vendeurs', () => {
  const mv = (who) => ({ actor_name: who, film_title: 'Dune', visual_ref: 'AF-0001', format_label: 'Petit format' })
  const sales = [
    { quantity: 1, unit_price_cents: 1200, list_price_cents: 1200, total_cents: 1200, buyer: 'customer', payment: 'cash', movement: mv('Léa'), created_at: '2026-11-30T10:00:00Z' },
    { quantity: 2, unit_price_cents: 900, list_price_cents: 1200, total_cents: 1800, buyer: 'employee', payment: 'card', price_note: 'Prix employé', movement: mv('Tom'), created_at: '2026-11-30T11:00:00Z' },
    { quantity: 1, unit_price_cents: 2000, list_price_cents: null, total_cents: 2000, buyer: 'customer', payment: 'card', movement: mv('Léa'), created_at: '2026-11-30T12:00:00Z' },
  ]
  const t = L.salesSummary(sales)
  assert.equal(t.total, 5000); assert.equal(t.cash, 1200); assert.equal(t.card, 3800)
  assert.equal(t.copies, 4); assert.equal(t.count, 3)
  assert.equal(t.employee, 1800); assert.equal(t.employeeCount, 2)
  assert.equal(t.changed, 1); assert.equal(t.gap, 600)
  assert.deepEqual(t.bySeller.map((s) => [s.name, s.total, s.changed]), [['Léa', 3200, 0], ['Tom', 1800, 1]])
  assert.ok(L.priceChanged(sales[1]) && !L.priceChanged(sales[0]) && !L.priceChanged(sales[2]))
  const csv = L.salesCsv(sales)
  assert.ok(csv.startsWith('﻿Date;Heure;Film'))
  assert.ok(csv.includes('12,00;9,00;18,00;Carte;Employé;Prix employé;Tom'))
})

test('caisse : périodes à l’heure de Paris, sorties à vérifier', () => {
  assert.equal(L.parisMidnightIso('2026-11-30'), '2026-11-29T23:00:00.000Z')   // hiver : UTC+1
  assert.equal(L.parisMidnightIso('2026-07-14'), '2026-07-13T22:00:00.000Z')   // été : UTC+2
  assert.equal(L.parisMidnightIso('2026-03-29'), '2026-03-28T23:00:00.000Z')   // jour du passage à l'heure d'été
  assert.deepEqual(L.cashPeriod('today', '2026-11-30'), { from: '2026-11-30', to: '2026-12-01', label: 'Aujourd’hui' })
  assert.deepEqual(L.cashPeriod('lastmonth', '2026-01-15'), { from: '2025-12-01', to: '2026-01-01', label: 'Mois dernier' })
  assert.deepEqual(L.cashPeriod('month', '2026-11-30'), { from: '2026-11-01', to: '2026-12-01', label: 'Ce mois-ci' })
  assert.equal(L.cashPeriod('all').from, null)
  assert.ok(L.needsReview({ delta: -1, reason: 'damaged', reviewed_at: null }))
  assert.ok(!L.needsReview({ delta: -1, reason: 'damaged', reviewed_at: 'x' }))
  assert.ok(!L.needsReview({ delta: -1, reason: 'sale', reviewed_at: null }))
  assert.ok(!L.needsReview({ delta: -2, reason: 'transfer', reviewed_at: null }))
  assert.ok(!L.needsReview({ delta: 3, reason: 'inventory_correction', reviewed_at: null }))
  assert.ok(L.needsReview({ delta: -3, reason: 'inventory_correction', reviewed_at: null }))
  assert.ok(L.matchRoute('/espace-interne/caisse').name === 'cash')
})

test('caisse : période personnalisée (dates incluses, inversées, vides)', () => {
  assert.deepEqual(L.cashPeriod('custom', '2026-11-30', { from: '2026-11-01', to: '2026-11-15' }),
    { from: '2026-11-01', to: '2026-11-16', last: '2026-11-15', label: 'Du 1 nov. 2026 au 15 nov. 2026' })
  assert.equal(L.cashPeriod('custom', '2026-11-30', { from: '2026-11-15', to: '2026-11-01' }).from, '2026-11-01')
  assert.equal(L.cashPeriod('custom', '2026-11-30', { from: '2026-11-20', to: '2026-11-20' }).label, 'Le 20 nov. 2026')
  assert.deepEqual(L.cashPeriod('custom', '2026-11-30', {}).from, '2026-11-01')
  assert.equal(L.cashPeriod('custom', '2026-11-30', { from: 'x', to: '' }).to, '2026-12-01')
})

test('statistiques : tops, genres, évolution, heures, sortie du film, stock, réservations, vitrine', () => {
  const film = (id, title, genres, rel) => ({ id, title, genres, release_date: rel, release_date_fr: rel })
  const dune = film('f1', 'Dune', ['Science-Fiction', 'Aventure'], '2026-10-01')
  const cars = film('f2', 'Cars', ['Animation'], '2006-06-14')
  const manu = film('f3', 'Film maison', [], null)
  const V = (id, f, extra = {}) => ({ id, film_id: f.id, film: f, reference_code: `AF-${id}`, status: 'published', created_at: '2026-01-01T10:00:00Z', stocks: [{ id: `s-${id}`, quantity: 0 }], ...extra })
  const visuals = [V('v1', dune, { stocks: [{ id: 's-v1', quantity: 4 }] }), V('v2', cars), V('v3', manu, { stocks: [{ id: 's-v3', quantity: 2 }] }), V('v4', dune, { available_from: '2026-12-20', stocks: [{ id: 's-v4', quantity: 5 }] })]
  const sale = (at, vid, f, qty, price, extra = {}) => ({ created_at: at, quantity: qty, unit_price_cents: price, list_price_cents: 1500, total_cents: qty * price, buyer: 'customer', payment: 'card',
    movement: { visual_id: vid, film_id: f.id, film_title: f.title, visual_ref: `AF-${vid}`, format_label: 'Grand format' }, ...extra })
  const sales = [
    sale('2026-11-07T19:30:00Z', 'v1', dune, 2, 1500),                       // samedi 20 h 30 Paris
    sale('2026-11-14T19:10:00Z', 'v1', dune, 1, 1000, { buyer: 'employee', payment: 'cash' }),
    sale('2026-11-20T15:00:00Z', 'v2', cars, 1, 1500),
    sale('2025-11-10T15:00:00Z', 'v2', cars, 2, 1500),                       // l'an dernier
  ]
  const arrivals = [{ visual_id: 'v1', delta: 6, created_at: '2026-10-28T10:00:00Z' }, { visual_id: 'v2', delta: 3, created_at: '2025-11-01T10:00:00Z' },
    { visual_id: 'v3', delta: 2, created_at: '2026-01-05T10:00:00Z' }, { visual_id: 'v4', delta: 5, created_at: '2026-11-25T10:00:00Z' }]
  const reservations = [
    { visual_id: 'v4', status: 'active', quantity: 2, created_at: '2026-11-26T10:00:00Z' },
    { visual_id: 'v1', status: 'sold', quantity: 1, created_at: '2026-11-02T10:00:00Z', closed_at: '2026-11-06T10:00:00Z' },
    { visual_id: 'v1', status: 'cancelled', quantity: 1, created_at: '2026-11-03T10:00:00Z', closed_at: '2026-11-08T10:00:00Z' },
  ]
  const views = [{ visual_id: 'v3', day: '2026-11-10', views: 7 }, { visual_id: 'v1', day: '2026-11-10', views: 3 }, { visual_id: 'v3', day: '2026-10-01', views: 50 }]
  const st = L.computeStats({ sales, visuals, arrivals, reservations, views, from: '2026-11-01', to: '2026-12-01', today: '2026-12-07' })
  assert.equal(st.kpis.copies, 4); assert.equal(st.kpis.revenue, 5500); assert.equal(st.kpis.avgPrice, 1375)
  assert.equal(st.kpis.discount, 500); assert.equal(st.kpis.employeeShare, 25); assert.equal(st.kpis.prevCopies, 2)
  assert.deepEqual(st.topFilms.map((f) => [f.label, f.copies]), [['Dune', 3], ['Cars', 1]])
  assert.deepEqual(st.genres.map((g) => [g.label, g.share]), [['Science-Fiction', 75], ['Animation', 25]])
  assert.equal(st.unit, 'day'); assert.equal(st.timeline.length, 30)
  assert.equal(st.timeline.find((t) => t.key === '2026-11-07').copies, 2)
  assert.equal(st.timeline.find((t) => t.key === '2026-11-10').prevCopies, 2)
  assert.equal(st.heat[5][20], 3)                        // deux samedis, 20 h (Paris)
  assert.deepEqual(L.parisWeekHour('2026-07-04T18:30:00Z'), { weekday: 5, hour: 20 })   // été : UTC+2
  assert.deepEqual(st.release.map((r) => r.copies), [0, 0, 3, 0, 1, 0])  // Dune : 1 à 3 mois ; Cars : plus d'un an
  assert.equal(st.stock.received, 17); assert.equal(st.stock.sold, 6)   // v1 : 3 vendues + 4 en stock > 6 entrées
  assert.deepEqual(st.stock.dormant.map((d) => [d.label, d.free]), [['Film maison', 2]])   // v4 « à venir » : jamais dormante
  assert.deepEqual(st.stock.quick.map((q) => q.label), [])                                // Cars : épuisée en plus d'un an
  assert.equal(st.reservations.total, 3); assert.equal(st.reservations.pickupRate, 50); assert.equal(st.reservations.avgWait, 4)
  assert.deepEqual(st.reservations.preRelease, [{ label: 'Dune', copies: 2 }])
  assert.equal(st.vitrine.total, 10)
  assert.deepEqual(st.vitrine.notBought.map((r) => [r.label, r.views]), [['Film maison', 7]])
  st.insights = st.insights.map((t) => t.replace(/\u00a0/g, ' '))   // espaces insécables
  assert.ok(st.insights[0].startsWith('4 affiches vendues') && /\+100 %/.test(st.insights[0]), st.insights[0])
  assert.ok(st.insights.some((t) => t.includes('« Dune » est le film le plus vendu')))
  assert.ok(st.insights.some((t) => t.includes('« Science-Fiction » représente 75 %')))
  assert.ok(st.insights.some((t) => t.includes('dort depuis plus de 90 jours')))
  // épuisée vite : tout vendu en moins de 30 jours
  const quick = L.computeStats({ sales: [sale('2026-11-20T15:00:00Z', 'v2', cars, 3, 1500)], visuals, arrivals: [{ visual_id: 'v2', delta: 3, created_at: '2026-11-10T10:00:00Z' }], today: '2026-12-07' })
  assert.deepEqual(quick.stock.quick.map((q) => [q.label, q.days]), [['Cars', 10]])
  // période « depuis le début » : pas de comparaison, découpage par mois si long
  const all = L.computeStats({ sales, visuals, arrivals, today: '2026-12-07' })
  assert.equal(all.kpis.hasPrev, false); assert.equal(all.unit, 'month'); assert.equal(all.kpis.copies, 6)
  assert.deepEqual(L.statsBuckets('2026-11-01', '2026-12-01').unit, 'day')
  assert.deepEqual(L.statsBuckets('2026-09-01', '2026-12-01').unit, 'week')
  assert.equal(L.statsBuckets('2026-09-01', '2026-12-01').keys[0], '2026-08-31')   // lundi
})

test('genres, décennies, filtres combinés, rangées de la vitrine, catalogue par genre', () => {
  const today = '2026-12-18'
  const g = (id, title, genres, o = {}) => pub({ visual_id: id, film_id: id, title, genres, ...o })
  const cat = [
    g('dune', 'Dune 3', ['Science-Fiction', 'Aventure'], { release_date: '2026-12-16', release_date_fr: '2026-12-16', release_year: 2026, upcoming: true, added_at: '2026-12-10' }),
    g('alien', 'Alien', ['Horreur', 'Science-Fiction'], { release_date: '1979-05-25', release_date_fr: '1979-09-12', release_year: 1979, added_at: '2026-02-01' }),
    g('shining', 'Shining', ['Horreur'], { release_year: 1980, added_at: '2026-03-01', formats: [{ format_id: 2, code: 'large', label: 'Grand format' }] }),
    g('cars', 'Cars', ['Animation', 'Familial'], { release_date: '2006-06-14', release_year: 2006, added_at: '2026-04-01' }),
    g('maison', 'Film maison', [], { added_at: '2026-05-01' }),
    g('wish', 'Wish', ['Animation'], { release_date: '2026-03-01', release_date_fr: '2026-02-20', release_year: 2026, added_at: '2026-06-01' }),
  ]
  // Genres : « Autres » si aucun, principal = le premier ; décennies
  assert.deepEqual(L.genresOf({ genres: [] }), ['Autres'])
  assert.equal(L.primaryGenre({ genres: ['Horreur', 'Science-Fiction'] }), 'Horreur')
  assert.equal(L.decadeOf({ release_year: 1979 }), 1970)
  assert.equal(L.decadeLabel(1980), 'Années 80'); assert.equal(L.decadeLabel(2010), 'Années 2010')
  assert.ok(L.isRecentRelease({ release_date_fr: '2026-02-20' }, today) && !L.isRecentRelease({ release_date: '2006-06-14' }, today))
  // Tri par défaut : films les plus récents (date de sortie en France)
  assert.equal(L.DEFAULT_SORT, 'release-desc')
  assert.deepEqual(ids(L.filterCatalog(cat, { today })), ['dune', 'wish', 'cars', 'shining', 'alien', 'maison'])
  // Filtres : OU dans une rubrique, ET entre rubriques ; un film à plusieurs genres apparaît dans chacun
  assert.deepEqual(ids(L.filterCatalog(cat, { genres: ['Science-Fiction'], today })), ['dune', 'alien'])
  assert.deepEqual(ids(L.filterCatalog(cat, { genres: ['Horreur', 'Animation'], today })), ['wish', 'cars', 'shining', 'alien'])
  assert.deepEqual(ids(L.filterCatalog(cat, { genres: ['Horreur'], periods: ['1980'], today })), ['shining'])
  assert.deepEqual(ids(L.filterCatalog(cat, { genres: ['Horreur'], formats: ['large'], today })), ['shining'])
  assert.deepEqual(ids(L.filterCatalog(cat, { periods: ['recent'], today })), ['dune', 'wish'])
  assert.deepEqual(ids(L.filterCatalog(cat, { upcoming: true, today })), ['dune'])
  assert.deepEqual(ids(L.filterCatalog(cat, { genres: ['Autres'], today })), ['maison'])
  assert.deepEqual(ids(L.filterCatalog(cat, { format: 'upcoming', today })), ['dune'])   // anciens liens ?format=upcoming
  // Choix du panneau Filtres : seulement ce qui existe, avec le nombre d'affiches
  const fc = L.catalogFacets(cat, today)
  assert.deepEqual(fc.genres.map((x) => `${x.label}:${x.count}`), ['Animation:2', 'Aventure:1', 'Familial:1', 'Horreur:2', 'Science-Fiction:2', 'Autres:1'])
  assert.deepEqual(fc.periods.map((x) => `${x.value}:${x.count}`), ['recent:2', '2020:2', '2000:1', '1980:1', '1970:1'])
  assert.equal(fc.upcoming, 1)
  // Rangées : bientôt, récentes, arrivées, genres (≥ minGenre), classiques
  const rows = L.vitrineRows(cat, { today, recentCount: 3, minGenre: 2 })
  assert.deepEqual(rows.map((r) => r.key), ['upcoming', 'recent', 'new', 'genre:Animation', 'genre:Horreur', 'genre:Science-Fiction', 'classics'])
  assert.deepEqual(ids(rows[2].items), ['dune', 'wish', 'maison'])
  assert.deepEqual(rows[4].more, { genre: 'Horreur' })
  assert.deepEqual(rows[6].more, { periode: '1980,1970' })
  assert.deepEqual(L.vitrineRows(cat, { today, showRecent: false, minGenre: 4 }).map((r) => r.key), ['upcoming', 'recent'])
  assert.equal(L.vitrineRows(cat, { today, max: 1, minGenre: 2 })[3].items.length, 1)
  // Catalogue papier : par genre principal (A → Z, « Autres » à la fin), puis du plus récent au plus ancien ; impression d'une partie
  const F = (id, title, genres, o = {}) => ({ id, film: { id, title, genres, ...o }, reference_code: `AF-${id}`, status: 'published', prices: [], stocks: [{ id: `s${id}`, format_id: 1, location_id: 'l', quantity: 1 }], binder_added_at: null })
  const adm = [F('1', 'Shining', ['Horreur'], { release_year: 1980 }), F('2', 'Zombi', [], { release_year: 1978 }), F('3', 'Alien', ['Horreur', 'Science-Fiction'], { release_date_fr: '1979-09-12' }),
    F('4', 'Cars', ['Animation'], { release_date: '2006-06-14' }), F('5', 'Smile 3', ['Horreur'], { release_date_fr: '2026-10-01' })]
  assert.deepEqual(L.catalogueVisuals(adm).map((v) => v.film.title), ['Cars', 'Smile 3', 'Shining', 'Alien', 'Zombi'])
  assert.deepEqual(L.catalogueSections(L.catalogueVisuals(adm)), [{ genre: 'Animation', count: 1 }, { genre: 'Horreur', count: 3 }, { genre: 'Autres', count: 1 }])
  assert.deepEqual(L.catalogueVisuals(adm, [], { genres: ['Horreur'] }).map((v) => v.id), ['5', '1', '3'])
  assert.deepEqual(L.binderTodo(adm).toAdd.map((v) => v.id), ['4', '5', '1', '3', '2'])
  // Stock (administration) : filtres genre et décennie
  assert.deepEqual(L.filterAdminVisuals(adm, { genre: 'Science-Fiction' }).map((v) => v.id), ['3'])
  assert.deepEqual(L.filterAdminVisuals(adm, { decade: '1970' }).map((v) => v.id).sort(), ['2', '3'])
  assert.deepEqual(L.filterAdminVisuals(adm, { genre: 'Autres' }).map((v) => v.id), ['2'])
})
