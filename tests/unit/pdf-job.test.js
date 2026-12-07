import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { runPdfJob, pdfAnalyserFromEnv } from '../../src/pdf-job.js';

const YAML_FIXTURE = `defaults:
  nav_timeout_ms: 15000
  user_agent: "vital-job-test/0.1"
targets: []
`;
const PDF = Buffer.from('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF\n');

let server;
let base;
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') return res.end('User-agent: *\nDisallow: /private/\n');
    if (req.url === '/a.pdf' || req.url === '/private/b.pdf') {
      if (req.headers['if-none-match'] === '"v1"') { res.writeHead(304); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/pdf', etag: '"v1"' });
      return res.end(PDF);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://localhost:${server.address().port}`;
});
after(() => server.close());

const settings = { domain: 'localhost' };
const seen = [];
const analyse = async (files, site) => {
  seen.push({ files: files.map((f) => ({ url: f.url, exists: fs.existsSync(f.path) })), site });
  return files.map(() => ({ status: 'analysed', report: { Accessible: false, TaggedTest: 'Fail', TitleTest: 'Pass', Pages: 3, Title: ' Budget ' } }));
};

test('runPdfJob: analyses a new PDF and returns the compact result, deleting the download', async () => {
  const r = await runPdfJob({ url: `${base}/a.pdf`, settings, analyse, rawYaml: YAML_FIXTURE });
  assert.equal(r.outcome, 'analysed');
  assert.equal(r.report.accessible, false);
  assert.equal(r.report.checks.tagged, 'fail');
  assert.equal(r.report.checks.title, 'pass');
  assert.equal(r.report.title, 'Budget');
  assert.equal(r.fetch.etag, '"v1"');
  assert.match(r.fetch.md5, /^[0-9a-f]{32}$/);
  assert.equal(seen.at(-1).files[0].exists, true);
  assert.equal(seen.at(-1).site.maxFileMb, 25);
});

test('runPdfJob: a known ETag or the same MD5 is unchanged, with no analysis', async () => {
  const before = seen.length;
  const a = await runPdfJob({ url: `${base}/a.pdf`, settings, etag: '"v1"', analyse, rawYaml: YAML_FIXTURE });
  assert.equal(a.outcome, 'unchanged');
  const first = await runPdfJob({ url: `${base}/a.pdf`, settings, analyse, rawYaml: YAML_FIXTURE });
  const b = await runPdfJob({ url: `${base}/a.pdf`, settings, md5: first.fetch.md5, analyse, rawYaml: YAML_FIXTURE });
  assert.equal(b.outcome, 'unchanged');
  assert.equal(seen.length, before + 1);
});

test('runPdfJob: refuses other domains and robots-disallowed paths; needs a checker', async () => {
  const off = await runPdfJob({ url: 'https://elsewhere.example/x.pdf', settings, analyse, rawYaml: YAML_FIXTURE });
  assert.equal(off.outcome, 'error');
  const robots = await runPdfJob({ url: `${base}/private/b.pdf`, settings, analyse, rawYaml: YAML_FIXTURE });
  assert.equal(robots.outcome, 'error');
  assert.match(robots.error, /robots/);
  await assert.rejects(runPdfJob({ url: `${base}/a.pdf`, settings, rawYaml: YAML_FIXTURE }), /No PDF checker/);
  assert.equal(pdfAnalyserFromEnv({}), null);
  assert.equal(typeof pdfAnalyserFromEnv({ VITAL_PDF_CHECKER: '/opt/pdf-crawler' }), 'function');
});
