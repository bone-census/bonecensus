# Bone Census

A public, sourced record of the dinosaur fossil market: specimens, sales, the people and institutions around them, custody, funding and law. Every figure on the site traces to a row in one Google Sheet.

Current status: private repository, staging preview, not publicly launched. A public repository and an indexable site are requested only after review; neither is enabled by this change.

Code: MIT (`LICENSE`). Data: CC BY-NC 4.0 (`LICENSE-DATA`).

## How it fits together

```
Google Sheet (single source of truth, private)
   |  read-only service account (bc-build)
   v
GitHub Actions  build.yml, at minutes 17 and 47 each hour or on dispatch
   npm test -> fresh export_sheet.mjs -> build.mjs -> Dashboard tie-out -> deploy if changed
   v
Cloudflare Pages (staging static site, noindex)
   |  correction form (Turnstile bot check)
   v
Cloudflare Worker  bone-census-inbox
   - appends the correction to the Sheet's Claims tab (bc-write service account), as Anonymous, no email
   - stores the contributor's email in Supabase (claim_contacts), never in the Sheet
   - every 10 min: checks editor decisions from Claims, writes Change_Log, dispatches build.yml if applied
   - at minutes 7 and 37 each hour: attempts a backstop dispatch of build.yml when its token is configured
```

These schedules are best-effort. GitHub may delay or drop scheduled builds, and the Worker's half-hourly dispatch is an attempt, not a guaranteed build or deployment. GitHub queue delays mean the one-hour publication target is not a guaranteed SLA. Manual workflow dispatch is also available.

The Sheet stays the single source of truth. The site holds no data of its own, and the Worker writes only to Claims (new corrections) and, once an editor has marked a claim accepted in the Sheet, to the target cell, Change_Log and Sources.

## The Dashboard check

`build.mjs` recomputes every headline figure from the exported rows and compares it with the Sheet's Dashboard tab, column C ("published (rows with publish = TRUE)"). Any mismatch stops the build and nothing is deployed. Eggs and Upcoming lots are excluded by the `in_scope` column in the Sheet, not by code; the build refuses to run if `in_scope` is not exported.

## Layout

| Path | What it is |
| --- | --- |
| `site/build.mjs` | Static generator. All page templates. |
| `site/assets/` | Design (CSS) and browser behaviour (chart, filters, correction form). |
| `site/tools/export_sheet.mjs` | CI exporter: reads the Sheet API, writes `site/data/*.json` (published rows, public columns only). |
| `site/tools/export_snapshot.py` | Same output from an `.xlsx` copy, for offline work. |
| `shared/` | Google service-account auth, Sheets client, and the public-export rules shared by CI and tests. |
| `worker/` | Correction inbox Worker (`wrangler.toml`, `src/`, `test/`). |
| `supabase/migrations/` | `claim_contacts` table: contributor emails, purged after 12 months. |
| `tools/sheet_migrate.mjs` | One-time Sheet migration (dry run by default). |

## Run it locally

Node 22, no npm dependencies. Python 3 with openpyxl and LibreOffice for the workbook route and tests.

```
cd site
python3 tools/export_snapshot.py /path/to/Bone_Ledger_Master.xlsx data
node build.mjs                       # output in site/dist
node tools/serve.mjs                 # preview
```

## Tests

```
npm test                            # portable CI regressions, no workbook or credentials
npm run test:all                     # regressions plus local workbook integration tests
node --test worker/test/public-mode.test.mjs  # isolated staging/indexing guard
node worker/test/pipeline.test.mjs   # exporter parity, migration, Dashboard tie-out
node worker/test/inbox.test.mjs      # form -> Worker -> Claims -> decision -> rebuild
```

The portable suites cover the browser form, source-domain validation, explicit indexing opt-in and decision recovery. They run on GitHub without Python, LibreOffice, the private workbook or account credentials. The public-mode test builds a temporary fixture and leaves `site/data` and `site/dist` untouched.

The workbook pipeline and inbox suites run locally against an in-memory Sheets API (`worker/test/mock-google.mjs`), with LibreOffice recalculating formulas. Pass the workbook path as the first argument (default `~/bc/Bone_Ledger/Bone_Ledger_Master.xlsx`). The workbook is not in the repo. No real Google, Supabase, Resend or GitHub calls are made by tests.

## Deploy

Site: `build.yml` deploys to Cloudflare Pages project `bone-ledger`, branch from repo variable `DEPLOY_BRANCH` (default `staging`). Staging builds send `X-Robots-Tag: noindex, nofollow` and a blocking `robots.txt`. Only the exact value `PUBLIC=1` allows indexing; unset, empty, `0`, `false` and `true` all remain noindex. Keep `PUBLIC` unset for staging and enable it only after review and an approved public launch. Noindex is a search-engine instruction, not access control.

CI runs `npm test` before deleting generated data and output, then exports the real Sheet and builds with the required Dashboard tie-out. Test fixtures cannot be reused for publication. Missing either Cloudflare deployment credential fails the workflow explicitly rather than silently skipping deployment.

Worker: from `worker/`, `npx wrangler deploy`, after `npx wrangler secret put` for each secret listed in `wrangler.toml`.

| Where | Name | What |
| --- | --- | --- |
| GitHub environment `production`, secret | `GOOGLE_SA_READ` | bc-build key JSON (Viewer on the one Sheet) |
| | `SHEET_ID` | Sheet id |
| | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Pages deploy |
| GitHub variable | `DEPLOY_BRANCH`, `API_URL`, `TURNSTILE_SITEKEY`, `PUBLIC` | Build settings |
| Worker secret | `GOOGLE_SA_WRITE`, `TURNSTILE_SECRET`, `SUPABASE_SERVICE_KEY`, `RESEND_API_KEY`, `GITHUB_TOKEN`, `IP_SALT`, `SHEET_ID` | See `worker/wrangler.toml` |

Export and build logs print counts and diagnostics, not row contents. This repository is currently private, so its Actions logs are restricted to authorised users. Review log exposure before making the repository public.

## Corrections

Use the "Suggest a correction" button on any record, or see `CONTRIBUTING.md`.
