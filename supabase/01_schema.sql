-- ═══════════════════════════════════════════════════════════════════════
--  CINÉ AFFICHES — LE LIDO
--  Fichier 1/2 : tables, fonctions, sécurité (Row Level Security)
--
--  À coller en entier dans Supabase → SQL Editor → « New query » → Run.
--  Le script peut être relancé sans danger (il ne supprime aucune donnée).
-- ═══════════════════════════════════════════════════════════════════════

create schema if not exists extensions;
create extension if not exists unaccent with schema extensions;
create extension if not exists pg_trgm  with schema extensions;

-- ───────────────────────────────────────────────────────────────────────
-- Types
-- ───────────────────────────────────────────────────────────────────────
do $$ begin
  create type public.visual_status as enum ('published', 'hidden', 'archived');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.visual_source as enum ('tmdb', 'photo');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.movement_reason as enum (
    'stock_in',              -- Entrée de stock
    'sale',                  -- Vente
    'internal_reservation',  -- Réservation interne
    'return',                -- Retour
    'damaged',               -- Affiche abîmée
    'inventory_correction',  -- Correction d'inventaire
    'transfer',              -- Transfert d'emplacement
    'other'                  -- Autre
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.sale_buyer as enum ('customer', 'employee');   -- vente à un client / à un employé
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.payment_method as enum ('cash', 'card');       -- espèces / carte
exception when duplicate_object then null; end $$;

-- Trois rôles : 'owner' = Principal (gère les comptes et les rôles), 'manager' = Administrateur
-- (tout le reste, dont la caisse), 'admin' = Employé (stock, ventes, réservations, sans montants).
do $$ begin
  create type public.admin_role as enum ('owner', 'admin');
exception when duplicate_object then null; end $$;
alter type public.admin_role add value if not exists 'manager';
-- (Le nouveau rôle est comparé en texte — role::text — pour que ce script reste exécutable d'un seul bloc.)

do $$ begin
  create type public.admin_status as enum ('invited', 'active', 'disabled');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.reservation_status as enum ('active', 'sold', 'cancelled');  -- en cours / retirée (vendue) / annulée
exception when duplicate_object then null; end $$;

-- ───────────────────────────────────────────────────────────────────────
-- Utilitaires
-- ───────────────────────────────────────────────────────────────────────
create or replace function public.normalize_search(t text)
returns text language sql immutable parallel safe set search_path = ''
as $$ select lower(extensions.unaccent('extensions.unaccent'::regdictionary, coalesce(t, ''))) $$;

create or replace function public.touch_updated_at()
returns trigger language plpgsql set search_path = ''
as $$ begin new.updated_at := now(); return new; end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- ADMINISTRATEURS
-- Un compte Supabase n'a AUCUN droit tant qu'il n'a pas une ligne
-- « active » ici. Il n'existe pas d'inscription publique.
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists public.admin_profiles (
  user_id             uuid primary key references auth.users (id) on delete cascade,
  email               text not null,
  display_name        text,
  role                public.admin_role   not null default 'admin',
  status              public.admin_status not null default 'invited',
  invited_by          uuid,
  invited_at          timestamptz not null default now(),
  last_invite_sent_at timestamptz,
  activated_at        timestamptz,
  disabled_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index if not exists admin_profiles_email_unique on public.admin_profiles (lower(email));

drop trigger if exists admin_profiles_touch on public.admin_profiles;
create trigger admin_profiles_touch before update on public.admin_profiles
  for each row execute function public.touch_updated_at();

-- Double authentification : quand elle est obligatoire (réglage, activé par défaut), la session
-- doit avoir été validée par un code (« aal2 »). Sans cela, AUCUNE donnée n'est accessible :
-- la règle est appliquée par la base elle-même, pas seulement par l'écran.
create or replace function public.mfa_ok()
returns boolean language plpgsql stable security definer set search_path = ''
as $$ begin
  return coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      or not coalesce((select require_mfa from public.app_settings limit 1), true);
end $$;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = ''
as $$ select public.mfa_ok() and exists (select 1 from public.admin_profiles where user_id = auth.uid() and status = 'active') $$;

create or replace function public.is_owner()
returns boolean language sql stable security definer set search_path = ''
as $$ select public.mfa_ok() and exists (select 1 from public.admin_profiles where user_id = auth.uid() and status = 'active' and role = 'owner') $$;

create or replace function public.assert_admin()
returns void language plpgsql stable security definer set search_path = ''
as $$ begin
  if not public.is_admin() then
    raise exception 'Accès réservé aux administrateurs actifs.' using errcode = '42501';
  end if;
end $$;

-- Administrateur OU principal : caisse, montants, sorties à vérifier, réglages de la vitrine.
create or replace function public.is_manager()
returns boolean language sql stable security definer set search_path = ''
as $$ select public.mfa_ok() and exists (select 1 from public.admin_profiles where user_id = auth.uid() and status = 'active' and role::text in ('owner', 'manager')) $$;

create or replace function public.assert_manager()
returns void language plpgsql stable security definer set search_path = ''
as $$ begin
  if not public.is_manager() then
    raise exception 'Action réservée aux administrateurs (rôle Administrateur ou Principal).' using errcode = '42501';
  end if;
end $$;

create or replace function public.assert_owner()
returns void language plpgsql stable security definer set search_path = ''
as $$ begin
  if not public.is_owner() then
    raise exception 'Action réservée à l''administrateur principal.' using errcode = '42501';
  end if;
end $$;

-- Garde-fou : il reste toujours au moins un administrateur principal actif.
create or replace function public.ensure_active_owner()
returns trigger language plpgsql security definer set search_path = ''
as $$ begin
  if exists (select 1 from public.admin_profiles)
     and not exists (select 1 from public.admin_profiles where role = 'owner' and status = 'active') then
    raise exception 'Impossible : il doit toujours rester au moins un administrateur principal actif.'
      using errcode = '23514';
  end if;
  return null;
end $$;

drop trigger if exists admin_profiles_keep_owner on public.admin_profiles;
create trigger admin_profiles_keep_owner after update or delete on public.admin_profiles
  for each statement execute function public.ensure_active_owner();

-- Profil de l'utilisateur connecté (même invité ou désactivé : sert à l'affichage).
-- mfa_required : la double authentification est-elle obligatoire ? (avant d'avoir accès aux données)
drop function if exists public.my_admin_profile();
create or replace function public.my_admin_profile()
returns table (user_id uuid, email text, display_name text, role public.admin_role, status public.admin_status, mfa_required boolean)
language plpgsql stable security definer set search_path = ''
as $$ begin
  return query select a.user_id, a.email, a.display_name, a.role, a.status,
                      coalesce((select s.require_mfa from public.app_settings s limit 1), true)
                 from public.admin_profiles a where a.user_id = auth.uid();
end $$;

-- Activation par l'invité lui-même, après avoir choisi son mot de passe
-- p_display_name : le nom choisi sur la page d'activation, enregistré en même temps.
-- (La double authentification n'est pas encore en place à ce moment-là : elle est
--  demandée juste après ; c'est pourquoi le nom ne passe pas par update_my_display_name.)
drop function if exists public.activate_my_account();
create or replace function public.activate_my_account(p_display_name text default null)
returns public.admin_status language plpgsql security definer set search_path = ''
as $$
declare v public.admin_status;
begin
  update public.admin_profiles
     set status = 'active', activated_at = coalesce(activated_at, now()),
         display_name = coalesce(nullif(left(btrim(coalesce(p_display_name, '')), 80), ''), display_name)
   where user_id = auth.uid() and status = 'invited'
  returning status into v;
  if v is null then
    select status into v from public.admin_profiles where user_id = auth.uid();
  end if;
  if v is null then
    raise exception 'Aucune invitation pour ce compte.' using errcode = '42501';
  end if;
  return v;
end $$;

create or replace function public.update_my_display_name(p_name text)
returns void language plpgsql security definer set search_path = ''
as $$ begin
  perform public.assert_admin();
  update public.admin_profiles set display_name = nullif(btrim(p_name), '') where user_id = auth.uid();
end $$;

-- Enregistre (ou renouvelle) une invitation. Appelée par la fonction serveur
-- /api/admins avec le jeton de l'administrateur principal.
create or replace function public.admin_record_invitation(p_user_id uuid, p_email text, p_role public.admin_role default 'admin')
returns public.admin_status language plpgsql security definer set search_path = ''
as $$
declare v public.admin_status;
begin
  perform public.assert_owner();
  insert into public.admin_profiles (user_id, email, role, status, invited_by, invited_at, last_invite_sent_at)
  values (p_user_id, lower(btrim(p_email)),
          case when p_role::text = 'manager' then p_role else 'admin'::public.admin_role end,   -- jamais « principal » à l'invitation
          'invited', auth.uid(), now(), now())
  on conflict (user_id) do update
     set last_invite_sent_at = now()
   where public.admin_profiles.status = 'invited'
  returning status into v;
  if v is null then
    raise exception 'Ce compte est déjà administrateur.' using errcode = '23505';
  end if;
  -- Le rôle principal ne peut être donné qu'à un compte déjà activé (voir admin_set_role).
  return v;
end $$;

create or replace function public.admin_set_role(p_user_id uuid, p_role public.admin_role)
returns void language plpgsql security definer set search_path = ''
as $$
declare v public.admin_profiles%rowtype;
begin
  perform public.assert_owner();
  select * into v from public.admin_profiles where user_id = p_user_id for update;
  if not found then raise exception 'Administrateur introuvable.' using errcode = 'P0002'; end if;
  if p_role::text = 'owner' and v.status <> 'active' then
    raise exception 'Le compte doit être activé avant de recevoir le rôle principal.' using errcode = '22023';
  end if;
  update public.admin_profiles set role = p_role where user_id = p_user_id;
end $$;

create or replace function public.admin_set_status(p_user_id uuid, p_enabled boolean)
returns public.admin_status language plpgsql security definer set search_path = ''
as $$
declare v public.admin_status;
begin
  perform public.assert_owner();
  update public.admin_profiles
     set status = case when p_enabled then (case when activated_at is null then 'invited' else 'active' end)::public.admin_status
                       else 'disabled'::public.admin_status end,
         disabled_at = case when p_enabled then null else now() end
   where user_id = p_user_id
  returning status into v;
  if v is null then raise exception 'Administrateur introuvable.' using errcode = 'P0002'; end if;
  return v;
end $$;

create or replace function public.admin_remove(p_user_id uuid)
returns void language plpgsql security definer set search_path = ''
as $$ begin
  perform public.assert_owner();
  delete from public.admin_profiles where user_id = p_user_id;
  if not found then raise exception 'Administrateur introuvable.' using errcode = 'P0002'; end if;
end $$;

-- Transfert du rôle principal : atomique (les deux changements ou aucun).
create or replace function public.transfer_ownership(p_user_id uuid, p_keep_me_owner boolean default false)
returns void language plpgsql security definer set search_path = ''
as $$
declare v public.admin_profiles%rowtype;
begin
  perform public.assert_owner();
  if p_user_id = auth.uid() then
    raise exception 'Choisissez un autre administrateur.' using errcode = '22023';
  end if;
  select * into v from public.admin_profiles where user_id = p_user_id for update;
  if not found then raise exception 'Administrateur introuvable.' using errcode = 'P0002'; end if;
  if v.status <> 'active' then
    raise exception 'Ce compte doit d''abord accepter son invitation et se connecter.' using errcode = '22023';
  end if;
  update public.admin_profiles set role = 'owner' where user_id = p_user_id;
  if not p_keep_me_owner then
    update public.admin_profiles set role = 'manager' where user_id = auth.uid();   -- devient Administrateur
  end if;
end $$;

-- Première initialisation : réservée à la clé serveur (service_role), une seule fois.
create or replace function public.bootstrap_first_owner(p_user_id uuid, p_email text, p_display_name text default null)
returns void language plpgsql security definer set search_path = ''
as $$ begin
  if exists (select 1 from public.admin_profiles) then
    raise exception 'L''application est déjà initialisée.' using errcode = '42501';
  end if;
  insert into public.admin_profiles (user_id, email, display_name, role, status, activated_at, last_invite_sent_at)
  values (p_user_id, lower(btrim(p_email)), nullif(btrim(p_display_name), ''), 'owner', 'active', now(), null);
end $$;

create or replace function public.is_initialized()
returns boolean language sql stable security definer set search_path = ''
as $$ select exists (select 1 from public.admin_profiles) $$;

-- ═══════════════════════════════════════════════════════════════════════
-- CATALOGUE
-- ═══════════════════════════════════════════════════════════════════════
create table if not exists public.films (
  id               uuid primary key default gen_random_uuid(),
  tmdb_id          integer unique,
  title            text not null check (length(btrim(title)) > 0),
  original_title   text,
  release_date     date,
  release_year     smallint check (release_year between 1880 and 2200),
  overview         text,
  genres           text[] not null default '{}',
  runtime          integer check (runtime is null or runtime > 0),
  director         text,
  tmdb_poster_path text,
  search_text      text generated always as (
    public.normalize_search(title || ' ' || coalesce(original_title, '') || ' ' || coalesce(release_year::text, ''))
  ) stored,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
-- Statistiques : date de sortie en salles EN FRANCE (TMDB) et date de la dernière lecture des infos TMDB
alter table public.films add column if not exists release_date_fr date;
alter table public.films add column if not exists tmdb_synced_at timestamptz;
create index if not exists films_search_trgm_idx on public.films using gin (search_text extensions.gin_trgm_ops);
drop trigger if exists films_touch on public.films;
create trigger films_touch before update on public.films for each row execute function public.touch_updated_at();

create table if not exists public.formats (
  id                  integer generated always as identity primary key,
  code                text not null unique check (code ~ '^[a-z0-9_-]+$'),
  label               text not null check (length(btrim(label)) > 0),
  default_price_cents integer check (default_price_cents is null or default_price_cents >= 0),
  sort_order          integer not null default 0,
  is_active           boolean not null default true,
  created_at          timestamptz not null default now()
);
insert into public.formats (code, label, sort_order) values ('small', 'Petit format', 1), ('large', 'Grand format', 2)
on conflict (code) do nothing;

create table if not exists public.locations (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (length(btrim(name)) > 0),
  notes      text,
  sort_order integer not null default 0,
  is_active  boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists locations_name_unique on public.locations (lower(btrim(name)));

create sequence if not exists public.visual_ref_seq;

create table if not exists public.poster_visuals (
  id             uuid primary key default gen_random_uuid(),
  film_id        uuid not null references public.films (id) on delete restrict,
  reference_code text not null unique default ('AF-' || lpad(nextval('public.visual_ref_seq')::text, 4, '0')),
  label          text,
  source         public.visual_source not null,
  tmdb_file_path text,
  tmdb_language  text,
  image_path     text,
  thumb_path     text,
  status         public.visual_status not null default 'published',
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint poster_visuals_image_present check (
    (source = 'tmdb' and tmdb_file_path is not null) or (source = 'photo' and image_path is not null)
  )
);
create unique index if not exists poster_visuals_film_tmdb_unique on public.poster_visuals (film_id, tmdb_file_path) where tmdb_file_path is not null;
create index if not exists poster_visuals_film_idx on public.poster_visuals (film_id);
drop trigger if exists poster_visuals_touch on public.poster_visuals;
create trigger poster_visuals_touch before update on public.poster_visuals for each row execute function public.touch_updated_at();

-- Tarifs personnalisés (sinon : prix par défaut du format)
create table if not exists public.prices (
  visual_id   uuid not null references public.poster_visuals (id) on delete cascade,
  format_id   integer not null references public.formats (id) on delete restrict,
  price_cents integer not null check (price_cents >= 0),
  updated_at  timestamptz not null default now(),
  primary key (visual_id, format_id)
);

-- Stock = visuel × format × emplacement
create table if not exists public.stocks (
  id          uuid primary key default gen_random_uuid(),
  visual_id   uuid not null references public.poster_visuals (id) on delete restrict,
  format_id   integer not null references public.formats (id) on delete restrict,
  location_id uuid not null references public.locations (id) on delete restrict,
  quantity    integer not null default 0 check (quantity >= 0),
  updated_at  timestamptz not null default now(),
  unique (visual_id, format_id, location_id)
);
create index if not exists stocks_location_idx on public.stocks (location_id);

-- Historique immuable. Les libellés et l'auteur sont copiés : ils restent lisibles
-- même si un emplacement est renommé ou un administrateur supprimé.
create table if not exists public.stock_movements (
  id              bigint generated always as identity primary key,
  created_at      timestamptz not null default now(),
  stock_id        uuid not null references public.stocks (id) on delete restrict,
  visual_id       uuid not null references public.poster_visuals (id) on delete restrict,
  film_id         uuid not null references public.films (id) on delete restrict,
  format_id       integer not null references public.formats (id) on delete restrict,
  location_id     uuid not null references public.locations (id) on delete restrict,
  film_title      text not null,
  visual_ref      text not null,
  visual_label    text,
  format_label    text not null,
  location_name   text not null,
  quantity_before integer not null,
  delta           integer not null,
  quantity_after  integer not null check (quantity_after >= 0),
  reason          public.movement_reason not null,
  note            text,
  actor_id        uuid,
  actor_name      text not null,
  actor_email     text
);
create index if not exists movements_created_idx on public.stock_movements (created_at desc);

-- Sorties de stock SANS vente (abîmée, correction, réservation interne, autre) : le principal les
-- vérifie une par une. Une sortie faite par le principal lui-même est considérée comme vérifiée.
-- À la première installation de ce suivi, les sorties déjà enregistrées sont marquées comme vérifiées.
do $$ begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'stock_movements' and column_name = 'reviewed_at') then
    alter table public.stock_movements add column reviewed_at timestamptz;
    alter table public.stock_movements add column reviewed_by_name text;
    update public.stock_movements set reviewed_at = created_at, reviewed_by_name = 'Avant le suivi des sorties'
     where delta < 0 and reason not in ('sale', 'transfer');
  end if;
end $$;
create index if not exists movements_to_review_idx on public.stock_movements (created_at desc)
  where reviewed_at is null and delta < 0 and reason not in ('sale', 'transfer');

-- Montants encaissés : une ligne par vente, liée à son mouvement de stock.
-- Lisible UNIQUEMENT par l'administrateur principal (règle RLS plus bas) ;
-- écrite uniquement par les fonctions de vente (jamais directement depuis le navigateur).
create table if not exists public.sales (
  movement_id      bigint primary key references public.stock_movements (id) on delete cascade,
  created_at       timestamptz not null default now(),
  quantity         integer not null check (quantity > 0),
  unit_price_cents integer not null check (unit_price_cents between 0 and 1000000),  -- prix réellement encaissé, par affiche
  list_price_cents integer check (list_price_cents >= 0),                             -- prix prévu dans l'appli au moment de la vente
  total_cents      integer generated always as (quantity * unit_price_cents) stored,
  buyer            public.sale_buyer not null,
  payment          public.payment_method not null,
  price_note       text check (price_note is null or length(price_note) <= 300),      -- motif obligatoire si le prix a été changé
  constraint sales_changed_price_needs_note
    check (list_price_cents is null or unit_price_cents = list_price_cents or price_note is not null)
);
create index if not exists sales_created_idx on public.sales (created_at desc);
alter table public.sales add column if not exists notified_at timestamptz;   -- notification envoyée au principal
create index if not exists sales_to_notify_idx on public.sales (created_at) where notified_at is null;

-- Notifications sur les téléphones / ordinateurs des administrateurs (Web Push).
-- Une ligne par appareil. Seuls les services de notification officiels sont acceptés
-- (Google, Apple, Mozilla, Microsoft) : le serveur n'envoie jamais ailleurs.
create table if not exists public.push_subscriptions (
  endpoint            text primary key
    check (length(endpoint) <= 1000 and endpoint ~ '^https://(fcm\.googleapis\.com|android\.googleapis\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)/'),
  user_id             uuid not null references public.admin_profiles (user_id) on delete cascade,
  p256dh              text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}$'),
  auth                text not null check (auth ~ '^[A-Za-z0-9_-]{16,30}$'),
  device              text check (device is null or length(device) <= 80),
  notify_sales        boolean not null default true,   -- ventes (principal uniquement)
  notify_reservations boolean not null default true,   -- clients à prévenir (1 fois par jour)
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);
alter table public.push_subscriptions add column if not exists notify_report boolean not null default true;   -- bilan du mois (principal)

-- Statistiques : nombre de fois où chaque fiche d'affiche est ouverte sur la vitrine, par jour.
-- Aucune donnée personnelle (ni adresse IP, ni cookie) : un simple compteur.
create table if not exists public.visual_views (
  visual_id uuid not null references public.poster_visuals (id) on delete cascade,
  day       date not null,
  views     integer not null default 0 check (views >= 0),
  primary key (visual_id, day)
);
create index if not exists movements_visual_idx  on public.stock_movements (visual_id, created_at desc);

alter table public.poster_visuals add column if not exists available_from date;  -- en vente à partir de (vide = tout de suite)
alter table public.poster_visuals add column if not exists binder_added_at timestamptz;  -- page rangée dans le classeur papier (vide = pas dans le classeur)

create table if not exists public.app_settings (
  id                     boolean primary key default true check (id),
  catalog_name           text not null default 'Affiches',
  cinema_name            text not null default 'Le Lido',
  tagline                text not null default 'Découvrez les affiches de films disponibles au cinéma.',
  contact_note           text not null default 'Les affiches sont en vente à la caisse du cinéma.',
  logo_path              text,
  accent_color           text check (accent_color is null or accent_color ~ '^#[0-9a-fA-F]{6}$'),
  show_prices            boolean not null default true,
  show_recent            boolean not null default true,
  recent_count           integer not null default 8 check (recent_count between 0 and 24),
  pdf_include_thumbnails boolean not null default true,
  pdf_include_prices     boolean not null default false,
  updated_at             timestamptz not null default now()
);
alter table public.app_settings add column if not exists pickup_days   integer not null default 10;
alter table public.app_settings add column if not exists reminder_days integer not null default 3;
alter table public.app_settings add column if not exists require_mfa   boolean not null default true;
-- Notifications « clients à prévenir » : heure choisie par le principal (heure de Paris),
-- et jour du dernier envoi (un seul rappel par jour, même si plusieurs déclenchements).
alter table public.app_settings add column if not exists reservation_notify_hour smallint not null default 9;
-- Taille du logo dans la vitrine, en % de la taille normale (réglée par un administrateur)
alter table public.app_settings add column if not exists logo_scale smallint not null default 100;
do $$ begin
  alter table public.app_settings add constraint app_settings_logo_scale check (logo_scale between 50 and 200);
exception when duplicate_object then null; end $$;
alter table public.app_settings add column if not exists reservation_notify_minute smallint not null default 0;  -- 0 ou 30
alter table public.app_settings add column if not exists reservation_notified_on date;
alter table public.app_settings add column if not exists report_notified_month text;   -- dernier bilan mensuel envoyé (AAAA-MM)
do $$ begin
  alter table public.app_settings add constraint app_settings_notify_hour check (reservation_notify_hour between 0 and 23);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.app_settings add constraint app_settings_notify_minute check (reservation_notify_minute in (0, 30));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.app_settings add constraint app_settings_pickup_days_check check (pickup_days between 1 and 90);
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.app_settings add constraint app_settings_reminder_days_check check (reminder_days between 0 and 30);
exception when duplicate_object then null; end $$;
insert into public.app_settings (id) values (true) on conflict (id) do nothing;

-- Date du jour à Paris (bascule « Bientôt » → « Disponible » à minuit, heure française)
create or replace function public.paris_today()
returns date language sql stable set search_path = ''
as $$ select (now() at time zone 'Europe/Paris')::date $$;

-- ═══════════════════════════════════════════════════════════════════════
-- RÉSERVATIONS CLIENTS (saisies uniquement par les administrateurs, en caisse)
-- Données personnelles : nom + téléphone. Jamais visibles par la vitrine.
-- Effacés automatiquement 30 jours après la vente ou l'annulation.
-- ═══════════════════════════════════════════════════════════════════════
create sequence if not exists public.reservation_number_seq;
create table if not exists public.reservations (
  id             uuid primary key default gen_random_uuid(),
  number         integer not null default nextval('public.reservation_number_seq') unique,
  stock_id       uuid not null references public.stocks (id) on delete restrict,
  visual_id      uuid not null references public.poster_visuals (id) on delete restrict,
  format_id      integer not null references public.formats (id) on delete restrict,
  location_id    uuid not null references public.locations (id) on delete restrict,
  quantity       integer not null check (quantity between 1 and 99),
  customer_name  text check (customer_name is null or char_length(customer_name) between 1 and 80),
  customer_phone text check (customer_phone is null or customer_phone ~ '^\+?[0-9]{6,15}$'),
  note           text check (note is null or char_length(note) <= 300),
  status         public.reservation_status not null default 'active',
  due_date       date,          -- prolongation manuelle (vide = délai de retrait des réglages)
  notified_at    timestamptz,   -- client prévenu que l'affiche est disponible
  reminded_at    timestamptz,   -- client rappelé avant la fin du délai
  created_at     timestamptz not null default now(),
  created_by     uuid,
  created_by_name text,
  closed_at      timestamptz,
  closed_by_name text,
  purged_at      timestamptz,   -- nom / téléphone / note effacés
  updated_at     timestamptz not null default now(),
  constraint reservations_identity_while_active check (status <> 'active' or (customer_name is not null and customer_phone is not null))
);
create index if not exists reservations_stock_active_idx on public.reservations (stock_id) where status = 'active';
create index if not exists reservations_status_idx on public.reservations (status, created_at desc);
drop trigger if exists reservations_touch on public.reservations;
create trigger reservations_touch before update on public.reservations for each row execute function public.touch_updated_at();

create or replace function public._reserved_qty(p_stock_id uuid)
returns integer language sql stable set search_path = ''
as $$ select coalesce(sum(quantity), 0)::int from public.reservations where stock_id = p_stock_id and status = 'active' $$;
drop trigger if exists settings_touch on public.app_settings;
create trigger settings_touch before update on public.app_settings for each row execute function public.touch_updated_at();

-- ═══════════════════════════════════════════════════════════════════════
-- MOUVEMENTS DE STOCK ATOMIQUES
-- Verrou de ligne + mise à jour + historique dans la même transaction.
-- ═══════════════════════════════════════════════════════════════════════
create or replace function public._apply_stock_delta(
  p_visual_id uuid, p_format_id integer, p_location_id uuid,
  p_delta integer, p_reason public.movement_reason, p_note text
) returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_stock  public.stocks%rowtype;
  v_after  integer;
  v_visual public.poster_visuals%rowtype;
  v_film   text;
  v_format text;
  v_loc    text;
  v_actor  public.admin_profiles%rowtype;
begin
  if p_delta is null or p_delta = 0 then
    raise exception 'La quantité doit être différente de zéro.' using errcode = '22023';
  end if;
  select * into v_visual from public.poster_visuals where id = p_visual_id;
  if not found then raise exception 'Affiche introuvable.' using errcode = 'P0002'; end if;
  select label into v_format from public.formats where id = p_format_id;
  if not found then raise exception 'Format introuvable.' using errcode = 'P0002'; end if;
  select name into v_loc from public.locations where id = p_location_id;
  if not found then raise exception 'Emplacement introuvable.' using errcode = 'P0002'; end if;
  select title into v_film from public.films where id = v_visual.film_id;

  insert into public.stocks (visual_id, format_id, location_id, quantity)
  values (p_visual_id, p_format_id, p_location_id, 0)
  on conflict (visual_id, format_id, location_id) do nothing;

  select * into v_stock from public.stocks
   where visual_id = p_visual_id and format_id = p_format_id and location_id = p_location_id
   for update;

  v_after := v_stock.quantity + p_delta;
  if v_after < 0 then
    raise exception 'Stock insuffisant : % exemplaire(s) à cet emplacement.', v_stock.quantity using errcode = '23514';
  end if;
  -- Les exemplaires réservés pour des clients ne peuvent ni être vendus à quelqu'un d'autre,
  -- ni déplacés, ni retirés par une correction.
  if p_delta < 0 and v_after < public._reserved_qty(v_stock.id) then
    raise exception 'Impossible : % exemplaire(s) réservé(s) pour des clients à cet emplacement (% libre(s)).',
      public._reserved_qty(v_stock.id), greatest(v_stock.quantity - public._reserved_qty(v_stock.id), 0) using errcode = '23514';
  end if;
  -- Toute sortie sans vente doit être justifiée (le principal la vérifiera).
  if p_delta < 0 and p_reason not in ('sale', 'transfer') and nullif(btrim(coalesce(p_note, '')), '') is null then
    raise exception 'Indiquez le motif de cette sortie de stock (ex. affiche déchirée, erreur de comptage).' using errcode = '22023';
  end if;
  if p_reason = 'sale' and v_visual.available_from is not null and v_visual.available_from > public.paris_today() then
    raise exception 'Cette affiche n''est en vente qu''à partir du %.', to_char(v_visual.available_from, 'DD/MM/YYYY') using errcode = '23514';
  end if;

  update public.stocks set quantity = v_after, updated_at = now() where id = v_stock.id;

  select * into v_actor from public.admin_profiles where user_id = auth.uid();
  insert into public.stock_movements (
    stock_id, visual_id, film_id, format_id, location_id,
    film_title, visual_ref, visual_label, format_label, location_name,
    quantity_before, delta, quantity_after, reason, note, actor_id, actor_name, actor_email,
    reviewed_at, reviewed_by_name
  ) values (
    v_stock.id, p_visual_id, v_visual.film_id, p_format_id, p_location_id,
    v_film, v_visual.reference_code, v_visual.label, v_format, v_loc,
    v_stock.quantity, p_delta, v_after, p_reason, nullif(btrim(p_note), ''),
    auth.uid(), coalesce(v_actor.display_name, v_actor.email, 'Administrateur'), v_actor.email,
    case when p_delta < 0 and p_reason not in ('sale', 'transfer') and v_actor.role::text in ('owner', 'manager') and v_actor.status = 'active' then now() end,
    case when p_delta < 0 and p_reason not in ('sale', 'transfer') and v_actor.role::text in ('owner', 'manager') and v_actor.status = 'active'
         then coalesce(v_actor.display_name, v_actor.email) end
  );
  return v_after;
end $$;

create or replace function public.adjust_stock(
  p_visual_id uuid, p_format_id integer, p_location_id uuid,
  p_delta integer, p_reason public.movement_reason, p_note text default null
) returns integer
language plpgsql security definer set search_path = ''
as $$ begin
  perform public.assert_admin();
  if p_reason = 'transfer' then
    raise exception 'Utilisez la fonction de déplacement.' using errcode = '22023';
  end if;
  if p_reason = 'sale' then
    raise exception 'Une vente s''enregistre avec son prix et son moyen de paiement (bouton Vente).' using errcode = '22023';
  end if;
  return public._apply_stock_delta(p_visual_id, p_format_id, p_location_id, p_delta, p_reason, p_note);
end $$;

create or replace function public.set_stock_quantity(
  p_visual_id uuid, p_format_id integer, p_location_id uuid, p_quantity integer, p_note text default null
) returns integer
language plpgsql security definer set search_path = ''
as $$
declare v_current integer;
begin
  perform public.assert_admin();
  if p_quantity is null or p_quantity < 0 then
    raise exception 'La quantité ne peut pas être négative.' using errcode = '23514';
  end if;
  insert into public.stocks (visual_id, format_id, location_id, quantity)
  values (p_visual_id, p_format_id, p_location_id, 0)
  on conflict (visual_id, format_id, location_id) do nothing;
  select quantity into v_current from public.stocks
   where visual_id = p_visual_id and format_id = p_format_id and location_id = p_location_id for update;
  if v_current = p_quantity then return v_current; end if;
  return public._apply_stock_delta(p_visual_id, p_format_id, p_location_id, p_quantity - v_current, 'inventory_correction', p_note);
end $$;

-- ───────────────────────────────────────────────────────────────────────
-- VENTES : mouvement de stock + montant encaissé, dans la même transaction.
-- Le prix proposé est celui de l'affiche (ou du format) ; il peut être changé,
-- mais alors un motif est obligatoire et l'écart reste visible du principal.
-- ───────────────────────────────────────────────────────────────────────
create or replace function public._record_sale(
  p_visual_id uuid, p_format_id integer, p_location_id uuid, p_quantity integer,
  p_unit_price_cents integer, p_buyer public.sale_buyer, p_payment public.payment_method,
  p_price_note text, p_note text
) returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_list  integer;
  v_after integer;
  v_note  text := nullif(btrim(coalesce(p_price_note, '')), '');
begin
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'La quantité vendue doit être positive.' using errcode = '22023';
  end if;
  if p_unit_price_cents is null or p_unit_price_cents < 0 or p_unit_price_cents > 1000000 then
    raise exception 'Indiquez le prix de vente.' using errcode = '22023';
  end if;
  if p_buyer is null then raise exception 'Indiquez si la vente est pour un client ou un employé.' using errcode = '22023'; end if;
  if p_payment is null then raise exception 'Indiquez le moyen de paiement (espèces ou carte).' using errcode = '22023'; end if;
  select coalesce(pr.price_cents, f.default_price_cents) into v_list
    from public.formats f left join public.prices pr on pr.visual_id = p_visual_id and pr.format_id = f.id
   where f.id = p_format_id;
  if v_list is not null and p_unit_price_cents <> v_list and v_note is null then
    raise exception 'Le prix a été changé : indiquez pourquoi (ex. remise, affiche abîmée).' using errcode = '22023';
  end if;
  v_after := public._apply_stock_delta(p_visual_id, p_format_id, p_location_id, -p_quantity, 'sale', p_note);
  insert into public.sales (movement_id, quantity, unit_price_cents, list_price_cents, buyer, payment, price_note)
  values (currval(pg_get_serial_sequence('public.stock_movements', 'id')), p_quantity, p_unit_price_cents, v_list,
          p_buyer, p_payment, case when v_list is null or p_unit_price_cents <> v_list then v_note end);
  return v_after;
end $$;

create or replace function public.sell_stock(
  p_visual_id uuid, p_format_id integer, p_location_id uuid, p_quantity integer,
  p_unit_price_cents integer, p_buyer public.sale_buyer, p_payment public.payment_method,
  p_price_note text default null, p_note text default null
) returns integer
language plpgsql security definer set search_path = ''
as $$ begin
  perform public.assert_admin();
  return public._record_sale(p_visual_id, p_format_id, p_location_id, p_quantity, p_unit_price_cents,
                             p_buyer, p_payment, p_price_note, p_note);
end $$;

-- Vitrine : +1 vue pour une fiche publiée (plafonné par jour pour limiter les abus).
create or replace function public.record_view(p_visual_id uuid)
returns void language sql security definer set search_path = ''
as $$
  insert into public.visual_views (visual_id, day, views)
  select p_visual_id, public.paris_today(), 1
   where exists (select 1 from public.poster_visuals where id = p_visual_id and status = 'published')
  on conflict (visual_id, day) do update set views = least(public.visual_views.views + 1, 5000)
$$;

-- Notifications : chaque administrateur enregistre / retire SES appareils.
drop function if exists public.save_push_subscription(text, text, text, text, boolean, boolean);
create or replace function public.save_push_subscription(
  p_endpoint text, p_p256dh text, p_auth text, p_device text default null,
  p_sales boolean default true, p_reservations boolean default true, p_report boolean default true
) returns void language plpgsql security definer set search_path = ''
as $$ begin
  perform public.assert_admin();
  insert into public.push_subscriptions (endpoint, user_id, p256dh, auth, device, notify_sales, notify_reservations, notify_report)
  values (p_endpoint, auth.uid(), p_p256dh, p_auth, nullif(left(btrim(coalesce(p_device, '')), 80), ''), coalesce(p_sales, true), coalesce(p_reservations, true), coalesce(p_report, true))
  on conflict (endpoint) do update set user_id = auth.uid(), p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device,
    notify_sales = excluded.notify_sales, notify_reservations = excluded.notify_reservations, notify_report = excluded.notify_report, updated_at = now();
end $$;

create or replace function public.delete_push_subscription(p_endpoint text)
returns void language sql security definer set search_path = ''
as $$ delete from public.push_subscriptions where endpoint = p_endpoint and user_id = auth.uid() $$;

-- Un administrateur (ou le principal) valide les sorties sans vente qu'il a vérifiées.
create or replace function public.review_movements(p_ids bigint[])
returns integer language plpgsql security definer set search_path = ''
as $$
declare v_actor public.admin_profiles%rowtype; n integer;
begin
  perform public.assert_manager();
  select * into v_actor from public.admin_profiles where user_id = auth.uid();
  update public.stock_movements set reviewed_at = now(), reviewed_by_name = coalesce(v_actor.display_name, v_actor.email)
   where id = any(coalesce(p_ids, '{}')) and reviewed_at is null and delta < 0 and reason not in ('sale', 'transfer');
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.transfer_stock(
  p_visual_id uuid, p_format_id integer, p_from_location_id uuid, p_to_location_id uuid,
  p_quantity integer, p_note text default null
) returns void
language plpgsql security definer set search_path = ''
as $$
declare v_from text; v_to text;
begin
  perform public.assert_admin();
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'La quantité à déplacer doit être positive.' using errcode = '22023';
  end if;
  if p_from_location_id = p_to_location_id then
    raise exception 'Choisissez un emplacement différent.' using errcode = '22023';
  end if;
  select name into v_from from public.locations where id = p_from_location_id;
  select name into v_to from public.locations where id = p_to_location_id;
  if v_to is null or v_from is null then raise exception 'Emplacement introuvable.' using errcode = 'P0002'; end if;
  -- Verrouillage dans un ordre stable pour éviter tout interblocage entre deux appareils
  perform 1 from public.stocks
   where visual_id = p_visual_id and format_id = p_format_id and location_id in (p_from_location_id, p_to_location_id)
   order by location_id for update;
  perform public._apply_stock_delta(p_visual_id, p_format_id, p_from_location_id, -p_quantity, 'transfer',
    coalesce(nullif(btrim(p_note), '') || ' — ', '') || 'vers ' || v_to);
  perform public._apply_stock_delta(p_visual_id, p_format_id, p_to_location_id, p_quantity, 'transfer',
    coalesce(nullif(btrim(p_note), '') || ' — ', '') || 'depuis ' || v_from);
end $$;

-- Création d'une affiche en une transaction : film (réutilisé) + visuel + prix + stocks.
-- p.stock = [{format_id, location_id, quantity}] (plusieurs emplacements possibles)
create or replace function public.create_poster(p jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  v_film      jsonb := p -> 'film';
  v_visual    jsonb := p -> 'visual';
  v_film_id   uuid;
  v_visual_id uuid;
  v_item      jsonb;
  v_qty       integer;
  v_tmdb_path text := nullif(v_visual ->> 'tmdb_file_path', '');
  v_genres    text[];
begin
  perform public.assert_admin();
  if v_film is null or v_visual is null then raise exception 'Données incomplètes.' using errcode = '22023'; end if;

  select coalesce(array_agg(g), '{}') into v_genres from jsonb_array_elements_text(coalesce(v_film -> 'genres', '[]'::jsonb)) g;

  if nullif(v_film ->> 'id', '') is not null then
    v_film_id := (v_film ->> 'id')::uuid;
    perform 1 from public.films where id = v_film_id;
    if not found then raise exception 'Film introuvable.' using errcode = 'P0002'; end if;
  elsif nullif(v_film ->> 'tmdb_id', '') is not null then
    insert into public.films (tmdb_id, title, original_title, release_date, release_year, overview, genres, runtime, director, tmdb_poster_path,
                              release_date_fr, tmdb_synced_at)
    values ((v_film ->> 'tmdb_id')::integer, btrim(v_film ->> 'title'), nullif(v_film ->> 'original_title', ''),
            nullif(v_film ->> 'release_date', '')::date, nullif(v_film ->> 'release_year', '')::smallint,
            nullif(v_film ->> 'overview', ''), v_genres, nullif(v_film ->> 'runtime', '')::integer,
            nullif(v_film ->> 'director', ''), nullif(v_film ->> 'tmdb_poster_path', ''),
            nullif(v_film ->> 'release_date_fr', '')::date, case when v_film ? 'release_date_fr' then now() end)
    on conflict (tmdb_id) do update set
      title = excluded.title, original_title = excluded.original_title,
      release_date = coalesce(excluded.release_date, public.films.release_date),
      release_date_fr = coalesce(excluded.release_date_fr, public.films.release_date_fr),
      tmdb_synced_at = coalesce(excluded.tmdb_synced_at, public.films.tmdb_synced_at),
      release_year = coalesce(excluded.release_year, public.films.release_year),
      overview = coalesce(excluded.overview, public.films.overview),
      -- Genres déjà choisis (éventuellement corrigés à la main) : conservés
      genres = case when cardinality(public.films.genres) > 0 then public.films.genres else excluded.genres end,
      runtime = coalesce(excluded.runtime, public.films.runtime),
      director = coalesce(excluded.director, public.films.director),
      tmdb_poster_path = coalesce(excluded.tmdb_poster_path, public.films.tmdb_poster_path)
    returning id into v_film_id;
  else
    insert into public.films (title, original_title, release_date, release_year, overview, genres, director)
    values (btrim(v_film ->> 'title'), nullif(v_film ->> 'original_title', ''), nullif(v_film ->> 'release_date', '')::date,
            nullif(v_film ->> 'release_year', '')::smallint, nullif(v_film ->> 'overview', ''), v_genres, nullif(v_film ->> 'director', ''))
    returning id into v_film_id;
  end if;

  if v_tmdb_path is not null then
    select id into v_visual_id from public.poster_visuals where film_id = v_film_id and tmdb_file_path = v_tmdb_path;
    if found then
      return jsonb_build_object('status', 'duplicate', 'visual_id', v_visual_id, 'film_id', v_film_id);
    end if;
  end if;

  insert into public.poster_visuals (film_id, label, source, tmdb_file_path, tmdb_language, image_path, thumb_path, status, available_from)
  values (v_film_id, nullif(btrim(v_visual ->> 'label'), ''), (v_visual ->> 'source')::public.visual_source,
          v_tmdb_path, nullif(v_visual ->> 'tmdb_language', ''), nullif(v_visual ->> 'image_path', ''),
          nullif(v_visual ->> 'thumb_path', ''), coalesce(nullif(v_visual ->> 'status', ''), 'published')::public.visual_status,
          nullif(v_visual ->> 'available_from', '')::date)
  returning id into v_visual_id;

  for v_item in select * from jsonb_array_elements(coalesce(p -> 'prices', '[]'::jsonb)) loop
    if nullif(v_item ->> 'price_cents', '') is not null then
      insert into public.prices (visual_id, format_id, price_cents)
      values (v_visual_id, (v_item ->> 'format_id')::integer, (v_item ->> 'price_cents')::integer);
    end if;
  end loop;

  for v_item in select * from jsonb_array_elements(coalesce(p -> 'stock', '[]'::jsonb)) loop
    v_qty := coalesce((v_item ->> 'quantity')::integer, 0);
    if v_qty < 0 then raise exception 'La quantité ne peut pas être négative.' using errcode = '23514'; end if;
    if v_qty > 0 then
      if nullif(v_item ->> 'location_id', '') is null then
        raise exception 'Choisissez un emplacement de rangement.' using errcode = '22023';
      end if;
      perform public._apply_stock_delta(v_visual_id, (v_item ->> 'format_id')::integer, (v_item ->> 'location_id')::uuid,
                                        v_qty, 'stock_in', 'Création de l''affiche');
    end if;
  end loop;

  return jsonb_build_object('status', 'created', 'visual_id', v_visual_id, 'film_id', v_film_id);
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- RÉSERVATIONS : fonctions (aucune modification directe de la table)
-- ═══════════════════════════════════════════════════════════════════════
create or replace function public._clean_phone(p text)
returns text language sql immutable set search_path = ''
as $$ select nullif(regexp_replace(coalesce(p, ''), '[^0-9+]', '', 'g'), '') $$;

create or replace function public.create_reservation(
  p_visual_id uuid, p_format_id integer, p_location_id uuid, p_quantity integer,
  p_name text, p_phone text, p_note text default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_stock public.stocks%rowtype;
  v_free  integer;
  v_actor public.admin_profiles%rowtype;
  v_id uuid; v_num integer;
  v_phone text := public._clean_phone(p_phone);
begin
  perform public.assert_admin();
  if p_quantity is null or p_quantity < 1 then raise exception 'Quantité invalide.' using errcode = '22023'; end if;
  if nullif(btrim(p_name), '') is null then raise exception 'Indiquez le nom du client.' using errcode = '22023'; end if;
  if v_phone is null or v_phone !~ '^\+?[0-9]{6,15}$' then raise exception 'Numéro de téléphone invalide.' using errcode = '22023'; end if;
  select * into v_stock from public.stocks
   where visual_id = p_visual_id and format_id = p_format_id and location_id = p_location_id for update;
  if not found then raise exception 'Aucun exemplaire de ce format à cet emplacement.' using errcode = '23514'; end if;
  v_free := v_stock.quantity - public._reserved_qty(v_stock.id);
  if v_free < p_quantity then
    raise exception 'Plus que % exemplaire(s) libre(s) à cet emplacement.', greatest(v_free, 0) using errcode = '23514';
  end if;
  select * into v_actor from public.admin_profiles where user_id = auth.uid();
  insert into public.reservations (stock_id, visual_id, format_id, location_id, quantity, customer_name, customer_phone, note, created_by, created_by_name)
  values (v_stock.id, p_visual_id, p_format_id, p_location_id, p_quantity, left(btrim(p_name), 80), v_phone,
          nullif(left(btrim(coalesce(p_note, '')), 300), ''), auth.uid(), coalesce(v_actor.display_name, v_actor.email))
  returning id, number into v_id, v_num;
  return jsonb_build_object('id', v_id, 'number', v_num);
end $$;

-- p : { customer_name, customer_phone, note, quantity, due_date, notified (bool), reminded (bool) }
create or replace function public.update_reservation(p_id uuid, p jsonb)
returns void language plpgsql security definer set search_path = ''
as $$
declare r public.reservations%rowtype; v_stock public.stocks%rowtype; v_free integer; v_qty integer; v_phone text;
begin
  perform public.assert_admin();
  select * into r from public.reservations where id = p_id for update;
  if not found then raise exception 'Réservation introuvable.' using errcode = 'P0002'; end if;
  if r.status <> 'active' then raise exception 'Cette réservation est terminée.' using errcode = '22023'; end if;
  if p ? 'customer_name' then
    if nullif(btrim(p ->> 'customer_name'), '') is null then raise exception 'Indiquez le nom du client.' using errcode = '22023'; end if;
    r.customer_name := left(btrim(p ->> 'customer_name'), 80);
  end if;
  if p ? 'customer_phone' then
    v_phone := public._clean_phone(p ->> 'customer_phone');
    if v_phone is null or v_phone !~ '^\+?[0-9]{6,15}$' then raise exception 'Numéro de téléphone invalide.' using errcode = '22023'; end if;
    r.customer_phone := v_phone;
  end if;
  if p ? 'note' then r.note := nullif(left(btrim(coalesce(p ->> 'note', '')), 300), ''); end if;
  if p ? 'due_date' then r.due_date := nullif(p ->> 'due_date', '')::date; end if;
  if p ? 'notified' then r.notified_at := case when (p ->> 'notified')::boolean then coalesce(r.notified_at, now()) end; end if;
  if p ? 'reminded' then r.reminded_at := case when (p ->> 'reminded')::boolean then coalesce(r.reminded_at, now()) end; end if;
  if p ? 'quantity' then
    v_qty := (p ->> 'quantity')::int;
    if v_qty is null or v_qty < 1 or v_qty > 99 then raise exception 'Quantité invalide.' using errcode = '22023'; end if;
    select * into v_stock from public.stocks where id = r.stock_id for update;
    v_free := v_stock.quantity - public._reserved_qty(v_stock.id) + r.quantity;
    if v_qty > v_free then raise exception 'Plus que % exemplaire(s) libre(s) à cet emplacement.', v_free using errcode = '23514'; end if;
    r.quantity := v_qty;
  end if;
  update public.reservations set customer_name = r.customer_name, customer_phone = r.customer_phone, note = r.note,
         due_date = r.due_date, notified_at = r.notified_at, reminded_at = r.reminded_at, quantity = r.quantity
   where id = p_id;
end $$;

-- Le client est venu chercher son affiche : la réservation devient une vente (historique).
drop function if exists public.complete_reservation(uuid);
create or replace function public.complete_reservation(
  p_id uuid, p_unit_price_cents integer, p_payment public.payment_method,
  p_price_note text default null, p_buyer public.sale_buyer default 'customer'
)
returns void language plpgsql security definer set search_path = ''
as $$
declare r public.reservations%rowtype; v_actor public.admin_profiles%rowtype;
begin
  perform public.assert_admin();
  select * into r from public.reservations where id = p_id for update;
  if not found then raise exception 'Réservation introuvable.' using errcode = 'P0002'; end if;
  if r.status <> 'active' then raise exception 'Cette réservation est déjà terminée.' using errcode = '22023'; end if;
  select * into v_actor from public.admin_profiles where user_id = auth.uid();
  update public.reservations set status = 'sold', closed_at = now(), closed_by_name = coalesce(v_actor.display_name, v_actor.email)
   where id = p_id;
  -- L'historique ne contient que le numéro de réservation, jamais le nom ni le téléphone.
  perform public._record_sale(r.visual_id, r.format_id, r.location_id, r.quantity, p_unit_price_cents,
                              coalesce(p_buyer, 'customer'), p_payment, p_price_note, 'Réservation n° ' || r.number);
end $$;

create or replace function public.cancel_reservation(p_id uuid)
returns void language plpgsql security definer set search_path = ''
as $$
declare v_actor public.admin_profiles%rowtype;
begin
  perform public.assert_admin();
  select * into v_actor from public.admin_profiles where user_id = auth.uid();
  update public.reservations set status = 'cancelled', closed_at = now(), closed_by_name = coalesce(v_actor.display_name, v_actor.email)
   where id = p_id and status = 'active';
  if not found then raise exception 'Réservation introuvable ou déjà terminée.' using errcode = 'P0002'; end if;
end $$;

-- Effacement des données personnelles : automatique 30 jours après la clôture,
-- ou immédiat sur demande du client (p_id). Les réservations en cours ne sont jamais effacées.
create or replace function public.purge_reservations(p_id uuid default null)
returns integer language plpgsql security definer set search_path = ''
as $$
declare n integer;
begin
  perform public.assert_admin();
  update public.reservations set customer_name = null, customer_phone = null, note = null, purged_at = now()
   where status <> 'active' and purged_at is null
     and ((p_id is null and closed_at < now() - interval '30 days') or id = p_id);
  get diagnostics n = row_count;
  return n;
end $$;

-- Classeur papier : marquer des pages comme ajoutées (p_in = true) ou retirées (false)
create or replace function public.set_binder(p_ids uuid[], p_in boolean)
returns integer language plpgsql security definer set search_path = ''
as $$
declare n integer;
begin
  perform public.assert_admin();
  if p_ids is null or cardinality(p_ids) = 0 then return 0; end if;
  if cardinality(p_ids) > 2000 then raise exception 'Trop d''affiches en une fois.' using errcode = '22023'; end if;
  update public.poster_visuals set binder_added_at = case when p_in then now() end where id = any(p_ids);
  get diagnostics n = row_count;
  return n;
end $$;

-- Réglages des réservations : modifiables par tout administrateur actif
create or replace function public.set_reservation_settings(p_pickup_days integer, p_reminder_days integer)
returns void language plpgsql security definer set search_path = ''
as $$ begin
  perform public.assert_admin();
  if p_pickup_days is null or p_pickup_days not between 1 and 90 then raise exception 'Délai de retrait : entre 1 et 90 jours.' using errcode = '22023'; end if;
  if p_reminder_days is null or p_reminder_days not between 0 and 30 then raise exception 'Rappel : entre 0 et 30 jours.' using errcode = '22023'; end if;
  update public.app_settings set pickup_days = p_pickup_days, reminder_days = p_reminder_days where id;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- VITRINE PUBLIQUE : seules ces deux fonctions sont accessibles aux visiteurs.
-- Ni quantité, ni emplacement, ni historique, ni information de compte.
-- ═══════════════════════════════════════════════════════════════════════
-- (supprimée puis recréée : la liste des colonnes renvoyées change d'une version à l'autre)
drop function if exists public.get_public_catalog();
create function public.get_public_catalog()
returns table (
  visual_id uuid, film_id uuid, title text, original_title text, release_date date, release_year smallint,
  overview text, genres text[], runtime integer, director text, label text, reference_code text,
  source public.visual_source, tmdb_file_path text, image_path text, thumb_path text,
  added_at timestamptz, available_from date, upcoming boolean, formats jsonb, release_date_fr date
)
language sql stable security definer set search_path = ''
as $$
  -- Par format : uniquement « reste-t-il des exemplaires libres ? » (oui / non), jamais de quantité.
  -- Jamais de prix : ils n'apparaissent que sur le catalogue papier (imprimé par les administrateurs).
  with per_format as (
    select st.visual_id, f.id as format_id, f.code, f.label, f.sort_order,
           sum(st.quantity) - coalesce(sum(public._reserved_qty(st.id)), 0) as free
      from public.stocks st join public.formats f on f.id = st.format_id and f.is_active
     group by st.visual_id, f.id having sum(st.quantity) > 0
  )
  select v.id, fi.id, fi.title, fi.original_title, fi.release_date, fi.release_year, fi.overview, fi.genres,
         fi.runtime, fi.director, v.label, v.reference_code, v.source, v.tmdb_file_path, v.image_path, v.thumb_path, v.created_at,
         v.available_from, coalesce(v.available_from > public.paris_today(), false),
         jsonb_agg(jsonb_build_object(
           'format_id', a.format_id, 'code', a.code, 'label', a.label, 'free', a.free > 0
         ) order by a.sort_order),
         fi.release_date_fr
    from public.poster_visuals v
    join public.films fi on fi.id = v.film_id
    join per_format a on a.visual_id = v.id
   where v.status = 'published'
   group by v.id, fi.id
  -- En vente : affichée s'il reste un exemplaire libre. À venir : affichée même toute réservée.
  having bool_or(a.free > 0) or coalesce(v.available_from > public.paris_today(), false)
$$;

drop function if exists public.get_public_settings();   -- colonnes renvoyées modifiées (logo_scale)
create or replace function public.get_public_settings()
returns table (catalog_name text, cinema_name text, tagline text, contact_note text, logo_path text,
               accent_color text, show_prices boolean, show_recent boolean, recent_count integer, logo_scale smallint)
language sql stable security definer set search_path = ''
as $$ select catalog_name, cinema_name, tagline, contact_note, logo_path, accent_color, show_prices, show_recent, recent_count, logo_scale
        from public.app_settings limit 1 $$;

-- ═══════════════════════════════════════════════════════════════════════
-- ROW LEVEL SECURITY
-- ═══════════════════════════════════════════════════════════════════════
alter table public.admin_profiles  enable row level security;
alter table public.films           enable row level security;
alter table public.formats         enable row level security;
alter table public.locations       enable row level security;
alter table public.poster_visuals  enable row level security;
alter table public.prices          enable row level security;
alter table public.stocks          enable row level security;
alter table public.stock_movements enable row level security;
alter table public.app_settings    enable row level security;
alter table public.reservations    enable row level security;
alter table public.sales           enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.visual_views    enable row level security;

-- Visiteurs : aucun accès direct aux tables (défense en profondeur en plus de RLS)
revoke all on all tables in schema public from anon;
revoke all on all sequences in schema public from anon;

grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- Administrateurs : lecture seule côté client ; toute modification passe par les fonctions.
revoke insert, update, delete on public.admin_profiles from authenticated;
-- Stocks et historique : jamais modifiables directement (fonctions atomiques uniquement)
revoke insert, update, delete on public.stocks, public.stock_movements from authenticated;
-- Réservations : lecture par les administrateurs actifs ; écriture uniquement via les fonctions
revoke insert, update, delete, truncate on public.reservations from authenticated;
-- Ventes (montants) : écriture uniquement via les fonctions de vente
revoke insert, update, delete, truncate on public.sales from authenticated;
-- Appareils à notifier : lecture de SES appareils, écriture uniquement via les fonctions
revoke insert, update, delete, truncate on public.push_subscriptions from authenticated;
-- Vues de la vitrine : écriture uniquement via record_view
revoke insert, update, delete, truncate on public.visual_views from authenticated;

drop policy if exists admin_profiles_read on public.admin_profiles;
create policy admin_profiles_read on public.admin_profiles for select to authenticated
  using (user_id = auth.uid() or public.is_owner());

-- Tables du catalogue : administrateurs actifs (principal ou non)
do $$
declare t text;
begin
  foreach t in array array['films', 'formats', 'locations', 'poster_visuals', 'prices'] loop
    execute format('drop policy if exists %1$s_admin_select on public.%1$s', t);
    execute format('create policy %1$s_admin_select on public.%1$s for select to authenticated using (public.is_admin())', t);
    execute format('drop policy if exists %1$s_admin_insert on public.%1$s', t);
    execute format('create policy %1$s_admin_insert on public.%1$s for insert to authenticated with check (public.is_admin())', t);
    execute format('drop policy if exists %1$s_admin_update on public.%1$s', t);
    execute format('create policy %1$s_admin_update on public.%1$s for update to authenticated using (public.is_admin()) with check (public.is_admin())', t);
  end loop;
end $$;

-- Suppressions autorisées uniquement là où elles sont sans risque :
-- prix personnalisé (retour au prix par défaut) et emplacement jamais utilisé (clé étrangère « restrict »).
drop policy if exists prices_admin_delete on public.prices;
create policy prices_admin_delete on public.prices for delete to authenticated using (public.is_admin());
drop policy if exists locations_admin_delete on public.locations;
create policy locations_admin_delete on public.locations for delete to authenticated using (public.is_admin());
revoke delete on public.films, public.formats, public.poster_visuals from authenticated;

drop policy if exists stocks_admin_select on public.stocks;
create policy stocks_admin_select on public.stocks for select to authenticated using (public.is_admin());
drop policy if exists movements_admin_select on public.stock_movements;
create policy movements_admin_select on public.stock_movements for select to authenticated using (public.is_admin());
-- Montants encaissés : Administrateurs et Principal UNIQUEMENT (les employés ne voient aucune ligne)
drop policy if exists sales_owner_select on public.sales;
create policy sales_owner_select on public.sales for select to authenticated using (public.is_manager());
-- Statistiques (vues de la vitrine) : Principal uniquement
drop policy if exists views_owner_select on public.visual_views;
create policy views_owner_select on public.visual_views for select to authenticated using (public.is_owner());
drop policy if exists push_own_select on public.push_subscriptions;
create policy push_own_select on public.push_subscriptions for select to authenticated using (user_id = auth.uid() and public.is_admin());
drop policy if exists reservations_admin_select on public.reservations;
create policy reservations_admin_select on public.reservations for select to authenticated using (public.is_admin());

drop policy if exists settings_admin_select on public.app_settings;
create policy settings_admin_select on public.app_settings for select to authenticated using (public.is_admin());
-- Réglages généraux : Administrateurs et Principal ; « double authentification obligatoire » : Principal seul
drop policy if exists settings_admin_update on public.app_settings;
drop policy if exists settings_owner_update on public.app_settings;
create policy settings_owner_update on public.app_settings for update to authenticated
  using (public.is_manager()) with check (public.is_manager());

create or replace function public.guard_owner_settings()
returns trigger language plpgsql security definer set search_path = ''
as $$ begin
  if new.require_mfa is distinct from old.require_mfa and auth.uid() is not null and not public.is_owner() then
    raise exception 'Seul le principal peut changer la double authentification obligatoire.' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists settings_guard_owner on public.app_settings;
create trigger settings_guard_owner before update on public.app_settings for each row execute function public.guard_owner_settings();

-- ───────────────────────────────────────────────────────────────────────
-- Droits d'exécution des fonctions (PostgreSQL les ouvre à tous par défaut)
-- ───────────────────────────────────────────────────────────────────────
do $$
declare f text;
begin
  foreach f in array array[
    'public._apply_stock_delta(uuid, integer, uuid, integer, public.movement_reason, text)',
    'public._reserved_qty(uuid)', 'public._clean_phone(text)',
    'public._record_sale(uuid, integer, uuid, integer, integer, public.sale_buyer, public.payment_method, text, text)',
    'public.bootstrap_first_owner(uuid, text, text)',
    'public.ensure_active_owner()', 'public.guard_owner_settings()'
  ] loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
  end loop;

  foreach f in array array[
    'public.is_admin()', 'public.is_owner()', 'public.assert_admin()', 'public.assert_owner()',
    'public.is_manager()', 'public.assert_manager()',
    'public.my_admin_profile()', 'public.activate_my_account(text)', 'public.update_my_display_name(text)',
    'public.admin_record_invitation(uuid, text, public.admin_role)', 'public.admin_set_role(uuid, public.admin_role)',
    'public.admin_set_status(uuid, boolean)', 'public.admin_remove(uuid)', 'public.transfer_ownership(uuid, boolean)',
    'public.adjust_stock(uuid, integer, uuid, integer, public.movement_reason, text)',
    'public.set_stock_quantity(uuid, integer, uuid, integer, text)',
    'public.transfer_stock(uuid, integer, uuid, uuid, integer, text)',
    'public.create_poster(jsonb)',
    'public.mfa_ok()',
    'public.create_reservation(uuid, integer, uuid, integer, text, text, text)', 'public.update_reservation(uuid, jsonb)',
    'public.complete_reservation(uuid, integer, public.payment_method, text, public.sale_buyer)', 'public.cancel_reservation(uuid)',
    'public.sell_stock(uuid, integer, uuid, integer, integer, public.sale_buyer, public.payment_method, text, text)',
    'public.review_movements(bigint[])',
    'public.save_push_subscription(text, text, text, text, boolean, boolean, boolean)', 'public.delete_push_subscription(text)', 'public.purge_reservations(uuid)',
    'public.set_reservation_settings(integer, integer)', 'public.set_binder(uuid[], boolean)'
  ] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;

  foreach f in array array['public.get_public_catalog()', 'public.get_public_settings()', 'public.is_initialized()', 'public.record_view(uuid)'] loop
    execute format('revoke execute on function %s from public', f);
    execute format('grant execute on function %s to anon, authenticated', f);
  end loop;
end $$;

grant execute on function public.bootstrap_first_owner(uuid, text, text) to service_role;

-- ───────────────────────────────────────────────────────────────────────
-- Temps réel : les écrans d'administration se mettent à jour quand un autre
-- appareil modifie le stock (les politiques RLS s'appliquent aussi ici).
-- ───────────────────────────────────────────────────────────────────────
do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['stocks', 'stock_movements', 'poster_visuals', 'reservations'] loop
      if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

-- ═══════════════════════════════════════════════════════════════════════
-- VITRINE EN DIRECT
-- À chaque changement (stock, affiche, film, prix, réservation, format, réglages), la base envoie
-- un simple signal « catalogue » sur le canal privé « vitrine » : aucune donnée dedans, la vitrine
-- recharge alors le catalogue public (mêmes règles qu'avant : aucune quantité, aucun client).
-- Les visiteurs peuvent seulement ÉCOUTER ce canal ; personne ne peut y émettre (pas de règle d'écriture).
-- ═══════════════════════════════════════════════════════════════════════
create or replace function public._notify_vitrine()
returns trigger language plpgsql security definer set search_path = ''
as $$ begin
  begin
    perform realtime.send(jsonb_build_object('at', extract(epoch from now())), 'catalogue', 'vitrine', true);
  exception when others then null;  -- le temps réel ne doit jamais bloquer une vente
  end;
  return null;
end $$;
revoke execute on function public._notify_vitrine() from public, anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['stocks', 'poster_visuals', 'films', 'prices', 'reservations', 'formats', 'app_settings'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_vitrine', t);
    execute format('create trigger %I after insert or update or delete on public.%I for each statement execute function public._notify_vitrine()', t || '_vitrine', t);
  end loop;
end $$;

do $$
begin
  if to_regclass('realtime.messages') is not null then
    execute 'drop policy if exists vitrine_listen on realtime.messages';
    execute $p$create policy vitrine_listen on realtime.messages for select to anon, authenticated
             using (realtime.topic() = 'vitrine' and extension = 'broadcast')$p$;
  end if;
end $$;

-- Rafraîchit immédiatement la liste des fonctions disponibles pour l'application.
notify pgrst, 'reload schema';
