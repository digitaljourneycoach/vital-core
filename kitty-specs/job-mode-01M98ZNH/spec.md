# Spec: Job mode (check one page, return one record)

**Status**: Implemented (WP01–WP03)

## Goal

Let another system drive vital-core one page at a time. Today `src/scan.js`
crawls a whole target from `config/targets.yml`, keeps its own crawl state
and writes files for GitHub Actions. A service that paces many sites
itself (for example LocalGov Vital, which checks every UK council a page at
a time in waves) needs the same engines and the same page record without
the crawl loop, the files or the workflow.

Job mode is a library call and a small CLI: give it one URL and the site's
settings, get back the same page record a scan writes, plus the links it
found. The caller owns ordering, pacing, retries and storage.

Nothing about the existing scan changes. Every fleet keeps working as it
does now.

## Acceptance criteria

### WP01: the job

- [x] ✓ A job takes one page URL and a settings object (canonical origin,
      finding policy with WCAG target and optional legal baseline,
      spelling locale, URL exclusions, which engines to run) and returns the
      page record in the same shape `scan.js` writes for that page.
- [x] ✓ Settings default to the CMS values, as engine code does now; nothing
      country-specific is hard-coded (a UK caller passes PSBAR 2018 =
      WCAG 2.1 AA as the legal baseline and en-GB).
- [x] ✓ The job follows the canonical-URL rules: the record is keyed by the
      landing URL, a redirect elsewhere on the site is reported as a
      redirect with its target, and no HTTPS is a finding, not a failure.
- [x] ✓ A firewall challenge or refusal (`detectBlock()`) returns a record
      with `blocked` and no audit results, never an audit of the challenge
      page.
- [x] ✓ The job also returns the same-site links it found, normalised with
      the canonical origin and filtered by the URL exclusions, so the caller
      can build its own frontier.
- [x] ✓ A site-wide job (security headers, accessibility statement, robots)
      can be asked for separately, once per site per run.
- [x] ✓ The job keeps no state between calls and writes no files unless the
      caller asks for screenshots and gives a directory.

### WP02: the runner

- [x] ✓ `npm run job -- --url <url> --settings <file>` prints the record as
      JSON, for testing by hand.
- [x] ✓ An optional HTTP runner (`node src/job-server.js`) accepts one job per
      request, runs up to N at once (N from the environment), reuses one
      browser per slot, and answers busy rather than queueing past N.
- [x] ✓ The runner keeps no cookies or page bodies after a job, and never logs
      access codes or header values it was given.

### WP03: tests and docs

- [x] ✓ Unit tests cover the settings defaults, the record shape against a
      `scan.js` record for the same synthetic page, blocked pages, redirects
      and link filtering, with real modules and no mocks.
- [x] ✓ `tests/e2e.mjs` runs one job against the local fixture site.
- [x] ✓ README gains a short "Job mode" section; `ARCHITECTURE.md` shows
      where it sits beside `scan.js`.

### WP04: PDF jobs

- [x] ✓ A PDF job takes one PDF URL on the site's own registrable domain,
      plus the caller's last ETag, Last-Modified and MD5, and returns
      `analysed` (pdf-crawler's compact result, as `pdf-audit.json` keeps
      it), `unchanged` (304 or the same MD5, with no analysis) or `error`.
- [x] ✓ It follows robots.txt for each host it fetches from, refuses
      redirects off the domain, and deletes the download before it returns.
- [x] ✓ The runner answers `POST /pdf` only when `VITAL_PDF_CHECKER` names a
      pdf-crawler checkout (otherwise 501); `/health` says whether it can.
      Analysis runs as a child process, so other slots keep working.

### Sustainability

- [x] ✓ Job mode adds no client-side JavaScript and no published output. It
      runs only the engines the caller asks for, so a caller can skip
      Lighthouse and other heavy engines on most pages.
- [x] ✓ One browser per runner slot is reused across jobs instead of one
      launch per page.

## Out of scope

- Pacing, waves, retries, storage and publishing: the caller does these.
- Changes to `scan.js`, `aggregate.js` or the reports, beyond moving shared
  code into `src/lib/` where both need it.
