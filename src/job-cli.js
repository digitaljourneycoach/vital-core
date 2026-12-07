#!/usr/bin/env node
import fs from 'node:fs';
import YAML from 'yaml';
import { chromium } from 'playwright';
import { runPageJob, runSiteJob } from './job.js';

// Usage: npm run job -- --url <url> [--settings file.yml|json] [--engines axe,alfa] [--site] [--fetch-url <url>]
const args = parseArgs(process.argv.slice(2));
if (!args.url) {
  console.error('Usage: npm run job -- --url <url> [--settings <file>] [--engines axe,alfa] [--site] [--fetch-url <url>]');
  process.exit(1);
}
const settings = args.settings ? YAML.parse(fs.readFileSync(args.settings, 'utf8')) : {};
const engines = typeof args.engines === 'string' ? args.engines.split(',').map((e) => e.trim()).filter(Boolean) : undefined;

const out = {};
if (args.site) out.site = await runSiteJob({ url: args.url, settings });
const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
try {
  out.page = await runPageJob({
    browser,
    url: args.url,
    settings,
    engines,
    fetchUrl: typeof args['fetch-url'] === 'string' ? args['fetch-url'] : undefined,
    siteOrigin: out.site?.canonical?.origin,
    httpsProblem: out.site?.canonical?.httpsProblem ?? null,
    robotsTxt: out.site?.robots?.text ?? null,
  });
} finally {
  await browser.close();
}
process.stdout.write(JSON.stringify(out, null, 1) + '\n');

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      o[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    }
  }
  return o;
}
