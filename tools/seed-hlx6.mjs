#!/usr/bin/env node
/**
 * Paced Helix 6 (SourceBus) scale-test content seeder.
 *
 * Seeds a hierarchical tree of valid EDS HTML pages directly into a Helix 6
 * built-in content source (`https://api.aem.live/{org}/sites/{site}/source/...`)
 * while staying below Fastly's 10 RPS / 100-req-per-10s per-(org,site,topic)
 * rate limit, with shared-cooldown 429 Retry-After handling and resume support.
 *
 * Zero external dependencies. Requires Node.js 20+.
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const DEFAULT_ORG = 'alexcarol';
const DEFAULT_SITE = 'excat-hlx6-scale-test';
const API_BASE = 'https://api.aem.live';
const SIDEKICK_BASE = 'https://admin.hlx.page/sidekick';

const MODES = {
  // 15 * 25 = 375 folders * 2 pages = 750 pages + 3 root files = 753 files (~1.8 min @ 7 RPS)
  // Already exceeds Fastly's 100 req/10s limit during recursive directory listing.
  smoke: { top: 15, sub: 25, pages: 2 },
  // 15 * 25 = 375 folders * 16 pages = 6,000 pages + 3 root files = 6,003 files (~14.3 min @ 7 RPS)
  // Matches a ~6,045-file enterprise Helix 6 site.
  full: { top: 15, sub: 25, pages: 16 },
};

const MAX_RETRIES = 8;
const MAX_RETRY_WAIT_MS = 120_000;
const JOB_POLL_INTERVAL_MS = 3_000;
const JOB_POLL_TIMEOUT_MS = 30 * 60_000;
const STATE_FLUSH_INTERVAL = 50;

function printUsage() {
  console.log(`Usage: IMS_TOKEN=<token> node tools/seed-hlx6.mjs [options]

Options:
  --org <org>           GitHub org / owner (default: ${DEFAULT_ORG})
  --site <site>         GitHub repo / site (default: ${DEFAULT_SITE})
  --mode <smoke|full>   Preset tree size (default: smoke)
                          smoke = 15x25 folders, 2 pages/folder  (753 files, ~2 min @ 7 RPS)
                          full  = 15x25 folders, 16 pages/folder (6,003 files, ~14 min @ 7 RPS)
  --top <n>             Override top-level folder count
  --sub <n>             Override sub-folder count per top folder
  --pages <n>           Override page count per sub-folder
  --rps <n>             Max requests per second across all workers (default: 7)
  --concurrency <n>     In-flight worker count behind the shared pacer (default: 4)
  --token <token>       IMS Bearer token (prefer IMS_TOKEN env var to keep shell history clean)
  --state-file <path>   Resume state file (default: .seed-state.json)
  --fresh               Ignore existing state file and re-upload all files
  --skip-verify         Skip checking sidekick config for contentSourceType="sourcebus"
  --bulk-preview        Trigger async bulk preview (/*) after upload and wait for completion
  --bulk-publish        Trigger async bulk live publish (/*) after preview and wait for completion
  --dry-run             Print plan and sample paths without making network calls
  -h, --help            Show this help message
`);
}

function parsePositiveInt(name, raw) {
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--${name} must be a positive integer (got "${raw}")`);
  }
  return value;
}

function parsePositiveFloat(name, raw) {
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--${name} must be a positive number (got "${raw}")`);
  }
  return value;
}

function parseArgs(argv) {
  const opts = {
    org: DEFAULT_ORG,
    site: DEFAULT_SITE,
    mode: 'smoke',
    top: null,
    sub: null,
    pages: null,
    rps: 7,
    concurrency: 4,
    token: process.env.IMS_TOKEN || '',
    stateFile: '.seed-state.json',
    fresh: false,
    skipVerify: false,
    bulkPreview: false,
    bulkPublish: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--org':
        opts.org = next();
        break;
      case '--site':
        opts.site = next();
        break;
      case '--mode': {
        const mode = next();
        if (!Object.prototype.hasOwnProperty.call(MODES, mode)) {
          throw new Error(`--mode must be one of: ${Object.keys(MODES).join(', ')} (got "${mode}")`);
        }
        opts.mode = mode;
        break;
      }
      case '--top':
        opts.top = parsePositiveInt('top', next());
        break;
      case '--sub':
        opts.sub = parsePositiveInt('sub', next());
        break;
      case '--pages':
        opts.pages = parsePositiveInt('pages', next());
        break;
      case '--rps':
        opts.rps = parsePositiveFloat('rps', next());
        break;
      case '--concurrency':
        opts.concurrency = parsePositiveInt('concurrency', next());
        break;
      case '--token':
        opts.token = next();
        break;
      case '--state-file':
        opts.stateFile = next();
        break;
      case '--fresh':
        opts.fresh = true;
        break;
      case '--skip-verify':
        opts.skipVerify = true;
        break;
      case '--bulk-preview':
        opts.bulkPreview = true;
        break;
      case '--bulk-publish':
        opts.bulkPublish = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const preset = MODES[opts.mode];
  opts.top = opts.top ?? preset.top;
  opts.sub = opts.sub ?? preset.sub;
  opts.pages = opts.pages ?? preset.pages;

  return opts;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pad3(n) {
  return String(n).padStart(3, '0');
}

function buildFiles({ top, sub, pages }) {
  const files = [];

  files.push({
    path: 'index.html',
    html: [
      '<body>',
      '<header></header>',
      '<main>',
      '<div>',
      '<h1>Helix 6 Scale Test Site</h1>',
      `<p>Synthetic Helix 6 SourceBus scale-test corpus (${top} sections × ${sub} groups × ${pages} pages).</p>`,
      '</div>',
      '</main>',
      '<footer></footer>',
      '</body>',
    ].join(''),
  });

  files.push({
    path: 'nav.html',
    html: [
      '<body>',
      '<header></header>',
      '<main>',
      '<div><p><a href="/">Helix 6 Scale Test</a></p></div>',
      '<div><ul>',
      '<li><a href="/section-01/group-01/page-001">Section 01</a></li>',
      '</ul></div>',
      '<div></div>',
      '</main>',
      '<footer></footer>',
      '</body>',
    ].join(''),
  });

  files.push({
    path: 'footer.html',
    html: [
      '<body>',
      '<header></header>',
      '<main>',
      '<div><p>Helix 6 Scale Test Site — Synthetic content for rate-limit and scalability testing.</p></div>',
      '</main>',
      '<footer></footer>',
      '</body>',
    ].join(''),
  });

  for (let t = 1; t <= top; t += 1) {
    const topName = `section-${pad2(t)}`;
    for (let s = 1; s <= sub; s += 1) {
      const subName = `group-${pad2(s)}`;
      for (let p = 1; p <= pages; p += 1) {
        const pageName = `page-${pad3(p)}`;
        const relPath = `${topName}/${subName}/${pageName}.html`;
        files.push({
          path: relPath,
          html: [
            '<body>',
            '<header></header>',
            '<main>',
            '<div>',
            `<h1>Section ${pad2(t)} / Group ${pad2(s)} / Page ${pad3(p)}</h1>`,
            `<p>Synthetic Helix 6 scale-test page at /${topName}/${subName}/${pageName}.</p>`,
            '</div>',
            '</main>',
            '<footer></footer>',
            '</body>',
          ].join(''),
        });
      }
    }
  }

  return files;
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Math.min(Math.max(seconds, 0) * 1000, MAX_RETRY_WAIT_MS);
  }

  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    const delta = timestamp - Date.now();
    return Math.min(Math.max(delta, 0), MAX_RETRY_WAIT_MS);
  }

  return null;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function createSharedPacer(rps) {
  const intervalMs = 1000 / rps;
  let nextSlotMs = 0;
  let cooldownUntilMs = 0;
  let chain = Promise.resolve();

  return {
    async acquire() {
      const ticket = chain.then(async () => {
        const now = Date.now();
        const target = Math.max(now, nextSlotMs, cooldownUntilMs);
        nextSlotMs = target + intervalMs;
        const waitMs = target - now;
        if (waitMs > 0) {
          await sleep(waitMs);
        }
      });
      chain = ticket.catch(() => {});
      await ticket;
    },
    pauseAll(waitMs) {
      const until = Date.now() + waitMs;
      if (until > cooldownUntilMs) {
        cooldownUntilMs = until;
      }
    },
  };
}

function loadCompletedSet(statePath, org, site, fresh) {
  if (fresh) {
    if (existsSync(statePath)) unlinkSync(statePath);
    return new Set();
  }
  if (!existsSync(statePath)) return new Set();

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch (err) {
    throw new Error(`Could not parse resume state file ${statePath}: ${err.message}. Pass --fresh to reset it.`);
  }

  if (parsed.org !== org || parsed.site !== site) {
    throw new Error(
      `State file ${statePath} belongs to ${parsed.org}/${parsed.site}, not ${org}/${site}. Pass --fresh or --state-file.`,
    );
  }

  return new Set(Array.isArray(parsed.completed) ? parsed.completed : []);
}

function saveCompletedSet(statePath, org, site, completed) {
  const payload = JSON.stringify({
    org,
    site,
    updatedAt: new Date().toISOString(),
    completed: [...completed],
  });
  const tmpPath = `${statePath}.tmp`;
  writeFileSync(tmpPath, payload, 'utf8');
  renameSync(tmpPath, statePath);
}

async function verifySourcebusConfig(org, site) {
  const url = `${SIDEKICK_BASE}/${org}/${site}/main/config.json`;
  const res = await fetch(url);
  const body = await res.text();

  if (res.status === 404) {
    throw new Error(
      `Site ${org}/${site} is not registered with AEM yet (${url} returned 404).\n`
      + `Install the AEM Code Sync GitHub App on https://github.com/${org}/${site} and choose:\n`
      + '  "use a different content source" -> "built-in" (Helix 6 SourceBus),\n'
      + 'then re-run this script (or pass --skip-verify to bypass).',
    );
  }

  if (!res.ok) {
    throw new Error(`Sidekick config check failed: HTTP ${res.status} from ${url}: ${body.slice(0, 200)}`);
  }

  let config;
  try {
    config = JSON.parse(body);
  } catch (err) {
    throw new Error(`Sidekick config at ${url} is not valid JSON: ${err.message}`);
  }

  if (config.contentSourceType !== 'sourcebus') {
    throw new Error(
      `Expected contentSourceType="sourcebus" for ${org}/${site}, got "${config.contentSourceType ?? 'missing'}".\n`
      + 'Configure the site with AEM Code Sync using the "built-in" content source (or pass --skip-verify).',
    );
  }

  console.log(`Verified ${org}/${site} sidekick config: contentSourceType="${config.contentSourceType}"`);
}

async function uploadFile(file, { org, site, token, pacer, stats }) {
  const url = `${API_BASE}/${org}/sites/${site}/source/${file.path}`;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    await pacer.acquire();

    let res;
    let bodyText = '';
    try {
      res = await fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'text/html',
        },
        body: file.html,
      });
      bodyText = await res.text();
    } catch (err) {
      if (attempt === MAX_RETRIES) {
        throw new Error(`Network error uploading ${file.path}: ${err.message}`);
      }
      const backoffMs = Math.min(60_000, 1_000 * (2 ** attempt)) + Math.floor(Math.random() * 500);
      stats.retries += 1;
      console.warn(`[retry ${attempt + 1}/${MAX_RETRIES}] ${file.path}: ${err.message}; waiting ${backoffMs}ms`);
      pacer.pauseAll(backoffMs);
      await sleep(backoffMs);
      continue;
    }

    if (res.ok) {
      return;
    }

    if (res.status === 401 || res.status === 403) {
      const detail = res.headers.get('x-error') || bodyText.slice(0, 200);
      const err = new Error(
        `Authentication/authorization failed (HTTP ${res.status}) on ${file.path}: ${detail}\n`
        + 'Refresh IMS_TOKEN (from an AEM signed-in session with write access to this site) and re-run to resume.',
      );
      err.fatalAuth = true;
      throw err;
    }

    const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
    if (retryable && attempt < MAX_RETRIES) {
      if (res.status === 429) stats.rateLimits += 1;
      stats.retries += 1;

      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
      const expBackoffMs = Math.min(60_000, 1_000 * (2 ** attempt)) + Math.floor(Math.random() * 500);
      const waitMs = retryAfterMs !== null ? Math.max(retryAfterMs, 1_000) : expBackoffMs;

      console.warn(
        `[HTTP ${res.status} retry ${attempt + 1}/${MAX_RETRIES}] ${file.path}: pausing all workers for ${(waitMs / 1000).toFixed(1)}s`
        + (retryAfterMs !== null ? ' (from Retry-After)' : ' (exponential backoff)'),
      );
      pacer.pauseAll(waitMs);
      await sleep(waitMs);
      continue;
    }

    const detail = res.headers.get('x-error') || bodyText.slice(0, 200);
    throw new Error(`HTTP ${res.status} uploading ${file.path}: ${detail}`);
  }
}

async function runBulkJob(topic, { org, site, token, pacer }) {
  const startUrl = `${API_BASE}/${org}/sites/${site}/${topic}/`;
  console.log(`\nStarting bulk ${topic} job for /* via POST ${startUrl} ...`);

  await pacer.acquire();
  const res = await fetch(startUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      paths: ['/*'],
      forceAsync: true,
      delete: false,
    }),
  });
  const bodyText = await res.text();

  if (!res.ok) {
    const detail = res.headers.get('x-error') || bodyText.slice(0, 300);
    throw new Error(`Bulk ${topic} failed to start (HTTP ${res.status}): ${detail}`);
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    console.log(`Bulk ${topic} accepted (HTTP ${res.status}).`);
    return;
  }

  const jobName = data?.job?.name;
  const pollUrl = data?.links?.self || (jobName ? `${API_BASE}/${org}/sites/${site}/jobs/${topic}/${jobName}` : null);
  if (!pollUrl) {
    console.log(`Bulk ${topic} completed synchronously (HTTP ${res.status}).`);
    return;
  }

  console.log(`Polling ${topic} job ${jobName ?? pollUrl} ...`);
  const deadline = Date.now() + JOB_POLL_TIMEOUT_MS;

  while (Date.now() < deadline) {
    await sleep(JOB_POLL_INTERVAL_MS);
    const pollRes = await fetch(pollUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const pollText = await pollRes.text();
    if (!pollRes.ok) {
      if (pollRes.status === 429 || pollRes.status === 503) {
        const waitMs = parseRetryAfterMs(pollRes.headers.get('retry-after')) ?? 5_000;
        console.warn(`Job poll got HTTP ${pollRes.status}, waiting ${(waitMs / 1000).toFixed(1)}s`);
        await sleep(waitMs);
        continue;
      }
      throw new Error(`Failed polling ${topic} job (HTTP ${pollRes.status}): ${pollText.slice(0, 200)}`);
    }

    const job = JSON.parse(pollText);
    const state = job.state || job.job?.state;
    const progress = job.progress;
    const progressText = progress
      ? ` (${progress.processed ?? 0}/${progress.total ?? '?'}, failed: ${progress.failed ?? 0})`
      : '';
    console.log(`  [${topic}] state=${state}${progressText}`);

    if (state === 'stopped') {
      if ((progress?.failed ?? 0) > 0 || job.error) {
        throw new Error(`Bulk ${topic} job finished with errors: ${job.error || `${progress.failed} failed`}`);
      }
      console.log(`Bulk ${topic} job finished cleanly.`);
      return;
    }
  }

  throw new Error(`Timed out waiting for bulk ${topic} job after ${JOB_POLL_TIMEOUT_MS / 60_000} minutes.`);
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const files = buildFiles(opts);
  const totalFolders = opts.top * opts.sub;
  const estimatedSeconds = Math.ceil(files.length / opts.rps);

  console.log(`Helix 6 scale-test seeder (${opts.org}/${opts.site})`);
  console.log(`  Preset / shape : mode=${opts.mode}, ${opts.top} top × ${opts.sub} sub = ${totalFolders} folders, ${opts.pages} pages/folder`);
  console.log(`  Total files    : ${files.length} (3 root + ${files.length - 3} pages)`);
  console.log(`  Pacing         : ${opts.rps} RPS max, ${opts.concurrency} concurrent workers (est. ~${formatDuration(estimatedSeconds * 1000)} fresh)`);
  console.log(`  Bulk ops       : preview=${opts.bulkPreview}, publish=${opts.bulkPublish}`);

  if (opts.dryRun) {
    console.log('  Sample paths   :', files.slice(0, 5).map((f) => `/${f.path}`).join(', '), '...', `/${files[files.length - 1].path}`);
    console.log('Dry run complete — no network requests sent.');
    return;
  }

  if (!opts.token) {
    throw new Error(
      'Missing IMS token. Set IMS_TOKEN=<your-bearer-token> in the environment (or pass --token) and re-run.\n'
      + 'Tip: open https://tools.aem.live/tools/admin-edit/index.html, sign in, and copy your Bearer token.',
    );
  }

  if (!opts.skipVerify) {
    await verifySourcebusConfig(opts.org, opts.site);
  }

  const statePath = resolve(process.cwd(), opts.stateFile);
  const completed = loadCompletedSet(statePath, opts.org, opts.site, opts.fresh);
  const remaining = files.filter((f) => !completed.has(f.path));

  console.log(`  Resume state   : ${completed.size} already uploaded, ${remaining.length} remaining (${statePath})`);

  if (remaining.length > 0) {
    const pacer = createSharedPacer(opts.rps);
    const stats = { uploaded: 0, retries: 0, rateLimits: 0 };
    const failures = [];
    let nextIndex = 0;
    let abortFatalAuth = null;
    let sinceLastFlush = 0;
    const startMs = Date.now();

    const flushState = () => {
      try {
        saveCompletedSet(statePath, opts.org, opts.site, completed);
        sinceLastFlush = 0;
      } catch (err) {
        console.error(`Warning: failed to write state file ${statePath}: ${err.message}`);
      }
    };

    const onSignal = (sig) => {
      console.warn(`\nReceived ${sig} — saving progress (${completed.size}/${files.length}) to ${statePath} ...`);
      flushState();
      process.exit(130);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const worker = async () => {
      while (true) {
        if (abortFatalAuth) return;
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= remaining.length) return;

        const file = remaining[idx];
        try {
          await uploadFile(file, {
            org: opts.org,
            site: opts.site,
            token: opts.token,
            pacer,
            stats,
          });
          completed.add(file.path);
          stats.uploaded += 1;
          sinceLastFlush += 1;

          if (sinceLastFlush >= STATE_FLUSH_INTERVAL) {
            flushState();
            const elapsedMs = Date.now() - startMs;
            const rate = stats.uploaded / Math.max(elapsedMs / 1000, 0.1);
            const etaMs = ((remaining.length - stats.uploaded) / Math.max(rate, 0.1)) * 1000;
            console.log(
              `  [${completed.size}/${files.length}] ${rate.toFixed(1)} req/s | 429s: ${stats.rateLimits} | retries: ${stats.retries} | ETA: ${formatDuration(etaMs)}`,
            );
          }
        } catch (err) {
          if (err.fatalAuth) {
            abortFatalAuth = err;
            return;
          }
          failures.push({ path: file.path, message: err.message });
          console.error(`  [FAILED] ${file.path}: ${err.message}`);
        }
      }
    };

    await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));
    flushState();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);

    const totalMs = Date.now() - startMs;
    console.log(
      `\nUpload pass finished in ${formatDuration(totalMs)}: ${stats.uploaded} uploaded, ${completed.size}/${files.length} total, ${failures.length} failed, ${stats.rateLimits} HTTP 429s, ${stats.retries} retries.`,
    );

    if (abortFatalAuth) {
      throw abortFatalAuth;
    }
    if (failures.length > 0) {
      console.error('Sample failures:');
      for (const f of failures.slice(0, 10)) {
        console.error(`  - ${f.path}: ${f.message}`);
      }
      throw new Error(`${failures.length} file(s) failed to upload. Re-run to resume only the remaining files.`);
    }
  } else {
    console.log('All files already recorded as uploaded in state file. Pass --fresh to re-upload.');
  }

  const bulkPacer = createSharedPacer(1);
  if (opts.bulkPreview) {
    await runBulkJob('preview', { org: opts.org, site: opts.site, token: opts.token, pacer: bulkPacer });
  }
  if (opts.bulkPublish) {
    await runBulkJob('live', { org: opts.org, site: opts.site, token: opts.token, pacer: bulkPacer });
  }
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exit(1);
});
