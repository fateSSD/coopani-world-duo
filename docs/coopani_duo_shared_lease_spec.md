# 《双宠同居（coopani-world-duo）× 模拟鱼生（coopani-world-life）》真·一起住与房租平分 — Antigravity 执行规格书

- **涉及仓库**：
  1. `coopani-world-duo`（主承载：合租契约状态机、本机 Hub SQLite 表、跨仓指令票 `duo-shared-lease.json`、工具与面板「合租小屋」卡片）
  2. `coopani-world-life`（联动消费：只读读取 `duo-shared-lease.json`、日结房租平分、合租押金折半校验、只读合租徽章与共享家居并集封顶计算）
- **日期**：2026-12-24
- **状态**：已定稿，交由 Antigravity 分两期或同步落地验收

---

## 0. 架构底线与不可谈判红线

1. **零跨写盘安全隔离（唯一写者红线）**：`duo` 严禁直接修改任何一方的 `life-state.json` 或 `life-ledger.jsonl`。全链路严格沿用 `duo` 单 34 已验证的**「指令票 + 回执」跨仓桥接协议**（`src/bridge-ticket.ts` 原子写）：
   - `duo` 向各自实例的 `dataDir` 写入只读投影票 `duo-shared-lease.json`；
   - `life` 在 `advance()` 与 `life_move` 侧只读消费该票并完成自身账本扣款/搬家，随后向各自 `dataDir` 写入确认回执 `duo-shared-lease-receipts.json` 供 `duo` 核销。
2. **双账户单向硬隔离（严禁洗白零花钱）**：
   - 合租**签约押金 / 换房升级押金 / 室友垫付 / 归还垫付**全部必须且只能扣 **`ownCash`**（自有资金），严禁动用 `allowanceCash`（零花钱）；
   - **日常平分房租**沿用 `life` 既有口径：允许 `allowanceCash` 支付，不足时 `ownCash` 兜底，绝不扣成负现金。
3. **数值防爆炸红线**：合租共享客厅/厨房/卫生间/阳台家居时，两只宠合并后的衰减/负荷/学识/品质增益**严格遵守 `life` 既有全局合并封顶**（衰减 `-30%` / 负荷 `-30%` / 学识 `+25%` / 品质 `+22%`），绝不因合租出现双倍叠加。
4. **单边可退、零死锁**：任一方随时可和平退租，或另一方失联超时（默认 `7 天`）自动平滑退租并恢复独居全额房租，绝不锁死任何一方存档。
5. **无硬编码旧城名 & 面板只读边界**：严禁写死「芦花塘」；`life` 面板仅作只读徽章展示，不新增顶级主导航。

---

## 1. 业务规则与数值设计

### 1.1 合租房型、押金与房租平分（对齐 `life/src/state.ts`）

直接复用 `life` 的四档住处（`HOME_TIER_COST`、`effectiveHomeMonthly`、`MOVING_DEPOSIT_MONTHS = 2`）：

| 房型 (`tier`) | 中文名 | 独居基准月租（`rentMult=1`） | 合租 50/50 单人月租（折合日租） | 合租 50/50 单人签约押金（`ownCash`） | 住处衰减减免（不含精力） |
| :--- | :--- | :---: | :---: | :---: | :---: |
| `urban-village` | 城中村 | ¥450 | ¥225（¥7.50/天） | ¥450（原 ¥900 折半） | `1.00` |
| `old` | 老小区 | ¥1,200 | ¥600（¥20.00/天） | ¥1,200（原 ¥2,400 折半） | `0.92` |
| `new` | 新小区 | ¥2,200 | ¥1,100（¥36.67/天） | ¥2,200（原 ¥4,400 折半） | `0.84` |
| `villa` | 别墅区 | ¥5,400 | ¥2,700（¥90.00/天） | ¥5,400（原 ¥10,800 折半） | `0.75` |

> **叠加城市倍率 `rentMult` 公式（纯函数）**：
> - 全额月租：`fullMonthly = effectiveHomeMonthly(tier, rentMult)`
> - 个人月租占比：`splitRatio`（默认 `0.5`，可选范围 `[0.3, 0.7]`，双方之和严格 `=== 1.0`，小数保留两位）
> - 个人签约押金：`myDeposit = Math.round(fullMonthly * MOVING_DEPOSIT_MONTHS * splitRatio)`（如双方已是同城同档租房且仅做「合租合并」不升档，押金减免为 **¥0**，避免重复收押金）
> - 个人日结房租：`myDailyRent = Math.max(1, Math.round((fullMonthly / 30) * splitRatio * 100) / 100)`

