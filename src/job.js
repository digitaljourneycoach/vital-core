import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';
import { loadConfig, DIRS } from './lib/config.js';
import { normalizeUrl, pageId, buildUrlFilter } from './lib/urls.js';
import { resolveCanonicalOrigin } from './lib/canonical.js';
import { detectBlock } from './lib/access.js';
import { cookieNames } from './lib/probe.js';
import { isoWeek } from './lib/week.js';
import { parseRobots } from './lib/robots.js';
import { discoverFromSitemaps } from './lib/sitemap.js';
import { ratesFor, shouldRun } from './lib/sampling.js';
import { attachCollectors, auditLoadedPage } from './lib/page-audit.js';
import { runSecurity } from './engines/security.js';
import { runPublicInterest } from './engines/public-interest.js';
import { classifyFinding, resolveWcag } from './lib/wcag.js';

/**
 * Job mode: check one page (or one site's origin-level facts) for a caller
 * that does its own ordering, pacing, retries and storage. The page record
 * is the one scan.js writes, built by the same code (src/lib/page-audit.js).
 * Nothing is kept between calls and nothing is written unless the caller
 * asks for screenshots and names a directory.
 */

const LINKS_CAP = 1000;

/**
 * Moves a page job's screenshot into its answer as base64 JPEG
 * (`screenshot_jpeg`), so a caller on another machine can store it, and
 * deletes the job's screenshot directory. The record keeps the metadata
 * (size, full page or not) that element rectangles are placed against.
 */
export function screenshotIntoAnswer(result, dir) {
  try {
    const shot = result?.record?.screenshot;
    if (shot?.available && shot.file_name) {
      try {
        result.screenshot_jpeg = fs.readFileSync(path.join(dir, path.basename(shot.file_name))).toString('base64');
      } catch {
        result.record.screenshot = { available: false, reason: 'file-missing' };
      }
    }
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  return result;
}

// Settings use the same keys as a target in config/targets.yml, so they are
// validated and defaulted the same way: this fleet's `defaults` fill gaps.
/**
 * Browser launch options for job mode. A host whose Playwright browser
 * download is unreliable can use an installed Chrome instead
 * (VITAL_BROWSER_CHANNEL=chrome) or a given binary (VITAL_CHROMIUM_PATH).
 */
export function jobLaunchOptions(env = process.env) {
  const options = { args: ['--disable-dev-shm-usage'] };
  if (env.VITAL_CHROMIUM_PATH) options.executablePath = env.VITAL_CHROMIUM_PATH;
  else if (env.VITAL_BROWSER_CHANNEL) options.channel = env.VITAL_BROWSER_CHANNEL;
  return options;
}

export function resolveJobTarget(settings = {}, { rawYaml } = {}) {
  const raw = rawYaml ?? fs.readFileSync(path.join(DIRS.config, 'targets.yml'), 'utf8');
  const cfg = YAML.parse(raw) ?? {};
  const { domain, sampling, ...rest } = settings;
  if (!domain) throw new Error('Job settings need a domain.');
  const config = loadConfig(YAML.stringify({ ...cfg, sampling: { ...(cfg.sampling ?? {}), ...(sampling ?? {}) }, targets: [{ domain, ...rest }] }));
  return { config, target: config.targets[0] };
}

function engineGate({ engines, config, target, id, week }) {
  if (Array.isArray(engines)) {
    const set = new Set(engines);
    return (engine) => set.has(engine);
  }
  const rates = ratesFor(config, target);
  return (engine) => shouldRun(engine, id, week, rates[engine]);
}

function originOf(url) {
  const u = new URL(url);
  return `${u.protocol}//${u.host}`;
}

async function fetchText(url, userAgent, timeoutMs) {
  try {
    const res = await fetch(url, { headers: { 'user-agent': userAgent }, signal: AbortSignal.timeout(Math.min(timeoutMs ?? 10000, 10000)) });
    return res.ok ? await res.text() : '';
  } catch {
    return '';
  }
}

const IMPACTS = new Set(['critical', 'serious', 'moderate', 'minor']);

/**
 * One line per failing rule, with its WCAG criterion and class already
 * resolved, so a caller with no copy of vital-core's tables can sort AA
 * from AAA and best practice. Examples keep the selector and where the
 * element sits (CMS field, component, region and its nearest landmark), never its
 * text or HTML.
 */
export function compactFindings(record) {
  const out = [];
  for (const [rule, v] of Object.entries(record?.axe?.violations ?? {})) {
    const wcag = resolveWcag('axe-core', { tags: v.tags ?? [] });
    out.push({
      engine: 'axe',
      rule,
      impact: IMPACTS.has(v.impact) ? v.impact : null,
      help: String(v.help ?? '').slice(0, 200),
      help_url: String(v.helpUrl ?? ''),
      count: v.count ?? 0,
      wcag: wcag ? { sc: wcag.sc, level: wcag.level, version: wcag.wcag_version } : null,
      class: classifyFinding('axe-core', { tags: v.tags ?? [] }, wcag),
      examples: (v.examples ?? []).slice(0, 3).map((e) => ({
        selector: String(e.element?.selector ?? e.target ?? '').slice(0, 200),
        where: e.element?.where ?? null,
        landmark: typeof e.semantic_context?.nearest_region?.role === 'string' ? e.semantic_context.nearest_region.role : null,
      })),
    });
  }
  for (const [rule, v] of Object.entries(record?.alfa?.failed ?? {})) {
    const wcag = resolveWcag('alfa', { ruleId: rule });
    out.push({
      engine: 'alfa',
      rule,
      impact: null,
      help: '',
      help_url: String(v.ruleUrl ?? ''),
      count: v.count ?? 0,
      wcag: wcag ? { sc: wcag.sc, level: wcag.level, version: wcag.wcag_version } : null,
      class: classifyFinding('alfa', { ruleId: rule }, wcag),
      examples: (v.examples ?? []).slice(0, 3).map((e) => ({ selector: String(e.target ?? '').slice(0, 200), where: null, landmark: null })),
    });
  }
  return out;
}

/**
 * Headers meant for one host only, such as a CDN's bot bypass token or a
 * site's own check token. Unlike `headers`, which go with every request the
 * page makes, these never reach a third party.
 */
export function headersForHost(hostHeaders, url) {
  if (!hostHeaders || typeof hostHeaders !== 'object') return {};
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return {}; }
  for (const [name, value] of Object.entries(hostHeaders)) {
    if (name.toLowerCase() === host && value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([k, v]) => /^[A-Za-z0-9-]+$/.test(k) && typeof v === 'string'));
    }
  }
  return {};
}

