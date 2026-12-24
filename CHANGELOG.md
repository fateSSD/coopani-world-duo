# Changelog

## 0.2.3 — 2026-12-24（真·合租小屋与房租平分、单 34 协商投影并入发布）

### 新增
- **真·合租小屋（本机 local Hub 模式）**：新增 `src/shared-lease.ts` 主控引擎（SQLite `shared_leases` / `shared_lease_debts` / `shared_lease_transfers` / `shared_lease_ops` 表）、`duo_lease` 工具（`status / propose / counter / accept / cancel / dissolve / repay_advance`）、`/v1/lease/*` 与 `/api/lease/sync` HTTP 路由、`lease_updated` SSE 广播与面板「🏠 合租小屋」只读状态卡（仅刷新与二次确认退租，无强签按钮）。
- **跨仓闭环**：同实例 `dataDir/duo-shared-lease.json`（duo 写 / life 只读）与 `dataDir/duo-shared-lease-receipts.json`（life 写 / duo 读并由 duo 上报 Hub）契约，双方 `DuoWorld.tick` 自动收票投本机、收本机回执上报 Hub。
- **安全与守恒**：禁止自审自签与还价 ≤3 轮；双 `lock_commit` 回执才转 `ACTIVE`，`lock_failed` 或 10m 超时回滚退实收押金；押金/垫付/还款仅扣 `ownCash`（金额与在线状态只信 Hub 投影与 life 本地钱包，拒绝工具参数伪造）；两阶段转账先扣后付保证 1:1 守恒；垫付单笔 ≤7 天半租、累计未还 ≤¥600、垫方扣后 `ownCash ≥ ¥80`；7 天失联自动解约；公共四区家具共享且卧室严格隔离。
- **乱序收敛与迟到回执兜底**：终态（`DISSOLVED` / `FAILED_ROLLBACK` / `SUPERSEDED`）之后若对方迟到的 `lock_commit` 才到达，仍如实记入实收押金并按「实收押金 − 已派发未失败退款总额」差额幂等补发 `deposit_refund` 指令（`ensureClosedLeaseRefunds`），保证「一方 lock_failed 在前、另一方扣款成功回执晚到」等乱序下资金 100% 退回不丢失；重复回执与重复票据由 `shared_lease_ops` 与 life 端 `appliedIds` 双重幂等去重。
- **包元数据补齐**：补齐 `repository` / `bugs` / `homepage` 三字段（指向公开仓库 `fateSSD/coopani-world-duo`），合租设计规格书归档于 `docs/coopani_duo_shared_lease_spec.md`（不随 npm 打包）。
- **实测验证**：Duo 主仓全量 **31 通过 / 0 失败 / 0 跳过**，`verify-world.mjs` **37/37 通过**；与 Life 3.10.0 跨仓真实双实例集成测试 `test/phase2-shared-lease-life.test.mjs` **5/5 全绿**（含迟到回执乱序退款、两阶段垫付/还款守恒、7 天失联端到端解约退押金）。
- **发布合并**：并入 `main` 上单 34（`d793307` 与 `03b1901`，双宠数据投影扩展与协商桥接状态机）未发版内容；面板升级至 `web/panel-0.2.3.js` / `web/panel-0.2.3.css`（保留 `panel-0.2.2.*` 与 `panel-0.2.1.*`）。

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
