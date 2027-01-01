import type { Env } from '../env.js';
import { html } from '../http.js';
import { reportLive, type YearReport } from '../report.js';
import { renderReport, renderReportCard, reportPath } from '../views/report.js';
import { ogImageResponse, renderPng } from '../views/og.js';
import { currentViewer, pageCacheControl, signInEnabled, themeOf, webOrigin } from '../web-session.js';
import { dayKey } from '../window.js';
import { PAGE_HEADERS } from './profile.js';

// The numbers never change once written, so the card can live at the edge for
// a day and in browsers for an hour.
const CARD_TTL_SECONDS = 86400;

export interface ReportPath {
  report: YearReport;
  card: boolean;
}

// A report only exists for a year that is over.
export function parseReportPath(pathname: string, now = new Date()): ReportPath | null {
  const m = /^\/(\d{4})(\/og\.png)?$/.exec(pathname);
  if (!m) return null;
  const report = reportLive(Number(m[1]), dayKey(now));
  if (!report) return null;
  return { report, card: Boolean(m[2]) };
}

export async function reportHtml(request: Request, env: Env, path: ReportPath): Promise<Response> {
  const viewer = await currentViewer(request, env);
  const nav = { viewer, signInEnabled: signInEnabled(env), path: new URL(request.url).pathname, origin: webOrigin(env), theme: themeOf(request) };
  return html(renderReport(path.report, nav), { headers: { ...PAGE_HEADERS, ...pageCacheControl(viewer) } });
}

export async function reportCard(request: Request, env: Env, path: ReportPath): Promise<Response> {
  const cache = caches.default;
  const key = new Request(`${new URL(request.url).origin}${reportPath(path.report.year)}/og.png`, { method: 'GET' });
  const hit = await cache.match(key).catch(() => undefined);
  if (hit) return hit;
  try {
    const png = await renderPng(renderReportCard(path.report, new URL(webOrigin(env)).host));
    const res = new Response(png, {
      headers: { 'content-type': 'image/png', 'cache-control': `public, max-age=${CARD_TTL_SECONDS}`, 'x-content-type-options': 'nosniff' },
    });
    await cache.put(key, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    console.error('report card failed:', e instanceof Error ? e.message : e);
    return ogImageResponse();
  }
}
