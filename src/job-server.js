#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { jobLaunchOptions, runPageJob, runSiteJob, screenshotIntoAnswer } from './job.js';
import { runPdfJob, pdfAnalyserFromEnv } from './pdf-job.js';

/**
 * A small HTTP runner for job mode. One job per request, up to
 * VITAL_JOB_SLOTS at once, one browser per slot reused across jobs. A request
 * past the slots is answered busy (503), never queued: the caller paces.
 *
 *   POST /page  { url, settings, siteOrigin?, httpsProblem?, robotsTxt?, engines?, depth?, headers?, hostHeaders?, cookies?, proxy?, screenshot? }
 *               hostHeaders: { "<host>": { name: value } } go only to that
 *               host; cookies (Playwright's shape) sign the page in.
 *               The answer's `findings` list each failing rule with its
 *               WCAG criterion and class (compactFindings), and `shape`
 *               hashes the element outline so template pages can be told apart.
 *               screenshot: true adds one JPEG (pages with findings only) as
 *               base64 `screenshot_jpeg`; nothing is kept on the runner.
 *   POST /site  { url, settings, checks?, sitemapCap? }
 *   POST /pdf   { url, settings, etag?, lastModified?, md5? }   (501 unless VITAL_PDF_CHECKER is set)
 *   GET  /health
 *
 * Listens on 127.0.0.1 unless VITAL_JOB_HOST says otherwise. When
 * VITAL_JOB_TOKEN is set, every request needs `Authorization: Bearer <token>`.
 * Job input (headers, cookies, access codes, proxy) is never logged.
 */

const SLOTS = Math.max(1, parseInt(process.env.VITAL_JOB_SLOTS ?? '2', 10));
const PORT = parseInt(process.env.VITAL_JOB_PORT ?? '7810', 10);
const HOST = process.env.VITAL_JOB_HOST ?? '127.0.0.1';
const TOKEN = process.env.VITAL_JOB_TOKEN ?? '';
const MAX_BODY = 1_000_000;
const ANALYSE_PDF = pdfAnalyserFromEnv();
const RECYCLE_AFTER = parseInt(process.env.VITAL_JOB_RECYCLE_AFTER ?? '200', 10);

const slots = Array.from({ length: SLOTS }, () => ({ busy: false, browser: null, jobs: 0 }));
let done = 0;
let failed = 0;

async function browserFor(slot) {
  if (slot.browser && slot.jobs >= RECYCLE_AFTER) {
    await slot.browser.close().catch(() => {});
    slot.browser = null;
  }
  if (!slot.browser || !slot.browser.isConnected()) {
    slot.browser = await chromium.launch(jobLaunchOptions());
    slot.jobs = 0;
  }
  slot.jobs++;
  return slot.browser;
}

function send(res, code, body, extra = {}) {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra });
  res.end(text);
}

function authorised(req) {
  if (!TOKEN) return true;
  const got = Buffer.from(String(req.headers.authorization ?? ''));
  const want = Buffer.from(`Bearer ${TOKEN}`);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (!authorised(req)) return send(res, 401, { error: 'unauthorised' });
  if (req.method === 'GET' && req.url === '/health') {
    return send(res, 200, { slots: SLOTS, busy: slots.filter((s) => s.busy).length, done, failed, pdf: !!ANALYSE_PDF });
  }
  if (req.method !== 'POST' || !['/page', '/site', '/pdf'].includes(req.url)) return send(res, 404, { error: 'not found' });
  if (req.url === '/pdf' && !ANALYSE_PDF) return send(res, 501, { error: 'no PDF checker on this runner' });

  let body;
  try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
  if (typeof body.url !== 'string' || !/^https?:\/\//.test(body.url)) return send(res, 400, { error: 'url must be http(s)' });

  const slot = slots.find((s) => !s.busy);
  if (!slot) return send(res, 503, { busy: true }, { 'retry-after': '5' });
  slot.busy = true;
  const started = Date.now();
  const shotDir = req.url === '/page' && body.screenshot === true ? fs.mkdtempSync(path.join(os.tmpdir(), 'vital-shot-')) : null;
  try {
    const result = req.url === '/site'
      ? await runSiteJob({ url: body.url, settings: body.settings ?? {}, checks: body.checks, sitemapCap: body.sitemapCap ?? 0 })
      : req.url === '/pdf'
      ? await runPdfJob({ url: body.url, settings: body.settings ?? {}, etag: body.etag ?? null, lastModified: body.lastModified ?? null, md5: body.md5 ?? null, analyse: ANALYSE_PDF })
      : await runPageJob({
        browser: await browserFor(slot),
        url: body.url,
        settings: body.settings ?? {},
        siteOrigin: body.siteOrigin,
        httpsProblem: body.httpsProblem ?? null,
        robotsTxt: body.robotsTxt ?? null,
        engines: body.engines,
        depth: body.depth ?? 0,
        priority: body.priority === true,
        runId: body.runId,
        headers: body.headers,
        hostHeaders: body.hostHeaders,
        cookies: body.cookies,
        proxy: body.proxy,
        screenshotsDir: shotDir,
      });
    if (shotDir) screenshotIntoAnswer(result, shotDir);
    done++;
    send(res, 200, { ...result, ms: Date.now() - started });
    console.log(`${req.url} ${result.outcome ?? 'site'} ${Date.now() - started}ms`);
  } catch (e) {
    failed++;
    send(res, 500, { outcome: 'error', error: String(e?.message ?? e).slice(0, 300) });
    console.log(`${req.url} error ${Date.now() - started}ms`);
  } finally {
    if (shotDir) fs.rmSync(shotDir, { recursive: true, force: true });
    slot.busy = false;
  }
});

server.listen(PORT, HOST, () => console.log(`vital job runner on ${HOST}:${PORT}, ${SLOTS} slot(s)`));

async function shutdown() {
  server.close();
  await Promise.all(slots.map((s) => s.browser?.close().catch(() => {})));
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