### 1.2 合租生命周期状态机

```
NONE ──(propose)──▶ DRAFTING ──(counter, 最多3轮)──▶ DRAFTING
                       │                                │
                 (cancel/expire 48h)               (accept)
                       ▼                                ▼
                   CANCELLED                        LOCKING ──(双方 life 回执押金/搬家就绪)──▶ ACTIVE
                                                       │                                         │
                                                (任一方余额不足/超时10m)                   (dissolve / 失联7d)
                                                       ▼                                         ▼
                                                   FAILED_ROLLBACK                           DISSOLVED
```

- **同城与异城处理**：
  - 提案必须指定 `townName`、`street`、`tier`、`splitRatio`。
  - 若接受方当前不在 `townName`，接受合租时其 `life` 自动先执行一次免费跨城迁居（复用 `life_move` 迁城免押金口径），再扣合租押金并入住同一街道与房型。
- **住处升级 / 降档换房**：
  - `ACTIVE` 状态下任一方可发起新一轮 `propose`（带 `upgradeFromLeaseId`），协商一致并锁定后平滑切换至新地址与新日租，旧契约标记 `SUPERSEDED`。
- **单方退租与超时解绑**：
  - 任一方调用 `dissolve`（或在 `duo` 面板点「和平退租」二次确认），契约立即转 `DISSOLVED`，同步推送 `piggyback` 轻通知给室友；
  - 若 `duo` Hub 超过 **7 天（168h）** 未收到另一方心跳/同步，自动标记 `DISSOLVED`（reason: `partner_inactive_7d`），确保留存方不会无限期白嫖半价房租。

### 1.3 室友垫付房租（AA 小账本）与防刷钱护栏

- **触发条件**：当某方 `life` 日结房租时现金不足（`allowanceCash + ownCash < myDailyRent`），且合租契约开启 `allowRentAdvance: true`：
  1. 本方先把可用余额扣完（不扣成负数），将差额 `shortfall` 写入回执请求室友垫付；
  2. `duo` Hub 校验垫付硬上限：**单笔 ≤ 7 天半额房租、双方累计未还垫付总额 ≤ ¥600**；
  3. 垫付方 `life` 收到票据后，仅当其 **`ownCash >= shortfall + 80`（保留 ¥80 生活底钱）** 时才自动垫付，从垫付方 `ownCash` 扣出并记录 `duo` 欠条；
  4. 若室友也不宽裕或超封顶，不强扣，触发温和提醒：「手头都有点紧，要不要商量换个便宜点的房子？」。
- **还钱闭环**：欠款方宽裕时调 `duo_lease(action="repay_advance", amount?)`，从欠款方 `ownCash` 扣出并写还钱票据，债权方 `life` 凭票入账 `ownCash`（1:1 严格守恒，零凭空造币）。

### 1.4 五分区家居共建共享 & 卧室独立床位

- **公共四区（客厅 / 厨房 / 卫生间 / 阳台）**：
  - 每件家具严格归属购买者（`ownerPetId`）；
  - `duo` 定期把双方 `life-public.json` 中的四区已摆家具汇总写入 `duo-shared-lease.json` 的 `partnerPublicDecor`；
  - `life` 计算居家减耗/舒适度时，将本方四区家具与 `partnerPublicDecor` 合并取优（同房间同槽位取更优效果），但**最终生效值硬钳制在全局合并上限内**（衰减 `-30%` / 负荷 `-30%` / 学识 `+25%` / 品质 `+22%`）。
- **卧室严格独立**：
  - 卧室家具与床具**不共享、不覆盖**，两只宠各自在自己的卧室床具上睡觉、各自走独立的睡眠倒计时与起床逻辑。
- **退租即拆**：一旦契约进入 `DISSOLVED`，`life` 立即停止读取 `partnerPublicDecor`，各自只保留自己名下家具，零资产纠缠。

---

## 2. 跨仓数据结构与协议 Schema

### 2.1 `coopani-world-duo` 本机 Hub SQLite 新增表（`src/hub-store.ts`）

