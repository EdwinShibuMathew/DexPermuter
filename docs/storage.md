# Storage contracts and baseline

Status: #12 defined the contracts and captured the baseline below. #13 uses the
team repository and localStorage adapter in production, with the quota recovery
hook inactive. DexPermuter remains a buildless, browser-only application.

## Baseline implementation inventory

Baseline source: `a3b20f6bab6e58c442184d54ef7c24ea41d66bfa` (merged PR #10).

| Owner | Operations and persisted format |
| --- | --- |
| `js/api.js` | Guard access to localStorage; read/parse/validate a URL envelope; remove corrupt, future-dated, or expired entries; write successful responses; on write failure snapshot keys, prune invalid/expired cache entries, retry once. Memory is currently unbounded. |
| API key | `dexpermuter:v1:` + canonical HTTPS PokéAPI `/api/v2/` URL; value `{savedAt,data}`. The client strips fragments and accepts generic API resource families, including `generation`. |
| `js/teams.js` | Enumerate/read/validate teams; read exact raw revisions; create/save/remove; compare expected raw value before mutation; validate/import v1/v2 backups; export v2. Invalid saved records are preserved and counted. |
| Team key | `dexpermuter:challenges:v1:` + team ID. Namespace stays unchanged for both record versions. v1 selected numbers become sorted v2 members on read, without rewriting the original bytes. v2 member order is meaningful. |
| `js/team-ui.js` | Currently obtains raw revisions and listens to native `storage` events. Note saves are debounced; membership and lifecycle flushes are synchronous. Conflicts retain local edits with copy/export/reload options. These storage details move behind the repository in #13. |

The API manager coalesces consumers by canonical URL and holds at most four network
slots, including JSON body reads. Last-consumer cancellation removes queued work or
aborts active work. A ten-second timeout covers headers and body. Aborted/invalid
responses are never cached. A species/chain error permits a partial Pokémon card;
a failed Pokémon resource rejects that card.

**Warm-core handoff is synchronous:** if Pokémon and species data are already in
memory, `getPokemon` must subscribe to the evolution request before returning to
its caller. The caller can then abort the previous search without aborting shared
evolution work. Even an `await` of fulfilled promises introduces a regression.

## Boundaries and ownership

`js/storage/contracts.js` defines the shared JSDoc vocabulary and pure accounting
and key-ownership helpers. `js/storage/errors.js` classifies sanitized failures.

- The team repository owns validation, v1 conversion, ordered v2 records, backup
  formats and the 1 MiB UTF-8 library/export limit. A localStorage adapter owns
  raw record access, revisions and native events. UI code sees neither Storage,
  IndexedDB, serialized values, nor native events.
- `TeamRepository.load` returns `{record,revision}` synchronously. Even absence
  has an opaque revision token. Save/remove require `expectedRevision`, compare
  it immediately before mutation, and fail visibly on conflict. Tokens are never
  persisted in backups. This is optimistic detection, not a cross-tab transaction
  guarantee. Keep raw bytes unchanged until an explicit save.
- Restore validates the complete backup before any writes. It yields between
  batches and applies the same synchronous capacity and revision checks to each
  team saved. Its promise resolves to the per-record results.
- `subscribe` emits `{id}` or `{id:null}` for a library invalidation; listeners
  re-read through the repository. Close detaches events without deleting records.
- The cache contains only disposable, validated public API responses. No fallback,
  migration, rollback or emergency path may write bulk API responses to
  localStorage. Never call `localStorage.clear()` or reset the database to recover.

## Resource cache facade

All cache URLs must already be canonical; retain the API client's resource
validation. Returned records/data are read-only by contract (no mandatory deep
clone/freeze). The facade accepts an injected clock, validator, persistent adapter,
diagnostic callback and policy limits; Node tests need no browser installation.

| Method | Required behavior |
| --- | --- |
| `peek(url)` | Synchronous memory-only valid record or `null`. No storage promises; an optional legacy bridge may synchronously promote a requested legacy record during migration. |
| `touchWarm(url)` | Schedule a nonblocking, revision-guarded touch of a warm record. |
| `get(url,{signal})` | Async memory/persistent lookup; validate schema, age and payload before admission. Failures become misses; caller cancellation remains `AbortError`. Storage work consumes no network slot. |
| `put(record,{ifRevision,signal})` | Bounded write/admission returning `{status:'stored'|'memory'|'skipped'}`. `stored` means transaction **complete**, not request success. If specified, `ifRevision:null` means insert only if absent; a string means replace only that revision. Conditions apply consistently in memory and persistence. |
| `remove(url,{ifRevision})` | Bounded conditional delete; `true` only if deleted. A stale revision or failed delete returns `false`, with sanitized diagnostics for failures. |
| `stageLegacy(record, {transfer})` | Synchronously admit eligible legacy data without replacing equally fresh or fresher memory. Return whether reusable memory admitted it. By default, queue a guarded transfer for every valid candidate regardless of memory admission. The migration bridge passes `transfer: false`. |
| `migrateLegacy(record)` | Confirm a committed or equally fresh or fresher persistent copy. If persistence is unavailable, confirm an equally fresh or fresher reusable memory copy. Return `false` when neither is confirmed. |
| `retain(urls)` / `release(token)` | Acquire an opaque lease and release idempotently. Active core responses are protected as temporary working data until `getPokemon` completes/aborts, including newly fetched oversized responses. Leases do not extend TTL. |
| `settled()` | Wait for operations accepted before the call, including queued touches/transfers. Later work does not prolong the snapshot. All waits are bounded. |
| `close()` | Stop accepting work, release leases/listeners, bound settlement and close adapters. Repeated calls are harmless; later peeks/gets miss, writes skip, removes return false. Late opens must be closed. |

Ordinary response writes publish to memory synchronously. A conditional mutation
checks any known live memory revision and, while persistence is healthy, publishes
the change to memory only after the adapter confirms it. A backend failure falls
back to checking the current memory revision. An adapter returns `skipped` for a
rejected write and rejects its promise for operational failure.

Legacy transfers first try an insert-only write. After a declined insert, a still
fresh staged record may replace an older persistent record once, using its observed
revision, if no local mutation superseded the staging. A fresher persistent copy
may replace the still-current staged revision in memory. A legacy insert waits for
pending conditional mutations on its URL. A committed write or delete supersedes
the transfer, and a revision mismatch leaves it eligible. Recovery defers memory
admission for a candidate captured during a pending conditional mutation. A mutation
accepted after a transfer owns any recovery continuation it delays and reserves
its queue position at the mutation's acceptance order. Earlier settlement
snapshots can finish while the mutation is pending. Startup leaves
the legacy key eligible for another sweep in this case.

The adapter treats a `put` whose `ifRevision` equals the record's revision as a
touch. It may advance recency and update its byte estimate only for that same live
revision. It preserves the payload and expiry and never inserts an absent record.
Backend operations for the same URL must observe submission order. A facade
`peek` updates memory recency only. Warm and validated cold `get` hits can submit
conditional touches without waiting for them. Settlement includes the touches
spawned by reads already accepted when the snapshot was taken.

Register/join request consumers **before** asynchronous cache reads. Enqueue a
network request only while its pending-entry identity is current and consumers
remain. Preserve synchronous warm-core subscription and keep body-read slots and
network timeouts separate from storage watchdogs. Normal API promises settle after
the bounded cache write. Final-consumer cancellation aborts the write and queues
revision-conditional cleanup to handle a transaction that already committed.
Warm core lookups subscribe to evolution synchronously and wait for any matching
core writes before returning.

## Schema, budgets and eviction

Native IndexedDB database: `dexpermuter-api-cache`, version **1**.

- `responses`, key path `url`: `{url,data,schemaVersion:1,revision,savedAt,
  expiresAt,lastAccessed,estimatedBytes}`. Indexes: `expiresAt` and
  `lastAccessedUrl` on `[lastAccessed,url]` (deterministic ties).
- `metadata`, out-of-line key `totals`: `{entries,estimatedBytes}`. Atomically
  update responses and totals on replacement, expiry, removal and LRU eviction.
  Reconcile totals on the first mutation per connection and when an operation
  detects inconsistent accounting. Repair scans at most 1,024 rows within the
  transaction watchdog and rolls back if it cannot complete.
- Revisions are unique opaque replacement identifiers. Conditional touches/removals
  cannot affect newer records. Older migration data cannot overwrite fresher data.

| Policy | Initial value |
| --- | --- |
| TTL | 7 days; valid iff `0 <= now - savedAt < TTL` and `expiresAt === savedAt + TTL` |
| Persistent cache | 32 MiB estimated bytes **and** 512 entries |
| Reusable memory | 8 MiB estimated bytes **and** 256 entries |
| IndexedDB open / operation watchdog | 1,000 ms each, including transaction completion |
| Facade watchdog | 3,000 ms for a read or remove, 5,000 ms for a write or adapter settlement |
| Network | 4 requests through body reads; 10,000 ms timeout |

Estimate each record as UTF-8 bytes of `JSON.stringify(record)` **excluding
`estimatedBytes`**, plus **128 bytes**. Use the same definition for memory and
persistent budgets. These are accounting estimates, not measured heap/disk usage
or browser quota guarantees. Remove expired/invalid entries first, then LRU until
both limits hold. Reads update last access without renewing TTL. Oversized responses
still reach callers but skip reusable admission; protected active working data can
temporarily exceed memory limits and is released when callers finish. Clock
rollback/future timestamps invalidate an entry rather than making it immortal.

## Failure and lifecycle rules

Open/operation timeout, blocked access, unavailable APIs, unsupported future database
version, transaction abort and quota failure must fall back to bounded memory for
the page session. Close on `versionchange`; close handles delivered after timeout.
Do not request persistent-storage permissions or detect private browsing.

On persistent quota abort, run bounded cleanup in a separate transaction and retry
at most once; then disable persistence for the session. The facade forwards its
watchdog signal to each adapter operation that can mutate storage, including
conditional touches. The adapter aborts uncommitted transactions on cancellation
and checks the signal before starting cleanup or retry. Ordinary cache failures are
nonfatal. Explicit caller cancellation still propagates. Team failures remain
visible and keep unsaved edits retryable/exportable; library-full and conflict are
distinct from physical quota or access failure.

The native adapter keeps operations for one URL in submission order, including quota
retry. Its end-to-end watchdog counts time queued, opening, and in transactions.
Cancellation and timeout attempt rollback and settle independently of late terminal
events. Quota recovery requires a confirmed transaction abort. Cleanup checks the
write's freshness and original revision condition before reclaiming space. It
preserves the target and removes expired or invalid records before evicting live LRU
entries. The retry checks the original revision condition again.

Error categories: `quota`, `access-blocked`, `unavailable`, `timeout`, `aborted`,
`version`, `conflict`, `library-full`, `invalid-data`, `unknown`. Only explicit domain
errors supply domain categories; unknown exceptions are never guessed from message
text. A diagnostic callback receives only `{operation,backend,category}` with
allowlisted values. Ignore callback exceptions. Never forward raw error objects,
messages, stack traces, URLs, team IDs, names, notes, records or backup contents.
These contracts enable no logging, telemetry or debug UI.

## Migration and synchronous team recovery

Only keys accepted by `legacyCacheUrl` are cache-owned: exact `dexpermuter:v1:`
prefix followed by an absolute canonical HTTPS `pokeapi.co/api/v2/` URL, without
credentials or fragment. Include generic families and query URLs. Preserve team
keys, other apps, future versions, unknown suffixes and noncanonical keys. This
tightens current broad-prefix pruning; never reuse that pruning function wholesale.

The legacy service yields before scanning, snapshots owned keys, and yields
between batches of 16. Concurrent calls share the in-flight sweep. It validates
the envelope, payload and original timestamp, preserves savedAt and expiry, and
initializes lastAccessed to savedAt. It removes invalid or expired owned entries.
Valid entries require confirmation from the cache facade before removal. A budget
rejection or lost revision race leaves the old key for a later sweep. During the
sweep, the synchronous bridge can warm a requested URL in memory. The sweep owns
its persistent transfer and deletion. An abort stops the sweep without deleting
the key for an in-flight transfer.

Every removal compares the current raw value to the captured bytes immediately
before deletion. This preserves rewrites observed before comparison. Web Storage
provides no atomic compare-and-delete across tabs, so a rewrite between comparison
and deletion can still be lost. There is no completion marker and TTL is never
renewed. Once confirmed in a bounded tier, migrated cache data is subject to that
tier's ordinary eviction policy.

The team adapter accepts the service's synchronous recovery hook. On actual team
quota failure, recovery takes a fresh snapshot, stages eligible entries in bounded
memory, queues guarded transfers, and removes only owned disposable keys.
Transfers share one asynchronous queue per facade. Each dispatch starts its own
watchdog and uses the persistent budget independently of memory admission. The
facade tracks accepted transfers in settlement snapshots. Recovery can remove an
entry even when neither cache tier can retain it. The team adapter rechecks the
expected revision and retries once. A page closing during emergency
transfer can lose disposable cache entries. Other team failures do not trigger
cleanup. Production keeps both startup migration and team recovery inactive
until the separately reviewed activation release.

## Baselines and measurement limits

The investigated source had **75 Node cases and 64 Chromium cases**. A fresh exact
main-source validation copy under ignored `node_modules/.cache/` reruns the Node
baseline without overwriting the existing workspace changes. The CI PR run reruns
the complete browser baseline against that same main source plus these additive
files. New coverage adds seven Node contracts and one prototype per Chromium project.
[CI run 41135411992](https://github.com/EdwinShibuMathew/DexPermuter/actions/runs/41135411992)
passed **82 Node / 66 Chromium**, with no failures or skips. The original
75 Node / 64 Chromium cases all remain present and passed.

`tests/fixtures/storage-sizes.json` records eight public upstream resource blob IDs,
the pinned upstream commit and normalized UTF-8 payload sizes. Source:
[PokeAPI/api-data](https://github.com/PokeAPI/api-data/tree/447bd5c378bf87da964bfe4dd7487a7bf1d97cbd/data/api/v2).
The measurement parses JSON, expands relative `/api/v2/` strings to the public API
origin, then compact-serializes. It does not measure compression or HTTP overhead.

| Resource | Normalized payload bytes |
| --- | ---: |
| pokemon/1 | 282,699 |
| pokemon/25 | 309,106 |
| pokemon/1025 | 22,440 |
| pokemon-species/1 | 33,039 |
| pokemon-species/133 | 47,697 |
| pokemon-species/1025 | 3,423 |
| evolution-chain/1 | 2,023 |
| evolution-chain/67 | 18,594 |

Run `npm test` and `npm run test:browser` after the normal test dependency setup.
For just the prototype: `npm run test:browser -- storage-baseline.spec.js`.
It generates eight synthetic JSON responses with these exact payload sizes in an
isolated Playwright context, measures database open, synchronous legacy parse,
memory transfer/removal and IndexedDB transaction-commit/removal (three samples).
`STORAGE_BASELINE` console records and `storage-baseline.json` report attachments
contain counts, estimated workload and timings only. They never read team contents.
No performance threshold is asserted: CI timing is noisy. This prototype excludes
production validators, bounded batching, contention, full budgets and recovery.

Measured on Ubuntu 24.04 GitHub Actions with Node 24 and pinned Playwright 1.64.1,
run 41135411992 (2026-10-30). Eight records total **719,021 payload bytes**.
Database open is one sample; other columns show the range of three samples.
The first persistent sample inserts records; the remaining two replace the same
synthetic keys. These are primitive timings, not a migration throughput benchmark.

| Chromium project | Open (ms) | Parse startup (ms) | Memory transfer/removal (ms) | IDB commit/removal (ms) |
| --- | ---: | ---: | ---: | ---: |
| Desktop 1280 × 800 | 2.8 | 0.5 | 0.4–1.1 | 6.8–8.7 |
| Mobile emulation 390 × 844 | 2.6 | 0.4–0.5 | 0.4–1.2 | 7.1–8.5 |

Budget suitability and production startup/migration latency remain **unverified**.
Retain the starting limits and watchdogs until representative integration and
real-device QA justify a reviewed change.

## Integrated validation for issue #18

The browser workflow runs the pinned Playwright Chromium desktop and mobile
projects, Firefox desktop, and WebKit desktop. Each browser job must pass the
aggregate deployment check. Chromium mobile is viewport and input emulation.
Playwright WebKit runs a test browser on Linux. Record branded-browser and
physical-device outcomes in the manual table below.

Use the Actions run for the reviewed commit as the automated evidence record.
The Chromium job publishes `native-quota-<run-id>` with the browser version,
mode, synthetic payload size, team-write outcomes, and sentinel checks.
The payload size counts ASCII filler and does not measure browser capacity.

| Mode | Scenarios and expected evidence |
| --- | --- |
| Inactive control | Desktop Chromium reaches native localStorage quota and the team write fails. The draft exports, and owned cache data and sentinels remain. |
| Integrated memory | The native quota failure triggers one successful team-write retry. Team and sentinel data survive reload. Same-tab warm search works when the API fails, and a fresh page needs the API again. |
| Integrated IndexedDB | The same quota recovery succeeds. Warm responses survive reload while API requests fail. Quota, access and open faults, an open watchdog, and a native transaction abort retain usable search and team export. Interrupted migration resumes and mixed-mode tabs preserve team conflicts and backups. |

On commit `10f6d54`, desktop Chromium 156.0.8078.4 stored 46 synthetic legacy
entries with 5,237,824 ASCII filler bytes per scenario before reaching quota.
The inactive team write failed with `QuotaExceededError` and the draft
exported. Integrated memory and IndexedDB each reported one native quota
failure followed by a successful save, and the saved team exported after
reload. All three scenarios preserved the sentinels.

The same revision passed all 297 applicable local Playwright cases across
Chromium desktop (77), Chromium mobile emulation (74), Firefox desktop (73),
and WebKit desktop (73). The Ubuntu 24.04 GitHub Actions matrix and aggregate
browser check also passed with Playwright 1.64.1. [CI run](https://github.com/EdwinShibuMathew/DexPermuter/actions/runs/48098553384)

Quota tests use a fresh Chromium profile and synthetic owned legacy cache
keys with a bounded fill. IndexedDB quota is fault-injected. Real IndexedDB
disk-quota behavior remains **unverified**.

### Manual device handoff

Build a test copy of the reviewed commit with
`node tools/build-qa-copy.js <output-folder>` and upload that folder to a static
HTTPS host on its own origin, such as Netlify Drop. Do not host it under the
live site's origin, because the two would share browser storage. The build
leaves the repository's activation values unchanged.

In the copy, the page address selects the mode: `?v=a` is inactive, `?v=b` is
active memory and `?v=c` is active IndexedDB. A bar at the top switches modes,
shows the build commit and blocks PokéAPI requests for the current tab. Testers
use live PokéAPI data and this block, so no proxy or fixture responses are
needed. Use a normal browser window with clean site data and synthetic teams.
Run the steps that add sentinels or inject faults with browser developer tools.

1. In inactive mode, create a team and run a test search to seed legacy
   responses. Add unrelated and future-version sentinels. Leave one inactive tab
   open for the mixed-mode check.
2. Switch the test origin to active memory. Open a second tab, confirm legacy
   cleanup and team preservation, and save, export and reopen a team. Edit that
   team from both tabs and verify that the conflict can be exported.
3. Switch to active IndexedDB. Warm a test search, reload, and repeat it with
   API requests blocked from the bar. Confirm that cards load and team saves and
   exports still work. Record any recovery or platform limitation observed.
   In each active mode, repeat the team save with the one-shot quota injection
   from the browser integration test. Seed one fresh owned cache entry after
   startup and throw `QuotaExceededError` on the next team write. Verify that
   the retry saves the team and that the owned entry is removed while the
   sentinels keep their original values. Record this as injected recovery.
4. Switch back to active memory on the same origin. Verify that teams, exports
   and sentinels survive, and that new API responses avoid localStorage. Switch
   to IndexedDB again with its API requests still blocked and verify the
   previously persisted search can be reopened.
5. In active IndexedDB, inject quota, access, open, watchdog and
   transaction-abort failures one at a time. For each, confirm that search
   remains usable, team edits can be saved or exported, and API responses do not
   fall back to bulk localStorage writes. Record these as injected results.
6. Test native IndexedDB disk quota only in a disposable environment with a
   controllable storage limit. Record how the limit was imposed, the reported
   error and the cache recovery. Confirm that search, team save and export still
   work and existing teams and sentinels survive. Reopen the app and check the
   team and any persisted responses. Leave the result Unverified where no
   controlled limit is available. Do not exhaust a personal device's disk.

The [manual storage QA checklist on #18](https://github.com/EdwinShibuMathew/DexPermuter/issues/18#issuecomment-7523956942)
has the full steps and expected observations.

Record Pass, Fail or Unverified for each outcome, with observed behavior and any
setup limitation. Keep injected and native results separate. Keep the manual
gate open until evidence is recorded for all three devices.

| Field | Mac / Safari | Physical iPhone or iPad / Safari | Physical Android device / Chrome |
| --- | --- | --- | --- |
| Commit | Pending | Pending | Pending |
| Device model | Pending | Pending | Pending |
| Test date | Pending | Pending | Pending |
| Browser version | Pending | Pending | Pending |
| OS version | Pending | Pending | Pending |
| Memory recovery | Unverified | Unverified | Unverified |
| IndexedDB recovery | Unverified | Unverified | Unverified |
| Conflict and export | Unverified | Unverified | Unverified |
| Offline warm reads | Unverified | Unverified | Unverified |
| Rollback | Unverified | Unverified | Unverified |
| Injected IndexedDB faults | Unverified | Unverified | Unverified |
| Native IndexedDB disk quota | Unverified | Unverified | Unverified |
| Limitations and unverified combinations | Pending | Pending | Pending |

## Delivery and rollback

Use parallel development with ordered, maintainer-reviewed merges. The dependency
graph in #11 determines when work may start; the merge order below controls
integration. Keep one focused PR per issue and leave ownership unassigned until a
team member claims it.

1. Merge the foundation PR (#20, closing #12) after review, then validate main
   before starting dependent implementation.
2. Develop #13 (team adapter), #14 (memory policy) and #15 (native IndexedDB
   adapter) in parallel from validated main against the approved contracts.
   Merge in that order, update each remaining PR against main, and validate main
   between merges. Record reviewed contract changes here and in affected issues.
3. Start #16 after #13/#14/#15 merge and #17 after #14/#15 merge; development may
   overlap. #16 owns migration and recovery, while #17 owns composition and API
   wiring. Merge #16 first with startup migration and recovery inactive, then
   merge #17 with the new integration inactive by default.
4. The integration uses a static default-off activation gate and separate backend
   selection in `js/storage/config.js`. Tests explicitly enable each backend.
   Do not defer the gate to
   #19 because every main merge deploys. While inactive, the existing production
   path remains in use. Require explicit test configuration to exercise the new
   path. Once activated, the new path must never write bulk responses to
   localStorage in either backend mode.
5. Complete integrated browser/quota validation in #18. #19 then finalizes release
   controls, sanitized in-memory diagnostics, debug controls, QA evidence and
   rollback documentation. Activate the new path in memory mode with safe legacy
   cleanup only after these gates pass, verify the deployed release, then enable
   IndexedDB in a separate reviewed release.

The activation gate and backend selection are separate: an inactive integration is
not a memory-only release. Neither merged implementation PRs nor synthetic baseline
measurements establish production recovery or cross-browser readiness. Keep gaps
explicit until the integrated and manual device evidence exists.

Rollback selects memory mode while retaining safe legacy cleanup. Never restore
the bulk localStorage cache writer, delete team records or clear the IndexedDB
database. Keep export and unsaved-edit recovery working. No backend, service worker,
account, runtime dependency or remote telemetry is introduced. Close #11 only after
all child tasks, deployed validation, manual device QA and rollback checks complete.