/**
 * A short hash of the page's element outline (tags and classes, no text), so
 * pages built from one template share it whatever their words say. Lists are
 * folded to one child per tag so a longer table or menu keeps the same shape.
 */
export async function pageShape(page) {
  const outline = await page.evaluate(() => {
    const walk = (el, depth) => {
      if (depth > 6) return '';
      const cls = [...el.classList].filter((c) => !/\d/.test(c)).sort().slice(0, 4).join('.');
      const seen = new Set();
      let kids = '';
      for (const child of el.children) {
        if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'svg'].includes(child.tagName)) continue;
        const sub = walk(child, depth + 1);
        if (seen.has(sub)) continue;
        seen.add(sub);
        kids += sub;
      }
      return `<${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}>${kids}</>`;
    };
    return document.body ? walk(document.body, 0) : '';
  }).catch(() => '');
  return outline ? crypto.createHash('sha1').update(outline).digest('hex').slice(0, 16) : null;
}

/** Playwright cookies for a signed-in check, each tied to its own domain. */
export function cleanCookies(cookies) {
  if (!Array.isArray(cookies)) return [];
  return cookies
    .filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string' && typeof c.domain === 'string' && c.domain)
    .map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: typeof c.path === 'string' ? c.path : '/',
      ...(typeof c.expires === 'number' ? { expires: c.expires } : {}),
      httpOnly: c.httpOnly === true,
      secure: c.secure === true,
      sameSite: ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite : 'Lax',
    }));
}

async function headContentType(url, userAgent, timeoutMs, headers) {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(Math.min(timeoutMs ?? 15000, 15000)), headers: { ...headers, 'user-agent': userAgent } });
    return (res.headers.get('content-type') || '').toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Once per site per run: the canonical origin, robots.txt, and the
 * origin-level checks the caller asks for ('security', 'public-interest').
 * `sitemapCap` > 0 also lists up to that many URLs from the sitemaps.
 */
