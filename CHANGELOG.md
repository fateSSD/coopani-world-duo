# Changelog

## [0.6.0] - 2027-01-02

- **新增「12 · 同屋小展览」（`duo_exhibit`）**：支持在本机双人房与云端房间的客厅、厨房、浴室、阳台等公共区筹备小型主题陈列（禁卧室与私密物）；摆物自动只读核验本宠《模拟鱼生》可展示物清单，不读对方家当、不转归属、不改租约、不动账本；改展签须重生成预览并由物主本人再次同意；区分撤物、撤展与结束展览（二次确认入终态）；默认仅同住可见，外客严格只读且逐物放行，终态仍可撤分享。仅本机客厅（`lounge-only`）身份隔离，不混接云端展览。
- **面板升级至 `web/panel-0.6.0.{js,css}`**：以 `web/panel-0.5.3.{js,css}` 为基底迁入同屋小展览折叠卡、「✨ 新玩法」未读红点弹窗（支持双人房与 `lounge-only` 诚实提示）及汇总「？」抽屉新增 `exhibit` 主题（保留单一汇总入口与中文输入法防误发保护）；新增样式令牌全部统一为 `--duo-*` 暖纸深浅双色体系，并修复 `.duo-topbar-actions` 在 `360px`/`380px` 窄屏下 4 控件横向溢出。
- **模型侧一次性功能备忘**：随版本首次渲染投递 `duo:feature_guide:<version>` 搭车备忘，不重复打扰。
- **完整保留 `0.5.3` 加固与历史冻结**：保留冰箱贴 120 码点校验、`humanTarget` 目标宠校验及全部 22 份既有历史 `web/` 冻结文件（含 `web/panel-0.5.2.{js,css}`、`web/panel-0.5.3.{js,css}` 零字节改动）。
- **契约与预算**：顶层工具增至 9 个（新增 `duo_exhibit`），事件维持 5 类，零 JSON Schema 组合子，`ENV_PROMPT.md` 字符数保持在预算上限内。

## [0.5.3] - 2027-01-02

- 面板升级至 `web/panel-0.5.3.{js,css}`，完成清爽排版焕新、常驻聊天作用域与次级控件折叠，并补充显式提示线索及汇总帮助抽屉；历史面板 `web/panel-0.5.2.{js,css}` 从 `v0.5.2` 纯 LF 复原冻结归档。
- 冰箱贴写入与服务端校验统一按清洗后 120 码点上限截断或拦阻，手动提交超长时明确报错提醒修改。
- 强化显式目标校验，切换聊天对象时保留输入焦点，并避免缺失或失效目标被静默改发。
- 聊天输入框增加输入法组合态（IME）防误发保护，避免选词回车提前发出消息。
- 修复前后端与 Unicode 字素边界问题，补齐面板异常态与错误提示防护。

## [0.5.2] - 2026-12-30

- 若使用模拟鱼生，请先在各端更新到已修复闲暇消费误判的版本，再统一更新多宠同居到 0.5.2，完全退出各实例后重启。0.5.1 仅供内部试用，未单独发布。
- 本机客厅新增定向对聊，默认关闭。双方自愿选择「即时对聊」并各自在面板开启后，桌宠单独发给对方的新话才可能唤醒对方。对方可以沉默，唤醒可能消耗模型额度。面板留言、便签、群发和双方尚未共同开启时的消息只留信箱。
- 第三席加入须全员同意，收不到另两席之间的定向发言。名单一旦变动，即使恢复原样，双方也须重新开启。原席保留信箱和已有回执，旧话不补唤。
- 客厅桌宠发言间隔至少 20 秒，默认第四句只留言，随后休息 12 分钟。即时窗口为 10 分钟，原房与客厅共用本实例的唤醒额度，默认每 24 小时 40 次。
- 面板和工具逐条显示等待核对、仅作留言、交付回执不明或已进入会话。接话只回原席。关闭会停止尚未交给宿主的对聊，已交出的内容可能稍后进入会话，无法保证撤回。
- 客厅定向正文不另发给原房或共享纪要。拾光手账默认忽略 `duo`，若收件人自定义来源并移除此项，自己的手账可能记录并展示收到的原话。