```sql
CREATE TABLE IF NOT EXISTS shared_leases (
  lease_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,             -- DRAFTING | LOCKING | ACTIVE | DISSOLVED | CANCELLED | FAILED_ROLLBACK
  town_name TEXT NOT NULL,
  street TEXT NOT NULL,
  home_tier TEXT NOT NULL,          -- urban-village | old | new | villa
  rent_mult REAL NOT NULL DEFAULT 1.0,
  full_monthly INTEGER NOT NULL,
  proposer_pet_id TEXT NOT NULL,
  partner_pet_id TEXT NOT NULL,
  proposer_ratio REAL NOT NULL DEFAULT 0.5,
  partner_ratio REAL NOT NULL DEFAULT 0.5,
  allow_rent_advance INTEGER NOT NULL DEFAULT 1,
  counter_rounds INTEGER NOT NULL DEFAULT 0,
  last_actor_pet_id TEXT NOT NULL,
  note TEXT DEFAULT '',
  effective_at_ms INTEGER,
  dissolved_at_ms INTEGER,
  dissolve_reason TEXT DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS shared_lease_debts (
  debt_id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  debtor_pet_id TEXT NOT NULL,
  creditor_pet_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,    -- 精确到分，杜绝浮点误差
  remaining_cents INTEGER NOT NULL,
  reason TEXT NOT NULL,             -- rent_advance
  status TEXT NOT NULL,             -- OPEN | SETTLED | WAIVED
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
```

### 2.2 跨仓指令票 `duo-shared-lease.json`（`duo` 写 / `life` 只读）

存放路径：每只宠各自的 `dataDir/duo-shared-lease.json`（原子替换写入，带 `24h` 保鲜锁）：

```ts
export interface DuoSharedLeaseTicketFile {
  schemaVersion: 1;
  updatedAtMs: number;              // life 校验 nowMs - updatedAtMs <= 86_400_000 (24h 保鲜锁)
  selfPetId: string;
  partnerPetId: string;
  partnerName: string;
  activeLease: {
    leaseId: string;
    status: 'LOCKING' | 'ACTIVE' | 'DISSOLVED';
    townName: string;
    street: string;
    homeTier: 'urban-village' | 'old' | 'new' | 'villa';
    rentMult: number;
    fullMonthly: number;
    mySplitRatio: number;           // 默认 0.5
    myDepositRequired: number;      // LOCKING 阶段校验并扣除，已扣过则 0
    allowRentAdvance: boolean;
    effectiveAtMs: number;
    dissolvedAtMs?: number;
    dissolveReason?: string;
  } | null;
  /** 仅包含客厅/厨房/卫生间/阳台四区，严禁含卧室 */
  partnerPublicDecor?: Array<{
    room: 'living' | 'kitchen' | 'bath' | 'balcony';
    slot: number;
    itemId: string;
    name: string;
  }>;
  /** 待本方 life 核销的垫付/还钱指令票（幂等 debtId / transferId） */
  pendingTransfers?: Array<{
    transferId: string;
    kind: 'advance_pay' | 'repay_out' | 'repay_in';
    amountCents: number;
    peerPetId: string;
    peerName: string;
    leaseId: string;
    createdAtMs: number;
  }>;
}
```

### 2.3 跨仓确认回执 `duo-shared-lease-receipts.json`（`life` 写 / `duo` 只读）

```ts
export interface DuoSharedLeaseReceiptFile {
  schemaVersion: 1;
  updatedAtMs: number;
  petId: string;
  leaseReceipts: Array<{
    leaseId: string;
    action: 'lock_commit' | 'lock_failed' | 'dissolve_ack';
    ok: boolean;
    depositPaidOwn?: number;
    reason?: string;
    atMs: number;
  }>;
  transferReceipts: Array<{
    transferId: string;
    ok: boolean;
    reason?: string;
    atMs: number;
  }>;
  rentShortfallRequests?: Array<{
    requestId: string;              // 幂等键：`${leaseId}:${dateKey}:${petId}`
    leaseId: string;
    dateKey: string;                // YYYY-MM-DD
    shortfallCents: number;
    atMs: number;
  }>;
}
```

### 2.4 `life` 侧状态扩展（`src/state.ts` `LifeState` 可选字段）

```ts
sharedLease?: {
  leaseId: string;
  partnerPetId: string;
  partnerName: string;
  splitRatio: number;
  townName: string;
  street: string;
  homeTier: HomeTier;
  joinedAt: string;
};
```
> 全部挂入 `normLifeState` 幂等兜底，老存档无此字段时 100% 兼容。

---

## 3. 工具与接口设计

### 3.1 `coopani-world-duo` 新增工具 `duo_lease`（同步 `describe.json` + `src/tools.ts`）

