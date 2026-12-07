import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchRobots } from './lib/robots.js';
import { fetchPdf } from './lib/pdf-fetch.js';
import { compactReport, ownDomain } from './lib/pdf-audit.js';
import { pythonAnalyser } from './lib/pdf-analyser.js';
import { resolveJobTarget } from './job.js';

/**
 * Job mode for PDFs: check one PDF on the site's own registrable domain and
 * return its compact result. The caller keeps the register (validators, MD5,
 * when it was checked) and passes back what it knows, so an unchanged PDF
 * costs a conditional request and no analysis. The download is deleted
 * before this returns; only the compact result leaves.
 *
 *   outcome: analysed | unchanged | error
 */
export async function runPdfJob({ url, settings = {}, etag = null, lastModified = null, md5 = null, analyse, rawYaml } = {}) {
  if (typeof analyse !== 'function') throw new Error('No PDF checker is set up on this runner.');
  const { target } = resolveJobTarget(settings, { rawYaml });
  const siteDomain = target.domain;
  if (!ownDomain(url, siteDomain)) return { outcome: 'error', url, error: 'not on the site\'s own domain' };
  const { maxFileMb, perFileTimeout } = target.pdfAudit;
  const robots = new Map();
  const isAllowed = async (u) => {
    if (!robots.has(u.origin)) robots.set(u.origin, fetchRobots(u.origin, target.user_agent));
    return (await robots.get(u.origin)).isAllowed(u.pathname);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-job-'));
  try {
    const got = await fetchPdf(url, {
      siteDomain,
      userAgent: target.user_agent,
      dest: path.join(dir, 'file.pdf'),
      maxBytes: maxFileMb * 1048576,
      timeoutMs: Math.max(target.nav_timeout_ms ?? 0, 60000),
      etag,
      lastModified,
      isAllowed,
    });
    if (got.kind === 'unchanged') return { outcome: 'unchanged', url, fetch: got.fetch ?? {} };
    if (got.kind !== 'fetched') return { outcome: 'error', url, fetch: got.fetch ?? {}, error: got.error };
    if (md5 && got.fetch.md5 === md5) return { outcome: 'unchanged', url, fetch: got.fetch };
    const [r] = await analyse([{ path: got.path, url, site: siteDomain }], { maxFileMb, perFileTimeout });
    if (r?.status !== 'analysed') return { outcome: 'error', url, fetch: got.fetch, error: r?.errors?.[0] ?? 'no result from the checker' };
    return { outcome: 'analysed', url, fetch: got.fetch, report: compactReport(r.report), notes: r.errors ?? [] };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The runner's checker, from VITAL_PDF_CHECKER (a pdf-crawler checkout) and VITAL_PDF_PYTHON. */
export function pdfAnalyserFromEnv(env = process.env) {
  if (!env.VITAL_PDF_CHECKER) return null;
  return pythonAnalyser(env.VITAL_PDF_CHECKER, env.VITAL_PDF_PYTHON || path.join(env.VITAL_PDF_CHECKER, '.venv', 'bin', 'python'));
}
