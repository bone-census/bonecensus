# Bone Census site

Static site generated from the master Google Sheet. Node 22, no dependencies. See the repo README for the full pipeline.

## Build

    node tools/export_sheet.mjs data                        # from the Sheet (needs GOOGLE_SA_READ, SHEET_ID)
    python3 tools/export_snapshot.py <workbook.xlsx> data   # or from an .xlsx copy
    node build.mjs                                          # data/*.json -> dist/

Environment: `REQUIRE_DASHBOARD=1` fails the build if the Dashboard "published" column is missing; `API_URL` and `TURNSTILE_SITEKEY` wire the correction form; `PUBLIC=1` (launch only) removes the no-index header and robots block.

Preview: `node tools/serve.mjs`.

## Where things are

- `build.mjs`: every page template. One page per published specimen and entity, plus Sales Index, Map, Funding, Law, Open questions, Corrections, Data files, About, Privacy. Ends with the Dashboard tie-out and `build-hash.txt`.
- `assets/site.css`, `assets/site.js`: design and browser behaviour (chart, filters, correction form).
- `data/`: export of published rows and public columns only (not committed).

## Hosting

Cloudflare Pages project `bone-ledger`, deployed by `.github/workflows/build.yml`. Builds without `PUBLIC=1` send a no-index header and a blocking robots.txt. Do not add a `wrangler.jsonc` here; the project is a classic Pages project.
