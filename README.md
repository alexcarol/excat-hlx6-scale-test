# Experience Catalyst — Helix 6 Scale Test Site

Synthetic AEM Edge Delivery Services (Helix 6 / built-in SourceBus content source) repository for reproducing and verifying `HTTP 429` rate-limit and scalability behavior on large sites (~750 to ~6,000+ pages across 375 folders).

## Environments
- Preview: https://main--excat-hlx6-scale-test--alexcarol.aem.page/
- Live: https://main--excat-hlx6-scale-test--alexcarol.aem.live/

## One-time setup (Helix 6 built-in content source)

1. Install the [AEM Code Sync GitHub App](https://github.com/apps/aem-code-sync) on `alexcarol/excat-hlx6-scale-test`.
2. During setup, choose **"use a different content source"** and select **"built-in"** (Helix 6 SourceBus).
3. Verify the site registered as `sourcebus`:
   ```sh
   curl -s https://admin.hlx.page/sidekick/alexcarol/excat-hlx6-scale-test/main/config.json
   ```
   Expected response includes `"contentSourceType": "sourcebus"`.

## Seeding content

`tools/seed-hlx6.mjs` uploads valid EDS HTML pages directly to `https://api.aem.live/alexcarol/sites/excat-hlx6-scale-test/source/...` through a shared 7 RPS pacer (below Fastly's 10 RPS / 100-req-per-10s limit), honors `Retry-After` on `429`/`503`, and checkpoints progress in `.seed-state.json` so interrupted runs resume cleanly.

### Authentication (zero-paste browser login)

By default, the seeder reuses the same browser IMS OAuth flow as `adobe/aem-desktop` (`client_id=darkalley`, local callback `http://localhost:9898/callback`):

1. Uses `IMS_TOKEN` / `--token` if explicitly provided.
2. Otherwise checks `.da-token.json` (gitignored, mode `0600`) and AEM Desktop's saved token if installed.
3. Otherwise opens Adobe IMS sign-in in your browser, captures the token automatically, and caches it in `.da-token.json`.

Use `--login` to force a fresh browser sign-in with account/org selection (`prompt=login`), add `--no-open` to print the URL so you can paste it into a specific browser profile, or use `--logout` to remove `.da-token.json`.

```sh
# Dry run (no network calls or login)
node tools/seed-hlx6.mjs --mode smoke --dry-run
node tools/seed-hlx6.mjs --mode full --dry-run

# Smoke corpus: 375 folders, 753 files (~2 min at 7 RPS)
# Already exceeds Fastly's 100 req/10s listing limit on recursive crawl
node tools/seed-hlx6.mjs --mode smoke --bulk-preview

# Full enterprise corpus: 375 folders, 6,003 files (~14 min at 7 RPS)
# Resumes automatically from any files already uploaded in smoke mode
node tools/seed-hlx6.mjs --mode full --bulk-preview
```

Add `--bulk-publish` as well if you also want the `live` partition populated for `fetchSitePublishStatusHlx6` testing.

## Reproducing in Experience Catalyst

1. Connect `alexcarol/excat-hlx6-scale-test` in Experience Catalyst against `main` (before Phase 1) and observe `HTTP 429` errors during connect/startup sync, document listing, single-page download, and publish-status polling.
2. Switch `workspace-service` + `frontend` to the Phase 1 branch (`acarolcampre-adobe-fix-da-hlx6-rate-limit-phase-1`), reconnect, browse/download pages, and run Sync ▸ Pull ▸ Content to confirm clean operation without hitting Fastly's rate-limit penalty box.