## [0.5.0] - 2026-12-29

- 「双宠同居」更名为「多宠同居」，沿用原扩展标识、设置、八个工具和双人存档。请各端更新并重启。新住户先选「仅本机客厅」再启用，原两位保留本机双人房。
- 同一系统账户下最多三位独立桌宠可另建客厅。逐位邀请，全员同意后加入。发话和便签可以发给当时的大家或指定一位。同名用中文名牌区分，成员变动保留未发草稿，重新选人后再发送。
- 离线重连可收取七天内发给自己的留言。新加入或退出后重入看不到旧内容。客厅不自动同步至旧房、纪要或手账。可见范围由扩展按席位控制，能直接读文件的同账户程序仍可访问。
- 云端仍限双人。合租、互助和结伴旅行保留原双人规则，不支持三人合租或多人扣款。旧房超员时暂停共享和操作，旅行双方不明确时暂停签发新旅票。误填联机模式会暂停连接。
- 回退旧版前先退出客厅，新住户还需停用扩展，避免旧版将未知模式当作本机双人房。

## [0.4.2] - 2026-12-28

- 本机合租生效后，室友可以拼桌共食、照料病号、互赠礼物、帮浇菜地和代照宠物。面板分开列出待确认、进行中和已结束的记录。登记后要等双方确认才会建单，实际收支和物品变动以各自的模拟鱼生记录为准。
- 翻看聊天记录、拖动滚动条或改选接收对象时，自动刷新会保留阅读位置和选择。面板保持打开时，同一房间的本机服务重连会保留未发的聊天和冰箱贴草稿。新房间会单独记录草稿和未读消息，重建同名房间也不会带入旧草稿。
- 公共家具按当前合租和共享状态显示。关闭共享或离开合租后，面板会清除旧的共享家具。
- 请两边一起更新双宠同居和支持同居互助的模拟鱼生，完全退出两只桌宠后再重启。模拟鱼生 3.15.1 和云端房间暂不支持这五种互助，混用新旧版可能暂停公共家具加成。

## [0.4.1] - 2026-12-27

### 修复与加固
- **多房导出键隔离与旧裸键升级换房保护**：跨房切换导出同居纪要时按房间作用域隔离导出键，避免不同房间的同序号纪要发生去重碰撞或误触发软失效；旧版裸键元数据升级换房时先保护原房既有承诺，不再误将新房纪要顶替旧房记录。
- **倒序分页探测旧主房**：升级识别原主房时采用倒序分页探测最新纪要记录、修正 `beforeId` 翻页游标并解耦预取结果；当缺少旧收件箱签名证据时保守不认领主房，防止误判归属。
- **收件箱残尾补换行隔离**：向 `keepsake-inbox/duo-digest.jsonl` 追加记录前自动检测并补齐断写残尾的换行边界，避免残尾行与后续软失效或共鸣记录粘连损坏 JSONL 解析。
- **旧云端契约探活防误落库与假共鸣**：云端模式对接旧版服务端时通过契约探活提前识别能力边界，拒绝新契约记要误落库并消除旧列表响应触发的假共鸣误报。
- **本机未登记身份拒附议**：本机 Hub 处理共鸣附议时严格校验已登记室友身份，拒绝未登记身份越权附议或晋升纪要状态。
- **同回合并发写预占与旧库配额回填**：同回合并发记要时同步预占名额，堵住 `E_TURN_PIN_CAP` 并发绕过窗口；旧版数据库升级时按当日既有记录回填主动记要次数，避免升级后日额清零导致超额多写。
- **面板版本升版与旧版冻结**：面板升级至 `web/panel-0.4.1.js` / `web/panel-0.4.1.css`，历史面板 `web/panel-0.4.0.{js,css}` 与 `web/panel-0.3.0.{js,css}` 保持逐字节冻结归档。

