# Development notes

## Architecture

- `src/index.ts` — McpServer + 8 tool registrations
- `src/mychart.ts` — portal logic: login-state heuristic, list scraping (anchor pattern `test-results/result|TestResults/Details|labdetail`), lazy-list expansion, detail text extraction, `page.pdf()` download
- `src/browser.ts` — single persistent Chromium context (`chromium.launchPersistentContext`); headed for login, headless otherwise; mode switch = relaunch (profile + replayed cookies carry the session)
- `src/config.ts` — config/cache/paths; all state in `~/.mychart-mcp/`

## Key design decisions

- **No credential handling by default.** `mychart_login` opens a headed window; the user types credentials + MFA. Optional `MYCHART_USERNAME`/`MYCHART_PASSWORD` env vars pre-fill the form only.
- **Logged-in heuristic**: URL not matching `/authentication|login|signin|signup|accesscheck/i` AND no visible `input[type=password]`.
- **MyChart's auth cookie is session-scoped** — it dies when the browser closes, so a persistent profile alone does NOT keep you logged in. Storage state is exported to `~/.mychart-mcp/storage-state.json` after login and after each successful operation, then replayed via `addCookies` on every launch.
- **One browser brand for the whole profile.** Real Chrome's app-bound cookie encryption means cookies written by system Chrome can't be read by Playwright's bundled headless shell. `getContext` therefore prefers system Chrome (`channel: "chrome"`), then Edge, then bundled Chromium — in both headed and headless modes. (Bonus: this also sidesteps machines where the bundled Chrome for Testing fails to spawn with "side-by-side configuration is incorrect".)
- **Result ids** (`r1`, `r2`, …) come from the last `mychart_list_test_results` call, persisted in `results-cache.json`; `get`/`download` also accept full URLs.
- **PDF via `page.pdf()`** (headless Chrome) instead of per-version download buttons.
- Base-URL normalization strips known MyChart sub-paths so users can paste any URL from their portal.

## Build / test

```bash
npm run build        # tsc → dist/
node dist/index.js   # runs on stdio
```

Smoke test: spawn `dist/index.js`, send `initialize` / `tools/list` / `tools/call` JSON-RPC lines over stdio.

Standalone drivers (no MCP client needed):

```bash
node login-helper.mjs        # interactive headed login, exports session state
node run-direct.mjs status   # or: list | get <id> | download <id>
node run-batch.mjs r1 r2 r3  # fetch several result details in one session
```