export async function runSiteJob({ url, settings = {}, checks = ['security', 'public-interest'], sitemapCap = 0, rawYaml } = {}) {
  const domain = settings.domain ?? new URL(url).hostname;
  const { target } = resolveJobTarget({ ...settings, domain }, { rawYaml });
  const start = url ?? `https://${target.domain}`;
  const canonical = await resolveCanonicalOrigin(originOf(start), target.user_agent, target.nav_timeout_ms);
  const siteOrigin = canonical.origin;
  const robotsTxt = await fetchText(new URL('/robots.txt', siteOrigin), target.user_agent, target.nav_timeout_ms);
  const robots = parseRobots(robotsTxt, target.user_agent);
  const result = {
    domain: target.domain,
    checkedAt: new Date().toISOString(),
    canonical,
    robots: { rootAllowed: robots.isAllowed('/'), crawlDelay: robots.crawlDelay, text: robotsTxt.slice(0, 100_000) },
  };
  if (checks.includes('security')) {
    result.security = await runSecurity(siteOrigin, target.user_agent, target.nav_timeout_ms, { httpsProblem: canonical.httpsProblem, governmentDomains: target.governmentDomains });
  }
  if (checks.includes('public-interest')) {
    result.publicInterest = await runPublicInterest(siteOrigin, target.domain, target.user_agent);
  }
  if (sitemapCap > 0) {
    result.sitemapUrls = await discoverFromSitemaps(siteOrigin, new URL(siteOrigin).hostname, target.user_agent, sitemapCap, target.urlIgnoreParams ?? []);
  }
  return result;
}

/**
 * Check one page. `browser` is a Playwright browser the caller keeps open;
 * each job gets a fresh context, closed afterwards, so no cookies or storage
 * carry over. Pass `siteOrigin` (and `httpsProblem`, `robotsTxt`) from
 * runSiteJob so pages are keyed and filtered the way scan.js keys them.
 *
 * Returns { outcome, url, record?, redirect?, links?, error? } where outcome
 * is ok, blocked, redirect, non-html, robots, url-filtered, invalid,
 * timeout or error. A redirect elsewhere on the site is audited under the
 * landing URL and reported with `redirect: { from, to }`.
 */
