import { reportLive } from '../report.js';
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
  const today = dayKey(now);
  if (!wrapPromoActive(today)) return '';
  const year = WRAP_PROMO.year;
  const href = nav.viewer ? `/@${escapeHtml(nav.viewer.handle)}/${year}` : `/${year}/me`;
  const title = nav.viewer ? `your ${year} on vibetime is ready` : `${year} on vibetime`;
  const sub = nav.viewer
    ? 'days shipped, longest streak and busiest month, on one card.'
    : 'your year shipping with AI, on one card to share.';
  // Once the report is up the banner leads with it, and the card stays a click
  // away. Two links cannot share one anchor, so the banner becomes a box.
  if (reportLive(year, today)) {
    return `<div class="wb">${art()}<span class="wb-t"><b><a href="/${year}">${year} on vibetime: the report is out</a></b><span>what everyone shipping with AI here did this year. and your own year, on one card.</span></span><span class="wb-go wb-two"><a class="btn" href="${href}">your ${year}</a><a class="btn btn-primary" href="/${year}">read the report${icon('arrow-right')}</a></span></div>`;
  }
  return `<a class="wb" href="${href}">${art()}<span class="wb-t"><b>${title}</b><span>${sub}</span></span><span class="btn btn-primary wb-go">see your year${icon('arrow-right')}</span></a>`;
}
