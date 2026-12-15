-- ═══════════════════════════════════════════════════════════════════════
-- AFFICHES LE LIDO · 03 — Remise à zéro (période de test)
-- À exécuter APRÈS 01_schema.sql et 02_storage.sql (SQL Editor → New query → Run).
--
-- Ajoute la possibilité, pour l'administrateur principal uniquement et après
-- vérification de son mot de passe, de :
--   • history : effacer tout l'historique des mouvements (et les montants encaissés liés) ;
--   • stock   : remettre toutes les quantités à 0 (et effacer l'historique) ;
--   • all     : tout effacer (films, affiches, prix personnalisés, stocks, réservations,
--               historique) et repartir à la référence AF-0001.
--   (« stock » et « all » effacent aussi toutes les réservations clients.)
-- Sont toujours conservés : administrateurs, réglages, formats et tarifs par
-- défaut, emplacements, logo.
--
-- Sécurité : la fonction n'est exécutable que par le serveur (clé secrète),
-- jamais depuis le navigateur. C'est la fonction /api/maintenance qui vérifie
-- le mot de passe de l'administrateur principal avant de l'appeler.
--
-- Pour RETIRER cette possibilité (à la livraison) : exécuter
-- 04_retirer_remise_a_zero.sql. Le bouton disparaît alors de l'application.
-- ═══════════════════════════════════════════════════════════════════════

create or replace function public.maintenance_enabled()
returns boolean language sql stable set search_path = ''
as $$ select true $$;

create or replace function public.maintenance_reset(p_actor uuid, p_scope text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_movements integer := 0;
  v_stocks    integer := 0;
  v_visuals   integer := 0;
  v_films     integer := 0;
  v_paths     text[]  := '{}';
begin
  if p_scope not in ('history', 'stock', 'all') then
    raise exception 'Type de remise à zéro inconnu.' using errcode = '22023';
  end if;
  if not exists (select 1 from public.admin_profiles
                 where user_id = p_actor and role = 'owner' and status = 'active') then
    raise exception 'Action réservée à l’administrateur principal.' using errcode = '42501';
  end if;

  -- Verrou : aucune vente ne peut s'intercaler pendant la remise à zéro.
  lock table public.stocks, public.stock_movements, public.reservations in exclusive mode;

  -- « where true » : Supabase refuse les suppressions sans condition (sécurité).
  delete from public.stock_movements where true;
  get diagnostics v_movements = row_count;

  if p_scope in ('stock', 'all') then
    -- Les réservations clients (et leurs données personnelles) partent avec le stock.
    delete from public.reservations where true;
    perform setval('public.reservation_number_seq', 1, false);
  end if;

  if p_scope = 'stock' then
    update public.stocks set quantity = 0, updated_at = now() where quantity <> 0;
    get diagnostics v_stocks = row_count;
  elsif p_scope = 'all' then
    select coalesce(array_agg(p) filter (where p is not null), '{}') into v_paths
      from (select image_path as p from public.poster_visuals
            union all select thumb_path from public.poster_visuals) x;
    delete from public.stocks where true;
    get diagnostics v_stocks = row_count;
    delete from public.prices where true;
    delete from public.poster_visuals where true;
    get diagnostics v_visuals = row_count;
    delete from public.films where true;
    get diagnostics v_films = row_count;
    perform setval('public.visual_ref_seq', 1, false);
  end if;

  return jsonb_build_object('scope', p_scope, 'movements', v_movements, 'stocks', v_stocks,
                            'visuals', v_visuals, 'films', v_films, 'paths', to_jsonb(v_paths));
end $$;

revoke execute on function public.maintenance_enabled() from public, anon, authenticated;
revoke execute on function public.maintenance_reset(uuid, text) from public, anon, authenticated;
grant execute on function public.maintenance_enabled() to service_role;
grant execute on function public.maintenance_reset(uuid, text) to service_role;

-- Rafraîchit immédiatement la liste des fonctions disponibles.
notify pgrst, 'reload schema';
