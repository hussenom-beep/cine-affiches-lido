# Affiches Le Lido · Guide de mise en service

Ce guide suit l'ordre exact dans lequel faire les choses. Compte environ **1 h 30** la première fois.
Chaque étape dépend des précédentes : ne saute pas d'étape.

---

## Ce que contient le dossier

| Fichier / dossier | À quoi il sert |
|---|---|
| `index.html` | **Toute l'application** : vitrine publique, connexion, administration (un seul fichier). |
| `api/` | Petites fonctions serveur exécutées par Vercel : clé TMDB, invitations, premier compte, miniatures du PDF, remise à zéro, vérification du mot de passe. |
| `supabase/01_schema.sql` | Création de la base de données et de toutes les règles de sécurité. |
| `supabase/02_storage.sql` | Création de l'espace de stockage des photos et du logo. |
| `supabase/03_maintenance.sql` | Remise à zéro pour la période de test (historique, stock, tout). |
| `supabase/04_retirer_remise_a_zero.sql` | À exécuter à la livraison pour retirer définitivement la remise à zéro. |
| `supabase/06_secours_double_auth.sql` | Secours : retirer la double authentification d'un compte (téléphone ET clé de secours perdus). |
| `vercel.json` | Adresses (`/espace-interne`…), en-têtes de sécurité et rappel quotidien des notifications pour Vercel. |
| `sw.js`, `manifest.webmanifest`, `icons/` | Appli sur l'écran d'accueil et notifications (espace interne uniquement). |
| `.env.example` | Liste des réglages à saisir dans Vercel (sans aucun secret). |
| `package.json`, `.vercelignore`, `.gitignore` | Fichiers techniques nécessaires au déploiement. |
| `scripts/`, `tests/` | Outils de test (facultatifs, non publiés en ligne). |