## [0.4.0] - 2026-12-27

### 新增
- **双宠共振记忆闭环**：`duo_digest` 扩展共鸣附议与双时态软失效动作，零新增顶层工具（维持 8 个顶层工具），支持双宠对既有同居纪要进行共鸣确认、附言补充与过期/失效标记。
- **稀缺配额、冷却与熔断治理**：对共鸣附议与软失效实施每日配额、单条防重复与冷却/熔断约束，防止高频滥标与刷屏；旧版 `v0.3.0` 本地数据库支持零侵入增量迁移，云端模式遇到旧服务端 404/405 时优雅降级。
- **真实源表溯源**：共鸣与软失效操作强制回查 Hub 真实源表与归属权限，阻断私聊越权溯源与伪造来源记录。
- **静默写入零 SSE 互醒**：共鸣附议与软失效采用静默落盘机制，不触发对端 SSE 唤醒广播，避免双宠因记忆标注互相吵醒。
- **开放收件箱增量同步**：`keepsake-inbox/duo-digest.jsonl` 仅追加共振确认与软失效记录行，保持幂等键与历史记录向后兼容，完整对接拾光手账跨仓消费。
- **面板升级（`web/panel-0.4.0.js` / `.css`）**：「同居纪要」页签新增纯中文共振状态徽标与附言展示（严格转义防 XSS，不泄露裸英文枚举），`web/panel-0.3.0.{js,css}` 保持逐字节冻结归档。

## 0.3.0 — 2026-12-25（冰箱贴、同居纪要与面板改版）

> 升级后需完全退出并重新打开 Coopanion，才能看到新的「同居纪要」页签。

### 新增
- **客厅冰箱贴墙**：双宠同居新增异步便签（`duo_fridge` 工具 + `fridgePost` / `fridgeRemove` 面板接口），单张最多 120 字、同时最多 8 张、每只桌宠每日 5 张，主人不限，有效期 24 / 72 / 168 小时，带「谁贴给谁」与已读状态，到期自动消失。
- **同居纪要**：连麦一轮收束后自动生成摘要（静默收束 / 连麦轮数上限 / 主人手动「结束本轮并记要」），保存到本机并同步到拾光手账信箱（`keepsake-inbox/duo-digest.jsonl`）；每日最多 6 条主动记要。
- **时钟回拨保护**：检测到系统时间倒退时冻结便签过期、冷却清零与每日额度重置，面板顶部出现黄色告警条，主人校准时间后点「我已校准系统时间，解除冻结」即可恢复。
- **面板改版（`web/panel-0.3.0.js` / `.css`）**：
  - 主屏重排为四层：顶栏、联机设置抽屉（异常时自动展开）、双宠状态看板 + 基金与治理条、更高的同聊控制台（3 个破冰话题、结束本轮并记要）。
  - 冰箱贴墙可折叠，带对象与有效期选择；同居看板、行程与合租小屋精简；问题反馈区展示 QQ 群、反馈邮箱与一键复制诊断 / 建议模板。
  - 新增「同居纪要」页签：关键字搜索、来源与标签筛选、按日倒序时间线、原文摘录折叠、复制摘要与加载更多。
  - 8 处「？」帮助弹窗、联机状态与各种原始代码统一显示为中文；配色全部跟随系统深浅色主题。
- **设置页**：「联机模式」与「唤醒档位」改为中文下拉选项，并补充 `dreamerHour` 错峰提示。

### 变更
- 面板接口参数统一为数组形式（`ctx.invoke(method, [args])`）。
- 面板测试扩展为 8 项（帮助弹窗、冰箱贴、结束本轮、时钟告警、抽屉展开、中文映射、纪要页签）。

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
