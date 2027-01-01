import type { YearReport } from '../report.js';
import { command, escapeHtml, formatCount, renderPage, type NavContext } from './layout.js';
import { C, MONTHS, cardGem } from './og.js';
import { icon } from './style.js';
import { yearPath } from './year.js';

const INSTALL = ['npm i -g vibetime-cli', 'vibe init', 'vibe login'];

export function reportPath(year: number): string {
  return `/${year}`;
}

export function reportTitle(year: number): string {
  return `${year} on vibetime: a year shipping with AI`;
}

export function reportDescription(r: YearReport): string {
  return `what ${r.devs} developers shipping with AI did in ${r.year}: ${formatCount(r.daysShipped)} days shipped, ${r.multiTool.two} of ${r.multiTool.devs} on more than one tool.`;
}

const BAR_PX = 140;

// One series, so one color and no legend; every bar carries its own value, so
// nothing depends on hover.
function columns(label: string, rows: { key: string; value: number }[]): string {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return `<ol class="rp-cols" aria-label="${escapeHtml(label)}">${rows.map((r) =>
    `<li><span class="rp-stack"><span class="rp-v">${formatCount(r.value)}</span><span class="rp-col" style="height:${Math.max(2, Math.round((BAR_PX * r.value) / max))}px"></span></span><span class="rp-k">${escapeHtml(r.key)}</span></li>`).join('')}</ol>`;
}

function rows(label: string, items: { key: string; value: number }[], of: number): string {
  return `<ol class="rp-rows" aria-label="${escapeHtml(label)}">${items.map((r) =>
    `<li><span class="rp-k">${escapeHtml(r.key)}</span><span class="rp-track"><span class="rp-bar" style="width:${Math.max(1, Math.round((100 * r.value) / of))}%"></span></span><span class="rp-v">${formatCount(r.value)}</span></li>`).join('')}</ol>`;
}

function finding(n: string, text: string, extra = ''): string {
  return `<div class="rp-f"><span class="rp-n">${n}</span><div><p>${text}</p>${extra}</div></div>`;
}

const band = (b: YearReport['bands'][number]) => (b.max === null ? `${b.min}+ days` : `${b.min}-${b.max} days`);

export function renderReport(r: YearReport, nav: NavContext): string {
  const monthRows = (pick: (m: YearReport['months'][number]) => number) =>
    r.months.map((m) => ({ key: MONTHS[m.month], value: pick(m) }));
  const first = r.months[0], last = r.months.at(-1)!;
  const tools = r.tools.map((t) => ({ key: t.name, value: t.devs }));
  const unnamed = r.unnamedTools
    ? `<p class="rp-note">${r.unnamedTools} more tool${r.unnamedTools === 1 ? ' was' : 's were'} used by fewer than three people and ${r.unnamedTools === 1 ? 'is' : 'are'} not named.</p>`
    : '';
  const most = escapeHtml(r.mostDays.handle);
  const pageUrl = `${nav.origin}${reportPath(r.year)}`;
  const xHref = `https://x.com/intent/post?text=${encodeURIComponent(`${r.year} on vibetime: what ${r.devs} developers shipping with AI did this year`)}&url=${encodeURIComponent(pageUrl)}`;
  const counted = r.countedAt.slice(0, 10);

  const still = r.stillShipping;
  const steady = r.steady;
  const findings = [
    finding(`${still.inDecember} of ${still.before}`, `people who started before december were still shipping in december. ${r.lateStarters} of the ${r.devs} only started in august or later.`),
    ...(steady ? [finding(`${steady.halfPlus} of ${steady.eligible}`, `shipped on at least half the days since their first ship, counting everyone with a month or more since it. <a href="${escapeHtml(yearPath(r.mostDays.handle, r.year))}">@${most}</a> shipped on the most days: ${formatCount(r.mostDays.days)}.`,
      rows('people by days shipped', r.bands.map((b) => ({ key: band(b), value: b.devs })), Math.max(...r.bands.map((b) => b.devs)))
        + '<p class="rp-note">days shipped in the whole year, which mostly shows when someone started.</p>')] : []),
    finding(`${r.multiTool.two} of ${r.multiTool.devs}`, `used more than one AI coding tool, and ${r.multiTool.three} used three or more. below, how many people used each tool at least once.`,
      rows('people who used each tool', tools, r.devs) + unnamed),
    ...(r.weekendPct !== null ? [finding(`${r.weekendPct}%`, `of days shipped fell on a saturday or sunday, against ${Math.round(200 / 7)}% if every day were the same. it holds with the three people who shipped the most taken out.`)] : []),
    finding(`${r.shippedSessionsPct}%`, `of ${formatCount(r.sessions)} sessions ended in a ship. a session that ends with no commit, or only a small one, does not count.`),
  ].join('');

  return renderPage({
    title: `${reportTitle(r.year)} · vibetime`,
    place: null,
    nav,
    preview: { title: reportTitle(r.year), description: reportDescription(r), image: `${reportPath(r.year)}/og.png` },
    body: `<p class="y-kicker">the ${r.year} report</p>
  <h1 class="y-h1">${escapeHtml(reportTitle(r.year))}</h1>
  <p class="y-lede rp-lede">vibetime is an open-source CLI that counts what developers ship with AI coding tools, from git metadata alone. this is what its ${r.devs} developers did in ${r.year}. a small community, so read it as a look back at this one, not the state of AI coding.</p>
  <div class="y-share">
    <a class="btn btn-primary" href="${escapeHtml(xHref)}" target="_blank" rel="noopener">share on X</a>
    <button class="btn" type="button" data-copy="${escapeHtml(pageUrl)}">${icon('copy', 'copy-idle')}${icon('check', 'copy-done')}copy link</button>
  </div>
  <div class="kpis">
    <span class="kpi"><span class="v">${formatCount(r.devs)}</span><span class="l">developers shipped</span></span>
    <span class="kpi"><span class="v">${formatCount(r.daysShipped)}</span><span class="l">days shipped</span></span>
    <span class="kpi"><span class="v">${formatCount(r.ships)}</span><span class="l">ships</span></span>
    <span class="kpi"><span class="v">${formatCount(r.sessions)}</span><span class="l">sessions</span></span>
  </div>

  <div class="sec-h"><h2>month by month</h2></div>
  <div class="rp-pair">
    <section class="panel"><div class="panel-h"><h2>people who shipped</h2><span>${first.devs} in ${MONTHS[first.month]}, ${last.devs} in ${MONTHS[last.month]}</span></div>
      <div class="panel-b">${columns('people who shipped, by month', monthRows((m) => m.devs))}</div></section>
    <section class="panel"><div class="panel-h"><h2>days shipped</h2><span>one per person per day</span></div>
      <div class="panel-b">${columns('days shipped, by month', monthRows((m) => m.days))}</div></section>
  </div>

  <div class="sec-h"><h2>what stood out</h2></div>
  <div class="panel rp-fs">${findings}</div>

  <div class="sec-h"><h2>how this was counted</h2></div>
  <dl class="defs rp-defs">
    <div><dt>the data</dt><dd>everyone who shipped at least once in ${r.year}, counted on ${counted}. a session still open at midnight can add a december 31 ship after that, so the live profiles may be a day ahead. vibetime reads git metadata only: commits, line and file counts, never code or prompts.</dd></div>
    <div><dt>a day shipped</dt><dd>a day, in utc, on which a person landed at least one ship. it is the headline because no counting change has ever moved it.</dd></div>
    <div><dt>a ship</dt><dd>new work a session lands with a commit: more than 50 lines or more than 3 files. until september 14 a session could ship once a day, so ship totals before then are low. the monthly charts use days for that reason.</dd></div>
    <div><dt>tools</dt><dd>a tool is named only when at least three people used it, so no number describes one person. shell wrappers and imports are not counted as tools.</dd></div>
    <div><dt>checked, then left out</dt><dd>month-to-month tool trends: codex stops running a hook that changed until it is approved again, so a drop there can be measurement rather than people leaving. also left out: time of day, because days are in utc, and commit, line and hour totals, because sessions left open inflate hours.</dd></div>
    <div><dt>small numbers</dt><dd>${r.devs} people is a community, not a sample. a pattern made it in only if it still held, within three points, without the three people who shipped the most.</dd></div>
  </dl>
  <p class="rp-note">the numbers come from one script, <a href="https://github.com/iamnotstatic/vibetime/blob/main/tools/year-report.mjs">tools/year-report.mjs</a>, run once after the year ended.</p>

  <section class="panel"><div class="panel-h"><h2>your ${r.year}</h2><span>days shipped, longest streak, busiest month</span></div>
    <div class="panel-b"><p class="y-lede">everyone in this report has a card of their own year.</p>
    <div class="actions"><a class="btn btn-primary" href="/${r.year}/me">see your ${r.year}${icon('arrow-right')}</a></div></div></section>
  <section class="panel"><div class="panel-h"><h2>track your own year</h2><span>free, open source</span></div>
    <div class="panel-b"><p class="y-lede">vibetime counts what you ship with Claude Code, Codex, Cursor, OpenCode and other AI coding tools, from your own git history. no code leaves your machine.</p>${command(INSTALL)}</div></section>`,
  });
}

