import { runAxe } from '../engines/axe.js';
import { attachElementEvidence } from './element-evidence.js';
import { capturePageScreenshot } from './screenshots.js';
import { runComponentObservation, annotateComponentExamples } from '../engines/component-observation.js';
import { runAlfa } from '../engines/alfa.js';
import { runPlainLanguage } from '../engines/plain-language.js';
import { runDeprecatedHtml } from '../engines/deprecated-html.js';
import { runResources } from '../engines/resources.js';
import { runImages, createImageCollector } from '../engines/images.js';
import { runStandards } from '../engines/standards.js';
import { runSecurity } from '../engines/security.js';
import { runPublicInterest } from '../engines/public-interest.js';
import { runOfflineResilience } from '../engines/offline-resilience.js';
import { runTech } from '../engines/tech.js';
import { createSustainabilityCollector } from '../engines/sustainability.js';
import { createThirdPartyCollector } from '../engines/third-party.js';
import { createPerformanceResourceCollector } from '../engines/performance-resources.js';

/**
 * The per-page audit shared by scan.js (the crawl) and job.js (one page for
 * another system). Both must write the same page record, so the engines run
 * here and nowhere else.
 */

// Collectors listen to responses, so they attach before navigation.
export function attachCollectors(page, url, runs) {
  return {
    sustain: runs('sustainability') ? createSustainabilityCollector(page) : null,
    imgCollector: runs('images') ? createImageCollector(page) : null,
    thirdParty: runs('third-party') ? createThirdPartyCollector(page, url) : null,
    perfResources: runs('performance-resources') ? createPerformanceResourceCollector(page, url) : null,
  };
}

export function isHtmlResponse(status, response) {
  return status >= 200 && status < 400 && (response?.headers()['content-type'] ?? '').includes('html');
}

/**
 * Run the sampled engines on a loaded page and fill `record` in place.
 * Origin-level results (security, public interest, offline resilience) are
 * kept in `originCache` so a run fetches them once.
 * Returns the page's raw hrefs (null when the page is not HTML).
 */
export async function auditLoadedPage({
  page,
  response,
  record,
  runs,
  mark = () => {},
  target,
  siteOrigin,
  canonical = {},
  browser,
  originCache = {},
  collectors = {},
  lighthouse = null,
  stableCohort = false,
  screenshots = null,
  log = () => {},
  logMemory = () => {},
}) {
  const url = record.url;
  const urlPath = new URL(url).pathname;
  const { sustain, perfResources, imgCollector, thirdParty } = collectors;

  // Page weight comes from the load itself, before the audits add traffic.
  if (sustain) { record.sustainability = await sustain.collect(); mark('sustainability'); }
  if (perfResources) { record.performanceResources = await perfResources.collect(); mark('performance-resources'); }

  if (!isHtmlResponse(record.status, response)) return null;

  if (target.componentSignatures?.length) {
    try { record.componentObservation = await runComponentObservation(page, target.componentSignatures); } catch { /* observation must never fail a page */ }
  }
  if (runs('axe')) {
    record.axe = await runAxe(page, { aaa: target.axe_aaa === true });
    mark('axe');
    try {
      await attachElementEvidence(page, record.axe);
    } catch (error) {
      record.axe.element_evidence = {
        status: 'unavailable',
        reason: `collection-failed: ${String(error?.message ?? error).slice(0, 120)}`,
      };
    }
    if (target.componentSignatures?.length) {
      try { await annotateComponentExamples(page, target.componentSignatures, record.axe); } catch { /* best effort */ }
    }
  }
  if (runs('alfa')) {
    logMemory(`before alfa ${urlPath}`);
    record.alfa = await runAlfa(page);
    mark('alfa');
    logMemory(`after alfa ${urlPath}`);
  }
  if (runs('plain-language')) { record.plainLanguage = await runPlainLanguage(page, { extraAllowlist: target.spelling_allowlist ?? [], spellingLocale: target.spelling_locale }); mark('plain-language'); }
  if (runs('deprecated-html')) { record.deprecatedHtml = await runDeprecatedHtml(page); mark('deprecated-html'); }
  if (runs('resources')) {
    record.resources = await runResources(page, url);
    mark('resources');
    logMemory(`after resources ${urlPath}`);
  }
  if (imgCollector) {
    const imgs = await runImages(page, url);
    record.images = { ...imgs, images: imgCollector.collect(imgs.images) };
    mark('images');
    logMemory(`after images ${urlPath}`);
  }
  if (runs('standards')) { record.standards = await runStandards(page); mark('standards'); }
  if (runs('security')) {
    originCache.security ??= await runSecurity(siteOrigin, target.user_agent, target.nav_timeout_ms, { httpsProblem: canonical.httpsProblem, governmentDomains: target.governmentDomains });
    record.security = originCache.security;
    mark('security');
  }
  if (runs('public-interest')) {
    originCache.publicInterest ??= await runPublicInterest(siteOrigin, target.domain, target.user_agent);
    record.publicInterest = originCache.publicInterest;
    mark('public-interest');
  }
  if (runs('offline-resilience') && browser) {
    originCache.offlineResilience ??= await runOfflineResilience(browser, siteOrigin, target.user_agent, target.nav_timeout_ms);
    record.offlineResilience = originCache.offlineResilience;
    mark('offline-resilience');
  }
  if (runs('tech')) {
    const pageHeaders = (await response?.allHeaders?.()) ?? {};
    record.tech = await runTech(page, pageHeaders);
    mark('tech');
  }
  if (thirdParty) { record.thirdParty = await thirdParty.collect(); mark('third-party'); }

  if (lighthouse?.available && (stableCohort || runs('lighthouse'))) {
    const lh = await lighthouse.audit(url);
    if (lh) {
      record.lighthouse = lh;
      mark('lighthouse');
      log(`lighthouse ${urlPath} perf:${lh.scores.performance ?? '-'} a11y:${lh.scores.accessibility ?? '-'} seo:${lh.scores.seo ?? '-'}`);
    }
  }

  // One historical screenshot per page with findings, never per violation.
  if (screenshots?.enabled && screenshots.canTake()
    && ((record.axe?.violationCount ?? 0) > 0 || (record.alfa?.failedCount ?? 0) > 0)) {
    const shot = await capturePageScreenshot(page, { dir: screenshots.dir, fileBase: record.pageId, config: screenshots.config });
    record.screenshot = shot;
    screenshots.taken(shot, urlPath);
  }

  return page.evaluate(() => Array.from(document.querySelectorAll('a[href]'), (a) => a.getAttribute('href')));
}
