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

import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const DEFAULT_ORG = 'alexcarol';
const DEFAULT_SITE = 'excat-hlx6-scale-test';
const API_BASE = 'https://api.aem.live';
const SIDEKICK_BASE = 'https://admin.hlx.page/sidekick';

// Same IMS implicit OAuth configuration used by adobe/aem-desktop (src/main/da-auth.js).
const IMS_ORIGIN = 'https://ims-na1.adobelogin.com';
const IMS_CLIENT_ID = 'darkalley';
const IMS_SCOPE = 'ab.manage,AdobeID,gnav,openid,org.read,read_organizations,session,aem.frontend.all,additional_info.ownerOrg,additional_info.projectedProductContext,account_cluster.read';
const OAUTH_CALLBACK_PORT = 9898;
const OAUTH_REDIRECT_URI = `http://localhost:${OAUTH_CALLBACK_PORT}/callback`;
const OAUTH_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_TOKEN_FILE = '.da-token.json';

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
  console.log(`Usage: node tools/seed-hlx6.mjs [options]

Authentication (zero-paste browser login by default, matching adobe/aem-desktop):
  - Checks IMS_TOKEN / --token first, then cached .da-token.json (and AEM Desktop's
    saved token if installed), and otherwise opens Adobe IMS sign-in in your browser
    via http://localhost:${OAUTH_CALLBACK_PORT}/callback and caches the token in .da-token.json.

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
  --token <token>       Explicit IMS Bearer token (overrides cached/browser auth)
  --token-file <path>   Cached IMS token file (default: ${DEFAULT_TOKEN_FILE})
  --login               Force a fresh browser IMS login (with prompt=login to pick account/org)
  --no-open             Print the IMS sign-in URL instead of auto-opening the default browser
  --logout              Delete the cached token file and exit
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
    tokenFile: DEFAULT_TOKEN_FILE,
    login: false,
    noOpen: false,
    logout: false,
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
      case '--token-file':
        opts.tokenFile = next();
        break;
      case '--login':
        opts.login = true;
        break;
      case '--no-open':
        opts.noOpen = true;
        break;
      case '--logout':
        opts.logout = true;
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

function resolveAemDesktopTokenPath() {
  const fromEnv = process.env.AEM_DESKTOP_USER_DATA;
  if (fromEnv) return join(fromEnv, DEFAULT_TOKEN_FILE);
  const home = homedir();
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'AEM Desktop', DEFAULT_TOKEN_FILE);
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'AEM Desktop', DEFAULT_TOKEN_FILE);
  }
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'AEM Desktop', DEFAULT_TOKEN_FILE);
}

function loadStoredToken(tokenPath) {
  if (!existsSync(tokenPath)) return null;
  try {
    return JSON.parse(readFileSync(tokenPath, 'utf8'));
  } catch {
    return null;
  }
}

function isTokenExpired(stored) {
  if (!stored?.access_token) return true;
  if (stored.expires_at) {
    return Date.now() >= stored.expires_at - 60_000;
  }
  return true;
}

function saveStoredToken(tokenPath, tokenData) {
  const tmpPath = `${tokenPath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(tokenData, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on non-POSIX filesystems
  }
  renameSync(tmpPath, tokenPath);
}

function buildImsAuthUrl({ prompt } = {}) {
  const params = new URLSearchParams({
    response_type: 'token',
    client_id: IMS_CLIENT_ID,
    scope: IMS_SCOPE,
    redirect_uri: OAUTH_REDIRECT_URI,
  });
  if (prompt) {
    params.set('prompt', prompt);
  }
  return `${IMS_ORIGIN}/ims/authorize/v2?${params}`;
}

async function fetchProfileSummary(token) {
  try {
    const res = await fetch(`${API_BASE}/profile`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const p = data?.profile;
    if (!p?.email) return null;
    const details = [p.ownerOrg, p.dmaTenantId].filter(Boolean).join(', ');
    return details ? `${p.email} (${details})` : p.email;
  } catch {
    return null;
  }
}

function openBrowser(url) {
  let cmd;
  let args;
  if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => resolvePromise(false));
    child.unref();
    resolvePromise(true);
  });
}

