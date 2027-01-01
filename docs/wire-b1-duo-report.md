# 「一起玩」真实扩展接线 B1 · Duo `12` 同屋小展览验收与交付报告

- **日期**：2027-01-02
- **分支**：`feat/play-wire-b1-duo`（基于 `2015546985fd38641ab98239128f2dfa5bee6a64` 新建）
- **保留不动引用**：`feat/play-b3-duo @ 15e655bddad1d638778fc425292374d7e3c7c2e1`、`feat/play-b4-duo @ 2015546985fd38641ab98239128f2dfa5bee6a64`、未跟踪 291B `package-lock.json`
- **实际对接 Hub SHA**：`llfe @ 4b38c83d411ed211eb88ebb92ea1c9fe100e1d94`（父提交 `fcf7c27c7288a646c289a745fc96d3557670c555`，因 `play-hub-b1` 工作树在联调期间推进至 B6；全程只读引用未修改 `llfe`）
- **原则**：`ponytail (full)`，最小完整接线，复用 `src/play-room-exhibit.ts`，`ENV_PROMPT.md` 零改动（0 字节增长）
- **临时目录**：`E:\OrcaTemp\xingyu\together-play-12\temp-wire-duo`（已清空，`TEMP_COUNT=0`）

---

## 一、改前只读核查与 `ui-sunlit-duo` / `feat/ui-airy-layout` 兼容点

| 核查对象 | 基线 | 改动热点 | 本次规避方案 |
|---|---|---|---|
| `ui-sunlit-duo` (`17eecf2`) | `42b8691` | `web/panel-0.5.2.js` 213–294、597、1031–1674、1980；`web/panel-0.5.2.css` 1126 行重写 | 不改 `renderInner()`、帮助抽屉、`digests` 与既有 CSS 选择器 |
| `feat/ui-airy-layout` (`dbbf607`) | `42b8691` | `web/panel-0.5.2.js` 213–294、313、597、905–1980；`web/panel-0.5.2.css` 1670 行重写 | 在 `panels.main.mount` 仅增 2 行挂载调用（紧随 `mountLounge`），独立兄弟容器 `mountExhibit(ctx, root)` 与 `.duo-exhibit*` 样式均追加在文件末尾 |
| `test/lounge-ui.test.mjs` | 当前分支 | 仅允许 `snapshot`/`lounge`/`humanFeed` RPC | `snapshot()` 返回纯本地只读字段 `playExhibitReady`，无 `coopanion-hub-auth.json` 时不自动发起 `playExhibit` RPC，现有 7 条浏览器客厅测试零破坏 |

---

## 二、本次改动清单与契约对齐