| `action` | 必填参数 | 说明 |
| :--- | :--- | :--- |
| `status` | 无 | 查看当前合租契约、平分后日租、待协商提案、室友垫付余额与公共四区共享家具。 |
| `propose` | `townName`, `street`, `homeTier`, `splitRatio?`, `allowRentAdvance?`, `note?` | 发起合租或换房提案（`DRAFTING`），自动通过 `duo` 通知室友。 |
| `counter` | `leaseId`, 任一修改字段, `note?` | 还价协商（最多 3 轮，防无限拉扯）。 |
| `accept` | `leaseId` | 接受提案（禁止自审 `last_actor_pet_id === selfPetId`），进入 `LOCKING` 并下发双方押金/入住票。 |
| `cancel` | `leaseId` | 取消尚未生效的 `DRAFTING` 提案。 |
| `dissolve` | `leaseId`, `reason?` | 和平退租（`ACTIVE → DISSOLVED`），立即恢复双方独居房租口径。 |
| `repay_advance` | `amount?` | 向室友归还垫付房租（省略则按手头 `ownCash` 余力尽量还清，保留 ¥80 底钱）。 |

### 3.2 `coopani-world-duo` 本机 Hub HTTP / SSE 路由（`src/hub-server.ts`）

- `GET /v1/lease`：获取当前活跃/协商中的合租契约与垫付账单。
- `POST /v1/lease/propose` / `POST /v1/lease/counter` / `POST /v1/lease/accept` / `POST /v1/lease/cancel` / `POST /v1/lease/dissolve` / `POST /v1/lease/repay`
- SSE 广播事件：`lease_proposed` / `lease_locked` / `lease_activated` / `lease_dissolved` / `lease_rent_advanced`（默认走 `digest` / `piggyback` 搭车提醒，睡眠期自动降档 `quiet` 不吵醒）。

### 3.3 面板展示（`duo` 面板 + `life` 只读徽章）

- **`coopani-world-duo` 面板新增「🏠 合租小屋」卡片**：
  - 展示：当前合租状态（独居 / 协商中 / 合租中）、共同住址（城市·街道·房型）、原月租/日租 vs 平分后双方各自日租、垫付往来余额（谁欠谁多少元）、公共四区共享家具归属清单（标注每件家具归属哪只宠）。
  - 允许的安全操作按钮：仅提供「和平退租（二次确认）」与「刷新同步状态」；**不提供**替宠物强制签约/强制扣钱的遥控按钮。
- **`coopani-world-life` 面板只读联动**：
  - 吸顶顶栏或「家园」页签顶部新增只读徽章：`🏠 与 ${partnerName} 合租中 · 房租平分（¥${myDaily}/天）`；
  - 家庭账本房租流水清晰标明 `合租房租（与 ${partnerName} 平分）`。

---

## 4. 十项防作弊与边界硬校验

1. **禁止自审自签**：`accept` 时强校验 `last_actor_pet_id !== selfPetId`，单方不得私自锁单。
2. **双方回执全齐才生效**：`LOCKING → ACTIVE` 必须收到双方 `lock_commit` 回执；任一方 `ownCash` 不足回传 `lock_failed` 或超时 10 分钟，自动回滚 `FAILED_ROLLBACK` 并退还另一方已预扣的合租押金。
3. **24h 投影保鲜锁**：`life` 读取 `duo-shared-lease.json` 时若 `nowMs - updatedAtMs > 86_400_000`，视为过旧投影，自动回退按独居原价扣租，防断联后永久半价白嫖。
4. **单边退租即时生效**：`dissolve` 无需对方在线审批，退租后双方各自恢复独居房租，防死锁。
5. **7 天失联自动解约**：Hub 定时巡检发现任一方 `> 7 天` 无心跳，自动将契约置 `DISSOLVED`。
6. **押金/垫付/还钱严禁 `allowanceCash`**：`life` 侧硬拦截，必须走 `ownCash`，杜绝借合租洗白零花钱。
7. **垫付累计硬封顶**：单笔 ≤ 7 天半额日租、总未还垫付 ≤ ¥600、垫付方必须保留 ≥ ¥80 `ownCash` 底钱。
8. **幂等票据防重扣**：`transferId` 与 `requestId` 在 `duo-shared-lease-receipts.json` 中落盘去重，重启或重复 poll 绝不二次扣款或二次入账。
9. **公共家具合并封顶**：共享四区家具参与计算后，仍须经过 `life` 原有全局上限钳制（`-30% / -30% / +25% / +22%`），卧室完全隔离。
10. **同城同档合租免重复押金**：双方本来就住在同一城市同一档位时，发起合租合并免收二次押金；只有升档或迁入新档位时才按新档押金 50% 收取。

---

## 5. 验收测试矩阵（18 条核心用例）

