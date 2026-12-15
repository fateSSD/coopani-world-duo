# Changelog

## 0.2.2 - 2026-12-15

- Added human cohabitation group chat / broadcast via `human-say` with `@全员`/`@A`/`@B` targeting, voice-call circuit-breaker reset, and 180ms SSE stagger.
- Added `human-feed` conversation stream and pet-side human event projection.
- Upgraded WebUI console to `web/panel-0.2.2.js` for a dual-pet same-chat control panel.

## 0.2.1 - 2026-12-13

- Fixed roommate activity/work status projection and `atHome` expiration fallback so returning roommates can see what each other is currently doing instead of staying stuck on "not home".
- Added `duo_household(action="join_work")` with a 60-minute cooldown so the other fish can chime in and help with an active roommate job/activity.
- Upgraded WebUI panel assets to `web/panel-0.2.1.{js,css}`.

## 0.2.0 - 2026-12-07

- Added Cloud Mode (`mode: 'cloud'`, `cloudHubUrl`, `cloudRoomCode`, `DEFAULT_CLOUD_HUB_URL = https://hub.cooppetsjourney.top`) with cross-PC room creation, 8-character invite code joining, owner invite code rotation, room leaving, idempotent device identity claiming (`coopanion-hub-auth.json`), and dual-perspective cloud diary sync.
- Enforced SSRF / protocol / HTTP size guards (`normCloudHubUrl` rejecting private/metadata/non-HTTPS hosts except `localhost`/`127.0.0.1`; streaming 1MB response cap; 404/403 dissolved-room auto-recovery and `runExclusive` room-switch serialization).
- Added WebUI `web/panel-0.2.0.{js,css}` supporting local/cloud mode toggle, Hub URL/code management, dark-mode WCAG AA semantic badge/button contrast, focus-visible rings, and responsive narrow-viewport forms.

## 0.1.1 - 2026-12-06

- Added per-instance `instanceId` event isolation in `onEventsSettled` and pre-registered `full`-mode `deliveredIds` & `inFlightMessageIds` (by `eventId`) before `await host.pushEvent` to eliminate concurrent SSE/tick duplicate deliveries and synchronous-settle races.
- Fixed hidden World (`archive-only`) digest deadlock by dropping `lastDigestQueuedSize`, enabling reschedule after 60s even when no new message arrives.
- Fixed Hub server/WAL leak in `disconnectHub`, `ensureHub`, and `runTick` error paths even when `this.client === null`; removed 8s truncation on `onRunPhase` `ttsMutexMaxSec` (`3..25s`); added Hub snapshot failover retry.
- Removed private `pz-judge.json` read; changed `journey-public.json` staleness check from virtual world clock (`updatedAt`) to wall-clock file `mtimeMs`.
- Added SQLite transaction wrappers (`withImmediateTx`) on `submitMessage` and `markReadByIds`, constructor cleanup on init errors, `Math.max` for `ttsSpeakingUntilMs`, and positive-amount guards against tiny float truncation (`add_pantry < 1`, `deposit_savings`/`add_expense < 0.01`).
- Fixed HTTP `413 PayloadTooLargeError` handling in `hub-server.ts` so the `413` JSON response flushes before destroying the request stream; patched `DescribeSpec['events'].tags`.
- Upgraded WebUI panel assets to `web/panel-0.1.1.{js,css}` (`immutable` cache bust, stable render key stopping 4s DOM rebuilds, dark-mode `.duo-btn-warm` contrast, English copy cleanup, auto-clearing feedback).

## 0.1.0 - 2026-12-06

- Initial implementation of `coopani-world-duo` (双宠同居, `kind: "world"`, `api: 6`), covering Phase 0 (read-only projection mirror), Phase 1 (localhost single-writer SQLite WAL + HTTP/SSE Hub with five-layer loop/token/TTS governance), and Phase 2 (shared household pantry/chores/savings/fridge notes + five-phase joint trip state machine + dual-perspective diary merger).
- Added five tools (`duo_status`, `duo_say`, `duo_inbox`, `duo_household`, `duo_trip`) synced with `describe.json` and read-only WebUI panel (`web/panel-0.1.0.js` + `web/panel-0.1.0.css`).
