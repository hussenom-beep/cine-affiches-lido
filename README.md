# Affiches Le Lido

Catalogue public des affiches de films du cinéma Le Lido (accessible par QR code) et administration privée des stocks.

- **Vitrine publique** : `/` — recherche, tris, filtres par format, fiche détaillée, autres visuels du même film. Aucune quantité ni emplacement visible.
- **Administration** : `/espace-interne` — connexion Supabase, ajout d'affiches via TMDB (galerie de tous les visuels) ou par photo (recadrage), stocks par visuel × format × emplacement, ventes en deux gestes, déplacements, historique, inventaire PDF, réglages, gestion des administrateurs (invitations, rôles, transfert du rôle principal).

**Pour installer et mettre en ligne : lire `GUIDE-MISE-EN-SERVICE.md`.**

## Architecture

| Élément | Rôle |
|---|---|
| `index.html` | Toute l'interface (HTML, CSS, JavaScript) en un seul fichier. Bibliothèques chargées depuis jsDelivr en versions figées : supabase-js 2.117.3 ; pdfmake 0.2.23, Cropper.js 1.6.2 et qrcode-generator 1.4.4 chargés seulement quand on en a besoin. |
| `api/config.js` | Fournit au navigateur l'adresse Supabase et la clé **publique**. |
| `api/tmdb.js` | Accès à TMDB réservé aux administrateurs ; la clé TMDB reste côté serveur. |
| `api/admins.js` | Invitations, renvois, désactivation, retrait, réinitialisation de la double authentification (clé secrète Supabase côté serveur, réservé au principal). |
| `api/setup.js` | Création unique du premier administrateur principal (protégée par `SETUP_CODE`). |
| `api/account.js` | Revérifie le mot de passe actuel côté serveur avant un changement de mot de passe (sans rouvrir de session, la double authentification en cours est conservée). |
| `api/maintenance.js` | Remise à zéro : principal actif + mot de passe revérifié côté serveur + mot EFFACER. |
| `api/image.js` | Relais des miniatures pour l'inventaire PDF quand le serveur d'images refuse la lecture directe (réservé aux administrateurs, limité à TMDB et au stockage `posters`). |
| `supabase/01_schema.sql` | Tables, contraintes, index, fonctions atomiques de stock, rôles, politiques RLS. |
| `supabase/02_storage.sql` | Bucket `posters` et ses règles. |
| `supabase/03_maintenance.sql` | Remise à zéro (période de test) : `maintenance_reset`, exécutable uniquement avec la clé serveur. |
| `supabase/04_retirer_remise_a_zero.sql` | Supprime la remise à zéro (à la livraison). |
| `supabase/06_secours_double_auth.sql` | Secours : supprime les facteurs MFA d'un compte (`auth.mfa_factors`). |
| `vercel.json` | Réécritures (lien direct, actualisation), `noindex` sur `/espace-interne`, CSP et en-têtes de sécurité. |

Sécurité : tables inaccessibles aux visiteurs ; vitrine servie par deux fonctions SQL qui n'exposent ni quantité, ni emplacement, ni compte. Stock et historique modifiables uniquement par des fonctions SQL atomiques (verrou de ligne, quantité jamais négative, historique dans la même transaction). Rôles « principal » / « administrateur » vérifiés dans la base ; il reste toujours au moins un principal actif ; un compte désactivé perd l'accès immédiatement.

## Tests

```bash
npm run check          # syntaxe JavaScript (index.html + api)
npm run test:logic     # 22 tests : recherche, tris, filtres, stocks, caisse, statistiques…
npm run test:api       # 39 tests : fonctions serveur (accès, rôles, notifications, TMDB, bilan du mois)
npm i --no-save embedded-postgres pg && npm run test:db   # 168 tests sur un vrai PostgreSQL
# Navigateur (Playwright + Pillow) : voir l'en-tête de tests/e2e/e2e.py — 212 vérifications
```

## Double authentification, disponibilité et réservations (v3)