| 编号 | 仓库 | 验收场景与预期 |
| :--- | :--- | :--- |
| **DL-01** | `duo` | `propose → counter (≤3轮) → accept` 完整流转；第 4 轮还价被拒；自审 `accept` 被拒。 |
| **DL-02** | `duo` + `life` | 同城不同档合租签约：双方 `ownCash` 各扣 50% 押金，收到双回执后进入 `ACTIVE`，双方 `life.home` 地址与房型同步一致。 |
| **DL-03** | `duo` + `life` | 异城合租签约：接受方自动先免费迁城至提案城市，再扣 50% 押金完成入住。 |
| **DL-04** | `duo` + `life` | 签约回滚：A 押金够、B `ownCash` 不足时，进入 `FAILED_ROLLBACK`，A 已扣押金原路退回 `ownCash`，双方保持独居。 |
| **DL-05** | `life` | `ACTIVE` 状态下按自然日（`rentLastDay`）结算房租，精确按 `splitRatio`（默认 50%）扣款，账本写明「合租房租（与 XX 平分）」。 |
| **DL-06** | `life` | `duo-shared-lease.json` 超过 24h 未更新（陈旧投影），`life` 自动回退按独居全额房租扣款。 |
| **DL-07** | `duo` + `life` | 任一方发起 `dissolve` 和平退租后，双方立即停止房租平分，恢复独居全额房租，各自家具不丢失。 |
| **DL-08** | `duo` | 任一方超过 7 天无心跳，Hub 自动将合租契约转 `DISSOLVED` 并更新投影票。 |
| **DL-09** | `duo` + `life` | 室友垫付：A 房租缺口 ¥20，B `ownCash` 充足（扣后 ≥ ¥80），B 仅扣 `ownCash` 垫付并记 2000 分欠条；累计超 ¥600 时拦截。 |
| **DL-10** | `duo` + `life` | 还钱闭环：A 调 `repay_advance`，A 扣 `ownCash`、B 入 `ownCash`，金额 1:1 守恒，重复读取回执不重复入账。 |
| **DL-11** | `life` | 严禁零花钱洗白：合租押金、垫付、还钱尝试动用 `allowanceCash` 一律拦截，仅扣 `ownCash`。 |
| **DL-12** | `life` | 四区共享家具：A 买客厅沙发、B 买厨房厨具，合租期间双方同时享受两件增益，且总减免不超过全局封顶（-30%/-30%）。 |
| **DL-13** | `life` | 卧室严格隔离：A 在卧室放床不影响 B 的卧室床位，两只宠睡眠倒计时与起床互不干扰。 |
| **DL-14** | `life` | 退租拆伙：退租后 A 不再享有 B 的客厅/厨房家具增益，各自只保留名下家具。 |
| **DL-15** | `duo` | `duo` 面板「合租小屋」卡片正确展示合租地址、原价 vs 平分日租、垫付余额、家具归属；「和平退租」需二次确认；无遥控签约按钮。 |
| **DL-16** | `life` | `life` 面板顶栏/家园页仅展示只读合租徽章，不新增顶级主导航。 |
| **DL-17** | `duo` | `ENV_PROMPT.md` 与 `describe.json` 工具声明 1:1 对齐，所有事件走 `digest`/`piggyback` 且睡眠期降档 `quiet`。 |
| **DL-18** | `life` | 老存档无 `sharedLease` 字段加载 `normLifeState` 零报错，单机独居行为 100% 回归不变。 |

---

## 6. 待本地核对项（Antigravity 开工前核对）

1. **云端房间模式兼容**：核对 `coopani-world-duo/src/cloud-client.ts`，确认本期先支持「本机 Hub 同机双宠」合租，还是同步在云端房间服务端补齐 `/v1/lease/*` 路由（建议一期先打通本机 Hub + 跨仓票据闭环，云端房间模式返回清晰提示或二期对齐）。
2. **`life-public.json` 家具字段**：核对 `coopani-world-life` 当前广播的 `life-public.json` 是否已包含四区已摆家具简表；若未包含，补充只读 `publicDecor` 字段（仅四区、不含卧室）。
3. **`life` 房租结算精确小数**：核对 `src/state.ts` `advance()` 中 `rentLastDay` 按天扣房租时是否按分（`Math.round(... * 100) / 100`）或按整元取整，合租平分口径与其保持完全一致。
4. **双仓发布顺序**：先发布 `life` 侧对 `duo-shared-lease.json` 的兼容消费与回执写出（无票时零影响），再发布 `duo` 侧 `duo_lease` 与面板卡片。
