/**
 * IMDb links that were flagged as wrong, researched, and found correct
 * (TMDB's record was the one that was off). Listed in
 * scripts/imdb-checked.json so they are not reported, or "fixed", again.
 *
 * An entry vouches for one film + one IMDb ID. If the film's link is later
 * changed, the entry no longer applies and the new link is checked as usual.
 */
import { readFileSync } from 'fs';
import { imdbIdOf } from './title-match.js';

const checked = new Map(
  JSON.parse(readFileSync(new URL('../imdb-checked.json', import.meta.url), 'utf8')).map(e => [e.id, e.imdb])
);

export const isImdbChecked = film => {
  const id = imdbIdOf(film.imdb);
  return id !== null && checked.get(film.id) === id;
};
