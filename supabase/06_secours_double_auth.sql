-- ═══════════════════════════════════════════════════════════════════════
-- AFFICHES LE LIDO · 06 — SECOURS : réinitialiser la double authentification
-- À utiliser seulement si un compte a perdu son téléphone ET sa clé de secours,
-- et qu'aucun autre administrateur principal ne peut la réinitialiser depuis l'application.
--
-- 1. Remplacez l'adresse ci-dessous par celle du compte concerné.
-- 2. Supabase → SQL Editor → New query → collez → Run.
-- 3. Reconnectez-vous : l'application proposera d'activer un nouveau téléphone.
-- Aucune donnée n'est effacée : seule la double authentification de ce compte est retirée.
-- ═══════════════════════════════════════════════════════════════════════
delete from auth.mfa_factors
 where user_id = (select id from auth.users where lower(email) = lower('adresse@exemple.fr'));

-- Vérification : doit afficher 0
select count(*) as facteurs_restants
  from auth.mfa_factors
 where user_id = (select id from auth.users where lower(email) = lower('adresse@exemple.fr'));
