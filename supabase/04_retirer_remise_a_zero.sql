-- ═══════════════════════════════════════════════════════════════════════
-- AFFICHES LE LIDO · 04 — Retirer la remise à zéro (à la livraison)
-- SQL Editor → New query → coller ce fichier → Run.
-- Le bouton « Remise à zéro » disparaît alors de l'application et plus aucun
-- compte ne peut effacer l'historique ou le stock d'un coup.
-- (Pour le remettre plus tard : exécuter de nouveau 03_maintenance.sql.)
-- ═══════════════════════════════════════════════════════════════════════
drop function if exists public.maintenance_reset(uuid, text);
drop function if exists public.maintenance_enabled();

notify pgrst, 'reload schema';