// Fixed dark colors, like the other cards: it is shown on other sites.
export function renderReportCard(r: YearReport, host: string): string {
  const t = (x: number, y: number, size: number, fill: string, body: string, extra = '') =>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}"${extra}>${body}</text>`;
  const max = Math.max(1, ...r.months.map((m) => m.devs));
  const slot = 1072 / r.months.length;
  const barW = Math.min(88, slot - 24);
  const base = 500, height = 190;
  const bars = r.months.map((m, i) => {
    const h = Math.max(4, Math.round((height * m.devs) / max));
    const x = 64 + i * slot + (slot - barW) / 2;
    return `<rect x="${x}" y="${base - h}" width="${barW}" height="${h}" rx="4" fill="${C.heat[3]}"/>`
      + t(x + barW / 2, base - h - 12, 18, C.text, String(m.devs), ' text-anchor="middle" font-weight="600"')
      + t(x + barW / 2, base + 28, 16, C.text3, MONTHS[m.month], ' text-anchor="middle"');
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" font-family="Geist Mono">
<defs><radialGradient id="glow" cx="0.75" cy="0.25" r="0.65"><stop offset="0" stop-color="${C.wash}"/><stop offset="1" stop-color="${C.bg}"/></radialGradient></defs>
<rect width="1200" height="630" fill="url(#glow)"/>
${cardGem()}
${t(106, 79, 22, C.text, 'vibetime', ' font-weight="600"')}
${t(226, 79, 22, C.text3, `· the ${r.year} report`)}
${t(64, 180, 64, C.accent, `${r.devs} developers`, ' font-weight="600"')}
${t(64, 228, 26, C.text3, `${formatCount(r.daysShipped)} days shipped with AI in ${r.year}`)}
${t(64, 290, 16, C.text3, 'people who shipped, by month')}
${bars}
<rect x="64" y="553" width="1072" height="1" fill="${C.line}"/>
${t(64, 591, 18, C.text3, escapeHtml(`${host}${reportPath(r.year)}`))}
${t(1136, 591, 18, C.text3, `${r.multiTool.two} of ${r.multiTool.devs} used 2+ AI tools`, ' text-anchor="end"')}
</svg>`;
}