function loginViaBrowser(tokenPath, { prompt, noOpen = false } = {}) {
  return new Promise((resolveToken, rejectToken) => {
    let timeout;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://localhost:${OAUTH_CALLBACK_PORT}`);

      if (url.pathname === '/callback') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<!DOCTYPE html><html><head><title>Logging in...</title></head><body>
<script>
  const p = new URLSearchParams(window.location.hash.substring(1));
  const token = p.get('access_token');
  const expiresIn = p.get('expires_in');
  const error = p.get('error');
  const dest = token
    ? '/token?access_token=' + encodeURIComponent(token) + (expiresIn ? '&expires_in=' + encodeURIComponent(expiresIn) : '')
    : '/token?error=' + encodeURIComponent(error || 'unknown');
  const loggedInUrl = 'https://tools.aem.live/cli/logged-in';
  if (!token) {
    fetch(dest);
    document.body.innerHTML = '<h2>Login failed.</h2>';
    const errP = document.createElement('p');
    errP.textContent = error || 'Unknown error';
    document.body.appendChild(errP);
  } else {
    fetch(dest)
      .then(() => { window.location.href = loggedInUrl; })
      .catch(() => {
        document.body.innerHTML = '<h2>Login failed.</h2><p>Could not complete login.</p>';
      });
  }
</script></body></html>`);
        return;
      }

      if (url.pathname === '/token') {
        const token = url.searchParams.get('access_token');
        const expiresIn = url.searchParams.get('expires_in');
        const error = url.searchParams.get('error');
        res.writeHead(200);
        res.end();
        clearTimeout(timeout);
        server.close();
        if (token) {
          const parsedExpiresIn = expiresIn ? Number.parseInt(expiresIn, 10) : null;
          const expiresAt = Number.isFinite(parsedExpiresIn) ? Date.now() + (parsedExpiresIn * 1000) : null;
          saveStoredToken(tokenPath, { access_token: token, expires_at: expiresAt });
          resolveToken({ token, expiresAt });
        } else {
          rejectToken(new Error(`IMS login failed: ${error || 'unknown error'}`));
        }
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.on('error', (err) => {
      clearTimeout(timeout);
      rejectToken(new Error(`Could not start OAuth callback server on port ${OAUTH_CALLBACK_PORT}: ${err.message}`));
    });

    server.listen(OAUTH_CALLBACK_PORT, 'localhost', async () => {
      const authUrl = buildImsAuthUrl({ prompt });
      if (noOpen) {
        console.log('Open this Adobe IMS sign-in URL in the browser profile that owns this site:');
        console.log(`  ${authUrl}`);
      } else {
        console.log('Opening Adobe IMS sign-in in your browser (matching adobe/aem-desktop)...');
        console.log(`If the browser did not open (or you want another profile), visit:\n  ${authUrl}`);
        await openBrowser(authUrl);
      }
    });

    timeout = setTimeout(() => {
      server.close();
      rejectToken(new Error('IMS browser login timed out after 5 minutes. Re-run to try again.'));
    }, OAUTH_TIMEOUT_MS);
  });
}

async function resolveAuthToken(opts) {
  const tokenPath = resolve(process.cwd(), opts.tokenFile);

  if (opts.token && !opts.login) {
    return { token: opts.token, source: 'explicit', tokenPath };
  }

  if (!opts.login) {
    const localStored = loadStoredToken(tokenPath);
    if (localStored && !isTokenExpired(localStored)) {
      const remaining = localStored.expires_at ? formatDuration(localStored.expires_at - Date.now()) : 'unknown';
      console.log(`Using cached IMS token from ${tokenPath} (expires in ~${remaining})`);
      return { token: localStored.access_token, source: 'cache', tokenPath };
    }

    const desktopPath = resolveAemDesktopTokenPath();
    if (desktopPath !== tokenPath) {
      const desktopStored = loadStoredToken(desktopPath);
      if (desktopStored && !isTokenExpired(desktopStored)) {
        const remaining = desktopStored.expires_at ? formatDuration(desktopStored.expires_at - Date.now()) : 'unknown';
        console.log(`Using AEM Desktop IMS token from ${desktopPath} (expires in ~${remaining})`);
        return { token: desktopStored.access_token, source: 'aem-desktop', tokenPath };
      }
    }
  }

  const { token, expiresAt } = await loginViaBrowser(tokenPath, {
    prompt: opts.login ? 'login' : undefined,
    noOpen: opts.noOpen,
  });
  const remaining = expiresAt ? formatDuration(expiresAt - Date.now()) : 'unknown';
  const identity = await fetchProfileSummary(token);
  console.log(
    `Signed in via Adobe IMS${identity ? ` as ${identity}` : ''}; token cached at ${tokenPath} (expires in ~${remaining})`,
  );
  return { token, source: 'browser', tokenPath, identity };
}

async function verifySourcebusConfig(org, site, token) {
  const url = `${SIDEKICK_BASE}/${org}/${site}/main/config.json`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.text();

  if (res.status === 404) {
    throw new Error(
      `Site ${org}/${site} is not registered with AEM yet (${url} returned 404).\n`
      + `Install the AEM Code Sync GitHub App on https://github.com/${org}/${site} and choose:\n`
      + '  "use a different content source" -> "built-in" (Helix 6 SourceBus),\n'
      + 'then re-run this script (or pass --skip-verify to bypass).',
    );
  }

  if (res.status === 401 || res.status === 403) {
    const detail = res.headers.get('x-error') || body.slice(0, 200);
    const identity = await fetchProfileSummary(token);
    const who = identity ? ` for ${identity}` : '';
    const err = new Error(
      `Sidekick config check rejected token (HTTP ${res.status})${who} from ${url}: ${detail}\n`
      + 'Re-run with --login (or --login --no-open to paste the URL into another browser profile) using an IMS account with access to this site.',
    );
    err.authRejected = true;
    throw err;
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

  const isSourcebus = config.contentSourceType === 'sourcebus'
    || (typeof config.contentSourceUrl === 'string' && config.contentSourceUrl.startsWith(`${API_BASE}/`));
  if (!isSourcebus) {
    throw new Error(
      `Expected contentSourceType="sourcebus" (or api.aem.live contentSourceUrl) for ${org}/${site}, `
      + `got contentSourceType="${config.contentSourceType ?? 'missing'}", contentSourceUrl="${config.contentSourceUrl ?? 'missing'}".\n`
      + 'Configure the site with AEM Code Sync using the "built-in" content source (or pass --skip-verify).',
    );
  }

  console.log(
    `Verified ${org}/${site} sidekick config: contentSourceType="${config.contentSourceType ?? 'n/a'}"`
    + (config.contentSourceUrl ? `, contentSourceUrl="${config.contentSourceUrl}"` : ''),
  );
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

function buildBulkPaths(files) {
  return files.map((f) => (f.path === 'index.html' ? '/' : `/${f.path.replace(/\.html$/, '')}`));
}

async function runBulkJob(topic, { org, site, token, pacer, paths }) {
  const startUrl = `${API_BASE}/${org}/sites/${site}/${topic}/`;
  console.log(`\nStarting bulk ${topic} job (${paths.length} explicit paths, skipping /.versions) via POST ${startUrl} ...`);

  await pacer.acquire();
  const res = await fetch(startUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      paths,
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

  if (opts.logout) {
    const tokenPath = resolve(process.cwd(), opts.tokenFile);
    if (existsSync(tokenPath)) {
      unlinkSync(tokenPath);
      console.log(`Removed cached IMS token at ${tokenPath}`);
    } else {
      console.log(`No cached IMS token found at ${tokenPath}`);
    }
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

  let auth = await resolveAuthToken(opts);
  opts.token = auth.token;

  if (!opts.skipVerify) {
    try {
      await verifySourcebusConfig(opts.org, opts.site, opts.token);
    } catch (err) {
      if (err.authRejected && (auth.source === 'cache' || auth.source === 'aem-desktop')) {
        console.warn('Cached IMS token was rejected; opening browser to sign in again (prompt=login)...');
        const refreshed = await loginViaBrowser(auth.tokenPath, { prompt: 'login', noOpen: opts.noOpen });
        auth = { token: refreshed.token, source: 'browser', tokenPath: auth.tokenPath };
        opts.token = auth.token;
        try {
          await verifySourcebusConfig(opts.org, opts.site, opts.token);
        } catch (retryErr) {
          if (retryErr.authRejected && existsSync(auth.tokenPath)) {
            unlinkSync(auth.tokenPath);
          }
          throw retryErr;
        }
      } else {
        if (err.authRejected && auth.source === 'browser' && existsSync(auth.tokenPath)) {
          unlinkSync(auth.tokenPath);
        }
        throw err;
      }
    }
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
  const bulkPaths = buildBulkPaths(files);
  if (opts.bulkPreview) {
    await runBulkJob('preview', { org: opts.org, site: opts.site, token: opts.token, pacer: bulkPacer, paths: bulkPaths });
  }
  if (opts.bulkPublish) {
    await runBulkJob('live', { org: opts.org, site: opts.site, token: opts.token, pacer: bulkPacer, paths: bulkPaths });
  }
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exit(1);
});
