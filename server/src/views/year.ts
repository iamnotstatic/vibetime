import { reportLive } from '../report.js';
import { gridStart, summarize, yearGrid, type ShipDay, type YearSummary } from '../year.js';
import { command, escapeHtml, formatCount, renderBack, renderPage, type BackLink, type NavContext } from './layout.js';
import { heatLevel } from './leaderboard.js';
import { ADVANCE, C, MONTHS, cardGem, clip, fitSize, withoutEmoji } from './og.js';
import { icon } from './style.js';

export interface YearData {
  handle: string;
  avatarUrl: string | null;
  crew: string | null;
  days: ShipDay[];
}

const INSTALL = ['npm i -g vibetime-cli', 'vibe init', 'vibe login'];
const plural = (n: number, word: string) => `${formatCount(n)} ${word}${n === 1 ? '' : 's'}`;
const monthDay = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;

export function yearPath(handle: string, year: number): string {
  return `/@${handle}/${year}`;
}

export function yearDescription(year: number, s: YearSummary): string {
  return s.daysShipped === 0
    ? `nothing shipped in ${year} yet.`
    : `${plural(s.daysShipped, 'day')} shipped with AI in ${year}. longest streak ${plural(s.longestStreak, 'day')}.`;
}

// Fixed dark colors, like the profile card: it is shown on other sites.
export function renderYearCard(year: number, data: YearData, avatar: string | null, today: string, host: string): string {
  const s = summarize(data.days);
  const t = (x: number, y: number, size: number, fill: string, body: string, extra = '') =>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}"${extra}>${body}</text>`;

  const grid = yearGrid(year, data.days, today);
  const lead = (new Date(`${gridStart(year)}T00:00:00Z`).getUTCDay() + 6) % 7;
  const weeks = Math.ceil((lead + grid.length) / 7);
  const step = Math.min(29, Math.floor(1072 / weeks));
  const size = step - 6, left = 64, top = 312;
  const cells: string[] = [];
  const months: string[] = [];
  grid.forEach((d, i) => {
    const slot = i + lead;
    const x = left + Math.floor(slot / 7) * step, y = top + (slot % 7) * step;
    cells.push(d.future
      ? `<rect x="${x + 0.5}" y="${y + 0.5}" width="${size - 1}" height="${size - 1}" rx="4" fill="none" stroke="${C.heat[0]}"/>`
      : `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="4" fill="${C.heat[heatLevel(d.n)]}"/>`);
    if (d.day.endsWith('-01')) months.push(t(x, top - 12, 15, C.text3, MONTHS[Number(d.day.slice(5, 7)) - 1]));
  });

  // The header line ends near x=600, so a handle gets the room right of it.
  const handleRoom = 420;
  const handleSize = fitSize(data.handle, handleRoom, 24, 16);
  const shownHandle = escapeHtml(clip(data.handle, handleRoom, handleSize));
  const since = s.firstDay ? `shipping since ${monthDay(s.firstDay)}` : 'nothing shipped yet';
  const big = formatCount(s.daysShipped);
  const bigSize = 112;
  const bigEnd = 64 + big.length * bigSize * ADVANCE;
  const stat = (label: string, value: string) => `${label} <tspan fill="${C.text}" font-weight="600">${escapeHtml(value)}</tspan>`;
  const stats = s.daysShipped === 0 ? '' : [
    stat('longest streak', plural(s.longestStreak, 'day')),
    stat('ships', formatCount(s.ships)),
    stat('busiest', MONTHS[s.busiestMonth ?? 0]),
  ].join(` <tspan fill="${C.line}">/</tspan> `);

  // X lays the page title over the bottom-left corner, so that corner holds
  // the URL, which X shows under the card anyway.
  const link = `${host}${yearPath(data.handle, year)}`;
  const crewName = data.crew ? withoutEmoji(data.crew) : '';
  const crewRoom = 1072 - link.length * 18 * ADVANCE - 40 - 'crew '.length * 18 * ADVANCE;
  const crewLine = crewName
    ? `<text x="1136" y="581" font-size="18" fill="${C.text3}" text-anchor="end">crew <tspan fill="${C.text}">${escapeHtml(clip(crewName, crewRoom, 18))}</tspan></text>`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="630" viewBox="0 0 1200 630" font-family="Geist Mono">
