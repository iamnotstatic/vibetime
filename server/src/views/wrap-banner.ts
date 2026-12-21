import { WRAP_PROMO, wrapPromoActive } from '../year.js';
import { dayKey } from '../window.js';
import { escapeHtml, type NavContext } from './layout.js';
import { icon } from './style.js';

// A slice of the card's grid as artwork: levels 0-4, one row per weekday.
const ART = [
  '0012342103',
  '1023432214',
  '0134241032',
  '2142303421',
  '0213412340',
];

function art(): string {
  return `<span class="wb-art" aria-hidden="true">${ART.map((row) =>
    [...row].map((l) => `<i class="h${l}"></i>`).join('')).join('')}</span>`;
}

// The routine callouts are the grey box people learn to skip, so the wrap gets
// its own banner: it is only up for a couple of weeks.
export function wrapBanner(nav: NavContext, now = new Date()): string {
  if (!wrapPromoActive(dayKey(now))) return '';
  const year = WRAP_PROMO.year;
  const href = nav.viewer ? `/@${escapeHtml(nav.viewer.handle)}/${year}` : `/${year}/me`;
  const title = nav.viewer ? `your ${year} on vibetime is ready` : `${year} on vibetime`;
  const sub = nav.viewer
    ? 'days shipped, longest streak and busiest month, on one card.'
    : 'your year shipping with AI, on one card to share.';
  return `<a class="wb" href="${href}">${art()}<span class="wb-t"><b>${title}</b><span>${sub}</span></span><span class="btn btn-primary wb-go">see your year${icon('arrow-right')}</span></a>`;
}