1. **新增薄 HTTP 适配层 [src/play-exhibit-hub-client.ts](file:///C:/Users/Administrator/orca/workspaces/coopani-world-duo/play-wire-duo/src/play-exhibit-hub-client.ts)**：
   - 复用 `ROOM_EXHIBIT_KIND`、`ROOM_EXHIBIT_PUBLIC_ROOMS`、`ROOM_EXHIBIT_VISIBILITY_DEFAULT`、`RoomExhibitError`、`RoomExhibitEffects` 与 `normCloudHubUrl`。
   - 对接 `/v1/play/activities`（`kind: 'room_exhibit'`, `visibility: 'private'`）、`/v1/play/activities/:id`、`/v1/play/activities/:id/action`、`/v1/play/activities/:id/withdraw`。
   - 强制使用 `consent_display`（必传整数 `expectedPreviewRev` 与布尔 `consent`），客户端显式拒绝旧别名 `approve_display`。
   - 严格区分三语义：`withdraw_item`（撤物，保留其余物品原 `slotIndex`）、`revoke_display`（撤展，保留本地记录并拉黑当前 `previewRev` 防重放）、`set_share`（开启/缩减/撤权，终态 `withdrawn` 后撤权仍生效）。
   - `assertValidPublicZone` 拒绝 `bedroom` / `bedroom_*` / `卧室`（`PRIVATE_ROOM_FORBIDDEN`）。
   - `assertNoExhibitSideEffects` 硬校验返回载荷与 `effects` 中的 `leaseChanged` / `ledgerChanged` / `ownershipTransferred` 严禁非 `false`。
   - 1MB 响应上限、`redirect: 'error'`、10 秒超时。
2. **并入 Duo B4 验收 4 项 P2 契约对齐**（依据 `E:\OrcaTemp\chloe\play368-duo-b4\report.md`）：
   - **P2-1 错误码统一映射**：在 `src/play-exhibit-hub-client.ts` 新增 `PLAY_EXHIBIT_ERROR_CODE_ALIASES` 与 `canonicalExhibitErrorCode`，将 `GUEST_READ_ONLY` → `EXHIBIT_READ_ONLY`、`CANNOT_CONSENT_FOR_OTHER` → `OWNER_CONSENT_REQUIRED`、`EXHIBIT_NOT_FOUND` → `ACTIVITY_NOT_FOUND`，并显式映射全量 Hub B5/B6 错误码为纯中文提示。
   - **P2-2 `approveShareGuests` 递增 `shareRev`**：在 `src/play-room-exhibit.ts` 的 `approveShareGuests` 内与 Hub 一致执行 `shareRev + 1` 并更新 `updatedAtMs`，旧 `expectedShareRev` 返回 `409 STALE_SHARE_REVISION`。
   - **P2-3 展签结构与 `stale` 时机**：明确 `labelContract: 'single_tag'`（Hub B5/B6 为单字段 `tag` + `labelId`，本地 `RoomExhibitStore` 为多作者 `labels[]`）；`src/play-room-exhibit.ts` 的 `writeLabel` 改为与 Hub 一致无条件对当前预览对应槽位标 `stale: true`，同时保持 `published` 旧快照不可变。
   - **P2-4 外客视图字段映射**：`normalizePublishedItem` 同时透出 Hub 字段（`label` / `tag` / `labelId`）与 Duo 对齐字段（`title` / `labels[]` / `ownershipNotice: '归原主所有'`）；新增 `toDuoGuestView(view)` 将 Hub `displayedItems/label/tag` 无损映射为 Duo `RoomExhibitGuestView`（`items/title/labels/ownershipNotice`）；`web/panel-0.5.2.js` 外客渲染兼容 `title || label || itemId` 与 `tag || labels[]`。
3. **最小后端接线 [src/world.ts](file:///C:/Users/Administrator/orca/workspaces/coopani-world-duo/play-wire-duo/src/world.ts) 与 [src/index.ts](file:///C:/Users/Administrator/orca/workspaces/coopani-world-duo/play-wire-duo/src/index.ts)**：
   - `snapshot()` 新增 3 个零网络开销只读字段：`playExhibitReady`、`playExhibitPetId`、`playExhibitHubUrl`。
   - 新增单入口 RPC `playExhibit`（支持 `list` / `get` / `create` / `propose_theme` / `select_theme` / `pick_item` / `write_tag` / `generate_preview` / `consent_display` / `withdraw_item` / `revoke_display` / `set_share` / `approve_share_guests` / `withdraw_exhibit`），结构化返回 `{ ok, myPetId, data, effects }` 或 `{ ok: false, error: { code, status, message, details } }`。
   - 注意：`consent_display` 校验 `typeof req.expectedPreviewRev === 'number'`，防止 `Number(null)` 被误转为 `0`。
4. **最小前端接线 [web/panel-0.5.2.js](file:///C:/Users/Administrator/orca/workspaces/coopani-world-duo/play-wire-duo/web/panel-0.5.2.js) 与 [web/panel-0.5.2.css](file:///C:/Users/Administrator/orca/workspaces/coopani-world-duo/play-wire-duo/web/panel-0.5.2.css)**：
   - 新增独立兄弟函数 `mountExhibit(ctx, root)`，纯中文、使用宿主 CSS 变量适配浅/深色、全字段 `esc()` 防 XSS 且不重复转义。
   - 同住视图覆盖提/切主题、摆本人展品、写展签、生成预览/紧凑预览、同意展示/撤展/撤物、分享/逐客放行/终态撤分享、二次确认结束展览；终态仅保留撤分享入口。
   - 外客视图仅渲染只读已发布快照，零表单、零写入按钮。
   - 无未接通活动假入口。
5. **端到端测试 [test/play-wire-b1-duo.test.mjs](file:///C:/Users/Administrator/orca/workspaces/coopani-world-duo/play-wire-duo/test/play-wire-b1-duo.test.mjs)**：
   - 覆盖 4 项 P2 单测、真实本地 Hono/PGlite Hub（`4b38c83d`）50 次 HTTP 全链路与非 `play_*` 全表零写入校验，以及真实无头 Chrome CDP 16 次点击 + 16 次 HTTP + XSS/双转义探针 + 外客零写控件 + 4 视口（1280/900/640/380）× 深浅色（同住 + 外客共 16 组）零横向溢出。
   - 同步验证了 Hub B6 新增约束：终态 `withdrawn` 下 `set_share` 扩容返 `409 ACTIVITY_CLOSED` 而缩减/关闭返 `200`；换题清空 `approvedGuestPetIds`/`retainedShareGuestPetIds`；`generate_preview({ compact: true })` 仅改 `preview.slots` 不改 `items[owner].slotIndex`。

---

## 三、验证结果与统计

完整原始输出见 [docs/wire-b1-duo-test.log](file:///C:/Users/Administrator/orca/workspaces/coopani-world-duo/play-wire-duo/docs/wire-b1-duo-test.log)。

| 检查项 | 结果 | 关键统计 |
|---|---|---|
| `node --check web/panel-0.5.2.js` | 通过 | `NODE_CHECK_EXIT=0` |
| `test/play-wire-b1-duo.test.mjs` | 通过 | 3/3 通过（7.4–7.7s）；E2E `50` 次真实 HTTP，CDP `16` 次真实点击 + `16` 次真实 HTTP；非 `play_*` 表行数前后全等 |
| `test/play-room-exhibit.test.mjs` | 通过 | 11/11 通过 |
| `test/panel-chat.test.mjs` | 通过 | 20/20 通过 |
| `test/panel-scroll-coop.test.mjs` | 通过 | 5/5 通过（含 4 项真实无头 Chrome 测试） |
| `test/lounge-ui.test.mjs` | 通过 | 7/7 通过（含 7 项真实无头 Chrome 客厅测试） |
| `test/duo.test.mjs` | 通过 | 9/9 通过 |
| `test/cloud-duo.test.mjs`（裸 `node`） | 环境加载器限制 | 导入 `D:\coopanion\llfe\src\app.ts` 缺 `.js` 扩展（既有问题，非本次引入） |
| `test/cloud-duo.test.mjs`（`tsx` loader） | 通过 | 4/4 通过（`CLOUD_DUO_TSX_EXIT=0`，3.3s） |
| `git diff --check` | 通过 | `DIFF_CHECK_EXIT=0` |

- **真实交互与 HTTP 计数**：E2E 直连 Hub `50` 次 HTTP；Chrome CDP 真实点击 `16` 次、引发 `16` 次 Hub HTTP（不含前置 3 位测试宠注册）。

---

## 四、未接项、限制与来源清单

- **未接项（超出 B1 范围）**：
  - 未接入 `ENV_PROMPT.md` 或模型工具（`tools.ts`）——本批仅完成后端 HTTP 适配、RPC 与真实面板接线。
  - 未接入真实 `life` 背包归属校验（`ownershipLookup` 仍仅存在于本地 `RoomExhibitStore` 内存中；Hub 侧按请求校验物主 `petId` 授权）。
  - 未接入 `02–11` 其他活动；面板未挂任何未接通假入口。
  - 未做 `tsc` 全仓类型检查（本工作树无 `node_modules`）。
  - `mode === 'lounge'` 仅客厅模式按边界隐藏「同屋小展览」区块，不跨界接入 Hub。
  - 本次对接期间 `llfe/play-hub-b1` 由 `fcf7c27` 推进至 `4b38c83d`（B6）；若需单独回验 `fcf7c27` 需另行 detach 临时工作树（本次未动 `llfe`）。
- **来源清单**：
  - `src/play-exhibit-hub-client.ts`、`src/play-room-exhibit.ts`、`src/world.ts`、`src/index.ts`、`web/panel-0.5.2.js`、`web/panel-0.5.2.css`、`test/play-wire-b1-duo.test.mjs`、`docs/wire-b1-duo-test.log`
  - `E:\OrcaTemp\chloe\play368-duo-b4\report.md`（P2-1～P2-4 对齐依据）
  - `C:\Users\Administrator\orca\workspaces\llfe\play-hub-b1`（只读检视 `fcf7c27` 与实测 `4b38c83d`）