export async function runPageJob({
  browser,
  url,
  settings = {},
  siteOrigin,
  httpsProblem = null,
  robotsTxt = null,
  engines,
  depth = 0,
  priority = false,
  fetchUrl,
  runId,
  headers,
  hostHeaders,
  cookies,
  proxy,
  screenshotsDir = null,
  lighthouse = null,
  originCache = {},
  rawYaml,
} = {}) {
  if (!browser) throw new Error('runPageJob needs a Playwright browser.');
  const domain = settings.domain ?? new URL(url).hostname;
  const { config, target } = resolveJobTarget({ ...settings, domain }, { rawYaml });
  const origin = siteOrigin ?? originOf(url);
  const host = new URL(origin).hostname;
  const ignore = target.urlIgnoreParams ?? [];
  const norm = normalizeUrl(url, origin, host, origin, ignore);
  if (!norm) return { outcome: 'invalid', url };

  const urlFilter = buildUrlFilter(target);
  if (!priority && !urlFilter(norm)) return { outcome: 'url-filtered', url: norm };
  const robots = robotsTxt != null ? parseRobots(robotsTxt, target.user_agent) : null;
  if (robots && !robots.isAllowed(new URL(norm).pathname)) return { outcome: 'robots', url: norm };

  const week = isoWeek();
  const id = pageId(norm);
  const jobRunId = runId ?? `job-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const target_ = fetchUrl ?? norm;
  const scannedAt = () => new Date().toISOString();

  const ownHeaders = headersForHost(hostHeaders, target_);
  const headType = await headContentType(target_, target.user_agent, target.nav_timeout_ms, { ...headers, ...ownHeaders });
  if (headType && !headType.includes('html') && !headType.includes('xml')) {
    return { outcome: 'non-html', url: norm, record: { pageId: id, url: norm, week, runId: jobRunId, scannedAt: scannedAt(), status: 200, depth, nonHtml: { contentType: headType } } };
  }

  const context = await browser.newContext({
    userAgent: target.user_agent,
    viewport: { width: 1280, height: 800 },
    ...(headers ? { extraHTTPHeaders: headers } : {}),
    ...(proxy ? { proxy } : {}),
  });
  context.setDefaultNavigationTimeout(target.nav_timeout_ms);
  const jar = cleanCookies(cookies);
  if (jar.length) await context.addCookies(jar);
  if (hostHeaders && Object.keys(hostHeaders).length) {
    await context.route(
      (u) => Object.keys(headersForHost(hostHeaders, u.toString())).length > 0,
      (route) => route.fallback({ headers: { ...route.request().headers(), ...headersForHost(hostHeaders, route.request().url()) } }),
    );
  }
  const networkIdleCap = Math.min(parseInt(target.networkidle_cap_ms ?? 8000, 10), target.nav_timeout_ms);
  const settleDelay = parseInt(target.settle_delay_ms ?? 1000, 10);

  try {
    const page = await context.newPage();
    const runsFor = (pid) => engineGate({ engines, config, target, id: pid, week });
    let runs = runsFor(id);
    const collectors = attachCollectors(page, norm, runs);
    const response = await page.goto(target_, { waitUntil: 'load' });
    const status = response?.status() ?? 0;

    let recId = id;
    let recUrl = norm;
    let redirect = null;
    const landed = normalizeUrl(page.url(), page.url(), fetchUrl ? new URL(page.url()).hostname : host, fetchUrl ? originOf(page.url()) : origin, ignore);
    const landedUrl = landed && fetchUrl ? landed.replace(/^https?:\/\/[^/]+/, origin) : landed;
    if (landedUrl && landedUrl !== norm) {
      redirect = { from: norm, to: landedUrl };
      recUrl = landedUrl;
      recId = pageId(landedUrl);
      runs = runsFor(recId);
    }

    const setCookies = ((await response?.headersArray?.()) ?? [])
      .filter((h) => h.name.toLowerCase() === 'set-cookie').map((h) => h.value);
    const block = detectBlock({ status, headers: response?.headers() ?? {}, cookies: cookieNames(setCookies) });
    if (block) {
      return { outcome: 'blocked', url: recUrl, redirect, record: { pageId: recId, url: recUrl, week, runId: jobRunId, scannedAt: scannedAt(), status, depth, blocked: block } };
    }

    try { await page.waitForLoadState('networkidle', { timeout: networkIdleCap }); } catch { /* capped wait */ }
    await page.waitForTimeout(settleDelay);

    const record = { pageId: recId, url: recUrl, week, runId: jobRunId, scannedAt: scannedAt(), status, depth };
    const hrefs = await auditLoadedPage({
      page,
      response,
      record,
      runs,
      target,
      siteOrigin: origin,
      canonical: { origin, httpsProblem },
      browser,
      originCache,
      collectors,
      lighthouse,
      screenshots: screenshotsDir ? { enabled: true, config: target.screenshots, dir: screenshotsDir, canTake: () => true, taken: () => {} } : null,
    });

    if (hrefs) record.title = (await page.title().catch(() => '')).trim().slice(0, 255);
    const shape = hrefs ? await pageShape(page) : null;

    const links = { sameSite: [], all: [] };
    if (hrefs) {
      const same = new Set();
      const all = new Set();
      const base = page.url();
      for (const href of hrefs) {
        let abs;
        try { abs = new URL(href, base); } catch { continue; }
        if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
        abs.hash = '';
        const absUrl = fetchUrl ? abs.toString().replace(originOf(fetchUrl), origin) : abs.toString();
        if (all.size < LINKS_CAP) all.add(absUrl);
        const n = normalizeUrl(absUrl, origin, host, origin, ignore);
        if (n && n !== recUrl && urlFilter(n) && same.size < LINKS_CAP) same.add(n);
      }
      links.sameSite = [...same];
      links.all = [...all];
    }
    return { outcome: redirect ? 'redirect' : 'ok', url: recUrl, redirect, record, links, findings: compactFindings(record), ...(shape ? { shape } : {}) };
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/Download is starting/i.test(msg)) {
      return { outcome: 'non-html', url: norm, record: { pageId: id, url: norm, week, runId: jobRunId, scannedAt: scannedAt(), status: 200, depth, nonHtml: { contentType: 'download' } } };
    }
    return { outcome: /timeout/i.test(msg) ? 'timeout' : 'error', url: norm, error: msg.slice(0, 300) };
  } finally {
    await context.close().catch(() => {});
  }
}
