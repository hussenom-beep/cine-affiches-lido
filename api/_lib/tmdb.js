// Accès à TMDB côté serveur (clé dans Vercel, jamais dans le navigateur).
import { env, HttpError } from './supabase.js'

const TMDB = 'https://api.themoviedb.org/3'

export async function tmdb(path, params = {}) {
  const url = new URL(TMDB + path)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  const headers = { accept: 'application/json' }
  const token = env('TMDB_READ_ACCESS_TOKEN')
  const key = env('TMDB_API_KEY')
  if (token) headers.authorization = `Bearer ${token}`
  else if (key) url.searchParams.set('api_key', key)
  else throw new HttpError(503, 'La clé TMDB n’est pas configurée sur le serveur (TMDB_READ_ACCESS_TOKEN).')
  const res = await fetch(url, { headers })
  if (res.status === 401) throw new HttpError(503, 'La clé TMDB est refusée par TMDB : vérifiez-la dans Vercel.')
  if (res.status === 404) throw new HttpError(404, 'Film introuvable sur TMDB.')
  if (res.status === 429) throw new HttpError(429, 'TMDB limite temporairement les requêtes. Réessayez dans quelques secondes.')
  if (!res.ok) throw new HttpError(502, 'TMDB est momentanément indisponible.')
  return res.json()
}

/**
 * Date de sortie en salles en FRANCE (types TMDB : 3 = salles, 2 = salles limitée, 1 = avant-première),
 * à défaut la date de sortie principale du film.
 */
export function frenchReleaseDate(movie) {
  const fr = (movie?.release_dates?.results || []).find((r) => r.iso_3166_1 === 'FR')
  const dates = (fr?.release_dates || [])
    .filter((d) => [3, 2].includes(d.type) && d.release_date)
    .map((d) => String(d.release_date).slice(0, 10))
    .sort()
  return dates[0] || (movie?.release_date ? String(movie.release_date).slice(0, 10) : null)
}
