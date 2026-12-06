# DexPermuter

Buildless native ES modules on GitHub Pages. Use Node.js 22+ for development. Keep runtime code dependency-free and asset paths relative. See [README.md](README.md) for setup.

## Code ownership

- `js/permute.js` validates and permutes numbers. `js/api.js` owns PokéAPI requests and enrichment.
- `js/app.js` wires the page. `js/team-ui.js` uses the repository in `js/teams.js`; `js/storage/team-storage.js` owns browser storage and events.
- For persistence or request changes, read the relevant [storage contracts](docs/storage.md). Keep team saves synchronous and failed edits exportable. Preserve record bytes on read and backup compatibility. Never clear browser storage for recovery. Preserve API cache expiry, request limits, timeouts, cancellation, and shared-request handoff.

## Changes and checks

- Keep diffs focused. Reuse existing code that meets the requirement. Add regression coverage at the lowest layer that exercises the changed behavior.
- Use two spaces, single quotes, semicolons, camelCase, uppercase constants, and lowercase filenames. Render API and user text with `textContent`. Preserve semantic markup, visible focus, and cues beyond color.
- Run `npm test` before review. Use `node:test` and `node:assert/strict` in `*.test.js`. Keep tests offline with injected dependencies or browser fixtures.
- Run `npm run test:browser` for browser-facing changes. For UI changes, verify keyboard use and desktop/mobile layouts. Update the browser fixture server's asset allowlist when adding runtime modules.
- Use imperative commit subjects. Link relevant issues and report behavior, checks run, and gaps in the PR. Include screenshots for visual changes.
