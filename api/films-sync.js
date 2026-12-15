// POST /api/films-sync — Statistiques : complète les infos TMDB des films déjà enregistrés
// (date de sortie en France, genres s'ils manquaient). Réservé au principal.
// Traite au plus 15 films par appel (limite de durée des fonctions Vercel) : l'appli rappelle
// tant qu'il en reste (« remaining »).
import { handleError, json, keyHeaders, requireOwner, selectAsService, serviceKey, supabaseUrl } from './_lib/supabase.js'
import { frenchReleaseDate, tmdb } from './_lib/tmdb.js'

const BATCH = 15

export async function POST(request) {
  try {
    await requireOwner(request)
    const films = await selectAsService(`films?tmdb_id=not.is.null&tmdb_synced_at=is.null&select=id,tmdb_id,genres&order=created_at&limit=${BATCH}`)
    let updated = 0, failed = 0
    for (const f of films || []) {
      let patch
      try {
        const movie = await tmdb(`/movie/${f.tmdb_id}`, { language: 'fr-FR', append_to_response: 'release_dates' })
        patch = { release_date_fr: frenchReleaseDate(movie), tmdb_synced_at: new Date().toISOString() }
        if (!f.genres?.length) patch.genres = (movie.genres || []).map((g) => g.name)
        if (movie.release_date) patch.release_date = movie.release_date
      } catch (err) {
        if (err.status === 404) patch = { tmdb_synced_at: new Date().toISOString() }   // film retiré de TMDB : on n'insiste pas
        else { failed++; if (err.status === 429 || err.status === 503) throw err; continue }
      }
      const res = await fetch(`${supabaseUrl()}/rest/v1/films?id=eq.${encodeURIComponent(f.id)}`, {
        method: 'PATCH', headers: { ...keyHeaders(serviceKey()), 'content-type': 'application/json' }, body: JSON.stringify(patch),
      })
      if (res.ok) updated++; else failed++
    }
    const left = await selectAsService('films?tmdb_id=not.is.null&tmdb_synced_at=is.null&select=id')
    return json({ ok: true, updated, failed, remaining: (left || []).length })
  } catch (err) {
    return handleError(err, 'api/films-sync')
  }
}