<defs>
  <radialGradient id="glow" cx="0.75" cy="0.25" r="0.65"><stop offset="0" stop-color="${C.wash}"/><stop offset="1" stop-color="${C.bg}"/></radialGradient>
  <clipPath id="face"><circle cx="1104" cy="68" r="32"/></clipPath>
</defs>
<rect width="1200" height="630" fill="url(#glow)"/>
${cardGem()}
${t(106, 79, 22, C.text, 'vibetime', ' font-weight="600"')}
${t(226, 79, 22, C.text3, '· your year shipping with AI')}
<circle cx="1104" cy="68" r="32" fill="${C.avatar}"/>
${avatar ? `<image x="1072" y="36" width="64" height="64" clip-path="url(#face)" preserveAspectRatio="xMidYMid slice" xlink:href="${avatar}"/>` : ''}
${t(1052, 66, handleSize, C.text, shownHandle, ' font-weight="600" text-anchor="end"')}
${t(1052, 92, 16, C.text3, since, ' text-anchor="end"')}
${t(64, 204, bigSize, C.accent, big, ' font-weight="600"')}
${t(bigEnd + 18, 204, 30, C.text3, `day${s.daysShipped === 1 ? '' : 's'} shipped in ${year}`)}
<text x="64" y="254" font-size="19" fill="${C.text3}">${stats}</text>
${months.join('')}
${cells.join('')}
<rect x="64" y="543" width="1072" height="1" fill="${C.line}"/>
${t(64, 581, 18, C.text3, escapeHtml(link))}
${crewLine}
</svg>`;
}

export function renderYearPage(year: number, data: YearData, nav: NavContext, back: BackLink, today: string): string {
  const s = summarize(data.days);
  const handle = escapeHtml(data.handle);
  const path = yearPath(data.handle, year);
  const card = `${path}/og.png?d=${today}`;
  const pageUrl = `${nav.origin}${path}`;

  const track = `<section class="panel"><div class="panel-h"><h2>track your own year</h2><span>free, open source</span></div>
  <div class="panel-b"><p class="y-lede">vibetime measures the work you actually ship with Claude Code, Codex, Cursor and other AI coding tools, from your own git history. No code leaves your machine.</p>${command(INSTALL)}</div></section>`;

  let main: string;
  if (s.daysShipped === 0) {
    main = `<div class="notice"><h1>nothing shipped in ${year}</h1><p>@${handle} has no ships dated ${year} yet.</p></div>`;
  } else {
    const xText = `my ${year} on vibetime: ${plural(s.daysShipped, 'day')} shipped with AI`;
    const xHref = `https://x.com/intent/post?text=${encodeURIComponent(xText)}&url=${encodeURIComponent(pageUrl)}`;
    main = `<img class="y-card" src="${escapeHtml(card)}" width="1200" height="630" alt="${escapeHtml(`@${data.handle}: ${yearDescription(year, s)}`)}">
  <div class="y-share">
    <a class="btn btn-primary" href="${escapeHtml(xHref)}" target="_blank" rel="noopener">share on X</a>
    <button class="btn" type="button" data-copy="${escapeHtml(pageUrl)}">${icon('copy', 'copy-idle')}${icon('check', 'copy-done')}copy link</button>
    <a class="btn" href="${escapeHtml(card)}" download="vibetime-${year}-${handle}.png">download image</a>
  </div>`;
  }

  const report = reportLive(year, today);
  const reportLink = report
    ? `<a class="rp-link" href="/${year}">the ${year} report: what ${formatCount(report.devs)} developers shipping with AI did this year${icon('arrow-right')}</a>`
    : '';

  return renderPage({
    title: `@${data.handle}'s ${year} · vibetime`,
    place: null,
    nav,
    preview: { title: `@${data.handle}'s ${year} on vibetime`, description: yearDescription(year, s), image: card },
    body: `${renderBack(back)}
  <p class="y-kicker">${year} on vibetime</p>
  <h1 class="y-h1">@${handle}'s year shipping with AI</h1>
  ${main}
  ${reportLink}
  ${track}`,
  });
}
