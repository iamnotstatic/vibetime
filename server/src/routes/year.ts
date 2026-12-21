import type { Env } from '../env.js';
import { html } from '../http.js';
import { shared } from '../cache.js';
import { crewsOf } from '../crews.js';
import { currentViewer, pageCacheControl, signInEnabled, themeOf, webOrigin } from '../web-session.js';
import { WRAP_YEARS, gridStart, yearEnd } from '../year.js';
import { backFrom } from '../views/layout.js';
import { ogImageResponse, renderPng } from '../views/og.js';
import { renderProfileNotFound } from '../views/profile.js';
import { renderYearCard, renderYearPage, yearPath, type YearData } from '../views/year.js';
import { dayKey } from '../window.js';
import { PAGE_HEADERS, avatarDataUri, parseProfileHandle } from './profile.js';

const DATA_FRESH_SECONDS = 3600;
const CARD_TTL_SECONDS = 6 * 3600;

export interface YearPath {
  handle: string;
  year: number;
  card: boolean;
}

export function parseYearPath(pathname: string): YearPath | null {
  const m = /^(\/@[^/]+)\/(\d{4})(\/og\.png)?$/.exec(pathname);
  if (!m) return null;
  const handle = parseProfileHandle(m[1]);
  const year = Number(m[2]);
  if (!handle || !WRAP_YEARS.includes(year)) return null;
  return { handle, year, card: Boolean(m[3]) };
}

// Viewed far more than it changes, and a share sends every preview bot at
// once, so one read per handle per colo per hour, including for unknown handles.
function yearData(env: Env, handle: string, year: number): Promise<YearData | null> {
  return shared(env, `year:${year}:${handle.toLowerCase()}`, DATA_FRESH_SECONDS, async () => {
    const user = await env.DB.prepare(
      `SELECT github_id, handle, avatar_url FROM users WHERE handle = ? COLLATE NOCASE`,
    ).bind(handle).first<{ github_id: number; handle: string; avatar_url: string | null }>();
    if (!user) return null;
    const [days, crews] = await Promise.all([
      env.DB.prepare(
        `SELECT day, SUM(ships) AS n FROM ship_events
          WHERE user_github_id = ? AND day >= ? AND day <= ? GROUP BY day`,
      ).bind(user.github_id, `${year}-01-01`, yearEnd(year)).all<{ day: string; n: number }>(),
      crewsOf(env, user.github_id).catch(() => []),
    ]);
    return {
      handle: user.handle,
      avatarUrl: user.avatar_url,
      crew: crews[0]?.name ?? null,
      days: (days.results ?? []).filter((d) => d.day >= gridStart(year)),
    };
  });
}

// Grouped by the bot's own name. These counts are how a share is measured,
// with no script on the page.
function previewBot(userAgent: string): string {
  const m = /(Twitterbot|Slackbot|Discordbot|facebookexternalhit|LinkedInBot|TelegramBot|WhatsApp)/i.exec(userAgent);
  return m ? m[1].toLowerCase() : 'other';
}

export async function yearHtml(request: Request, env: Env, path: YearPath): Promise<Response> {
  const [data, viewer] = await Promise.all([yearData(env, path.handle, path.year), currentViewer(request, env)]);
  const nav = { viewer, signInEnabled: signInEnabled(env), path: new URL(request.url).pathname, origin: webOrigin(env), theme: themeOf(request) };
  const headers = { ...PAGE_HEADERS, ...pageCacheControl(viewer), 'vary': 'cookie, referer' };
  if (!data) {
    return html(renderProfileNotFound(path.handle, nav, backFrom(request, { href: '/leaderboard', label: 'leaderboard' })), { status: 404, headers });
  }
  const back = backFrom(request, { href: `/@${data.handle}`, label: `@${data.handle}` });
  return html(renderYearPage(path.year, data, nav, back, dayKey(new Date())), { headers });
}

export async function yearCard(request: Request, env: Env, path: YearPath): Promise<Response> {
  console.log(JSON.stringify({ event: 'year_card', year: path.year, handle: path.handle.toLowerCase(), bot: previewBot(request.headers.get('user-agent') ?? '') }));
  const cache = caches.default;
  const url = new URL(request.url);
  const today = dayKey(new Date());
  // Keyed by handle and day, never the caller's query string, so made-up
  // variants of the URL cannot each force a render.
  const key = new Request(`${url.origin}${yearPath(path.handle.toLowerCase(), path.year)}/og.png?d=${today}`, { method: 'GET' });
  const hit = await cache.match(key).catch(() => undefined);
  if (hit) return hit;
  try {
    const data = await yearData(env, path.handle, path.year);
    if (!data) return ogImageResponse();
    const avatar = await avatarDataUri(data.avatarUrl);
    const png = await renderPng(renderYearCard(path.year, data, avatar, today, new URL(webOrigin(env)).host));
    const res = new Response(png, {
      headers: { 'content-type': 'image/png', 'cache-control': `public, max-age=${CARD_TTL_SECONDS}`, 'x-content-type-options': 'nosniff' },
    });
    await cache.put(key, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    console.error('year card failed:', e instanceof Error ? e.message : e);
    return ogImageResponse();
  }
}

// One link for everyone, for posts and banners: a signed-in visitor lands on
// their own year, anyone else signs in first and comes back here.
export async function myYear(request: Request, env: Env, year: number): Promise<Response> {
  const viewer = await currentViewer(request, env);
  const to = viewer
    ? yearPath(viewer.handle, year)
    : signInEnabled(env) ? `/auth/github/start?next=${encodeURIComponent(`/${year}/me`)}` : '/leaderboard';
  return new Response(null, { status: 302, headers: { location: to, 'cache-control': 'private, no-store' } });
}
