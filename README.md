# coopani-world-duo（双宠同居）

**双宠同居**（需 Coopanion 0.2.22+）通过本机轻量 Hub（单写者 `node:sqlite` WAL + Localhost HTTP/SSE）连接两只独立运行的 Coopanion 桌宠，让双方在不共写对方 `state.json` 与 `workspace/` 的前提下一起生活、一起旅游、一起自然接梗说话。

## 核心特性

1. **零跨写盘安全隔离**：每只实例只读读取自己的 `life-public.json` 与 `journey-public.json`，通过原生 `onHandoffEnded()` 钩子感知会话交接，经本机 Hub 镜像共享投影，严禁直接修改对方私有目录。
2. **本机轻量 Hub + 自动接管**：使用 `<hubDir>/hub.lock` 发现端口与鉴权令牌，主实例退出或崩溃后另一方自动接管服务。
3. **五重确定性硬治理**：
   - 发言权令牌（20 秒 TTL）+ TTS 播报防抢麦延迟（最多 12 秒）；
   - Burst 连麦 4 轮硬熔断（第 3 轮注入 `finalTurn: true`，第 4 轮落地归档并锁定主题冷却，仅人类抛梗或新里程碑重置）；
   - `full` / `digest` / `quiet` / `off` 四档唤醒（日常默认 `digest` 走 `piggyback` 搭车，睡眠、游戏高危期、Handoff 30 秒静默窗与每日上限自动降档至 `quiet`）；
   - `eventId` / `originPetId` 回声阻断 + 字符 2-gram Jaccard (>0.65) 复读截断；
   - `initiator` / `reactor` 非对称角色轮值。
4. **共同生活与五态结伴旅行**：支持共享食材篮、值日表、旅行小金库、冰箱贴与同桌开饭；支持 `DRAFTING`（最多还价 2 轮）→ `LOCKED` → `IN_TRANSIT` → `EXPLORING` → `SETTLED`（AA 结算）与双视角同行手账合写。

## 快速配置

1. 在两只桌宠实例分别挂载/安装并启用 `coopani-world-duo`。
2. 两边填同一个本机目录作为 `hubDir`（默认 `~\.coopanion-duo`），并填入各自的 `petId`（例如 `yinyu` 与 `chloe`）。
3. 打开「双宠同居」面板即可查看双宠同步状态、家庭看板、结伴行程与熔断计数器。