Tu vas créer **4 comptes gratuits** : GitHub, Supabase, Vercel et TMDB (si le cinéma n'a pas déjà une clé utilisable).
Prépare un endroit sûr (gestionnaire de mots de passe) pour noter les clés : certaines sont **secrètes**.

---

## Étape 1 — Créer le projet Supabase (la base de données)

1. Va sur **https://supabase.com** → **Start your project** → crée un compte (le plus simple : « Continue with GitHub » après l'étape 7, ou avec ton e-mail).
2. Clique sur **New project**.
   - **Organization** : celle proposée (ton nom).
   - **Project name** : `cine-affiches-lido`.
   - **Database Password** : clique sur **Generate a password** et note-le (tu n'en auras presque jamais besoin, mais garde-le).
   - **Region** : **Europe (Paris)** ou une région « West EU ».
   - Offre : **Free**.
3. Clique sur **Create new project** et attends 1 à 2 minutes.

> Bon à savoir : un projet gratuit Supabase est mis en pause s'il n'a presque aucune activité pendant une semaine (tu reçois un e-mail avant). Les visites de la vitrine suffisent en général à l'éviter ; sinon, un clic sur **Restore** dans le tableau de bord le relance sans perte de données.

## Étape 2 — Installer la base de données

1. Dans le menu de gauche de Supabase, clique sur **SQL Editor**.
2. Clique sur **New query** (ou le bouton **+**).
3. Ouvre le fichier `supabase/01_schema.sql` avec un éditeur de texte (Bloc-notes, TextEdit…), **sélectionne tout** (Ctrl/Cmd + A), **copie**, puis **colle** dans l'éditeur Supabase.
4. Clique sur **Run** (en bas à droite). Le message attendu est **« Success. No rows returned »**.
   - Si Supabase affiche un avertissement « destructive operation » : c'est normal (le script contient des `drop policy if exists` qui ne suppriment aucune donnée) → **Run this query**.
5. Recommence avec **une nouvelle requête** pour `supabase/02_storage.sql` → **Run** → « Success ».
6. Pendant la période de test : fais de même avec `supabase/03_maintenance.sql` (remise à zéro, voir plus bas).

Vérification : menu **Table Editor** → tu dois voir les tables `admin_profiles`, `films`, `formats`, `locations`, `poster_visuals`, `prices`, `stocks`, `stock_movements`, `app_settings`. La table `formats` contient déjà « Petit format » et « Grand format ».

## Étape 3 — Vérifier l'espace des photos

1. Menu **Storage** → tu dois voir un bucket nommé **`posters`** marqué **Public**.
2. Rien d'autre à faire : le script a déjà fixé les règles (5 Mo maximum, images JPEG/PNG/WebP, envoi et suppression réservés aux administrateurs). « Public » signifie seulement que les photos s'affichent dans la vitrine ; personne ne peut lister, envoyer ou supprimer des fichiers.

## Étape 4 — Récupérer les clés Supabase

Menu **Project Settings** (roue dentée en bas à gauche) → **API Keys** (tu peux aussi passer par le bouton **Connect** en haut).

Note ces trois informations :

| Ce que tu notes | Où le trouver | Nom de la variable plus tard |
|---|---|---|
| L'adresse du projet, du type `https://abcdefgh.supabase.co` | **Project Settings → Data API** (champ « Project URL ») ou bouton **Connect** | `SUPABASE_URL` |
| La clé **publishable** (`sb_publishable_…`) — publique | **API Keys** | `SUPABASE_ANON_KEY` |
| La clé **secret** (`sb_secret_…`) — **SECRÈTE** | **API Keys** → bouton **Reveal** | `SUPABASE_SERVICE_ROLE_KEY` |

> Si ton projet affiche encore l'onglet **Legacy API keys**, les anciennes clés `anon` (publique) et `service_role` (secrète) fonctionnent aussi : l'application accepte les deux formats. Supabase remplace progressivement les anciennes clés : préfère `sb_publishable_…` et `sb_secret_…`.
>
> **Ne mets jamais la clé secrète dans `index.html`, dans un e-mail ou dans un message.** Elle ne servira que dans Vercel.

## Étape 5 — Configurer la connexion (Supabase Auth)

1. Menu **Authentication** → **Sign In / Providers** (ou **Providers**) :
   - **Email** doit être activé.
   - Désactive **Allow new users to sign up** (personne ne peut créer de compte tout seul ; les invitations continuent de fonctionner).
   - Clique sur **Save**.
2. On reviendra sur **URL Configuration** à l'étape 9, quand tu connaîtras l'adresse du site.

## Étape 6 — Configurer les e-mails (invitations et mot de passe oublié)

**Indispensable** : le service d'e-mail fourni par Supabase n'envoie qu'aux adresses des membres de ton équipe Supabase, et seulement environ **2 e-mails par heure**. Pour inviter l'adresse du cinéma et récupérer un mot de passe de façon fiable, il faut un serveur d'envoi (SMTP).

Exemple avec **Brevo** (offre gratuite, entreprise française) — tout autre fournisseur SMTP convient (Resend, Postmark, Mailjet, ou le SMTP de la messagerie du cinéma) :

1. Crée un compte sur **https://www.brevo.com**.
2. Dans Brevo : **Paramètres → Expéditeurs, domaines et IP dédiées** → ajoute l'adresse expéditrice (par exemple l'adresse du cinéma) et valide-la. Idéalement, authentifie aussi le **domaine** (Brevo te donne des enregistrements DNS à ajouter chez l'hébergeur du nom de domaine) : les e-mails arriveront moins souvent dans les indésirables.
3. Dans Brevo : **SMTP & API** → onglet **SMTP** → note le **serveur** (`smtp-relay.brevo.com`), le **port** (`587`), l'**identifiant** et génère une **clé SMTP** (le mot de passe).
4. Dans Supabase : **Authentication → Emails → SMTP Settings** → active **Enable custom SMTP** et remplis :
   - **Sender email** : l'adresse validée chez Brevo ; **Sender name** : `Affiches Le Lido`
   - **Host** : `smtp-relay.brevo.com` ; **Port** : `587` ; **Username** : l'identifiant Brevo ; **Password** : la clé SMTP
   - **Save**.
5. Facultatif mais conseillé : **Authentication → Emails → Templates** :
   - **Invite user** → objet : `Invitation — Espace interne Affiches Le Lido` ; dans le message, garde absolument le lien `{{ .ConfirmationURL }}`. Exemple :
     `<h2>Vous êtes invité(e) à gérer les affiches du cinéma Le Lido</h2><p><a href="{{ .ConfirmationURL }}">Activer mon compte et choisir mon mot de passe</a></p>`
   - **Reset password** → objet : `Réinitialisation de votre mot de passe — Affiches Le Lido` ; garde `{{ .ConfirmationURL }}`.

## Étape 7 — Créer la clé TMDB

1. Va sur **https://www.themoviedb.org** → crée un compte (ou utilise celui du cinéma).
2. Menu de ton profil → **Paramètres** → **API** → demande une clé (formulaire « Developer » : décris l'usage, par exemple « Catalogue des affiches du cinéma Le Lido »).
3. Note le **Jeton d'accès en lecture à l'API** (« API Read Access Token », une longue chaîne commençant par `eyJ…`) → ce sera `TMDB_READ_ACCESS_TOKEN`.

> **Conditions d'utilisation** : l'accès gratuit à l'API TMDB est prévu pour un usage non commercial. La vitrine présente des affiches **en vente** : vérifie que l'autorisation TMDB dont le cinéma dispose déjà pour ses programmes couvre aussi ce site, ou demande à TMDB une licence adaptée. La mention d'attribution TMDB est déjà présente en bas de la vitrine. Sans clé TMDB, tout le reste fonctionne (ajout par photo).

## Étape 8 — Déposer les fichiers sur GitHub

1. Crée un compte sur **https://github.com**.
2. En haut à droite : **+** → **New repository**.
   - **Repository name** : `cine-affiches-lido` ; choisis **Private** ; coche **Add a README file** → **Create repository**.
3. Dans le dépôt : **Add file → Upload files**.
4. Décompresse l'archive sur ton ordinateur, ouvre le dossier `le-lido`, **sélectionne tout son contenu** (pas le dossier lui-même) et glisse-le dans la page GitHub.
   - Les fichiers commençant par un point (`.vercelignore`, `.gitignore`, `.env.example`) sont parfois masqués : sur Mac, **Cmd + Maj + .** les affiche ; sur Windows, **Affichage → Éléments masqués**. `.vercelignore` est important (il empêche de publier le SQL et les tests).
   - Vérifie que `index.html`, `vercel.json`, `package.json` et le dossier `api` sont **à la racine** du dépôt.
5. En bas : **Commit changes**.

## Étape 9 — Déployer sur Vercel

1. Va sur **https://vercel.com** → **Sign Up** → **Continue with GitHub**.
   > L'offre gratuite **Hobby** de Vercel est réservée à un usage personnel et non commercial. Pour la période de création et de tests, c'est adapté. Quand le site servira officiellement le cinéma, vérifie les conditions de Vercel : l'offre **Pro** (environ 20 $ par mois) peut être nécessaire.
2. **Add New… → Project** → à côté de `cine-affiches-lido`, clique sur **Import** (si le dépôt n'apparaît pas : **Adjust GitHub App Permissions** et autorise ce dépôt).
3. Écran **Configure Project** :
   - **Framework Preset** : **Other**.
   - **Root Directory** : laisse `./`.
   - **Build and Output Settings** : laisse tout vide / par défaut (il n'y a rien à compiler).
   - Ouvre **Environment Variables** et ajoute, une par une (**Key** = nom, **Value** = valeur) :

| Key | Value |
|---|---|
| `SUPABASE_URL` | l'adresse du projet (étape 4) |
| `SUPABASE_ANON_KEY` | la clé publishable `sb_publishable_…` |
| `SUPABASE_SERVICE_ROLE_KEY` | la clé secret `sb_secret_…` |
| `TMDB_READ_ACCESS_TOKEN` | le jeton TMDB (étape 7) |
| `SETUP_CODE` | un code que **tu inventes**, 12 caractères minimum (ex. `Lido-Affiches-2026!`). Il protège la création du premier compte. |

4. Clique sur **Deploy** et attends la fin (environ 1 minute) → **Continue to Dashboard**.
5. Note l'adresse du site affichée sous **Domains**, du type `https://cine-affiches-lido.vercel.app`.
6. **Retour dans Supabase** → **Authentication → URL Configuration** :
   - **Site URL** : `https://cine-affiches-lido.vercel.app` (ton adresse).
   - **Redirect URLs** → **Add URL** → `https://cine-affiches-lido.vercel.app/espace-interne/**` → **Save**.
   Sans cela, les liens d'invitation et de mot de passe oublié ne fonctionnent pas.

### Nom de domaine personnalisé (facultatif, à faire AVANT d'imprimer le QR code)
Si le cinéma veut une adresse comme `affiches-lelido.fr` :
1. Achète le domaine (OVH, Gandi, ou directement dans Vercel).
2. Vercel → ton projet → **Settings → Domains** → **Add** → saisis le domaine et suis les instructions DNS affichées.
3. Dans Vercel → **Settings → Environment Variables**, ajoute `PUBLIC_SITE_URL` = `https://affiches-lelido.fr`, puis **Deployments → … → Redeploy**.
4. Dans Supabase → **URL Configuration** : remplace le **Site URL** et ajoute `https://affiches-lelido.fr/espace-interne/**` aux **Redirect URLs**.

## Étape 10 — Créer TON compte principal

1. Ouvre `https://ton-adresse/espace-interne`.
2. La page de connexion affiche **« Première installation : créer le compte principal »** → clique dessus.
3. Remplis :
   - **Code d'initialisation** : le `SETUP_CODE` choisi à l'étape 9 ;
   - **Ton nom**, **ton adresse e-mail personnelle**, **ton mot de passe** (8 caractères minimum) deux fois.
4. **Créer le compte principal** → tu reviens sur la connexion → connecte-toi.
5. **Sécurisez votre compte** : active la double authentification (voir la section dédiée plus bas), puis le **tableau de bord** s'affiche.

C'est une opération unique : dès qu'un administrateur existe, la base de données refuse toute nouvelle initialisation, même avec le bon code. Tu peux ensuite supprimer la variable `SETUP_CODE` dans Vercel (**Settings → Environment Variables → … → Remove**).

> Solution de secours, si besoin : Supabase → **Authentication → Users → Add user → Create new user** (ton e-mail, ton mot de passe, coche **Auto Confirm User**), puis **SQL Editor** :
> ```sql
> insert into public.admin_profiles (user_id, email, role, status, activated_at)
> select id, email, 'owner', 'active', now() from auth.users where email = 'ton.adresse@exemple.fr';
> ```

## Étape 11 — Premiers réglages

Dans l'administration → **Réglages** :
1. **Formats et tarifs** : saisis le prix par défaut du petit et du grand format (ex. `8` et `15`). Ces prix n'apparaissent **jamais sur la vitrine en ligne** : uniquement sur le catalogue papier.
2. **Catalogue** : vérifie le nom, ajoute le **logo du cinéma** (PNG à **fond transparent**, couleurs claires ; « Affiches » reste écrit au-dessus), règle sa **taille** avec le curseur (50 à 200 %, aperçu sur fond noir), ajuste la phrase d'accueil.
3. **Emplacements** : crée tes zones (Réserve A, Carton 1, Armoire, Derrière la caisse…).

## Étape 12 — Vérifier les adresses

| Adresse | Ce que tu dois voir |
|---|---|
| `https://ton-adresse/` | La vitrine publique, **sans** aucun lien vers l'administration. |
| `https://ton-adresse/espace-interne` | La page de connexion (ou le tableau de bord si tu es connecté). |
| `https://ton-adresse/admin` | La vitrine (cette adresse n'est **pas** l'administration). |
| `https://ton-adresse/api/config` | Une ligne de texte avec ton adresse Supabase et la clé publique (normal : elles sont publiques). La clé secrète ne doit **pas** y figurer. |
| `https://ton-adresse/supabase/01_schema.sql` | La vitrine (le fichier SQL n'est pas publié). |

## Étape 13 — Tester les fonctions essentielles (15 minutes)

1. **Ajout TMDB** : **+ Ajouter** → tape « Mario » → choisis le film → parcours les visuels (français d'abord) → touche celui que tu possèdes → quantités + emplacement → **Enregistrer**. Ouvre la vitrine dans un autre onglet : l'affiche y est.
2. **Autre visuel** : **Ajouter un autre visuel de ce film** → choisis-en un second → les stocks restent séparés.
3. **Photo** (sur ton téléphone) : **+ Ajouter** → un film → **Ajouter ma propre affiche** → **Prendre une photo** → recadre → **Enregistrer**.
4. **Vente** : Accueil → recherche le film → bouton **−** sur la bonne ligne → **Vente** → vérifie le prix proposé → **Espèces** ou **Carte** → **Enregistrer la vente**. **Historique** : la vente apparaît avec ton nom et son montant ; **Caisse** : le total du jour.
5. **Rupture** : retire le dernier exemplaire → l'affiche disparaît de la vitrine (environ 1 minute, ou recharge la page) mais reste dans **Stock** avec le statut « Épuisée ». **Remettre en stock** → elle réapparaît.
6. **Déplacement** : fiche d'une affiche → **Déplacer** → choisis la quantité et l'emplacement d'arrivée → le total ne change pas.
7. **Inventaire** : **Inventaire PDF** → **Générer le PDF** → imprime une page pour vérifier.
8. **Mot de passe oublié** : déconnecte-toi → **Mot de passe oublié ?** → ouvre l'e-mail → choisis un nouveau mot de passe → reconnecte-toi.
9. **Sécurité** : sur ton téléphone en navigation privée, ouvre la vitrine : aucune quantité, aucun emplacement.
10. **Affiche à venir et réservation** : fiche d'une affiche → **En vente à partir du** (une date future) → **Réserver pour un client** (nom fictif, ton numéro) → vérifie la vitrine (« Bientôt ») et que la vente est bloquée → remets la date à aujourd'hui → **Réservations** → **Client prévenu** → **Retirée · vendre**.
11. **Double authentification** : déconnecte-toi puis reconnecte-toi : le code à 6 chiffres est demandé.

## Étape 14 — Créer le QR code pour les clients

À faire **une fois l'adresse définitive en place** (le QR code contient l'adresse du site).

1. Connecte-toi **depuis l'adresse définitive** → **Réglages → QR code de la vitrine**.
2. **Affichette à imprimer (PDF)** : une page A4 prête à afficher dans le hall (« Scannez ce code… »).
   Ou **QR code (PNG)** : l'image seule, à intégrer dans une affiche ou un programme.
3. Teste-le avec l'appareil photo de ton téléphone avant l'impression.

Le QR code ne changera plus, même après le transfert de l'administration au cinéma.

## Étape 15 — Inviter le compte du cinéma Le Lido

1. **Réglages → Comptes et rôles** (visible uniquement par le principal).
2. **Inviter un administrateur** → saisis l'adresse professionnelle du cinéma → **Envoyer l'invitation**.
   Le compte apparaît avec le statut **Invitation en attente**.
3. Le cinéma reçoit l'e-mail → clique sur le lien → arrive sur **« Bienvenue ! Activation de votre compte »** → saisit un nom (ex. « Cinéma Le Lido ») et choisit son mot de passe → **Activer mon compte**.
4. Chez toi, le statut passe à **Actif**. Si l'e-mail n'arrive pas : vérifie les indésirables, puis **Renvoyer**.

## Étape 16 — Transférer l'administration

1. Vérifie avec le cinéma qu'il se connecte bien sur `/espace-interne`.
2. **Comptes et rôles** → sur la ligne du cinéma → **Transférer le rôle principal**.
   - Case **« Rester également Principal »** : coche-la si tu veux garder tous tes droits pendant une période de transition. Sinon tu deviens **Administrateur** (caisse et réglages, sans les comptes).
   - **Transférer**. L'opération est immédiate et ne touche à **aucune** donnée (films, affiches, stocks, photos, emplacements, prix, historique, réglages).
3. Ensuite, au choix :
   - tu gardes ton compte comme **Administrateur** (pour aider au quotidien) ;
   - ou le cinéma (devenu principal) clique sur **Désactiver** sur ta ligne : ton accès est coupé immédiatement, ton historique reste visible.

Garde-fou : il est impossible de désactiver ou de retirer **le dernier** principal actif.

**Les trois rôles** (Réglages → Comptes et rôles ; le rôle se choisit à l'invitation et se change à tout moment sur la ligne du compte) :
- **Employé** (rôle par défaut) : affiches, stock, ventes (prix modifiable avec motif), réservations, impressions, historique **sans les montants** ; sortie sans vente avec motif obligatoire, signalée aux administrateurs.
- **Administrateur** : tout ce que fait un employé, plus la **Caisse** (montants, totaux, export), les notifications de vente, la vérification des sorties sans vente, les réglages de la vitrine et l'heure du rappel. **Ne gère pas** les comptes.
- **Principal** : tout ce que fait un administrateur, plus **les comptes et les rôles** (inviter, choisir le rôle, désactiver, retirer, réinitialiser la double authentification, transférer), la double authentification obligatoire, la remise à zéro et **les statistiques**. Un compte ne peut devenir Principal qu'une fois activé.

**Désactiver, retirer ou annuler ?**
- **Désactiver** : accès coupé tout de suite, le compte reste dans la liste ; **Réactiver** le rend d'un clic (même e-mail, même mot de passe, même double authentification). Pour une absence ou un saisonnier.
- **Retirer l'accès** : compte supprimé définitivement ; pour revenir, il faut une nouvelle invitation. L'historique garde son nom.
- **Annuler l'invitation** (personne qui n'a pas encore activé son compte) : le lien reçu par e-mail ne marche plus et la ligne disparaît. C'est ce qu'on utilise après une erreur d'adresse, puis on réinvite.

## Double authentification (code à 6 chiffres)

Obligatoire par défaut pour tous les comptes : les administrateurs ont accès aux numéros de téléphone des clients. **C'est la base de données elle-même qui refuse tout accès** tant que le code n'a pas été validé (pas seulement l'écran).

**Activation (une seule fois par compte, à la première connexion)**
1. Installe sur ton téléphone **Google Authenticator** ou **Microsoft Authenticator** (gratuits). Sur iPhone, l'app « Mots de passe » convient aussi.
2. L'application affiche **« Sécurisez votre compte »** :
   - **sur un téléphone** : bouton **« Ajouter à mon application d'authentification »** (l'application s'ouvre et enregistre le compte) ; sinon **Copier** la clé puis, dans l'application, **+ → Saisir une clé de configuration** ;
   - **sur un ordinateur** : scanne le **QR code** avec l'application du téléphone (**+ → Scanner un QR code**).
3. Saisis le code à 6 chiffres affiché → **Activer**.
4. **Note la clé de secours** (papier rangé en lieu sûr ou gestionnaire de mots de passe) : elle permet de retrouver les codes sur un nouveau téléphone.

**Ensuite** : le code est demandé à chaque **nouvelle connexion** (nouvel appareil, après « Se déconnecter »), pas à chaque ouverture : un appareil connecté avec « Rester connecté » ne le redemande pas.

**Téléphone perdu ou changé**
- Avec la clé de secours : ajoute-la dans l'application du nouveau téléphone (« Saisir une clé de configuration »).
- Encore connecté quelque part : **Réglages → Mon compte → Changer de téléphone**.
- Un autre compte : le principal clique sur **Réinitialiser la double authentification** (Comptes et rôles) ; à sa prochaine connexion, la personne active son nouveau téléphone.
- Dernier recours : ouvre `supabase/06_secours_double_auth.sql`, remplace l'adresse e-mail, colle-le dans **SQL Editor** → **Run**.

**La rendre facultative** : **Réglages → Mon compte → Obligatoire pour tous les comptes** (principal uniquement, code validé requis).

**Protège aussi les comptes techniques**, ce sont les vraies clés de la maison : active la double authentification sur **Supabase** (avatar → **Account preferences → Security**), **GitHub** (**Settings → Password and authentication**) et **Vercel** (**Account Settings → Authentication**).

## Affiches « à venir » et réservations clients

**Affiche reçue mais pas encore vendable** (film encore à l'affiche) : fiche de l'affiche → **En vente à partir du** → choisis la date (ou directement lors de l'ajout).
- Vitrine : badge **« Bientôt · dès le … »** + « Réservation possible en caisse » (ou « Toutes réservées »), filtre **Bientôt**.
- La **vente est impossible** avant cette date (bouton grisé, et refus par la base de données). Le passage en « Disponible » est automatique le jour J (heure de Paris).

**Réserver pour un client** (en caisse, au lieu du carnet papier) : fiche de l'affiche → **Réserver pour un client**, ou menu **Réservations → Nouvelle réservation**. Nom, téléphone, format/emplacement, quantité, note.
- On ne peut jamais réserver plus que les exemplaires **libres** ; les exemplaires réservés ne peuvent être ni vendus à quelqu'un d'autre, ni déplacés, ni retirés par une correction.
- **Délai de retrait** (Réglages → Réservations clients, 10 jours par défaut) : il démarre le jour où l'affiche est en vente.
- **Rappels** (tableau de bord + pastille sur le menu Réservations) : « Client à prévenir » quand l'affiche devient vendable, « À rappeler » quelques jours avant la fin du délai, « Délai dépassé » ensuite. Rien n'est annulé automatiquement : **Prolonger**, **Retirée · vendre** ou **Annuler et remettre en vente**.

**Données des clients**
- Visibles uniquement par les administrateurs connectés (jamais par la vitrine) ; numéro masqué dans les listes, affiché en appuyant sur l'œil.
- L'historique des ventes ne contient que le **numéro de réservation**, jamais le nom ni le téléphone.
- **Effacés automatiquement 30 jours** après la vente ou l'annulation ; bouton « Effacer les données du client maintenant » si un client le demande.
- RGPD : informe les clients (ex. « Votre numéro sert uniquement à vous prévenir pour votre affiche ; il est effacé après le retrait ») et note ce traitement dans le registre du cinéma (modèle de registre simplifié de la CNIL).

## Ventes, caisse et sorties sans vente

**Enregistrer une vente** : bouton **−** sur la bonne ligne → **Vente** (ou **Retirée · vendre** pour une réservation).
- Le **prix proposé** est celui de l'affiche (prix personnalisé, sinon prix du format dans les Réglages).
- **Vente pour** : **Client** ou **Employé** (même prix proposé, modifiable).
- Le prix peut être **changé**, mais alors **« Pourquoi ce prix ? »** est obligatoire (ex. prix employé, remise). L'écart reste enregistré.
- **Paiement** : **Espèces** ou **Carte**, obligatoire.
- Une vente sans prix ni paiement est impossible, même en contournant l'écran : la base de données la refuse.

**Sorties sans vente** (Affiche abîmée, Réservation interne, Autre, ou correction d'inventaire à la baisse) : un **motif écrit est obligatoire**. Quand un autre compte que le principal en fait une, elle apparaît sur l'accueil du principal (« sortie sans vente à vérifier ») et dans **Caisse**, jusqu'à ce qu'il clique sur **Vérifié**.

**Caisse** (menu **Caisse**, rôles **Administrateur et Principal uniquement**) :
- total encaissé, espèces, carte, nombre d'affiches vendues : aujourd'hui, hier, 7 jours, ce mois, mois dernier, depuis le début, ou **Dates…** pour choisir toi-même le premier et le dernier jour (inclus) ;
- ventes aux employés, prix modifiés (et écart total avec les prix prévus), total par vendeur ;
- détail de chaque vente, avec le motif quand le prix a été changé ;
- **Exporter (Excel)** : fichier CSV qui s'ouvre dans Excel (comptabilité, comparaison avec la caisse du cinéma).

**Confidentialité** : les montants sont rangés dans une table que la base ne montre qu'aux rôles Administrateur et Principal (avec double authentification). Les employés voient les mouvements dans l'historique, mais jamais les montants ni les totaux. Personne ne peut modifier ou effacer une vente ou un mouvement (seule la remise à zéro de la période de test, protégée par le mot de passe du principal, efface l'historique et les montants).

## Statistiques (Principal uniquement)

Menu **Plus → Statistiques**. Seul le compte **Principal** y a accès (même l'Administrateur ne la voit pas). Aucune statistique par vendeur.

**Mise en route (une seule fois)**
1. Supabase → **SQL Editor** → réexécute `supabase/01_schema.sql` (ajoute le compteur de la vitrine et la date de sortie en France des films).
2. Dans l'appli : **Statistiques** → si un encadré jaune indique « X films n'ont pas encore de date de sortie… », touche **Compléter depuis TMDB**. L'appli va chercher la date de sortie **en France** et les genres des films déjà enregistrés (par petits lots, tu peux laisser la page ouverte quelques secondes). Les nouveaux films ajoutés ensuite sont complétés automatiquement.

**Période** : 7 jours, ce mois, mois dernier, cette année, depuis le début, ou **Dates…** (premier et dernier jour inclus).

**Ce que tu y trouves**
- **À retenir** : quelques phrases qui résument la période (film le plus vendu, genre dominant, meilleur jour et créneau, affiches qui dorment…).
- **Chiffres clés** : affiches vendues, chiffre d'affaires, prix moyen, part des ventes aux employés, avec la comparaison par rapport à la période précédente.
- **Évolution** : ventes par jour, semaine ou mois selon la période ; **l'an dernier en pointillés** à la même époque.
- **Films et affiches les plus vendus**, **genres**, **formats**.
- **Jours et heures de vente** : un tableau où les cases les plus foncées montrent les moments où l'on vend le plus (heure de Paris).
- **Quand par rapport à la sortie du film** : avant la sortie, la semaine de la sortie, le premier mois, … plus d'un an après.
- **Santé du stock** : part vendue sur le total reçu, délai moyen entre l'arrivée et la vente, écoulement par genre, **affiches qui dorment** (plus de 90 jours sans vente) et **affiches épuisées vite** (en moins de 30 jours : à recommander).
- **Réservations** : combien sont retirées, annulées, en cours, délai moyen avant retrait, réservations faites avant la sortie du film.
- **Vitrine** : nombre de fiches ouvertes par les clients (QR code), affiches les plus regardées et celles **très regardées mais jamais vendues** (prix ou format à revoir ?). Le compteur est **anonyme** : il ne garde que « telle affiche, tel jour, tant de vues », sans adresse, sans appareil, sans cookie. Une même page ne compte une fiche qu'une fois.
- **Bilan PDF** : un résumé imprimable de la période choisie.

**Bilan du mois en notification** : le 1er de chaque mois, à l'heure du rappel des réservations, le Principal reçoit « Bilan de [mois] » (affiches vendues, chiffre d'affaires, film n° 1). En la touchant, la page Statistiques s'ouvre sur le mois dernier. Se règle dans **Réglages → Notifications → Bilan du mois**.

## Appli sur l'écran d'accueil et notifications

**Ce qui est notifié**
- **Administrateurs et principal** : chaque vente (montant, espèces ou carte, vendeur, ⚠️ si le prix a été modifié, avec le motif). Le vendeur ne reçoit pas la notification de sa propre vente.
- **Tous les comptes (employés compris)** : chaque jour à l'heure choisie (9 h par défaut), la liste des réservations dont l'affiche est disponible et dont le client n'a pas encore été prévenu. Le rappel revient tous les jours jusqu'à ce que quelqu'un touche **Client prévenu**.
- Les notifications ne contiennent jamais le nom ni le téléphone d'un client (elles s'affichent sur l'écran verrouillé).

**Préparation (une seule fois, Administrateur ou Principal)**
1. Supabase → **SQL Editor** → réexécute `supabase/01_schema.sql` (ajoute la table des appareils).
2. Dans l'appli : **Réglages → Notifications → Préparer les notifications**. Une fenêtre affiche 3 valeurs : `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (secrète), `CRON_SECRET` (secret).
3. Vercel → ton projet → **Settings → Environment Variables** → ajoute les 3 (Key = le nom, Value = la valeur copiée) → **Save**.
4. **Deployments** → **…** du dernier déploiement → **Redeploy**.
5. Vérifie : Vercel → ton projet → **Schedules** : une ligne `rappel-notifications` lance `/api/cron` **toutes les 15 minutes** (fonction « Schedules » de Vercel, en version bêta ; sur l'offre gratuite, chaque lancement part dans une fenêtre de 15 minutes, et la limite de 5 000 lancements par mois est largement suffisante : environ 3 000). Seul le premier passage après l'heure choisie envoie le rappel, une seule fois par jour.
6. **Heure du rappel** : **Réglages → Notifications → Heure du rappel « clients à prévenir »** (par demi-heure, de 6 h à 22 h, heure de Paris ; rôles Administrateur et Principal, vaut pour tout le monde). Le rappel arrive en général **dans la demi-heure qui suit** (ex. choisi 18 h 30 → entre 18 h 30 et 19 h). Si tu choisis une heure déjà passée et que le rappel du jour est déjà parti, le changement compte à partir du lendemain. Le bouton **Voir le rappel du jour sur cet appareil** te l'envoie tout de suite, à toi seul, pour vérifier.

**Activer sur chaque appareil** (chaque personne, sur son téléphone) : **Réglages → Notifications**.
- **iPhone** : les notifications ne fonctionnent que si l'appli est **ajoutée à l'écran d'accueil** (iOS 16.4 ou plus récent). L'appli affiche le tutoriel : Safari → **Partager** → **Sur l'écran d'accueil** → **Ajouter** → ouvrir **Affiches Lido** depuis l'icône → se connecter → **Activer**.
- **Android** : bouton **Installer l'application** (ou menu **⋮ → Installer l'application** dans Chrome), puis **Activer les notifications**.
- **Ordinateur** : bouton **Activer les notifications** directement.
- **Envoyer un essai** vérifie que tout marche ; on peut couper « Chaque vente » ou « Clients à prévenir » appareil par appareil.
- À la **déconnexion**, l'appareil arrête de recevoir les notifications de ce compte (pratique sur un ordinateur partagé à la caisse).

**Sécurité** : la clé privée des notifications reste dans Vercel ; l'appli ne l'enregistre nulle part. Le serveur n'envoie qu'aux services officiels de notification (Google, Apple, Mozilla, Microsoft) et seulement aux comptes actifs.

## Impressions : liste de stock et catalogue papier

**Liste de stock** (menu **Liste de stock**) : pour l'inventaire physique ou comme copie de secours. Tri **par emplacement** (regroupé, pratique pour faire le tour des rangements) ou **alphabétique** (avec la colonne Emplacement). Miniature d'environ 2 cm, stock (avec les exemplaires réservés) et une case **☐ Vu** à cocher. Aucun prix.

**Catalogue papier** (menu **Catalogue papier**) : un classeur au comptoir pour les clients qui n'utilisent pas le téléphone. Une page A4 par affiche **disponible** (au moins un exemplaire en stock **et non réservé** ; une affiche entièrement réservée ne sort pas) : l'affiche en grand, le titre, les formats disponibles **avec leur prix** (les seuls documents où les prix apparaissent), la référence à indiquer en caisse, la mention « Bientôt » pour les affiches à venir. Jamais les quantités. Fond blanc (économe en encre).
- **Tout le catalogue** (ordre alphabétique), **les pages manquantes du classeur**, ou **une seule affiche** (bouton « Page du catalogue » sur sa fiche).
- Après impression : bouton **Marquer comme ajoutée(s) au classeur**.
- **Rappels sur l'accueil** : « page à retirer du classeur » dès qu'une affiche n'est plus disponible (plus en stock, entièrement réservée, ou masquée), avec un bouton **Retirée** à valider ; « pages à imprimer et ajouter » quand une affiche arrive ou redevient disponible (ex. réservation annulée) (seulement une fois le classeur commencé).
- Couverture et sommaire : à faire à part (Canva…).

## Remise à zéro pendant la période de test

Dans **Réglages**, tout en bas, le principal voit **Remise à zéro (période de test)** (après exécution de `supabase/03_maintenance.sql`) :
- **Effacer l'historique** : les mouvements disparaissent, le stock ne bouge pas.
- **Vider le stock** : toutes les quantités à 0 et l'historique effacé ; les fiches des affiches restent.
- **Tout réinitialiser** : films, affiches, photos, stocks, prix personnalisés et historique effacés ; les références repartent à AF-0001. Réglages, logo, formats, tarifs par défaut, emplacements et comptes sont conservés.

Chaque action demande **le mot de passe du compte principal** (vérifié par le serveur : une session ouverte ne suffit pas) et de taper **EFFACER**. Les autres administrateurs ne voient pas cette zone.

**À la livraison** : SQL Editor → New query → colle `supabase/04_retirer_remise_a_zero.sql` → **Run**. La zone disparaît de l'application et plus personne ne peut effacer les données d'un coup. (Pour la remettre : réexécuter `03_maintenance.sql`.)

### À ne pas oublier : les comptes techniques
Le transfert ci-dessus concerne l'**application**. Les comptes **Supabase**, **Vercel**, **GitHub**, **TMDB** et **Brevo** restent à ton nom. Quand tu veux tout remettre au cinéma :
- **Supabase** : **Organization settings → Team → Invite** l'adresse du cinéma avec le rôle **Owner** (ou **Project Settings → General → Transfer project**).
- **Vercel** : **Settings → General → Transfer** (vers l'équipe du cinéma).
- **GitHub** : **Settings → Danger Zone → Transfer ownership** (ou ajoute le cinéma comme collaborateur).
- **TMDB / Brevo** : idéalement créés dès le départ avec l'adresse du cinéma ; sinon, change l'adresse du compte.

---

## En cas de problème

| Symptôme | Solution |
|---|---|
| « Configuration requise » sur le site | Variables `SUPABASE_URL` / `SUPABASE_ANON_KEY` absentes ou mal saisies dans Vercel → corrige → **Deployments → Redeploy**. |
| « Initialisation désactivée » | `SETUP_CODE` absent ou trop court dans Vercel → ajoute-le → **Redeploy**. |
| La recherche TMDB affiche une erreur de clé | `TMDB_READ_ACCESS_TOKEN` incorrect → corrige → **Redeploy**. |
| « Invitation impossible / SUPABASE_SERVICE_ROLE_KEY » | Clé secrète absente dans Vercel. |
| L'e-mail d'invitation n'arrive pas | Indésirables ; SMTP de l'étape 6 ; limite d'envoi Brevo ; **Renvoyer**. |
| Le lien de l'e-mail mène à une erreur | Ajoute `https://ton-adresse/espace-interne/**` dans Supabase → **URL Configuration → Redirect URLs** ; le lien expire après un délai : renvoie-le. |
| Le site est indisponible après quelques semaines | Le projet Supabase gratuit est en pause → tableau de bord Supabase → **Restore project**. |
| La vitrine ne se met pas à jour en direct | Réexécute `supabase/01_schema.sql` (il installe le signal « vitrine »). Sans temps réel, la vitrine s'actualise quand même toute seule toutes les 20 secondes et à chaque retour sur la page. |
| « Code incorrect ou expiré » à chaque essai | Saisis le code affiché **en ce moment** (il change toutes les 30 s) ; vérifie que l'heure du téléphone est réglée automatiquement. |
| « La double authentification n'est pas activée sur le serveur » | Supabase → **Authentication → Multi-Factor** (ou **Sign In / Providers**) : vérifie que **TOTP (App Authenticator)** est activé. |
| Téléphone perdu, pas de clé de secours, seul principal | `supabase/06_secours_double_auth.sql` (voir « Double authentification »). |
| « Les notifications ne sont pas encore préparées » | Les 2 clés `VAPID_…` manquent ou sont mal copiées dans Vercel → **Réglages → Notifications → Préparer** de nouveau, recopie les 3 valeurs → **Redeploy**. |
| Pas de notification sur iPhone | L'appli doit être ouverte **depuis l'icône de l'écran d'accueil** (pas depuis Safari) ; iOS 16.4 minimum ; Réglages de l'iPhone → Notifications → Affiches Lido → autoriser. |
| « Compléter depuis TMDB » affiche une erreur | Vérifie `TMDB_READ_ACCESS_TOKEN` dans Vercel ; recommence plus tard (TMDB limite le nombre de demandes). Les films déjà complétés ne sont pas refaits. |
| Pas de rappel « clients à prévenir » | Vercel → **Schedules** : `rappel-notifications` présent et activé ? `CRON_SECRET` bien ajouté puis **Redeploy** ? `01_schema.sql` réexécuté (heure du rappel) ? Le rappel n'est envoyé que s'il y a au moins un client à prévenir. |

## Pour une personne technique (facultatif)

```bash
npm run check                         # syntaxe de index.html et des fonctions /api
npm run test:logic                    # logique métier (extraite de index.html)
npm run test:api                      # fonctions serveur (Supabase/TMDB simulés)
npm i --no-save embedded-postgres pg && npm run test:db    # base réelle PostgreSQL : RLS, rôles, simultanéité
cp .env.example .env.local && npm run dev                  # site complet en local sur http://localhost:3000
```
