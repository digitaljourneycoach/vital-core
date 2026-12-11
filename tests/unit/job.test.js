import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { jobLaunchOptions, resolveJobTarget, runPageJob } from '../../src/job.js';

const YAML_FIXTURE = `defaults:
  delay_ms: 0
  nav_timeout_ms: 15000
  networkidle_cap_ms: 500
  settle_delay_ms: 0
  max_crawl_depth: 4
  user_agent: "vital-job-test/0.1"
sampling:
  axe: 100
  alfa: 0
targets: []
`;

let browser;
let server;
let base;
const routes = new Map();

before(async () => {
  browser = await chromium.launch(jobLaunchOptions());
  server = http.createServer((req, res) => {
    const r = routes.get(req.url.split('?')[0]);
    if (!r) { res.writeHead(404, { 'content-type': 'text/html' }); res.end('<!doctype html><title>nf</title>'); return; }
    res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'text/html; charset=utf-8', ...(r.headers ?? {}) });
    res.end(r.body ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  routes.set('/', { body: `<!doctype html><html lang="en"><title>Home</title><main><h1>Home</h1>
    <img src="/x.png"><a href="/about">About</a> <a href="/search?q=1">Search</a>
    <a href="https://elsewhere.example/page">Out</a> <a href="mailto:a@b.c">Mail</a></main></html>` });
  routes.set('/about', { body: '<!doctype html><html lang="en"><title>About</title><main><h1>About</h1></main></html>' });
  routes.set('/old', { status: 301, headers: { location: '/about' } });
  routes.set('/blocked', { status: 403, headers: { 'cf-mitigated': 'challenge' }, body: '<!doctype html><title>Just a moment</title>' });
  routes.set('/doc', { type: 'application/pdf', body: '%PDF-1.4' });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

const settings = () => ({ domain: '127.0.0.1', url_exclude: ['/search'] });
const job = (path, extra = {}) => runPageJob({ browser, url: `${base}${path}`, settings: settings(), siteOrigin: base, rawYaml: YAML_FIXTURE, ...extra });

test('settings default to the fleet defaults and accept a UK legal baseline', () => {
  const plain = resolveJobTarget({ domain: 'example.gov.uk' }, { rawYaml: YAML_FIXTURE }).target;
  assert.equal(plain.spelling_locale, 'en-US');
  assert.equal(plain.user_agent, 'vital-job-test/0.1');
  const uk = resolveJobTarget({
    domain: 'example.gov.uk',
    spelling_locale: 'en-GB',
    finding_policy: { conformance: { standard: 'WCAG', version: '2.2', level: 'AA', legal_baseline: { name: 'PSBAR 2018', version: '2.1', level: 'AA' } } },
  }, { rawYaml: YAML_FIXTURE }).target;
  assert.equal(uk.spelling_locale, 'en-GB');
  assert.equal(uk.findingPolicy.conformance.legal_baseline.name, 'PSBAR 2018');
  assert.throws(() => resolveJobTarget({}, { rawYaml: YAML_FIXTURE }), /domain/);
});

test('a page job returns a scan-shaped record and filtered links', async () => {
  const r = await job('/', { engines: ['axe'] });
  assert.equal(r.outcome, 'ok');
  for (const key of ['pageId', 'url', 'week', 'runId', 'scannedAt', 'status', 'depth', 'axe']) assert.ok(key in r.record, key);
  assert.equal(r.record.status, 200);
  assert.ok(r.record.axe.violationCount > 0, 'image without alt is found');
  assert.equal(r.record.alfa, undefined, 'only the engines asked for run');
  assert.deepEqual(r.links.sameSite, [`${base}/about`]);
  assert.ok(r.links.all.includes('https://elsewhere.example/page'));
  assert.ok(!r.links.all.some((u) => u.startsWith('mailto:')));
});

test('a redirect within the site is audited under the landing URL', async () => {
  const r = await job('/old', { engines: ['axe'] });
  assert.equal(r.outcome, 'redirect');
  assert.deepEqual(r.redirect, { from: `${base}/old`, to: `${base}/about` });
  assert.equal(r.record.url, `${base}/about`);
});

test('a firewall challenge is blocked, never audited', async () => {
  const r = await job('/blocked', { engines: ['axe'] });
  assert.equal(r.outcome, 'blocked');
  assert.equal(r.record.status, 403);
  assert.ok(r.record.blocked);
  assert.equal(r.record.axe, undefined);
});

test('non-HTML, excluded and robots-disallowed URLs are not loaded', async () => {
  assert.equal((await job('/doc')).outcome, 'non-html');
  assert.equal((await job('/search?q=2')).outcome, 'url-filtered');
  assert.equal((await job('/about', { robotsTxt: 'User-agent: *\nDisallow: /about' })).outcome, 'robots');
});

test('each job starts with no cookies from the last one', async () => {
  routes.set('/set', { headers: { 'set-cookie': 'seen=1; Path=/' }, body: '<!doctype html><html lang="en"><title>Set</title></html>' });
  routes.set('/echo', { body: '<!doctype html><html lang="en"><title>Echo</title></html>' });
  let cookieOnEcho = 'unset';
  const orig = routes.get('/echo');
  server.prependListener('request', (req) => { if (req.url === '/echo') cookieOnEcho = req.headers.cookie ?? ''; });
  await job('/set', { engines: [] });
  await job('/echo', { engines: [] });
  assert.equal(cookieOnEcho, '');
  assert.ok(orig);
});

test('launch options use a given browser binary, else an installed channel', () => {
  assert.deepEqual(jobLaunchOptions({}).args, ['--disable-dev-shm-usage']);
  assert.equal(jobLaunchOptions({ VITAL_BROWSER_CHANNEL: 'chrome' }).channel, 'chrome');
  const both = jobLaunchOptions({ VITAL_BROWSER_CHANNEL: 'chrome', VITAL_CHROMIUM_PATH: '/opt/x' });
  assert.equal(both.executablePath, '/opt/x');
  assert.equal(both.channel, undefined);
});

test('screenshotIntoAnswer moves the JPEG into the answer and deletes the directory', async () => {
  const { screenshotIntoAnswer } = await import('../../src/job.js');
  const fsm = await import('node:fs');
  const os = await import('node:os');
  const p = await import('node:path');
  const dir = fsm.mkdtempSync(p.join(os.tmpdir(), 'shot-test-'));
  fsm.writeFileSync(p.join(dir, 'abc.jpg'), Buffer.from([1, 2, 3]));
  const answer = screenshotIntoAnswer({ record: { screenshot: { available: true, file_name: 'abc.jpg', width: 10, height: 20 } } }, dir);
  assert.equal(answer.screenshot_jpeg, Buffer.from([1, 2, 3]).toString('base64'));
  assert.equal(answer.record.screenshot.width, 10);
  assert.equal(fsm.existsSync(dir), false);

  const dir2 = fsm.mkdtempSync(p.join(os.tmpdir(), 'shot-test-'));
  const missing = screenshotIntoAnswer({ record: { screenshot: { available: true, file_name: 'gone.jpg' } } }, dir2);
  assert.equal(missing.screenshot_jpeg, undefined);
  assert.equal(missing.record.screenshot.available, false);
  const none = screenshotIntoAnswer({ outcome: 'blocked' }, fsm.mkdtempSync(p.join(os.tmpdir(), 'shot-test-')));
  assert.equal(none.screenshot_jpeg, undefined);
});

test('host headers go to their own host only, and cookies sign the page in', async () => {
  const other = `http://localhost:${server.address().port}`;
  routes.set('/private', { body: `<!doctype html><html lang="en"><title>Private</title><main><h1>Private</h1><img alt="" src="${other}/pixel"></main></html>` });
  routes.set('/pixel', { type: 'image/gif', body: '' });
  const seen = {};
  const listener = (req) => {
    const p = req.url.split('?')[0];
    if (p === '/private' || p === '/pixel') seen[`${req.method} ${p} ${req.headers.host.split(':')[0]}`] = { check: req.headers['x-site-check'] ?? '', cookie: req.headers.cookie ?? '' };
  };
  server.prependListener('request', listener);
  const r = await job('/private', {
    engines: [],
    hostHeaders: { '127.0.0.1': { 'x-site-check': 'secret', 'bad header': 'x' } },
    cookies: [{ name: 'session', value: 'abc', domain: '127.0.0.1', path: '/' }, { name: 'nodomain', value: 'x' }],
  });
  server.removeListener('request', listener);
  assert.equal(r.outcome, 'ok');
  assert.equal(seen['GET /private 127.0.0.1'].check, 'secret');
  assert.equal(seen['HEAD /private 127.0.0.1'].check, 'secret');
  assert.match(seen['GET /private 127.0.0.1'].cookie, /session=abc/);
  assert.equal(seen['GET /pixel localhost'].check, '', 'never sent to another host');
  assert.equal(seen['GET /pixel localhost'].cookie, '');
});

test('headersForHost and cleanCookies keep only well-formed values', async () => {
  const { headersForHost, cleanCookies } = await import('../../src/job.js');
  assert.deepEqual(headersForHost({ 'WWW.Example.org': { 'x-a': '1', 'x b': '2', 'x-c': 3 } }, 'https://www.example.org/p'), { 'x-a': '1' });
  assert.deepEqual(headersForHost({ 'www.example.org': { 'x-a': '1' } }, 'https://cdn.example.org/p'), {});
  assert.deepEqual(headersForHost(null, 'https://x.org/'), {});
  const jar = cleanCookies([{ name: 'a', value: 'b', domain: '.example.org', sameSite: 'Weird', httpOnly: true }, { name: 'x', value: 'y' }, 'nope']);
  assert.deepEqual(jar, [{ name: 'a', value: 'b', domain: '.example.org', path: '/', httpOnly: true, secure: false, sameSite: 'Lax' }]);
});

test('a page job lists its findings with WCAG level and where each example sits', async () => {
  routes.set('/aaa', { body: `<!doctype html><html lang="en"><title>AAA</title><header><img src="/x.png"></header><main><h1>AAA</h1>
    <p style="color:#767676;background:#fff">Grey text that passes AA but fails AAA contrast.</p></main></html>` });
  const plain = await job('/aaa', { engines: ['axe'] });
  const img = plain.findings.find((f) => f.rule === 'image-alt');
  assert.equal(img.impact, 'critical');
  assert.equal(img.wcag.level, 'A');
  assert.equal(img.class, 'WCAG 2.0 A');
  assert.equal(img.examples[0].landmark, 'banner');
  assert.ok(!plain.findings.some((f) => f.rule === 'color-contrast-enhanced'), 'AAA rules are off unless asked for');

  const aaa = await runPageJob({ browser, url: `${base}/aaa`, settings: { ...settings(), axe_aaa: true }, siteOrigin: base, rawYaml: YAML_FIXTURE, engines: ['axe'] });
  const enhanced = aaa.findings.find((f) => f.rule === 'color-contrast-enhanced');
  assert.ok(enhanced, 'axe_aaa turns the AAA rules on');
  assert.equal(enhanced.class, 'WCAG 2.x AAA');
});

test('pages from one template share a shape whatever their words or list lengths', async () => {
  const council = (name, rows) => `<!doctype html><html lang="en"><title>${name}</title><body><header class="site"><a href="/">DJC</a></header>
    <main class="council"><h1>${name}</h1><ul class="rows">${rows.map((r) => `<li class="row">${r}</li>`).join('')}</ul></main></body></html>`;
  routes.set('/c/a', { body: council('Adur', ['one', 'two']) });
  routes.set('/c/b', { body: council('Brighton and Hove', ['one', 'two', 'three', 'four']) });
  routes.set('/essay', { body: '<!doctype html><html lang="en"><title>Essay</title><body><article class="post"><h1>Essay</h1><p>Words</p><figure><img alt="x" src="/x.png"></figure></article></body></html>' });
  const [a, b, essay] = await Promise.all(['/c/a', '/c/b', '/essay'].map((p) => job(p, { engines: [] })));
  assert.match(a.shape, /^[0-9a-f]{16}$/);
  assert.equal(a.shape, b.shape);
  assert.notEqual(a.shape, essay.shape);
});