- **MFA (TOTP Supabase)** : `is_admin()` / `is_owner()` exigent `auth.jwt()->>'aal' = 'aal2'` quand `app_settings.require_mfa` (défaut `true`). Toutes les politiques RLS, les RPC et les fonctions `/api/*` en héritent. `my_admin_profile()` reste accessible en `aal1` (renvoie `mfa_required`) pour afficher l'écran d'activation ou de code.
- **Disponibilité** : `poster_visuals.available_from` ; `public.paris_today()` ; `_apply_stock_delta` refuse `sale` avant la date et toute baisse sous la quantité réservée. `get_public_catalog()` renvoie `available_from`, `upcoming`, et par format `free` (booléen, jamais de quantité).
- **Réservations** : table `reservations` (lecture admin, écriture uniquement via `create_reservation`, `update_reservation`, `complete_reservation`, `cancel_reservation`, `purge_reservations`, `set_reservation_settings`). Effacement des données personnelles 30 jours après clôture (appelé à l'ouverture de l'espace interne). L'historique ne garde que « Réservation n° X ».
- **Mise à jour d'une base existante** : réexécuter `01_schema.sql` (rejouable) puis `03_maintenance.sql` si la remise à zéro est installée.
- **Vitrine en direct** : déclencheurs « par instruction » sur `stocks`, `poster_visuals`, `films`, `prices`, `reservations`, `formats`, `app_settings` → `realtime.send({at}, 'catalogue', 'vitrine', private => true)` (erreurs ignorées : ne bloque jamais une vente). Politique `vitrine_listen` sur `realtime.messages` : lecture du seul sujet `vitrine` pour `anon`/`authenticated`, aucune écriture. Côté vitrine : abonnement au canal privé, regroupement des signaux (≥ 2 s entre deux rechargements), secours toutes les 20 s sans temps réel (120 s avec).
- **Impressions** : liste de stock (`inventoryDoc`, tri emplacement/alphabétique, case « Vu », sans prix) ; catalogue papier (`catalogueDoc`, une page A4 par affiche ayant un exemplaire libre (non réservé), prix uniquement ici — `get_public_catalog` n'envoie jamais de prix à la vitrine, hauteur de l'affiche ajustée pour tenir sur une page). Suivi du classeur : `poster_visuals.binder_added_at` + RPC `set_binder(uuid[], boolean)` ; rappels « à retirer » / « à ajouter » calculés par `binderTodo()`.
- **Ventes et caisse** : table `sales` (1 ligne par vente, liée à `stock_movements` ; prix encaissé, prix prévu, client/employé, espèces/carte, motif si prix changé) lisible **uniquement** par `is_manager()` (Administrateur et Principal, RLS), jamais écrite depuis le navigateur. Vente : `sell_stock(...)` ou `complete_reservation(p_id, prix, paiement, motif, acheteur)` → `_record_sale` (motif obligatoire si prix ≠ prix prévu ; `adjust_stock` refuse le motif `sale`). Sorties sans vente : motif obligatoire (`_apply_stock_delta`), `stock_movements.reviewed_at` / `reviewed_by_name`, validation par `review_movements(bigint[])` (Administrateur ou Principal) ; les sorties du principal sont vérifiées d'office, celles d'avant la mise à jour aussi. Page `/espace-interne/caisse` (Administrateur et Principal), export CSV.
- **Appli et notifications** : espace interne installable (`manifest.webmanifest`, `sw.js` portée `/espace-interne`, `icons/`), manifest ajouté seulement côté admin. Web Push sans dépendance (`api/_lib/webpush.js` : aes128gcm RFC 8291 + VAPID ES256 RFC 8292). Table `push_subscriptions` (RLS : lecture de ses appareils ; écriture via `save_push_subscription` / `delete_push_subscription` ; hôtes limités aux services officiels). `/api/notify` (`sales` : ventes des 15 dernières min, réservées atomiquement via `sales.notified_at`, envoyées aux principaux sauf au vendeur ; `test`). `/api/cron` (Vercel Schedules bêta, `*/15 * * * *`, `Europe/Paris`, `CRON_SECRET`) : n'agit que dans l'heure qui suit `reservation_notify_hour` / `reservation_notify_minute` (0 ou 30), une fois par jour (`reservation_notified_on`, réservé atomiquement) → rappel « clients à prévenir » + résumé des ventes non signalées. `/api/notify` `reservations-test` : aperçu sur les appareils du principal. Clés VAPID créées dans le navigateur du principal (WebCrypto) et collées dans Vercel.
- **Trois rôles** : `admin_role` = `owner` (Principal : comptes et rôles, `require_mfa`, remise à zéro), `manager` (Administrateur : `is_manager()` → caisse/`sales`, `review_movements`, `app_settings` ; trigger `guard_owner_settings` réserve `require_mfa` au principal), `admin` (Employé : `is_admin()`). Le nouveau rôle est comparé en `role::text` pour que `01_schema.sql` reste exécutable d'un bloc après `alter type … add value`. Invitation : `admin_record_invitation(p_role)` n'accepte que `admin` ou `manager`. Transfert : l'ancien principal devient `manager`.
- **Statistiques** (`/espace-interne/statistiques`, `is_owner()` seulement) : calculées dans le navigateur par `computeStats()` (fonction pure, testée) à partir de `sales` + `stock_movements`, des entrées de stock (`stock_in`), des réservations et des vues. Évolution comparée à l'an dernier, genres (`films.genres[0]`), heatmap jours × heures (heure de Paris), moment par rapport à `films.release_date_fr` (date de sortie FR TMDB, type 3 puis 2, sinon date principale — `api/_lib/tmdb.js`), écoulement, délai d'écoulement, affiches dormantes (> 90 j) et épuisées vite (< 30 j), réservations, phrases « À retenir », bilan PDF (pdfmake). Pas de statistiques par vendeur. `/api/films-sync` (principal) complète `release_date_fr`/genres des films existants par lots de 15 (`films.tmdb_synced_at`).
- **Compteur de la vitrine** : table `visual_views (visual_id, day, views)` sans aucune donnée personnelle, lecture `is_owner()` seulement ; écriture uniquement par `record_view(uuid)` (exécutable par `anon`, fiches publiées seulement, plafond 5000/jour). La vitrine ne compte une fiche qu'une fois par chargement de page.
- **Bilan du mois** : `/api/cron` le 1er du mois (dans le même créneau que le rappel), une fois (`app_settings.report_notified_month`, réservé atomiquement) → `monthlyReportMessage()` aux appareils `notify_report` des principaux.
