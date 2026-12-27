/**
 * Duo ↔ Life v2.4 两阶段守恒协作状态机、双端预占释放与跨库动态高水位引擎
 *
 * 严格遵循跨仓契约 v2.4：
 * - 单写者边界：本机 Hub SQLite 仅由本模块/Hub 写入；`duo-coop-actions.json`、`duo-coop-save-floors.json`、
 *   `duo-coop-pending-intents.json`、`duo-public.json` 仅由 Duo 写入。
 * - 零 SSE / 零间接互醒：所有状态推进与票据下发静默完成，绝不触发 message SSE 或任何唤醒。
 * - 双端预占唯一映射：`UNIQUE(preauth_key)` + `UNIQUE(op_id, role)`，建单与封键同事务互斥。
 * - 全量释额白名单：`CREATE_SEALED` / `VOIDED` / 零工 / `REFUNDED` 按角色持续补投 `preauth_release` 直至各自 ACK；
 *   释放票绝不再退钱物（`noRefundAssets: true`）。
 * - 互助直发 `in` 同事务原子置 `in_published_at_ms`；进 `OUT_CANCEL_PENDING` 同事务核实 `in_published_at_ms IS NULL`
 *   并置 `in_never_published = 1`；仅转移类 `APPLIED` 发 `escrow_release`。
 * - 正向 / 迟到 / 核对 / `FROZEN_RECONCILE` 恢复全部统一复用 `settleTargetWorkReceipt`。
 * - 切库迟结先落 `duo-coop-save-floors.json` + 历史库 `duo_coop_save_floors` 再发 ACK；
 *   每次同步实时动态合并所有已知历史库下界，缺证或 `reportedStateSeq < effectiveFloor` 仅报 `reconcile_hold`。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { writeFileAtomic } from './protocol.ts';

export const COOP_PROTOCOL_VERSION = 2 as const;
export const COOP_SCHEMA_VERSION = 1 as const;

export const COOP_ACTIONS_FILE = 'duo-coop-actions.json';
export const COOP_RECEIPTS_FILE = 'duo-coop-receipts.json';
export const COOP_GUARD_FILE = 'duo-coop-guard.json';
export const COOP_SAVE_FLOORS_FILE = 'duo-coop-save-floors.json';
export const COOP_PENDING_INTENTS_FILE = 'duo-coop-pending-intents.json';
export const COOP_DAILY_USAGE_FILE = 'duo-coop-daily-usage.json';
export const DUO_PUBLIC_FILE = 'duo-public.json';

export const COOP_UPLOAD_MAX_BYTES = 180 * 1024;
export const COOP_OUT_TTL_MS = 24 * 3_600_000;
export const COOP_IN_TTL_MS = 24 * 3_600_000;
export const COOP_FROZEN_TIMEOUT_MS = 7 * 86_400_000;
export const COOP_MEDICINE_PRICE_CENTS = 2800; // 28 元固定定价，禁止外部覆盖

export const COOP_TRANSFER_ACTIONS = ['share_meal', 'care_sick', 'gift_roommate'] as const;
export const COOP_HELP_ACTIONS = ['help_farm', 'help_pet'] as const;
export const COOP_ALL_ACTIONS = [...COOP_TRANSFER_ACTIONS, ...COOP_HELP_ACTIONS] as const;

export type CoopTransferAction = (typeof COOP_TRANSFER_ACTIONS)[number];
export type CoopHelpAction = (typeof COOP_HELP_ACTIONS)[number];
export type CoopActionType = (typeof COOP_ALL_ACTIONS)[number];
export type CoopExecutorRole = 'initiator' | 'target';

export type CoopOpState =
  | 'OUT_PENDING'
  | 'OUT_CANCEL_PENDING'
  | 'IN_PENDING'
  | 'IN_CANCEL_PENDING'
  | 'REFUND_PENDING'
  | 'REWARD_PENDING'
  | 'APPLIED'
  | 'VOIDED'
  | 'REFUNDED'
  | 'CREATE_SEALED'
  | 'FROZEN_RECONCILE';

export type CoopTicketStage =
  | 'preauth_spend'
  | 'preauth_release'
  | 'out'
  | 'cancel_out'
  | 'in'
  | 'cancel_in'
  | 'refund'
  | 'reward'
  | 'escrow_release';

export const COOP_TERMINAL_STATES = new Set<CoopOpState>([
  'APPLIED',
  'VOIDED',
  'REFUNDED',
  'CREATE_SEALED',
]);

export function isTransferCoopAction(action: string): action is CoopTransferAction {
  return (COOP_TRANSFER_ACTIONS as readonly string[]).includes(action);
}

export function isHelpCoopAction(action: string): action is CoopHelpAction {
  return (COOP_HELP_ACTIONS as readonly string[]).includes(action);
}

export function isCoopActionType(action: string): action is CoopActionType {
  return (COOP_ALL_ACTIONS as readonly string[]).includes(action);
}

export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown };
  if (e.errcode === 5 || e.errcode === 6 || e.code === 'SQLITE_BUSY' || e.code === 'SQLITE_LOCKED') return true;
  const msg = typeof e.message === 'string' ? e.message : String(err);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg);
}

/** SQLITE_BUSY 最多 5 次带抖动退避重试封装。 */
export function withSqliteBusyRetry<T>(fn: () => T, maxRetries = 5): T {
  let attempt = 0;
  while (true) {
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt >= maxRetries) throw err;
      const baseMs = 15 * (2 ** attempt);
      const jitterMs = Math.floor(Math.random() * 15);
      const sleepMs = Math.min(400, baseMs + jitterMs);
      attempt += 1;
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
      } catch {
        // fallback spin wait if SharedArrayBuffer unavailable
        const end = Date.now() + sleepMs;
        while (Date.now() < end) { /* wait */ }
      }
    }
  }
}

export function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableCanonicalJson(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableCanonicalJson(obj[k])}`).join(',')}}`;
}

export function hashCoopParams(actionType: string, params: Record<string, unknown>): string {
  return createHash('sha256')
    .update(`${actionType}:${stableCanonicalJson(params)}`)
    .digest('hex')
    .slice(0, 32);
}

/** 首次发起时点仅用于原发起事实与票据 createdAtMs；绝不用于租约/鲜度/截止等当前时间校验。 */
function normalizeOriginCreatedAtMs(raw: unknown, nowMs: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return nowMs;
  return Math.min(Math.max(1, Math.floor(n)), nowMs);
}

export function buildPreauthKey(parts: {
  originHubUuid: string;
  sourceSaveInstanceId: string;
  sourceSaveGeneration: number;
  clientRequestId: string;
  role: CoopExecutorRole;
}): string {
  return `${parts.originHubUuid}:${parts.sourceSaveInstanceId}:${parts.sourceSaveGeneration}:${parts.clientRequestId}:${parts.role}`;
}

export interface CoopHubMeta {
  hubUuid: string;
  roomUuid: string;
  roomGeneration: number;
  protocolVersion: 2;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CoopLifeCapabilities {
  coopProtocolVersion?: number;
  supportsPreauth?: boolean;
  supportsDualTrackAuth?: boolean;
  supportsSaveFloor?: boolean;
  [k: string]: unknown;
}

export interface CoopHubSession {
  sessionToken: string;
  petId: string;
  runtimeInstanceId: string;
  dataDirHash: string;
  duoProtocolVersion: number;
  lifeCapabilities: CoopLifeCapabilities;
  saveInstanceId: string;
  saveGeneration: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CoopExecutorBinding {
  executorRole: CoopExecutorRole;
  executorDuoId: string;
  executorSaveId: string;
  executorSaveGen: number;
}

export interface CoopPreauthEnvelope {
  preauthKey: string;
  role: CoopExecutorRole;
  originHubUuid: string;
  roomUuid: string;
  roomGeneration: number;
  leaseId: string;
  initiatorDuoId: string;
  initiatorSaveId: string;
  initiatorSaveGen: number;
  targetDuoId: string;
  targetSaveId: string;
  targetSaveGen: number;
  actionType: CoopActionType;
  paramsHash: string;
  trustedAmountCents: number;
  originDateKey: string;
}

export interface CoopPreauthInput {
  preauthId: string;
  preauthKey: string;
  role: CoopExecutorRole;
  envelope: CoopPreauthEnvelope;
}

export interface CoopSealProof {
  sealed: true;
  sealType: 'create_rejected_sealed';
  originHubUuid: string;
  roomUuid: string;
  roomGeneration: number;
  sourceSaveInstanceId: string;
  sourceSaveGeneration: number;
  clientRequestId: string;
  paramsHash: string;
  sealedAtMs: number;
}

export interface CoopOpRecord {
  opId: string;
  originHubUuid: string;
  roomUuid: string;
  roomGeneration: number;
  leaseId: string;
  sourceSaveInstanceId: string;
  sourceSaveGeneration: number;
  clientRequestId: string;
  actionType: CoopActionType;
  params: Record<string, unknown>;
  paramsHash: string;
  initiatorDuoId: string;
  initiatorSaveId: string;
  initiatorSaveGen: number;
  targetDuoId: string;
  targetSaveId: string;
  targetSaveGen: number;
  serviceDate: string;
  targetServiceDate: string;
  externalHelperRewardCount: number;
  helperRewardDate: string;
  trustedAmountCents: number;
  state: CoopOpState;
  version: number;
  inPublishedAtMs: number | null;
  inNeverPublished: boolean;
  outDeadlineMs: number | null;
  inDeadlineMs: number | null;
  escrowPayload: Record<string, unknown> | null;
  escrowDigest: string | null;
  targetProof: Record<string, unknown> | null;
  workDoneCount: number;
  rewardCapped: boolean;
  frozenFromState: CoopOpState | null;
  frozenReason: string | null;
  frozenEvidence: Record<string, unknown> | null;
  terminalReason: string | null;
  sealProof: CoopSealProof | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CoopStageTicket {
  protocolVersion: 2;
  schemaVersion: 1;
  ticketId: string;
  stage: CoopTicketStage;
  opId?: string;
  originHubUuid: string;
  roomUuid: string;
  roomGeneration: number;
  leaseId: string;
  actionType: CoopActionType;
  params: Record<string, unknown>;
  paramsHash: string;
  serviceDate: string;
  helperRewardDate?: string;
  trustedAmountCents: number;
  executor: CoopExecutorBinding;
  preauthKey?: string;
  preauthId?: string;
  preauthEnvelope?: CoopPreauthEnvelope;
  sealProof?: CoopSealProof;
  noRefundAssets?: boolean;
  escrowPayload?: Record<string, unknown> | null;
  escrowDigest?: string | null;
  workDoneCount?: number;
  deadlineMs?: number | null;
  createdAtMs: number;
}

export interface CoopReceiptInput {
  receiptSeq: number;
  ticketId: string;
  stage: CoopTicketStage;
  opId?: string;
  originHubUuid?: string;
  roomUuid?: string;
  roomGeneration?: number;
  leaseId?: string;
  preauthKey?: string;
  preauthId?: string;
  executorRole: CoopExecutorRole;
  executorDuoId: string;
  executorSaveId: string;
  executorSaveGen: number;
  status:
    | 'committed'
    | 'rejected'
    | 'cancelled_sealed'
    | 'already_committed'
    | 'already_applied'
    | 'already_capped'
    | 'acked'
    | 'reconcile_hold';
  escrowPayload?: Record<string, unknown> | null;
  escrowDigest?: string | null;
  targetProof?: Record<string, unknown> | null;
  workDoneCount?: number;
  reason?: string;
  serviceDate?: string;
  committedAtMs?: number;
}

export interface CoopPendingIntent {
  originHubDir: string;
  originHubUuid: string;
  roomUuid: string;
  roomGeneration: number;
  sourceSaveInstanceId: string;
  sourceSaveGeneration: number;
  clientRequestId: string;
  actionType: CoopActionType;
  params: Record<string, unknown>;
  paramsHash: string;
  /** 建单尝试已发起（失败/中断重启后不得再次自动 create，须按契约封键释额） */
  createAttemptedAtMs?: number;
  /** 状态未知待核：暂停自动推进，等待用户以同键重试或核对 */
  uncertain?: boolean;
  lastError?: string;
  /** 仅可写投递元数据：同键重试次数 / 最近一次尝试投递时点（不改变 createdAtMs 与原意图） */
  attempts?: number;
  lastAttemptAtMs?: number;
  preauthId?: string;
  targetPreauthId?: string;
  /** v2.4：建单前/崩溃恢复所需完整不可变信封元数据 */
  leaseId?: string;
  initiatorDuoId?: string;
  initiatorSaveId?: string;
  initiatorSaveGen?: number;
  targetDuoId?: string;
  targetSaveId?: string;
  targetSaveGen?: number;
  trustedAmountCents?: number;
  serviceDate?: string;
  opId?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SaveFloorHubEntry {
  hubUuid: string;
  hubDir: string;
  confirmedFloor: number;
  pendingFloor: number;
  lastVerifiedAtMs: number;
}

export interface SaveFloorRecord {
  saveInstanceId: string;
  saveGeneration: number;
  globalConfirmedFloor: number;
  pendingFloor: number;
  hubs: Record<string, SaveFloorHubEntry>;
  updatedAtMs: number;
}

export interface DuoCoopSaveFloorsFile {
  protocolVersion: 2;
  schemaVersion: 1;
  updatedAtMs: number;
  saves: Record<string, SaveFloorRecord>;
  /** 文件存在但损坏/截断：绝不当成首次使用，必须隔离待核。 */
  corrupt?: boolean;
}

export interface LegacyEscrowAnomaly {
  hubUuid?: string;
  opId: string;
  terminalReason: string;
  escrowDigest: string;
  source?: 'ops' | 'legacy_hold_evidence' | string;
}

export interface LegacyHubFloorCheckInput {
  /** 已核验的历史库最高确认下界 */
  mergedLegacyFloor: number;
  /** 是否能证明已核验全部已知历史库的最新下界（任意旧库离线/中断未闭环为 false） */
  legacyProofComplete: boolean;
  /** 缺失证明的历史库 UUID 列表 */
  missingLegacyHubUuids?: string[];
  /** 历史库存在未确认落盘（pending_sync）的待核记录 UUID 列表 */
  unconfirmedLegacyHubUuids?: string[];
  /** 是否存在未完成写入的挂起水位 */
  hasPendingFloorUpdate?: boolean;
  /** 独立登记表损坏/截断 */
  registryCorrupt?: boolean;
  /** 需要由 Hub HTTP 补写到历史库的水位 UUID */
  needsRepairLegacyHubUuids?: string[];
  /** 同档同代历史库中已存在的旧版异常终单（VOIDED 仍留源托管实扣证据或旧库隔离留证）；只做隔离留证，不翻案退款 */
  legacyEscrowAnomaly?: LegacyEscrowAnomaly;
}

export interface CoopDailyUsageEntry {
  originHubUuid: string;
  saveInstanceId: string;
  saveGeneration: number;
  serviceDate: string;
  bucket: string;
  opId: string;
}

export interface CoopSyncRequest {
  saveInstanceId: string;
  saveGeneration: number;
  reportedStateSeq: number;
  currentServiceDate?: string;
  receipts?: CoopReceiptInput[];
  targetServiceDate?: string;
  externalDailyUsage?: CoopDailyUsageEntry[];
  legacyFloorCheck?: LegacyHubFloorCheckInput;
  /** 调用方（World）本地档案隔离/缺证原因：即使无回执也要求 Hub 记录并在隔离解除前拒绝推进 */
  localHoldReason?: string;
  /** 调用方携带的同档同代历史异常终单留证（跨库隔离依据，仅留证不翻转/不退款） */
  legacyEscrowHold?: {
    saveInstanceId: string;
    saveGeneration: number;
    opId: string;
    terminalReason: string;
    escrowDigest: string;
  };
  /** 两阶段确认：预览阶段返回 pendingAckId，客户端写完独立水位后再确认 ACK */
  pendingAckId?: string;
  nowMs?: number;
}

export interface CoopSyncResult {
  ok: boolean;
  reconcileHold: boolean;
  reconcileHoldReason?: string;
  effectiveFloor: number;
  missingLegacyHubUuids: string[];
  ackedTicketIds: string[];
  ackedSeqs: number[];
  ackedReceipts?: Array<{ ticketId: string; receiptSeq: number | null }>;
  /** 两阶段同步：预览阶段返回，确认完成后不再返回 */
  pendingAckId?: string;
  rejectedReceipts: Array<{ ticketId: string; receiptSeq: number; code: string; reason: string }>;
  tickets: CoopStageTicket[];
  opsSummary: CoopOpSummaryItem[];
  hubMeta: CoopHubMeta;
  /** 历史异常 VOIDED 仍留存源托管实扣时的结构化留证（供 Duo 跨库同档同代持续隔离，不自动清证/翻转/退款） */
  legacyEscrowHold?: {
    saveInstanceId: string;
    saveGeneration: number;
    opId: string;
    terminalReason: string;
    escrowDigest: string;
  };
}

export interface CoopOpSummaryItem {
  opId: string;
  actionType: CoopActionType;
  state: CoopOpState;
  initiatorDuoId: string;
  targetDuoId: string;
  initiatorSaveId: string;
  initiatorSaveGen: number;
  targetSaveId: string;
  targetSaveGen: number;
  serviceDate: string;
  targetServiceDate: string;
  helperRewardDate: string;
  trustedAmountCents: number;
  workDoneCount: number;
  rewardCapped: boolean;
  frozenFromState: CoopOpState | null;
  frozenReason: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CoopCreateRequest {
  clientRequestId: string;
  actionType: CoopActionType;
  params: Record<string, unknown>;
  serviceDate: string;
  currentServiceDate?: string;
  initiatorSaveId: string;
  initiatorSaveGen: number;
  targetDuoId: string;
  targetSaveId?: string;
  targetSaveGen?: number;
  targetServiceDate?: string;
  trustedAmountCents?: number;
  initiatorPreauth?: CoopPreauthInput;
  targetPreauth?: CoopPreauthInput;
  legacyFloorCheck?: LegacyHubFloorCheckInput;
  reportedStateSeq?: number;
  externalDailyUsage?: CoopDailyUsageEntry[];
  /** 可信首次发起时点（仅 Duo World 从首次持久意图写入；Hub 仅用于原发起事实与票据 createdAtMs，不作租约/鲜度/截止校验） */
  originCreatedAtMs?: number;
  nowMs?: number;
}

export interface CoopPreparePreauthRequest {
  clientRequestId: string;
  actionType: CoopActionType;
  params: Record<string, unknown>;
  serviceDate: string;
  currentServiceDate?: string;
  initiatorSaveId: string;
  initiatorSaveGen: number;
  targetDuoId: string;
  trustedAmountCents?: number;
  legacyFloorCheck?: LegacyHubFloorCheckInput;
  reportedStateSeq?: number;
  externalDailyUsage?: CoopDailyUsageEntry[];
  /** 可信首次发起时点（仅 Duo World 写入；Hub 不得回写/覆盖已有记录） */
  originCreatedAtMs?: number;
  nowMs?: number;
}

export interface CoopPreauthSlot {
  role: CoopExecutorRole;
  preauthKey: string;
  envelope: CoopPreauthEnvelope;
  preauthId?: string;
  status: string;
}

export interface CoopPreparePreauthResult {
  hubMeta: CoopHubMeta;
  leaseId: string;
  serviceDate: string;
  trustedAmountCents: number;
  initiator: CoopPreauthSlot;
  target: CoopPreauthSlot;
  existingOp?: CoopOpRecord;
  tickets?: CoopStageTicket[];
}

export interface CoopSealCreateRequest {
  sourceSaveInstanceId: string;
  sourceSaveGeneration: number;
  clientRequestId: string;
  actionType: CoopActionType;
  paramsHash: string;
  leaseId: string;
  initiatorDuoId: string;
  initiatorSaveId: string;
  initiatorSaveGen: number;
  targetDuoId: string;
  targetSaveId: string;
  targetSaveGen: number;
  trustedAmountCents: number;
  originDateKey: string;
  initiatorPreauthId?: string;
  targetPreauthId?: string;
  reason?: string;
  legacyFloorCheck?: LegacyHubFloorCheckInput;
  reportedStateSeq?: number;
  /** 可信首次发起时点（仅 Duo World 从首次持久意图写入；仅落封键单 created_at_ms，不参与任何时效校验） */
  originCreatedAtMs?: number;
  nowMs?: number;
}

export class CoopError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(`${code} ${message}`);
    this.name = 'CoopError';
    this.code = code;
    this.status = status;
  }
}

/**
 * 统一动作参数校验与权威定价（双端共同遵守业务矩阵；Hub 绝不采信自报金额）：
 * - care_sick medicine 强制 2800 分；soup 与 medicine 严格互斥；
 * - gift_roommate cash 必须 1..100 整数元并按实额折分，item 与 cash 严格互斥；
 * - share_meal / help_* 零托管，严禁拆整鱼留余。
 */
export function normalizeCoopActionParams(
  actionType: CoopActionType,
  rawParams: Record<string, unknown>,
  suppliedTrustedAmountCents?: number,
): { params: Record<string, unknown>; paramsHash: string; trustedAmountCents: number } {
  const params: Record<string, unknown> = rawParams && typeof rawParams === 'object' ? { ...rawParams } : {};
  const trimStr = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const stripMoney = () => {
    delete params.price;
    delete params.amount;
    delete params.amountCents;
    delete params.trustedAmountCents;
  };
  let trustedAmountCents = Math.max(0, Math.floor(Number(suppliedTrustedAmountCents) || 0));

  if (actionType === 'share_meal') {
    const dishName = trimStr(params.dishName, 60) || trimStr(params.item, 60);
    const itemId = trimStr(params.itemId, 80);
    if (!dishName && !itemId) throw new CoopError('COOP_PARAM_MISSING', '拼桌必须指定 dishName 或 itemId。', 400);
    if (dishName === 'fest_whole_fish_surplus' || itemId === 'fest_whole_fish_surplus') {
      throw new CoopError('COOP_ITEM_FORBIDDEN', '年年有余整鱼留余不可拆份分享。', 400);
    }
    delete params.dishName;
    delete params.item;
    delete params.itemId;
    if (dishName) params.dishName = dishName;
    if (itemId) params.itemId = itemId;
    stripMoney();
    trustedAmountCents = 0;
  } else if (actionType === 'care_sick') {
    const careKind = trimStr(params.careKind, 16);
    if (careKind !== 'medicine' && careKind !== 'soup') {
      throw new CoopError('COOP_PARAM_INVALID', 'care_sick 的 careKind 必须为 medicine 或 soup（严格互斥）。', 400);
    }
    params.careKind = careKind;
    const dishName = trimStr(params.dishName, 60);
    const itemId = trimStr(params.itemId, 80);
    const itemName = trimStr(params.item, 60);
    if (careKind === 'medicine') {
      if (dishName || itemId || itemName) {
        throw new CoopError('COOP_PARAM_CONFLICT', '买药与端热汤互斥，禁止同时附带 dishName/itemId/item。', 400);
      }
      delete params.dishName;
      delete params.itemId;
      delete params.item;
      stripMoney();
      // 权威定价：绝不信模型/调用方自报金额，固定 28 元 = 2800 分
      trustedAmountCents = COOP_MEDICINE_PRICE_CENTS;
    } else {
      const soupName = dishName || itemName;
      if (!soupName && !itemId) throw new CoopError('COOP_PARAM_MISSING', '端热汤必须指定 dishName 或 itemId。', 400);
      delete params.dishName;
      delete params.itemId;
      delete params.item;
      if (soupName) params.dishName = soupName;
      if (itemId) params.itemId = itemId;
      stripMoney();
      trustedAmountCents = 0;
    }
  } else if (actionType === 'gift_roommate') {
    const giftKind = trimStr(params.giftKind, 16);
    if (giftKind !== 'cash' && giftKind !== 'item') {
      throw new CoopError('COOP_PARAM_INVALID', 'gift_roommate 的 giftKind 必须为 cash 或 item（严格互斥）。', 400);
    }
    params.giftKind = giftKind;
    const itemName = trimStr(params.item, 60) || trimStr(params.dishName, 60);
    const itemId = trimStr(params.itemId, 80);
    if (giftKind === 'cash') {
      if (itemName || itemId) {
        throw new CoopError('COOP_PARAM_CONFLICT', '礼金与实物互斥，禁止同时附带 item/dishName/itemId。', 400);
      }
      const rawAmount = Number(params.amount);
      if (!Number.isInteger(rawAmount) || rawAmount < 1 || rawAmount > 100) {
        throw new CoopError('COOP_PARAM_INVALID', '礼金必须为 1..100 的正整数元。', 400);
      }
      delete params.item;
      delete params.dishName;
      delete params.itemId;
      delete params.price;
      params.amount = rawAmount;
      const expectedCents = rawAmount * 100;
      if (trustedAmountCents > 0 && trustedAmountCents !== expectedCents) {
        throw new CoopError('COOP_AMOUNT_MISMATCH', '礼金预占金额必须等于实额（元×100 分）。', 409);
      }
      trustedAmountCents = expectedCents;
    } else {
      if (!itemName && !itemId) throw new CoopError('COOP_PARAM_MISSING', '实物赠礼必须指定 item 或 itemId。', 400);
      if (params.amount !== undefined) {
        throw new CoopError('COOP_PARAM_CONFLICT', '实物赠礼禁止附带礼金 amount。', 400);
      }
      delete params.item;
      delete params.dishName;
      delete params.itemId;
      if (itemName) params.item = itemName;
      if (itemId) params.itemId = itemId;
      delete params.price;
      trustedAmountCents = 0;
    }
  } else if (actionType === 'help_farm' || actionType === 'help_pet') {
    delete params.amount;
    delete params.price;
    delete params.giftKind;
    delete params.careKind;
    delete params.dishName;
    delete params.item;
    delete params.itemId;
    trustedAmountCents = 0;
  }
  if (params.note !== undefined) {
    const note = trimStr(params.note, 120);
    if (note) params.note = note;
    else delete params.note;
  }
  return { params, paramsHash: hashCoopParams(actionType, params), trustedAmountCents };
}

export function saveKeyOf(saveInstanceId: string, saveGeneration: number): string {
  return `${saveInstanceId}:${saveGeneration}`;
}

export function loadSaveFloorsFile(dataDir: string): DuoCoopSaveFloorsFile {
  const fp = join(dataDir, COOP_SAVE_FLOORS_FILE);
  if (existsSync(fp)) {
    try {
      const parsed = JSON.parse(readFileSync(fp, 'utf8')) as DuoCoopSaveFloorsFile;
      if (
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && parsed.saves && typeof parsed.saves === 'object' && !Array.isArray(parsed.saves)
      ) {
        const saves = parsed.saves as Record<string, unknown>;
        const saveEntries = Object.values(saves);
        // 文件存在但结构不完整（空登记/缺 hubs/字段残缺/嵌套异常）绝不当作无历史初装
        if (saveEntries.length === 0) {
          return { protocolVersion: 2, schemaVersion: 1, updatedAtMs: 0, saves: {}, corrupt: true };
        }
        for (const recRaw of saveEntries) {
          if (!recRaw || typeof recRaw !== 'object' || Array.isArray(recRaw)) {
            return { protocolVersion: 2, schemaVersion: 1, updatedAtMs: 0, saves: {}, corrupt: true };
          }
          const rec = recRaw as Record<string, unknown>;
          if (
            typeof rec.saveInstanceId !== 'string' || !rec.saveInstanceId.trim()
            || !Number.isInteger(Number(rec.saveGeneration)) || Number(rec.saveGeneration) < 1
            || !Number.isInteger(Number(rec.globalConfirmedFloor)) || Number(rec.globalConfirmedFloor) < 0
            || !Number.isInteger(Number(rec.pendingFloor)) || Number(rec.pendingFloor) < 0
            || !rec.hubs || typeof rec.hubs !== 'object' || Array.isArray(rec.hubs)
          ) {
            return { protocolVersion: 2, schemaVersion: 1, updatedAtMs: 0, saves: {}, corrupt: true };
          }
          const hubs = rec.hubs as Record<string, unknown>;
          const hubEntries = Object.entries(hubs);
          if (hubEntries.length === 0) {
            return { protocolVersion: 2, schemaVersion: 1, updatedAtMs: 0, saves: {}, corrupt: true };
          }
          for (const [hubKey, hubRaw] of hubEntries) {
            if (!hubRaw || typeof hubRaw !== 'object' || Array.isArray(hubRaw)) {
              return { protocolVersion: 2, schemaVersion: 1, updatedAtMs: 0, saves: {}, corrupt: true };
            }
            const h = hubRaw as Record<string, unknown>;
            if (
              typeof h.hubUuid !== 'string' || !h.hubUuid.trim() || h.hubUuid !== hubKey
              || typeof h.hubDir !== 'string'
              || !Number.isInteger(Number(h.confirmedFloor)) || Number(h.confirmedFloor) < 0
              || !Number.isInteger(Number(h.pendingFloor)) || Number(h.pendingFloor) < 0
            ) {
              return { protocolVersion: 2, schemaVersion: 1, updatedAtMs: 0, saves: {}, corrupt: true };
            }
          }
        }
        return {
          protocolVersion: 2,
          schemaVersion: 1,
          updatedAtMs: Number(parsed.updatedAtMs) || 0,
          saves: parsed.saves,
        };
      }
      // 文件存在但形状损坏/被截断：绝不能当首次使用（水位 0）放行
      return { protocolVersion: 2, schemaVersion: 1, updatedAtMs: 0, saves: {}, corrupt: true };
    } catch {
      return { protocolVersion: 2, schemaVersion: 1, updatedAtMs: 0, saves: {}, corrupt: true };
    }
  }
  return {
    protocolVersion: 2,
    schemaVersion: 1,
    updatedAtMs: 0,
    saves: {},
  };
}

function ensureFloorRecordForWrite(file: DuoCoopSaveFloorsFile, saveInstanceId: string, saveGeneration: number, nowMs: number): SaveFloorRecord {
  if (file.corrupt) throw new Error('COOP_SAVE_FLOORS_CORRUPT 独立水位登记表损坏，拒绝覆盖，请人工核对。');
  const key = saveKeyOf(saveInstanceId, saveGeneration);
  const rec: SaveFloorRecord = file.saves[key] ?? {
    saveInstanceId,
    saveGeneration,
    globalConfirmedFloor: 0,
    pendingFloor: 0,
    hubs: {},
    updatedAtMs: nowMs,
  };
  file.saves[key] = rec;
  return rec;
}

/** 独立水位预写：先把待确认水位写入 Duo 自有文件（Hub 未确认前不得结束 ACK）。 */
export function stageSaveFloorPending(params: {
  dataDir: string;
  hubDir: string;
  hubUuid: string;
  saveInstanceId: string;
  saveGeneration: number;
  seq: number;
  nowMs?: number;
}): { pendingFloor: number; globalConfirmedFloor: number } {
  const nowMs = params.nowMs ?? Date.now();
  const file = loadSaveFloorsFile(params.dataDir);
  const rec = ensureFloorRecordForWrite(file, params.saveInstanceId, params.saveGeneration, nowMs);
  const seq = Math.max(0, Math.floor(Number(params.seq) || 0));
  const prevHub = rec.hubs[params.hubUuid] ?? {
    hubUuid: params.hubUuid,
    hubDir: resolve(params.hubDir),
    confirmedFloor: 0,
    pendingFloor: 0,
    lastVerifiedAtMs: nowMs,
  };
  prevHub.hubDir = resolve(params.hubDir);
  prevHub.pendingFloor = Math.max(prevHub.pendingFloor || 0, prevHub.confirmedFloor || 0, seq);
  prevHub.lastVerifiedAtMs = nowMs;
  rec.hubs[params.hubUuid] = prevHub;
  rec.globalConfirmedFloor = Math.max(rec.globalConfirmedFloor || 0, seq);
  rec.pendingFloor = Math.max(rec.globalConfirmedFloor || 0, ...Object.values(rec.hubs).map((h) => Math.max(h.pendingFloor || 0, h.confirmedFloor || 0)));
  rec.updatedAtMs = nowMs;
  file.updatedAtMs = nowMs;
  saveSaveFloorsFile(params.dataDir, file);
  return { pendingFloor: rec.pendingFloor, globalConfirmedFloor: rec.globalConfirmedFloor || 0 };
}

/** 独立水位确认落地：独立文件先确认后，才允许 Hub 确认 ACK 与写自己的水位。 */
export function commitSaveFloorConfirmed(params: {
  dataDir: string;
  hubDir: string;
  hubUuid: string;
  saveInstanceId: string;
  saveGeneration: number;
  seq: number;
  nowMs?: number;
}): { globalConfirmedFloor: number; pendingFloor: number } {
  const nowMs = params.nowMs ?? Date.now();
  const file = loadSaveFloorsFile(params.dataDir);
  const rec = ensureFloorRecordForWrite(file, params.saveInstanceId, params.saveGeneration, nowMs);
  const seq = Math.max(0, Math.floor(Number(params.seq) || 0));
  const prevHub = rec.hubs[params.hubUuid] ?? {
    hubUuid: params.hubUuid,
    hubDir: resolve(params.hubDir),
    confirmedFloor: 0,
    pendingFloor: 0,
    lastVerifiedAtMs: nowMs,
  };
  prevHub.hubDir = resolve(params.hubDir);
  prevHub.confirmedFloor = Math.max(prevHub.confirmedFloor || 0, prevHub.pendingFloor || 0, seq);
  prevHub.pendingFloor = 0;
  prevHub.lastVerifiedAtMs = nowMs;
  rec.hubs[params.hubUuid] = prevHub;
  rec.globalConfirmedFloor = Math.max(
    rec.globalConfirmedFloor || 0,
    ...Object.values(rec.hubs).map((h) => Math.max(h.confirmedFloor || 0, h.pendingFloor || 0)),
  );
  rec.pendingFloor = Object.values(rec.hubs).reduce((m, h) => Math.max(m, h.pendingFloor || 0), 0);
  rec.updatedAtMs = nowMs;
  file.updatedAtMs = nowMs;
  saveSaveFloorsFile(params.dataDir, file);
  return { globalConfirmedFloor: rec.globalConfirmedFloor, pendingFloor: rec.pendingFloor };
}

export function saveSaveFloorsFile(dataDir: string, file: DuoCoopSaveFloorsFile): string {
  const fp = join(dataDir, COOP_SAVE_FLOORS_FILE);
  mkdirSync(dirname(fp), { recursive: true });
  writeFileAtomic(fp, JSON.stringify({ ...file, protocolVersion: 2, schemaVersion: 1 }, null, 2));
  return fp;
}

/**
 * 迟结双写水位协调器（严格写序：先落 `duo-coop-save-floors.json` 与历史库 `duo_coop_save_floors`，后发 ACK）。
 * 支持故障注入钩子 `onAfterFileWrite` / `onBeforeAck` 用于自动化中断恢复对抗测试。
 */
export function advanceSaveFloorDurable(params: {
  dataDir: string;
  hubDir: string;
  hubUuid: string;
  saveInstanceId: string;
  saveGeneration: number;
  newConfirmedSeq: number;
  writeHubFloor: (seq: number) => void;
  nowMs?: number;
  hooks?: {
    onAfterFileWrite?: () => void;
    onBeforeAck?: () => void;
  };
}): { globalConfirmedFloor: number } {
  const nowMs = params.nowMs ?? Date.now();
  const seq = Math.max(0, Math.floor(Number(params.newConfirmedSeq) || 0));
  const key = saveKeyOf(params.saveInstanceId, params.saveGeneration);

  // 第 1 步：先落独立持久化文件，置 pendingFloor 标明正在向历史库双写
  const file = loadSaveFloorsFile(params.dataDir);
  const rec: SaveFloorRecord = file.saves[key] ?? {
    saveInstanceId: params.saveInstanceId,
    saveGeneration: params.saveGeneration,
    globalConfirmedFloor: 0,
    pendingFloor: 0,
    hubs: {},
    updatedAtMs: nowMs,
  };
  const prevHub = rec.hubs[params.hubUuid] ?? {
    hubUuid: params.hubUuid,
    hubDir: resolve(params.hubDir),
    confirmedFloor: 0,
    pendingFloor: 0,
    lastVerifiedAtMs: nowMs,
  };
  const targetSeq = Math.max(prevHub.confirmedFloor, prevHub.pendingFloor, seq);
  prevHub.hubDir = resolve(params.hubDir);
  prevHub.pendingFloor = targetSeq;
  rec.pendingFloor = Math.max(rec.pendingFloor, rec.globalConfirmedFloor, targetSeq);
  rec.globalConfirmedFloor = Math.max(rec.globalConfirmedFloor, targetSeq);
  rec.hubs[params.hubUuid] = prevHub;
  rec.updatedAtMs = nowMs;
  file.saves[key] = rec;
  file.updatedAtMs = nowMs;
  saveSaveFloorsFile(params.dataDir, file);

  // 测试故障点 1：文件已写，历史库 SQLite 尚未写完
  params.hooks?.onAfterFileWrite?.();

  // 第 2 步：落历史库 SQLite `duo_coop_save_floors`
  params.writeHubFloor(targetSeq);

  // 第 3 步：两处落盘完成后清除 pendingFloor，记录已确认
  prevHub.confirmedFloor = Math.max(prevHub.confirmedFloor, targetSeq);
  prevHub.pendingFloor = 0;
  prevHub.lastVerifiedAtMs = nowMs;
  rec.pendingFloor = Object.values(rec.hubs).reduce((m, h) => Math.max(m, h.pendingFloor || 0), 0);
  rec.globalConfirmedFloor = Math.max(
    rec.globalConfirmedFloor,
    ...Object.values(rec.hubs).map((h) => Math.max(h.confirmedFloor || 0, h.pendingFloor || 0)),
  );
  rec.updatedAtMs = nowMs;
  file.updatedAtMs = nowMs;
  saveSaveFloorsFile(params.dataDir, file);

  // 测试故障点 2：两处均已落盘，尚未向对端发 ACK
  params.hooks?.onBeforeAck?.();

  return { globalConfirmedFloor: rec.globalConfirmedFloor };
}

/**
 * 每次同步 / 建单放行前实时聚合独立登记表 + 所有已知历史库最新下界。
 * 任一历史库不可达或存在未闭环的 `pendingFloor` 时，`legacyProofComplete = false` → 触发 `reconcile_hold`。
 */
export function probeAndMergeLegacySaveFloors(params: {
  dataDir: string;
  currentHubUuid: string;
  currentHubDir: string;
  saveInstanceId: string;
  saveGeneration: number;
  /** 可选自定义探测（用于测试模拟旧库离线 / 在线恢复） */
  probeHubFloor?: (hubDir: string, hubUuid: string, saveInstanceId: string, saveGeneration: number) => {
    reachable: boolean;
    minReceiptSeq: number;
    pendingFloorSeq?: number;
    pendingConfirmationSeq?: number;
    legacyEscrowAnomaly?: LegacyEscrowAnomaly;
  };
  /** 检测到文件有 pendingFloor 且旧库已恢复在线时，自动补写旧库完成中断恢复 */
  repairHubFloor?: (hubDir: string, hubUuid: string, saveInstanceId: string, saveGeneration: number, floorSeq: number) => boolean;
  /** 两阶段确认中：当前 Hub 的 pendingFloor 是本轮刚预写的待确认值（由调用方随后确认/回滚），不要当历史缺口 */
  activeStagedHubUuid?: string;
  nowMs?: number;
}): LegacyHubFloorCheckInput {
  const nowMs = params.nowMs ?? Date.now();
  const file = loadSaveFloorsFile(params.dataDir);
  if (file.corrupt) {
    return {
      mergedLegacyFloor: 0,
      legacyProofComplete: false,
      missingLegacyHubUuids: ['registry_corrupt'],
      hasPendingFloorUpdate: true,
      registryCorrupt: true,
      needsRepairLegacyHubUuids: [],
    };
  }
  const key = saveKeyOf(params.saveInstanceId, params.saveGeneration);
  const rec = file.saves[key];
  if (!rec) {
    if (params.currentHubUuid) {
      const freshRec: SaveFloorRecord = {
        saveInstanceId: params.saveInstanceId,
        saveGeneration: params.saveGeneration,
        globalConfirmedFloor: 0,
        pendingFloor: 0,
        hubs: {
          [params.currentHubUuid]: {
            hubUuid: params.currentHubUuid,
            hubDir: resolve(params.currentHubDir || '.'),
            confirmedFloor: 0,
            pendingFloor: 0,
            lastVerifiedAtMs: nowMs,
          },
        },
        updatedAtMs: nowMs,
      };
      file.saves[key] = freshRec;
      file.updatedAtMs = nowMs;
      saveSaveFloorsFile(params.dataDir, file);
    }
    return {
      mergedLegacyFloor: 0,
      legacyProofComplete: true,
      missingLegacyHubUuids: [],
      hasPendingFloorUpdate: false,
    };
  }

  let mergedFloor = Math.max(rec.globalConfirmedFloor || 0, rec.pendingFloor || 0);
  let allVerified = true;
  const missing: string[] = [];
  const needsRepair: string[] = [];
  const unconfirmed: string[] = [];
  let legacyEscrowAnomaly: LegacyEscrowAnomaly | undefined;
  let dirty = false;
  // 登记当前库（即使尚未产生水位），保证崩溃/切库后仍可按历史库探测其最新 DB 下界
  if (params.currentHubUuid && !rec.hubs[params.currentHubUuid]) {
    rec.hubs[params.currentHubUuid] = {
      hubUuid: params.currentHubUuid,
      hubDir: resolve(params.currentHubDir || '.'),
      confirmedFloor: 0,
      pendingFloor: 0,
      lastVerifiedAtMs: nowMs,
    };
    dirty = true;
  }

  const defaultProbe = (hubDir: string, hubUuid: string, saveId: string, saveGen: number) => {
    const dbPath = join(hubDir, 'duo-hub.sqlite');
    if (!existsSync(dbPath)) {
      return { reachable: false, minReceiptSeq: 0, pendingFloorSeq: 0 };
    }
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000;');
      const row = db
        .prepare(
          'SELECT COALESCE(MAX(min_receipt_seq), 0) AS m, COALESCE(MAX(pending_floor_seq), 0) AS p FROM duo_coop_save_floors WHERE save_instance_id = ? AND save_generation = ?',
        )
        .get(saveId, saveGen) as { m?: number; p?: number } | undefined;
      const meta = db.prepare('SELECT hub_uuid FROM duo_hub_meta WHERE id = 1').get() as { hub_uuid?: string } | undefined;
      if (meta?.hub_uuid && hubUuid && meta.hub_uuid !== hubUuid) {
        return { reachable: false, minReceiptSeq: 0, pendingFloorSeq: 0, pendingConfirmationSeq: 0 };
      }
      // 历史库仍有未确认的待确认快照（preview 后未完成 confirm）：视为待核，不得被新库复用/修复覆盖
      let pendingConfirmationSeq = 0;
      try {
        const pendRows = db.prepare(
          'SELECT reported_state_seq, receipts_json FROM duo_coop_pending_sync WHERE save_instance_id = ? AND save_generation = ?',
        ).all(saveId, saveGen) as Array<{ reported_state_seq?: number; receipts_json?: string }>;
        for (const pr of pendRows) {
          pendingConfirmationSeq = Math.max(pendingConfirmationSeq, Number(pr.reported_state_seq) || 0);
          try {
            const arr = JSON.parse(String(pr.receipts_json || '[]')) as Array<{ receiptSeq?: number }>;
            if (Array.isArray(arr)) for (const x of arr) pendingConfirmationSeq = Math.max(pendingConfirmationSeq, Number(x?.receiptSeq) || 0);
          } catch { /* ignore */ }
        }
      } catch { /* table absent in old hub */ }
      // 同档同代历史异常：旧版已 VOIDED 却仍留源托管实扣证据（或旧版仅写入的隔离留证）。
      // 只读探测、只上报隔离证据；另一库/其他原因的临时 floor_hold 等不得当成此异常，也不得据此阻止原单核销。
      let legacyEscrowAnomaly: LegacyEscrowAnomaly | undefined;
      try {
        const bad = db.prepare(
          `SELECT op_id, terminal_reason, escrow_digest FROM duo_coop_ops
           WHERE state = 'VOIDED'
             AND ((escrow_digest IS NOT NULL AND escrow_digest != '') OR (escrow_payload_json IS NOT NULL AND escrow_payload_json != ''))
             AND ((initiator_save_id = ? AND initiator_save_gen = ?) OR (target_save_id = ? AND target_save_gen = ?))
           ORDER BY rowid ASC LIMIT 1`,
        ).get(saveId, saveGen, saveId, saveGen) as { op_id?: string; terminal_reason?: string | null; escrow_digest?: string | null } | undefined;
        if (bad?.op_id) {
          legacyEscrowAnomaly = {
            opId: String(bad.op_id),
            terminalReason: String(bad.terminal_reason || 'legacy_voided'),
            escrowDigest: String(bad.escrow_digest || ''),
            source: 'ops',
          };
        }
      } catch { /* legacy table absent */ }
      if (!legacyEscrowAnomaly) {
        try {
          const holdRows = db.prepare(
            'SELECT evidence_json FROM duo_coop_save_holds WHERE save_instance_id = ? AND save_generation = ?',
          ).all(saveId, saveGen) as Array<{ evidence_json?: string }>;
          for (const hr of holdRows) {
            let ev: Record<string, unknown> | null = null;
            try {
              const parsed = JSON.parse(String(hr.evidence_json || '{}'));
              ev = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
            } catch { ev = null; }
            if (ev && String(ev.kind || '') === 'legacy_voided_escrow_reconcile') {
              legacyEscrowAnomaly = {
                opId: String(ev.opId || ev.op_id || 'legacy_voided_escrow'),
                terminalReason: String(ev.terminalReason || ev.terminal_reason || 'legacy_voided'),
                escrowDigest: String(ev.escrowDigest || ev.escrow_digest || ''),
                source: 'legacy_hold_evidence',
              };
              break;
            }
          }
        } catch { /* holds table absent in old hub */ }
      }
      return {
        reachable: true,
        minReceiptSeq: Number(row?.m ?? 0),
        pendingFloorSeq: Number(row?.p ?? 0),
        pendingConfirmationSeq,
        ...(legacyEscrowAnomaly ? { legacyEscrowAnomaly } : {}),
      };
    } catch {
      return { reachable: false, minReceiptSeq: 0, pendingFloorSeq: 0 };
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  };

  // 铁律：Duo 绝不直接打开历史 Hub SQLite 写入；历史库水位只能由该 Hub 自己通过 HTTP floor-sync 持久化。
  // 未提供修复回调（或回调声明修复失败）时保持缺证隔离，由上层异步 HTTP 修复后再探测。
  const defaultRepair = (_hubDir: string, _hubUuid: string, _saveId: string, _saveGen: number, _floorSeq: number): boolean => false;

  const probe = params.probeHubFloor ?? defaultProbe;
  const repair = params.repairHubFloor ?? defaultRepair;

  const desiredFloor = Math.max(rec.globalConfirmedFloor || 0, rec.pendingFloor || 0);
  for (const entry of Object.values(rec.hubs)) {
    mergedFloor = Math.max(mergedFloor, entry.confirmedFloor || 0, entry.pendingFloor || 0);
    if (entry.hubUuid === params.currentHubUuid) {
      if (params.activeStagedHubUuid && params.activeStagedHubUuid === entry.hubUuid) {
        // 本轮两阶段预写：独立登记已 staged，随后由 Hub 单写者确认/回滚
        continue;
      }
      if ((entry.pendingFloor || 0) > (entry.confirmedFloor || 0)) {
        // 当前库自身的未完成水位更新先尝试补齐
        if (repair(entry.hubDir || params.currentHubDir, entry.hubUuid, params.saveInstanceId, params.saveGeneration, entry.pendingFloor)) {
          entry.confirmedFloor = Math.max(entry.confirmedFloor, entry.pendingFloor);
          entry.pendingFloor = 0;
          entry.lastVerifiedAtMs = nowMs;
          dirty = true;
        } else {
          allVerified = false;
          needsRepair.push(entry.hubUuid);
        }
      }
      continue;
    }
    // 历史库实时核验
    const res = probe(entry.hubDir, entry.hubUuid, params.saveInstanceId, params.saveGeneration);
    if (!res.reachable) {
      allVerified = false;
      missing.push(entry.hubUuid);
      continue;
    }
    if (res.legacyEscrowAnomaly?.opId && !legacyEscrowAnomaly) {
      legacyEscrowAnomaly = { ...res.legacyEscrowAnomaly, hubUuid: entry.hubUuid };
    }
    const dbFloor = Math.max(res.minReceiptSeq || 0, res.pendingFloorSeq || 0);
    if (Number(res.pendingConfirmationSeq || 0) > 0) {
      // 历史库仍有未确认落盘（preview/ACK 未完成）：隔离待原库核对，不得以新库复用序号或业务放行
      allVerified = false;
      unconfirmed.push(entry.hubUuid);
      mergedFloor = Math.max(mergedFloor, dbFloor, Number(res.pendingConfirmationSeq) || 0);
      continue;
    }
    const targetFloor = Math.max(entry.confirmedFloor || 0, entry.pendingFloor || 0, dbFloor, desiredFloor);
    mergedFloor = Math.max(mergedFloor, targetFloor);
    // 如果文件或旧库存在未闭环的 pendingFloor 或文件>旧库，必须先由原 Hub 补齐再放行
    const needRepair = (entry.pendingFloor || 0) > 0 || (res.pendingFloorSeq || 0) > 0 || targetFloor > (res.minReceiptSeq || 0);
    if (needRepair) {
      const fixed = repair(entry.hubDir, entry.hubUuid, params.saveInstanceId, params.saveGeneration, targetFloor);
      if (!fixed) {
        allVerified = false;
        needsRepair.push(entry.hubUuid);
        continue;
      }
    }
    if (entry.confirmedFloor < targetFloor || entry.pendingFloor !== 0) {
      entry.confirmedFloor = targetFloor;
      entry.pendingFloor = 0;
      entry.lastVerifiedAtMs = nowMs;
      dirty = true;
    }
  }

  const remainingPending = Object.values(rec.hubs).reduce((m, h) => {
    if (params.activeStagedHubUuid && h.hubUuid === params.activeStagedHubUuid) return m;
    return Math.max(m, h.pendingFloor || 0);
  }, 0);
  if (dirty || mergedFloor > rec.globalConfirmedFloor || rec.pendingFloor !== remainingPending) {
    rec.globalConfirmedFloor = Math.max(rec.globalConfirmedFloor || 0, ...Object.values(rec.hubs).map((h) => Math.max(h.confirmedFloor || 0, 0)));
    rec.pendingFloor = remainingPending;
    rec.updatedAtMs = nowMs;
    file.updatedAtMs = nowMs;
    saveSaveFloorsFile(params.dataDir, file);
  }

  return {
    mergedLegacyFloor: mergedFloor,
    legacyProofComplete: allVerified && remainingPending === 0 && needsRepair.length === 0 && unconfirmed.length === 0 && !legacyEscrowAnomaly,
    missingLegacyHubUuids: missing,
    unconfirmedLegacyHubUuids: unconfirmed,
    hasPendingFloorUpdate: remainingPending > 0 || needsRepair.length > 0 || unconfirmed.length > 0,
    needsRepairLegacyHubUuids: needsRepair,
    ...(legacyEscrowAnomaly ? { legacyEscrowAnomaly } : {}),
  };
}

/**
 * 由原 Hub 自己通过 HTTP 补写历史库待确认水位（Duo 绝不直接打开历史 SQLite 写入）：
 * - 读取历史 hubDir/hub.lock 的 Bearer 与端口，经 `/api/coop/session/register` 取得会话；
 * - 调 `/api/coop/floor-sync` 由原 Hub 事务写入 `duo_coop_save_floors`；
 * - 成功后才在独立登记表中确认该历史库水位；失败保持 pending/缺证隔离。
 */
export async function repairLegacySaveFloorsViaHttp(params: {
  dataDir: string;
  currentHubUuid: string;
  currentHubDir: string;
  saveInstanceId: string;
  saveGeneration: number;
  selfPetId?: string;
  /** 跳过指定 Hub（例如正在走两阶段确认的当前 Hub 由确认事务落库） */
  skipHubUuids?: string[];
  nowMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ attempted: string[]; repaired: string[]; failed: string[]; fileCorrupt?: boolean }> {
  const nowMs = params.nowMs ?? Date.now();
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const file = loadSaveFloorsFile(params.dataDir);
  if (file.corrupt) return { attempted: [], repaired: [], failed: [], fileCorrupt: true };
  const key = saveKeyOf(params.saveInstanceId, params.saveGeneration);
  const rec = file.saves[key];
  if (!rec) return { attempted: [], repaired: [], failed: [] };
  const attempted: string[] = [];
  const repaired: string[] = [];
  const failed: string[] = [];
  let dirty = false;
  const timeoutMs = params.timeoutMs ?? 1800;
  const readFloor = (hubDir: string, hubUuid: string): { reachable: boolean; dbFloor: number; pendingFloorSeq: number; hasPendingConfirmation?: boolean } => {
    const dbPath = join(hubDir, 'duo-hub.sqlite');
    if (!existsSync(dbPath)) return { reachable: false, dbFloor: 0, pendingFloorSeq: 0 };
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 800;');
      const row = db.prepare(
        'SELECT COALESCE(MAX(min_receipt_seq), 0) AS m, COALESCE(MAX(pending_floor_seq), 0) AS p FROM duo_coop_save_floors WHERE save_instance_id = ? AND save_generation = ?',
      ).get(params.saveInstanceId, params.saveGeneration) as { m?: number; p?: number } | undefined;
      let hasPendingConfirmation = false;
      try {
        const pend = db.prepare('SELECT COUNT(*) c FROM duo_coop_pending_sync WHERE save_instance_id = ? AND save_generation = ?')
          .get(params.saveInstanceId, params.saveGeneration) as { c?: number } | undefined;
        hasPendingConfirmation = Number(pend?.c || 0) > 0;
      } catch { /* table absent */ }
      return { reachable: true, dbFloor: Number(row?.m ?? 0), pendingFloorSeq: Number(row?.p ?? 0), hasPendingConfirmation };
    } catch {
      return { reachable: false, dbFloor: 0, pendingFloorSeq: 0, hasPendingConfirmation: false };
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  };
  const skipSet = new Set(Array.isArray(params.skipHubUuids) ? params.skipHubUuids : []);
  const desiredFloor = Math.max(rec.globalConfirmedFloor || 0, rec.pendingFloor || 0);
  for (const entry of Object.values(rec.hubs)) {
    if (skipSet.has(entry.hubUuid)) continue;
    const hubDir = entry.hubDir || (entry.hubUuid === params.currentHubUuid ? params.currentHubDir : '');
    if (!hubDir) continue;
    const floorInfo = readFloor(hubDir, entry.hubUuid);
    if (!floorInfo.reachable || floorInfo.hasPendingConfirmation) continue;
    const target = Math.max(entry.confirmedFloor || 0, entry.pendingFloor || 0, floorInfo.dbFloor, desiredFloor);
    const needRepair = (entry.pendingFloor || 0) > 0 || floorInfo.pendingFloorSeq > 0 || target > floorInfo.dbFloor;
    if (!needRepair) continue;
    attempted.push(entry.hubUuid);
    try {
      const lockPath = join(hubDir, 'hub.lock');
      if (!existsSync(lockPath)) throw new Error('missing hub.lock');
      const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as { port?: number; token?: string };
      if (!lock?.port || !lock?.token) throw new Error('invalid hub.lock');
      const baseUrl = `http://127.0.0.1:${Number(lock.port)}`;
      const authHeaders = { authorization: `Bearer ${lock.token}`, 'content-type': 'application/json' };
      const regRes = await fetchImpl(`${baseUrl}/api/coop/session/register`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          petId: params.selfPetId || 'duo-floor-repair',
          runtimeInstanceId: 'duo-floor-repair',
          dataDirHash: 'floor-repair',
          duoProtocolVersion: 2,
          lifeCapabilities: { coopProtocolVersion: 2, supportsPreauth: true, supportsDualTrackAuth: true, supportsSaveFloor: true },
          saveInstanceId: params.saveInstanceId,
          saveGeneration: params.saveGeneration,
          nowMs,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!regRes.ok) throw new Error(`register HTTP ${regRes.status}`);
      const regJson = await regRes.json() as { sessionToken?: string };
      if (!regJson?.sessionToken) throw new Error('missing sessionToken');
      const syncRes = await fetchImpl(`${baseUrl}/api/coop/floor-sync`, {
        method: 'POST',
        headers: { ...authHeaders, 'x-duo-session': regJson.sessionToken },
        body: JSON.stringify({
          saveInstanceId: params.saveInstanceId,
          saveGeneration: params.saveGeneration,
          minReceiptSeq: target,
          originHubUuid: entry.hubUuid,
          nowMs,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!syncRes.ok) throw new Error(`floor-sync HTTP ${syncRes.status}`);
      const syncJson = await syncRes.json() as { ok?: boolean; effectiveFloor?: number };
      if (!syncJson?.ok || Number(syncJson.effectiveFloor || 0) < target) throw new Error('floor-sync not effective');
      entry.confirmedFloor = Math.max(entry.confirmedFloor || 0, target);
      entry.pendingFloor = 0;
      entry.lastVerifiedAtMs = nowMs;
      dirty = true;
      repaired.push(entry.hubUuid);
    } catch {
      failed.push(entry.hubUuid);
    }
  }
  if (dirty) {
    rec.globalConfirmedFloor = Math.max(
      rec.globalConfirmedFloor || 0,
      ...Object.values(rec.hubs).map((h) => Math.max(h.confirmedFloor || 0, 0)),
    );
    rec.pendingFloor = Object.values(rec.hubs).reduce((m, h) => Math.max(m, h.pendingFloor || 0), 0);
    rec.updatedAtMs = nowMs;
    file.updatedAtMs = nowMs;
    saveSaveFloorsFile(params.dataDir, file);
  }
  return { attempted, repaired, failed };
}

export function loadPendingIntents(dataDir: string): CoopPendingIntent[] {
  const fp = join(dataDir, COOP_PENDING_INTENTS_FILE);
  if (!existsSync(fp)) return [];
  try {
    const raw = JSON.parse(readFileSync(fp, 'utf8')) as { intents?: CoopPendingIntent[] };
    return Array.isArray(raw?.intents) ? raw.intents : [];
  } catch {
    return [];
  }
}

export function savePendingIntents(dataDir: string, intents: CoopPendingIntent[]): string {
  const fp = join(dataDir, COOP_PENDING_INTENTS_FILE);
  mkdirSync(dirname(fp), { recursive: true });
  writeFileAtomic(
    fp,
    JSON.stringify({ protocolVersion: 2, schemaVersion: 1, updatedAtMs: Date.now(), intents }, null, 2),
  );
  return fp;
}

export function upsertPendingIntent(dataDir: string, intent: CoopPendingIntent): void {
  const list = loadPendingIntents(dataDir);
  const idx = list.findIndex(
    (x) =>
      x.originHubUuid === intent.originHubUuid &&
      x.sourceSaveInstanceId === intent.sourceSaveInstanceId &&
      x.sourceSaveGeneration === intent.sourceSaveGeneration &&
      x.clientRequestId === intent.clientRequestId,
  );
  if (idx >= 0) {
    const prev = list[idx]!;
    const merged: Record<string, unknown> = { ...prev, ...intent };
    // 首次持久记录起不可改写原发起事实：只允许补齐空字段，绝不覆盖已落库值
    const locked: Array<keyof CoopPendingIntent> = [
      'createdAtMs', 'originHubUuid', 'originHubDir', 'roomUuid', 'roomGeneration',
      'sourceSaveInstanceId', 'sourceSaveGeneration', 'clientRequestId',
      'actionType', 'params', 'paramsHash', 'trustedAmountCents', 'serviceDate',
      'leaseId', 'initiatorDuoId', 'initiatorSaveId', 'initiatorSaveGen',
      'targetDuoId', 'targetSaveId', 'targetSaveGen', 'preauthId', 'targetPreauthId',
    ];
    for (const k of locked) {
      const pv = (prev as unknown as Record<string, unknown>)[k];
      const hasPrev = pv !== undefined && pv !== null && pv !== '';
      if (hasPrev) merged[k as string] = pv;
      else if ((intent as unknown as Record<string, unknown>)[k] === undefined) delete merged[k as string];
    }
    for (const k of Object.keys(merged)) {
      if (merged[k] === undefined) delete merged[k];
    }
    list[idx] = merged as unknown as CoopPendingIntent;
  } else {
    const clean: Record<string, unknown> = { ...intent };
    for (const k of Object.keys(clean)) if (clean[k] === undefined) delete clean[k];
    list.push(clean as unknown as CoopPendingIntent);
  }
  savePendingIntents(dataDir, list.slice(-200));
}

export function removePendingIntent(
  dataDir: string,
  key: { originHubUuid: string; sourceSaveInstanceId: string; sourceSaveGeneration: number; clientRequestId: string },
): void {
  const list = loadPendingIntents(dataDir).filter(
    (x) =>
      !(
        x.originHubUuid === key.originHubUuid &&
        x.sourceSaveInstanceId === key.sourceSaveInstanceId &&
        x.sourceSaveGeneration === key.sourceSaveGeneration &&
        x.clientRequestId === key.clientRequestId
      ),
  );
  savePendingIntents(dataDir, list);
}

export function loadDailyUsage(dataDir: string): CoopDailyUsageEntry[] {
  const fp = join(dataDir, COOP_DAILY_USAGE_FILE);
  if (!existsSync(fp)) return [];
  try {
    const raw = JSON.parse(readFileSync(fp, 'utf8')) as { entries?: CoopDailyUsageEntry[] };
    return Array.isArray(raw?.entries) ? raw.entries : [];
  } catch {
    return [];
  }
}

export function recordDailyUsage(dataDir: string, entries: CoopDailyUsageEntry[]): void {
  if (!entries.length) return;
  const list = loadDailyUsage(dataDir);
  for (const e of entries) {
    if (!e || !e.opId || !e.saveInstanceId || !e.serviceDate || !e.bucket) continue;
    const idx = list.findIndex((x) => x.opId === e.opId && x.bucket === e.bucket);
    if (idx >= 0) list[idx] = e;
    else list.push(e);
  }
  const trimmed = list.slice(-1000);
  const fp = join(dataDir, COOP_DAILY_USAGE_FILE);
  mkdirSync(dirname(fp), { recursive: true });
  writeFileAtomic(fp, JSON.stringify({ protocolVersion: 2, schemaVersion: 1, updatedAtMs: Date.now(), entries: trimmed }, null, 2));
}

export function replaceDailyUsage(dataDir: string, entries: CoopDailyUsageEntry[]): void {
  const clean = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && e.opId && e.saveInstanceId && e.serviceDate && e.bucket)
    .slice(-1000);
  const fp = join(dataDir, COOP_DAILY_USAGE_FILE);
  mkdirSync(dirname(fp), { recursive: true });
  writeFileAtomic(fp, JSON.stringify({ protocolVersion: 2, schemaVersion: 1, updatedAtMs: Date.now(), entries: clean }, null, 2));
}

export function pruneDailyUsage(dataDir: string, terminalOpIds: Iterable<string>): void {
  const dead = new Set(terminalOpIds);
  if (!dead.size) return;
  const list = loadDailyUsage(dataDir);
  const next = list.filter((e) => !dead.has(e.opId));
  if (next.length === list.length) return;
  const fp = join(dataDir, COOP_DAILY_USAGE_FILE);
  mkdirSync(dirname(fp), { recursive: true });
  writeFileAtomic(fp, JSON.stringify({ protocolVersion: 2, schemaVersion: 1, updatedAtMs: Date.now(), entries: next }, null, 2));
}

/** 找出单条即超过批上限（无法安全上传、触发 413 风险）的回执。 */
export function findOversizedCoopReceipts(
  receipts: readonly CoopReceiptInput[],
  basePayload: Record<string, unknown> = {},
  maxBytes: number = COOP_UPLOAD_MAX_BYTES,
): CoopReceiptInput[] {
  const cap = Math.max(4096, Math.min(COOP_UPLOAD_MAX_BYTES, maxBytes));
  const baseOverhead = Buffer.byteLength(JSON.stringify({ ...basePayload, receipts: [] }), 'utf8') + 64;
  return receipts.filter((r) => baseOverhead + Buffer.byteLength(JSON.stringify(r), 'utf8') + 2 > cap);
}

/** 按 `<= 180 KiB` 切分待上传回执批次，防止触发本机 Hub 256 KiB HTTP 413。 */
export function batchCoopReceiptsForUpload(
  receipts: readonly CoopReceiptInput[],
  basePayload: Record<string, unknown> = {},
  maxBytes: number = COOP_UPLOAD_MAX_BYTES,
): CoopReceiptInput[][] {
  if (!receipts.length) return [];
  const cap = Math.max(4096, Math.min(COOP_UPLOAD_MAX_BYTES, maxBytes));
  const baseOverhead = Buffer.byteLength(JSON.stringify({ ...basePayload, receipts: [] }), 'utf8') + 64;
  const batches: CoopReceiptInput[][] = [];
  let cur: CoopReceiptInput[] = [];
  let curBytes = baseOverhead;

  for (const r of receipts) {
    const itemBytes = Buffer.byteLength(JSON.stringify(r), 'utf8') + 2;
    if (cur.length > 0 && curBytes + itemBytes > cap) {
      batches.push(cur);
      cur = [r];
      curBytes = baseOverhead + itemBytes;
    } else {
      cur.push(r);
      curBytes += itemBytes;
    }
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

export function writeDuoCoopActionsFile(
  dataDir: string,
  payload: {
    hubMeta: CoopHubMeta;
    selfPetId: string;
    tickets: CoopStageTicket[];
    effectiveFloor: number;
    reconcileHold: boolean;
    reconcileHoldReason?: string;
    ackedTicketIds?: string[];
    ackedSeqs?: number[];
    ackedReceipts?: Array<{ ticketId: string; receiptSeq: number | null }>;
    uploadError?: string;
    serviceDate?: string;
    updatedAtMs?: number;
    /** 权威共享租约投影（供 Life 首次执行前在仅文件桥场景复核租约是否已 DISSOLVED；缺省保持向后兼容） */
    leaseStatus?: string;
    leaseId?: string;
    leaseUpdatedAtMs?: number;
    leaseHubUuid?: string;
  },
): string {
  const fp = join(dataDir, COOP_ACTIONS_FILE);
  mkdirSync(dirname(fp), { recursive: true });
  const rawPairs = Array.isArray(payload.ackedReceipts)
    ? payload.ackedReceipts
    : (Array.isArray(payload.ackedTicketIds) ? payload.ackedTicketIds : []).map((ticketId, idx) => ({
        ticketId,
        receiptSeq: Array.isArray(payload.ackedSeqs) ? (payload.ackedSeqs[idx] ?? null) : null,
      }));
  const ackedReceipts = rawPairs
    .filter((p) => p && typeof p.ticketId === 'string' && p.ticketId)
    .map((p) => ({
      ticketId: p.ticketId,
      receiptSeq: Number.isFinite(Number(p.receiptSeq)) && Number(p.receiptSeq) > 0 ? Number(p.receiptSeq) : null,
    }));
  const ackedTicketIds = ackedReceipts.map((p) => p.ticketId);
  const ackedSeqs = ackedReceipts.map((p) => p.receiptSeq).filter((n): n is number => n !== null);
  writeFileAtomic(
    fp,
    JSON.stringify(
      {
        protocolVersion: COOP_PROTOCOL_VERSION,
        schemaVersion: COOP_SCHEMA_VERSION,
        updatedAtMs: payload.updatedAtMs ?? Date.now(),
        hubUuid: payload.hubMeta.hubUuid,
        roomUuid: payload.hubMeta.roomUuid,
        roomGeneration: payload.hubMeta.roomGeneration,
        selfPetId: payload.selfPetId,
        ...(payload.leaseStatus !== undefined ? { leaseStatus: payload.leaseStatus } : {}),
        ...(payload.leaseId !== undefined ? { leaseId: payload.leaseId } : {}),
        ...(payload.leaseUpdatedAtMs !== undefined ? { leaseUpdatedAtMs: payload.leaseUpdatedAtMs } : {}),
        ...(payload.leaseHubUuid !== undefined ? { leaseHubUuid: payload.leaseHubUuid } : {}),
        effectiveFloor: payload.effectiveFloor,
        reconcileHold: payload.reconcileHold,
        ...(payload.reconcileHoldReason ? { reconcileHoldReason: payload.reconcileHoldReason } : {}),
        ...(payload.uploadError ? { uploadError: payload.uploadError } : {}),
        ...(payload.serviceDate ? { serviceDate: payload.serviceDate } : {}),
        /** 已由 Hub 确认落库的回执（Life 据此从发件箱逐票裁剪并维护稀疏水位） */
        ackedTicketIds,
        ackedSeqs,
        ackedReceipts,
        tickets: payload.tickets,
      },
      null,
      2,
    ),
  );
  return fp;
}

export function readLocalCoopReceiptsFile(dataDir: string): {
  saveInstanceId: string;
  saveGeneration: number;
  stateSeq: number;
  receipts: CoopReceiptInput[];
} | null {
  if (!dataDir) return null;
  const fp = join(dataDir, COOP_RECEIPTS_FILE);
  if (!existsSync(fp)) return null;
  try {
    const raw = JSON.parse(readFileSync(fp, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    const saveInstanceId = String(raw.saveInstanceId || raw.saveId || raw.sourceSaveInstanceId || raw.instanceId || '').trim();
    const rawGen = raw.saveGeneration ?? raw.saveGen ?? raw.generation;
    const saveGeneration = Number.isInteger(Number(rawGen)) ? Number(rawGen) : 0;
    const rawSeq = raw.stateSeq ?? raw.mainStateSeq ?? raw.maxStateSeq ?? raw.seq;
    const stateSeq = Number.isFinite(Number(rawSeq)) ? Math.max(0, Math.floor(Number(rawSeq))) : 0;
    const receipts = Array.isArray(raw.receipts) ? (raw.receipts as CoopReceiptInput[]) : [];
    return { saveInstanceId, saveGeneration, stateSeq, receipts };
  } catch {
    return null;
  }
}

export function readLocalCoopGuardFile(dataDir: string): {
  saveInstanceId: string;
  saveGeneration: number;
  stateSeq: number;
} | null {
  if (!dataDir) return null;
  const fp = join(dataDir, COOP_GUARD_FILE);
  if (!existsSync(fp)) return null;
  try {
    const raw = JSON.parse(readFileSync(fp, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    const saveInstanceId = String(raw.saveInstanceId || raw.saveId || raw.sourceSaveInstanceId || raw.instanceId || '').trim();
    const rawGen = raw.saveGeneration ?? raw.saveGen ?? raw.generation;
    const saveGeneration = Number.isInteger(Number(rawGen)) ? Number(rawGen) : 0;
    const rawSeq = raw.stateSeq ?? raw.mainStateSeq ?? raw.maxStateSeq ?? raw.seq;
    const stateSeq = Number.isFinite(Number(rawSeq)) ? Math.max(0, Math.floor(Number(rawSeq))) : 0;
    if (!saveInstanceId) return null;
    return { saveInstanceId, saveGeneration, stateSeq };
  } catch {
    return null;
  }
}

export interface DuoPublicFridgeNoteMeta {
  noteId: string;
  targetPetId: string;
  eligible: boolean;
  authorKind: 'pet' | 'human';
  createdAtMs: number;
  expiresAtMs: number | null;
}

export interface DuoPublicFilePayload {
  protocolVersion: 2;
  schemaVersion: 1;
  updatedAtMs: number;
  mode: 'local' | 'cloud';
  selfPetId: string;
  partnerPetId: string;
  hubUuid?: string;
  roomUuid?: string;
  roomGeneration?: number;
  /** 未读冰箱贴结构化白名单（必含真实 expiresAtMs，严禁含正文原文） */
  unreadFridgeNotes: DuoPublicFridgeNoteMeta[];
  /** 室友病次结构化投影 */
  partnerSick: {
    isSick: boolean;
    sickEpisodeId?: string;
    sampledAtMs?: number;
  } | null;
  /** 纪要键 / 态 / 到期日白名单（无正文） */
  digests: {
    latestDigestId: number;
    pendingSecondCount: number;
    items: Array<{
      digestKey: string;
      tier: string;
      dueLocalDate: string | null;
    }>;
  };
  /** 待核/进行中协作单龄与阶段 */
  pendingCoopOps: Array<{
    opId: string;
    actionType: CoopActionType;
    state: CoopOpState;
    role: CoopExecutorRole;
    ageMs: number;
    createdAtMs: number;
    updatedAtMs: number;
  }>;
}

export function writeDuoPublicFile(dataDir: string, payload: DuoPublicFilePayload): string {
  const fp = join(dataDir, DUO_PUBLIC_FILE);
  mkdirSync(dirname(fp), { recursive: true });
  // 白名单序列化，严禁泄露任何便签原文/纪要正文/令牌/托管原件
  const clean: DuoPublicFilePayload = {
    protocolVersion: COOP_PROTOCOL_VERSION,
    schemaVersion: COOP_SCHEMA_VERSION,
    updatedAtMs: payload.updatedAtMs,
    mode: payload.mode,
    selfPetId: payload.selfPetId,
    partnerPetId: payload.partnerPetId,
    ...(payload.hubUuid ? { hubUuid: payload.hubUuid } : {}),
    ...(payload.roomUuid ? { roomUuid: payload.roomUuid } : {}),
    ...(payload.roomGeneration !== undefined ? { roomGeneration: payload.roomGeneration } : {}),
    unreadFridgeNotes: (payload.unreadFridgeNotes || []).map((n) => ({
      noteId: String(n.noteId),
      targetPetId: String(n.targetPetId),
      eligible: Boolean(n.eligible),
      authorKind: n.authorKind === 'human' ? 'human' : 'pet',
      createdAtMs: Number(n.createdAtMs) || 0,
      expiresAtMs: n.expiresAtMs !== null && n.expiresAtMs !== undefined && Number.isFinite(Number(n.expiresAtMs))
        ? Number(n.expiresAtMs)
        : null,
    })),
    partnerSick: payload.partnerSick
      ? {
          isSick: Boolean(payload.partnerSick.isSick),
          ...(payload.partnerSick.sickEpisodeId ? { sickEpisodeId: String(payload.partnerSick.sickEpisodeId) } : {}),
          ...(payload.partnerSick.sampledAtMs !== undefined ? { sampledAtMs: Number(payload.partnerSick.sampledAtMs), sickSampledAtMs: Number(payload.partnerSick.sampledAtMs) } : {}),
        }
      : null,
    digests: {
      latestDigestId: Number(payload.digests?.latestDigestId) || 0,
      pendingSecondCount: Number(payload.digests?.pendingSecondCount) || 0,
      items: (payload.digests?.items || []).slice(0, 20).map((d) => ({
        digestKey: String(d.digestKey),
        tier: String(d.tier),
        dueLocalDate: d.dueLocalDate ? String(d.dueLocalDate) : null,
      })),
    },
    pendingCoopOps: (payload.pendingCoopOps || []).slice(0, 30).map((o) => ({
      opId: String(o.opId),
      actionType: o.actionType,
      state: o.state,
      role: o.role,
      ageMs: Math.max(0, Number(o.ageMs) || 0),
      createdAtMs: Number(o.createdAtMs) || 0,
      updatedAtMs: Number(o.updatedAtMs) || 0,
    })),
  };
  writeFileAtomic(fp, JSON.stringify(clean, null, 2));
  return fp;
}

export function initCoopTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS duo_hub_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      hub_uuid TEXT NOT NULL,
      room_uuid TEXT NOT NULL,
      room_generation INTEGER NOT NULL DEFAULT 1,
      protocol_version INTEGER NOT NULL DEFAULT 2,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS duo_hub_sessions (
      session_token TEXT PRIMARY KEY,
      pet_id TEXT NOT NULL,
      runtime_instance_id TEXT NOT NULL,
      data_dir_hash TEXT NOT NULL,
      duo_protocol_version INTEGER NOT NULL DEFAULT 2,
      life_capabilities_json TEXT NOT NULL DEFAULT '{}',
      save_instance_id TEXT NOT NULL DEFAULT '',
      save_generation INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_duo_hub_sessions_pet ON duo_hub_sessions(pet_id, updated_at_ms DESC);

    CREATE TABLE IF NOT EXISTS duo_coop_ops (
      op_id TEXT PRIMARY KEY,
      origin_hub_uuid TEXT NOT NULL,
      room_uuid TEXT NOT NULL,
      room_generation INTEGER NOT NULL,
      lease_id TEXT NOT NULL,
      source_save_instance_id TEXT NOT NULL,
      source_save_generation INTEGER NOT NULL,
      client_request_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      params_json TEXT NOT NULL,
      params_hash TEXT NOT NULL,
      initiator_duo_id TEXT NOT NULL,
      initiator_save_id TEXT NOT NULL,
      initiator_save_gen INTEGER NOT NULL,
      target_duo_id TEXT NOT NULL,
      target_save_id TEXT NOT NULL,
      target_save_gen INTEGER NOT NULL,
      service_date TEXT NOT NULL,
      target_service_date TEXT NOT NULL DEFAULT '',
      external_helper_reward INTEGER NOT NULL DEFAULT 0,
      helper_reward_date TEXT NOT NULL DEFAULT '',
      trusted_amount_cents INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      in_published_at_ms INTEGER,
      in_never_published INTEGER NOT NULL DEFAULT 0,
      out_deadline_ms INTEGER,
      in_deadline_ms INTEGER,
      escrow_payload_json TEXT,
      escrow_digest TEXT,
      target_proof_json TEXT,
      work_done_count INTEGER NOT NULL DEFAULT 0,
      reward_capped INTEGER NOT NULL DEFAULT 0,
      frozen_from_state TEXT,
      frozen_reason TEXT,
      frozen_evidence_json TEXT,
      terminal_reason TEXT,
      seal_proof_json TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      UNIQUE(source_save_instance_id, source_save_generation, client_request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_duo_coop_ops_state ON duo_coop_ops(state, updated_at_ms DESC);

    CREATE TABLE IF NOT EXISTS duo_coop_preauth_links (
      preauth_key TEXT NOT NULL UNIQUE,
      op_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('initiator', 'target')),
      preauth_id TEXT NOT NULL DEFAULT '',
      origin_hub_uuid TEXT NOT NULL,
      room_uuid TEXT NOT NULL,
      room_generation INTEGER NOT NULL,
      lease_id TEXT NOT NULL,
      source_save_instance_id TEXT NOT NULL,
      source_save_generation INTEGER NOT NULL,
      client_request_id TEXT NOT NULL,
      executor_duo_id TEXT NOT NULL,
      executor_save_id TEXT NOT NULL,
      executor_save_gen INTEGER NOT NULL,
      envelope_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'BOUND',
      released_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      UNIQUE(op_id, role)
    );
    CREATE INDEX IF NOT EXISTS idx_duo_coop_preauth_op ON duo_coop_preauth_links(op_id, role);

    CREATE TABLE IF NOT EXISTS duo_coop_stage_outbox (
      ticket_id TEXT PRIMARY KEY,
      op_id TEXT,
      stage TEXT NOT NULL,
      executor_role TEXT NOT NULL CHECK (executor_role IN ('initiator', 'target')),
      executor_duo_id TEXT NOT NULL,
      executor_save_id TEXT NOT NULL,
      executor_save_gen INTEGER NOT NULL,
      preauth_key TEXT,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      delivered_at_ms INTEGER,
      delivery_unknown INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_duo_coop_outbox_exec ON duo_coop_stage_outbox(executor_duo_id, status, created_at_ms ASC);
    CREATE INDEX IF NOT EXISTS idx_duo_coop_outbox_op ON duo_coop_stage_outbox(op_id, stage, status);

    CREATE TABLE IF NOT EXISTS duo_coop_daily_limits (
      limit_key TEXT PRIMARY KEY,
      save_instance_id TEXT NOT NULL,
      save_generation INTEGER NOT NULL,
      service_date TEXT NOT NULL,
      bucket TEXT NOT NULL,
      op_id TEXT NOT NULL,
      amount INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_duo_coop_limits_lookup ON duo_coop_daily_limits(save_instance_id, save_generation, service_date, bucket, status);

    CREATE TABLE IF NOT EXISTS duo_coop_save_floors (
      save_instance_id TEXT NOT NULL,
      save_generation INTEGER NOT NULL,
      origin_hub_uuid TEXT NOT NULL,
      min_receipt_seq INTEGER NOT NULL DEFAULT 0,
      pending_floor_seq INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (save_instance_id, save_generation, origin_hub_uuid)
    );

    CREATE TABLE IF NOT EXISTS duo_coop_receipt_acks (
      save_instance_id TEXT NOT NULL,
      save_generation INTEGER NOT NULL,
      receipt_seq INTEGER NOT NULL,
      ticket_id TEXT NOT NULL,
      acked_at_ms INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      fingerprint TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (save_instance_id, save_generation, receipt_seq)
    );

    CREATE TABLE IF NOT EXISTS duo_coop_save_holds (
      save_instance_id TEXT NOT NULL,
      save_generation INTEGER NOT NULL,
      kind TEXT NOT NULL,
      reason TEXT NOT NULL,
      evidence_json TEXT,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (save_instance_id, save_generation)
    );

    CREATE TABLE IF NOT EXISTS duo_coop_external_usage (
      pet_id TEXT NOT NULL,
      save_instance_id TEXT NOT NULL,
      save_generation INTEGER NOT NULL,
      entries_json TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (pet_id, save_instance_id, save_generation)
    );

    CREATE TABLE IF NOT EXISTS duo_coop_pending_sync (
      pending_id TEXT PRIMARY KEY,
      session_token TEXT NOT NULL,
      pet_id TEXT NOT NULL,
      save_instance_id TEXT NOT NULL,
      save_generation INTEGER NOT NULL,
      reported_state_seq INTEGER NOT NULL DEFAULT 0,
      current_service_date TEXT,
      receipts_json TEXT NOT NULL,
      legacy_check_json TEXT,
      now_ms INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
  `);

  // 旧库迁移（可中断续跑）：为既有 outbox 补齐投递时间列；旧表既有 out/in 票投递史不可考，
  // 单独用迁移标记记录“已完成保守回填”，不能仅凭列存在判定已完成；结构/回填/标记同事务。
  // 写锁/瞬时 IO 失败先回滚重试；仍失败则抛出阻止 Hub 打开账务（绝不吞错后继续发牌/VOID/ACK/清理），
  // 下次启动只要标记未落盘就会重新进入同一事务，已完成则直接跳过。
  db.exec('CREATE TABLE IF NOT EXISTS duo_coop_migrations (name TEXT PRIMARY KEY, applied_at_ms INTEGER NOT NULL)');
  for (let attempt = 0; ; attempt += 1) {
    const migrated = db.prepare('SELECT 1 AS x FROM duo_coop_migrations WHERE name = ?').get('stage_outbox_delivery_unknown_v1');
    if (migrated) break;
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        const cols = db.prepare('PRAGMA table_info(duo_coop_stage_outbox)').all() as Array<{ name?: string }>;
        if (!cols.some((c) => c.name === 'delivered_at_ms')) {
          db.exec('ALTER TABLE duo_coop_stage_outbox ADD COLUMN delivered_at_ms INTEGER');
        }
        if (!cols.some((c) => c.name === 'delivery_unknown')) {
          db.exec('ALTER TABLE duo_coop_stage_outbox ADD COLUMN delivery_unknown INTEGER NOT NULL DEFAULT 0');
        }
        // 迁移标记未落盘即视为旧行回填未完成：对既有缺投递时间的 out/in 行保守标记未知（可重复执行且只执行一次）
        db.exec("UPDATE duo_coop_stage_outbox SET delivery_unknown = 1 WHERE stage IN ('out','in') AND delivered_at_ms IS NULL");
        db.prepare('INSERT OR REPLACE INTO duo_coop_migrations (name, applied_at_ms) VALUES (?, ?)')
          .run('stage_outbox_delivery_unknown_v1', Date.now());
        db.exec('COMMIT');
        break;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    } catch (err) {
      if (attempt >= 2) throw err;
      // 让持锁的短事务完成释放；下一次重试仍从标记与列现状重新判定，可中断续跑
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    }
  }
  try {
    const opCols = db.prepare('PRAGMA table_info(duo_coop_ops)').all() as Array<{ name?: string }>;
    if (!opCols.some((c) => c.name === 'target_service_date')) {
      db.exec("ALTER TABLE duo_coop_ops ADD COLUMN target_service_date TEXT NOT NULL DEFAULT ''");
    }
    if (!opCols.some((c) => c.name === 'external_helper_reward')) {
      db.exec('ALTER TABLE duo_coop_ops ADD COLUMN external_helper_reward INTEGER NOT NULL DEFAULT 0');
    }
  } catch { /* ignore */ }
  try {
    const ackCols = db.prepare('PRAGMA table_info(duo_coop_receipt_acks)').all() as Array<{ name?: string }>;
    if (!ackCols.some((c) => c.name === 'status')) {
      db.exec("ALTER TABLE duo_coop_receipt_acks ADD COLUMN status TEXT NOT NULL DEFAULT ''");
    }
    if (!ackCols.some((c) => c.name === 'fingerprint')) {
      db.exec("ALTER TABLE duo_coop_receipt_acks ADD COLUMN fingerprint TEXT NOT NULL DEFAULT ''");
    }
  } catch { /* ignore */ }

  const now = Date.now();
  const metaRow = db.prepare('SELECT id FROM duo_hub_meta WHERE id = 1').get();
  if (!metaRow) {
    db.prepare(
      'INSERT INTO duo_hub_meta (id, hub_uuid, room_uuid, room_generation, protocol_version, created_at_ms, updated_at_ms) VALUES (1, ?, ?, 1, 2, ?, ?)',
    ).run(`hub_${randomUUID()}`, `room_${randomUUID()}`, now, now);
  }
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToOp(r: Record<string, unknown> | undefined): CoopOpRecord | null {
  if (!r) return null;
  return {
    opId: String(r.op_id),
    originHubUuid: String(r.origin_hub_uuid),
    roomUuid: String(r.room_uuid),
    roomGeneration: Number(r.room_generation) || 1,
    leaseId: String(r.lease_id),
    sourceSaveInstanceId: String(r.source_save_instance_id),
    sourceSaveGeneration: Number(r.source_save_generation) || 0,
    clientRequestId: String(r.client_request_id),
    actionType: String(r.action_type) as CoopActionType,
    params: parseJsonSafe<Record<string, unknown>>(r.params_json, {}),
    paramsHash: String(r.params_hash),
    initiatorDuoId: String(r.initiator_duo_id),
    initiatorSaveId: String(r.initiator_save_id),
    initiatorSaveGen: Number(r.initiator_save_gen) || 0,
    targetDuoId: String(r.target_duo_id),
    targetSaveId: String(r.target_save_id),
    targetSaveGen: Number(r.target_save_gen) || 0,
    serviceDate: String(r.service_date),
    targetServiceDate: String(r.target_service_date || r.service_date || ''),
    externalHelperRewardCount: Number(r.external_helper_reward) || 0,
    helperRewardDate: String(r.helper_reward_date || r.service_date),
    trustedAmountCents: Number(r.trusted_amount_cents) || 0,
    state: String(r.state) as CoopOpState,
    version: Number(r.version) || 1,
    inPublishedAtMs: r.in_published_at_ms !== null && r.in_published_at_ms !== undefined ? Number(r.in_published_at_ms) : null,
    inNeverPublished: Number(r.in_never_published) === 1,
    outDeadlineMs: r.out_deadline_ms !== null && r.out_deadline_ms !== undefined ? Number(r.out_deadline_ms) : null,
    inDeadlineMs: r.in_deadline_ms !== null && r.in_deadline_ms !== undefined ? Number(r.in_deadline_ms) : null,
    escrowPayload: parseJsonSafe<Record<string, unknown> | null>(r.escrow_payload_json, null),
    escrowDigest: r.escrow_digest ? String(r.escrow_digest) : null,
    targetProof: parseJsonSafe<Record<string, unknown> | null>(r.target_proof_json, null),
    workDoneCount: Number(r.work_done_count) || 0,
    rewardCapped: Number(r.reward_capped) === 1,
    frozenFromState: r.frozen_from_state ? (String(r.frozen_from_state) as CoopOpState) : null,
    frozenReason: r.frozen_reason ? String(r.frozen_reason) : null,
    frozenEvidence: parseJsonSafe<Record<string, unknown> | null>(r.frozen_evidence_json, null),
    terminalReason: r.terminal_reason ? String(r.terminal_reason) : null,
    sealProof: parseJsonSafe<CoopSealProof | null>(r.seal_proof_json, null),
    createdAtMs: Number(r.created_at_ms) || 0,
    updatedAtMs: Number(r.updated_at_ms) || 0,
  };
}

interface ActiveLeaseRow {
  lease_id: string;
  proposer_pet_id: string;
  partner_pet_id: string;
  status: string;
  dissolved_at_ms: number | null;
}

export class DuoCoopEngine {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    initCoopTables(db);
  }

  private withTx<T>(fn: () => T): T {
    return withSqliteBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const out = fn();
        this.db.exec('COMMIT;');
        return out;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // ignore
        }
        throw err;
      }
    });
  }

  getHubMeta(): CoopHubMeta {
    const r = this.db.prepare('SELECT * FROM duo_hub_meta WHERE id = 1').get() as Record<string, unknown>;
    return {
      hubUuid: String(r.hub_uuid),
      roomUuid: String(r.room_uuid),
      roomGeneration: Number(r.room_generation) || 1,
      protocolVersion: 2,
      createdAtMs: Number(r.created_at_ms) || 0,
      updatedAtMs: Number(r.updated_at_ms) || 0,
    };
  }

  bumpRoomGeneration(nowMs = Date.now()): CoopHubMeta {
    return this.withTx(() => {
      this.db.prepare('UPDATE duo_hub_meta SET room_generation = room_generation + 1, updated_at_ms = ? WHERE id = 1').run(nowMs);
      return this.getHubMeta();
    });
  }

  registerSession(input: {
    petId: string;
    runtimeInstanceId: string;
    dataDirHash: string;
    duoProtocolVersion?: number;
    lifeCapabilities?: CoopLifeCapabilities;
    saveInstanceId?: string;
    saveGeneration?: number;
    nowMs?: number;
  }): CoopHubSession & { hubMeta: CoopHubMeta } {
    const petId = String(input.petId || '').trim();
    if (!petId) throw new CoopError('COOP_INVALID_PET', 'petId 不能为空。', 400);
    const runtimeInstanceId = String(input.runtimeInstanceId || '').trim() || randomUUID();
    const dataDirHash = String(input.dataDirHash || '').trim() || createHash('sha256').update(petId).digest('hex').slice(0, 16);
    const duoProtocolVersion = Number.isInteger(Number(input.duoProtocolVersion)) ? Number(input.duoProtocolVersion) : 2;
    const lifeCapabilities = input.lifeCapabilities && typeof input.lifeCapabilities === 'object' ? input.lifeCapabilities : {};
    const saveInstanceId = String(input.saveInstanceId || '').trim();
    const saveGeneration = Number.isInteger(Number(input.saveGeneration)) ? Number(input.saveGeneration) : 0;
    if (!saveInstanceId || saveGeneration < 1) {
      throw new CoopError('COOP_SAVE_IDENTITY_MISSING', '登记会话必须携带稳定的 saveInstanceId 与 saveGeneration（>=1），禁止以空身份接入。', 400);
    }
    const nowMs = input.nowMs ?? Date.now();
    const sessionToken = `cs_${randomBytes(24).toString('hex')}`;

    return this.withTx(() => {
      this.db
        .prepare(
          `INSERT INTO duo_hub_sessions (
            session_token, pet_id, runtime_instance_id, data_dir_hash, duo_protocol_version,
            life_capabilities_json, save_instance_id, save_generation, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sessionToken,
          petId,
          runtimeInstanceId,
          dataDirHash,
          duoProtocolVersion,
          JSON.stringify(lifeCapabilities),
          saveInstanceId,
          saveGeneration,
          nowMs,
          nowMs,
        );
      return {
        sessionToken,
        petId,
        runtimeInstanceId,
        dataDirHash,
        duoProtocolVersion,
        lifeCapabilities,
        saveInstanceId,
        saveGeneration,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        hubMeta: this.getHubMeta(),
      };
    });
  }

  resolveSession(sessionToken: string): CoopHubSession | null {
    const tok = String(sessionToken || '').trim();
    if (!tok) return null;
    const r = this.db.prepare('SELECT * FROM duo_hub_sessions WHERE session_token = ?').get(tok) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      sessionToken: String(r.session_token),
      petId: String(r.pet_id),
      runtimeInstanceId: String(r.runtime_instance_id),
      dataDirHash: String(r.data_dir_hash),
      duoProtocolVersion: Number(r.duo_protocol_version) || 1,
      lifeCapabilities: parseJsonSafe<CoopLifeCapabilities>(r.life_capabilities_json, {}),
      saveInstanceId: String(r.save_instance_id || ''),
      saveGeneration: Number(r.save_generation) || 0,
      createdAtMs: Number(r.created_at_ms) || 0,
      updatedAtMs: Number(r.updated_at_ms) || 0,
    };
  }

  getLatestSessionForPet(petId: string): CoopHubSession | null {
    const r = this.db
      .prepare('SELECT * FROM duo_hub_sessions WHERE pet_id = ? ORDER BY updated_at_ms DESC, rowid DESC LIMIT 1')
      .get(petId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return this.resolveSession(String(r.session_token));
  }

  /** 映射既有 `shared_leases` 表并严格校验大写 `'ACTIVE'` 枚举（未解约、未过期）。 */
  private getActiveSharedLeaseForPair(petA: string, petB: string): ActiveLeaseRow | null {
    const row = this.db
      .prepare(
        `SELECT lease_id, proposer_pet_id, partner_pet_id, status, dissolved_at_ms
         FROM shared_leases
         WHERE status = 'ACTIVE'
           AND (dissolved_at_ms IS NULL OR dissolved_at_ms = 0)
           AND ((proposer_pet_id = ? AND partner_pet_id = ?) OR (proposer_pet_id = ? AND partner_pet_id = ?))
         ORDER BY updated_at_ms DESC LIMIT 1`,
      )
      .get(petA, petB, petB, petA) as ActiveLeaseRow | undefined;
    return row ?? null;
  }

  private isLeaseStillActive(leaseId: string, petA: string, petB: string): boolean {
    const row = this.db
      .prepare(
        `SELECT lease_id FROM shared_leases
         WHERE lease_id = ? AND status = 'ACTIVE'
           AND (dissolved_at_ms IS NULL OR dissolved_at_ms = 0)
           AND ((proposer_pet_id = ? AND partner_pet_id = ?) OR (proposer_pet_id = ? AND partner_pet_id = ?))
         LIMIT 1`,
      )
      .get(leaseId, petA, petB, petB, petA);
    return Boolean(row);
  }

  /** 五方能力硬闸：Hub v2 + 双 Duo v2 + 双 Life v2 全能力位 + 当前投影仍为 v2 桥接（防热降级/基线替换）。 */
  private assertFivePartyCapabilities(
    initiatorSession: CoopHubSession,
    targetDuoId: string,
    _initiatorSaveId?: string,
    _initiatorSaveGen?: number,
    _targetSaveId?: string,
    _targetSaveGen?: number,
  ): void {
    const meta = this.getHubMeta();
    if (meta.protocolVersion < 2) {
      throw new CoopError('COOP_CAPABILITY_MISSING', '本机 Hub 协议版本低于 v2，禁止新建协作单。', 409);
    }
    const capsComplete = (caps: CoopLifeCapabilities | undefined): boolean => Boolean(
      Number(caps?.coopProtocolVersion || 0) >= 2
      && caps?.supportsPreauth === true
      && caps?.supportsDualTrackAuth === true
      && caps?.supportsSaveFloor === true,
    );
    const readPet = (petId: string): Record<string, unknown> | null => {
      try {
        const row = this.db.prepare('SELECT json FROM pets WHERE pet_id = ?').get(petId) as { json?: string } | undefined;
        return row?.json ? JSON.parse(row.json) as Record<string, unknown> : null;
      } catch {
        return null;
      }
    };
    const initPet = readPet(initiatorSession.petId);
    if (
      initiatorSession.duoProtocolVersion < 2
      || !capsComplete(initiatorSession.lifeCapabilities)
      || initPet?.duoCoopV2 !== true
    ) {
      throw new CoopError('COOP_INITIATOR_CAP_MISSING', '发起方 Duo 或 Life 尚未就绪 v2 协作能力。', 409);
    }
    const targetSession = this.getLatestSessionForPet(targetDuoId);
    const targetPet = readPet(targetDuoId);
    if (
      !targetSession
      || targetSession.duoProtocolVersion < 2
      || !capsComplete(targetSession.lifeCapabilities)
      || targetPet?.duoCoopV2 !== true
    ) {
      throw new CoopError('COOP_TARGET_CAP_MISSING', '室友侧 Duo 或 Life 尚未就绪 v2 协作能力。', 409);
    }
  }

  private assertHelpPetCompanionEnabled(initiatorSession: CoopHubSession, targetDuoId: string): void {
    if (initiatorSession.lifeCapabilities?.supportsHelpPet === false) {
      throw new CoopError('COOP_CAPABILITY_MISSING', '发起方 Life 伴宠模块已关闭，禁止代照宠物。', 409);
    }
    const ts = this.getLatestSessionForPet(targetDuoId);
    if (ts && ts.lifeCapabilities?.supportsHelpPet === false) {
      throw new CoopError('COOP_CAPABILITY_MISSING', '目标方 Life 伴宠模块已关闭，禁止接受代照宠物。', 409);
    }
  }

  /** 互助类首次执行硬守卫：双方同城、清醒、严格居家（以当前 Hub 投影为准）。 */
  private helpAvailabilityIssueInTx(initiatorDuoId: string, targetDuoId: string): { code: string; reason: string } | null {
    const readPet = (petId: string): Record<string, unknown> | null => {
      const row = this.db.prepare('SELECT json FROM pets WHERE pet_id = ?').get(petId) as { json?: string } | undefined;
      if (!row?.json) return null;
      try { return JSON.parse(row.json) as Record<string, unknown>; } catch { return null; }
    };
    const a = readPet(initiatorDuoId);
    const b = readPet(targetDuoId);
    if (!a || !b) return { code: 'COOP_TARGET_UNAVAILABLE', reason: '同桌/互助双方投影未就绪，暂不能发起或执行协作。' };
    const townOf = (p: Record<string, unknown>) => String(p.townId || '').trim() || String(p.lifeCity || '').trim().replace(/市$/, '');
    const sameCity = Boolean(townOf(a)) && townOf(a) === townOf(b);
    if (!sameCity) return { code: 'COOP_CITY_MISMATCH', reason: '同桌/互助需要双方当前同城（以 Hub 投影真实所在地为准）。' };
    const homeAwake = (p: Record<string, unknown>) => p.atHome === true && p.isSleeping !== true && String(p.journeyPhase || '') !== 'traveling' && String(p.journeyPhase || '') !== 'staying';
    if (!homeAwake(b)) return { code: 'COOP_TARGET_NOT_AT_HOME', reason: '目标室友当前不满足严格居家且清醒，暂不能接受同桌/互助。' };
    if (!homeAwake(a)) return { code: 'COOP_INITIATOR_NOT_AT_HOME', reason: '发起方当前不满足严格居家且清醒，暂不能发起同桌/提供上门互助。' };
    return null;
  }

  private assertHelpAvailabilityInTx(initiatorDuoId: string, targetDuoId: string, label: 'prepare' | 'create' | 'exec'): void {
    const issue = this.helpAvailabilityIssueInTx(initiatorDuoId, targetDuoId);
    if (issue) throw new CoopError(issue.code, issue.reason, 409);
    void label;
  }

  private isLeaseActiveForOpInTx(op: CoopOpRecord): boolean {
    return this.isLeaseStillActive(op.leaseId, op.initiatorDuoId, op.targetDuoId);
  }

  private isCapsEligibleForOpInTx(op: CoopOpRecord): boolean {
    if (!this.isPartyV2CapableInTx(op.initiatorDuoId) || !this.isPartyV2CapableInTx(op.targetDuoId)) return false;
    if (op.actionType === 'help_pet') {
      const sa = this.getLatestSessionForPet(op.initiatorDuoId);
      const sb = this.getLatestSessionForPet(op.targetDuoId);
      if (sa?.lifeCapabilities?.supportsHelpPet === false || sb?.lifeCapabilities?.supportsHelpPet === false) return false;
    }
    return true;
  }

  private isPreExecutionEligibleInTx(op: CoopOpRecord): boolean {
    if (!this.isLeaseActiveForOpInTx(op)) return false;
    if (!this.isCapsEligibleForOpInTx(op)) return false;
    if (isHelpCoopAction(op.actionType) || op.actionType === 'share_meal') {
      if (this.helpAvailabilityIssueInTx(op.initiatorDuoId, op.targetDuoId)) return false;
    }
    return true;
  }

  /**
   * 首次执行票交付前分阶段核验：未交付执行票的失效单不得启动新业务。
   * - OUT_PENDING 尚未交付 out：租约/能力/可用性失效 → 作废释额；
   * - IN_PENDING 尚未交付 in：转移类已有源扣 → 直接进入退款核对（不盲退、不落地目标）；互助类 → 作废释额；
   * - 已交付执行票（含迟回报/历史结算）不受此函数影响，按既有证据收敛。
   */
  private enforceFirstExecutionEligibilityInTx(saveId: string, saveGen: number, nowMs: number): void {
    const rows = this.db
      .prepare(
        `SELECT * FROM duo_coop_ops
         WHERE state IN ('OUT_PENDING','IN_PENDING')
           AND ((initiator_save_id = ? AND initiator_save_gen = ?) OR (target_save_id = ? AND target_save_gen = ?))`,
      )
      .all(saveId, saveGen, saveId, saveGen) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const op = rowToOp(r)!;
      const firstStage = op.state === 'OUT_PENDING' ? 'out' : 'in';
      const ticket = this.db
        .prepare("SELECT ticket_id, status, delivered_at_ms, delivery_unknown FROM duo_coop_stage_outbox WHERE op_id = ? AND stage = ? AND status IN ('PENDING','ACKED') ORDER BY created_at_ms DESC LIMIT 1")
        .get(op.opId, firstStage) as { ticket_id?: string; status?: string; delivered_at_ms?: number | null; delivery_unknown?: number | null } | undefined;
      const ticketPossiblyDelivered = Boolean(ticket && (
        Number(ticket.delivery_unknown) === 1
        || (ticket.delivered_at_ms !== null && ticket.delivered_at_ms !== undefined)
        || String(ticket.status || '') === 'ACKED'
      ));
      if (op.state === 'IN_PENDING') {
        // 升级前未知投递史/已发布 in：租约仍在时保留原票与历史核对，绝不当未启动撤销/直退
        if (this.isLeaseActiveForOpInTx(op) && ticketPossiblyDelivered) continue;
        if (this.isPreExecutionEligibleInTx(op)) continue;
        if (op.inPublishedAtMs !== null) {
          // 已发布（含旧表未知投递史）：撤回 in 并等目标持久决策（迟到 committed 胜出，目标封票/拒收后才退款）
          this.transitionToInCancelPendingInTx(op, nowMs, true);
          continue;
        }
        if (isTransferCoopAction(op.actionType)) {
          if (!op.escrowPayload || !op.escrowDigest) {
            this.transitionToVoidedInTx(op, 'escrow_missing_before_in_delivery', nowMs);
            continue;
          }
          this.transitionToRefundPendingInTx(op, { reason: 'lease_or_capability_lost_before_in_delivery' }, false, nowMs);
        } else {
          this.transitionToVoidedInTx(op, 'lease_capability_availability_lost_before_in_delivery', nowMs);
        }
        continue;
      }
      // OUT_PENDING
      if (this.isPreExecutionEligibleInTx(op)) continue;
      if (ticketPossiblyDelivered) {
        // 原 out 票可能已交付：撤回并等迟到 committed / 取消证据，不直接作废释额
        this.transitionToOutCancelPendingInTx(op, nowMs, true);
      } else if (ticket) {
        // 源扣款票可能已交付但尚未执行：转撤销核对，迟到 committed 仍走退款，不吞钱
        this.transitionToOutCancelPendingInTx(op, nowMs, true);
      } else {
        this.transitionToVoidedInTx(op, 'lease_capability_availability_lost_before_out_delivery', nowMs);
      }
    }
  }

  /** 查询当日活跃配额使用量，严格排除本单 `excludeOpId` 防止自阻！ */
  getDailyUsageExcludingOp(
    saveInstanceId: string,
    saveGeneration: number,
    serviceDate: string,
    bucket: string,
    excludeOpId: string,
  ): number {
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS s
         FROM duo_coop_daily_limits
         WHERE save_instance_id = ? AND save_generation = ? AND service_date = ? AND bucket = ?
           AND status = 'ACTIVE' AND op_id != ?`,
      )
      .get(saveInstanceId, saveGeneration, serviceDate, bucket, excludeOpId) as { s?: number } | undefined;
    return Number(r?.s ?? 0);
  }

  private externalUsageCount(
    entries: CoopDailyUsageEntry[] | undefined,
    saveId: string,
    saveGen: number,
    serviceDate: string,
    bucket: string,
    clientRequestId: string,
  ): number {
    if (!Array.isArray(entries) || !entries.length) return 0;
    const meta = this.getHubMeta();
    let sum = 0;
    const seen = new Set<string>();
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      if (e.originHubUuid && e.originHubUuid === meta.hubUuid) continue; // 本库自身已在 SQLite 统计，避免双计
      if (e.saveInstanceId !== saveId || Number(e.saveGeneration) !== saveGen) continue;
      if (e.serviceDate !== serviceDate || e.bucket !== bucket) continue;
      if (e.opId && seen.has(e.opId + ':' + e.bucket)) continue;
      if (e.opId) seen.add(e.opId + ':' + e.bucket);
      sum += 1;
    }
    void clientRequestId;
    return sum;
  }

  private collectExternalUsage(
    reqUsage: CoopDailyUsageEntry[] | undefined,
    initiatorSave: { saveId: string; saveGen: number },
    targetSave: { saveId: string; saveGen: number },
  ): CoopDailyUsageEntry[] {
    const out: CoopDailyUsageEntry[] = Array.isArray(reqUsage) ? [...reqUsage] : [];
    const pairs: Array<[string, number]> = [
      [initiatorSave.saveId, initiatorSave.saveGen],
      [targetSave.saveId, targetSave.saveGen],
    ];
    const seenPair = new Set<string>();
    for (const [sid, sgen] of pairs) {
      const key = `${sid}:${sgen}`;
      if (seenPair.has(key)) continue;
      seenPair.add(key);
      try {
        const rows = this.db
          .prepare('SELECT entries_json FROM duo_coop_external_usage WHERE save_instance_id = ? AND save_generation = ?')
          .all(sid, sgen) as Array<{ entries_json?: string }>;
        for (const r of rows) {
          const arr = parseJsonSafe<CoopDailyUsageEntry[]>(r.entries_json, []);
          if (Array.isArray(arr)) for (const e of arr) if (e && typeof e === 'object') out.push(e);
        }
      } catch { /* ignore */ }
    }
    return out;
  }

  private storeReportedExternalUsageInTx(
    petId: string,
    saveId: string,
    saveGen: number,
    entries: CoopDailyUsageEntry[],
    nowMs: number,
  ): void {
    try {
      const clean = (Array.isArray(entries) ? entries : [])
        .filter((e) => e && typeof e === 'object' && e.saveInstanceId && e.serviceDate && e.bucket)
        .slice(-800);
      this.db
        .prepare(
          `INSERT INTO duo_coop_external_usage (pet_id, save_instance_id, save_generation, entries_json, updated_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(pet_id, save_instance_id, save_generation) DO UPDATE SET
             entries_json = excluded.entries_json, updated_at_ms = excluded.updated_at_ms`,
        )
        .run(petId, saveId, saveGen, JSON.stringify(clean), nowMs);
    } catch { /* ignore */ }
  }

  private setSaveHoldInTx(
    saveId: string,
    saveGen: number,
    kind: string,
    reason: string,
    evidence: Record<string, unknown> | null,
    nowMs: number,
  ): void {
    if (!saveId || !(saveGen >= 1)) return;
    try {
      this.db
        .prepare(
          `INSERT INTO duo_coop_save_holds (save_instance_id, save_generation, kind, reason, evidence_json, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(save_instance_id, save_generation) DO UPDATE SET
             kind = excluded.kind,
             reason = excluded.reason,
             evidence_json = excluded.evidence_json,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(saveId, saveGen, kind, reason, evidence ? JSON.stringify(evidence) : null, nowMs);
    } catch { /* ignore */ }
  }

  private clearSaveHoldInTx(saveId: string, saveGen: number): void {
    if (!saveId || !(saveGen >= 1)) return;
    try {
      this.db.prepare('DELETE FROM duo_coop_save_holds WHERE save_instance_id = ? AND save_generation = ?').run(saveId, saveGen);
    } catch { /* ignore */ }
  }

  private getSaveHoldInTx(saveId: string, saveGen: number): { kind: string; reason: string; evidence: Record<string, unknown> | null } | null {
    if (!saveId || !(saveGen >= 1)) return null;
    try {
      const row = this.db
        .prepare('SELECT kind, reason, evidence_json FROM duo_coop_save_holds WHERE save_instance_id = ? AND save_generation = ?')
        .get(saveId, saveGen) as { kind?: string; reason?: string; evidence_json?: string } | undefined;
      if (!row) return null;
      return {
        kind: String(row.kind || ''),
        reason: String(row.reason || ''),
        evidence: parseJsonSafe<Record<string, unknown> | null>(row.evidence_json, null),
      };
    } catch {
      return null;
    }
  }

  private findCounterpartHoldInTx(saveId: string, saveGen: number): { saveId: string; saveGen: number; kind: string; reason: string } | null {
    try {
      // 已建单：查当前未终态单的另一方档代
      const opRows = this.db
        .prepare(
          `SELECT initiator_save_id, initiator_save_gen, target_save_id, target_save_gen
           FROM duo_coop_ops
           WHERE state NOT IN ('APPLIED','VOIDED','REFUNDED','CREATE_SEALED')
             AND ((initiator_save_id = ? AND initiator_save_gen = ?) OR (target_save_id = ? AND target_save_gen = ?))`,
        )
        .all(saveId, saveGen, saveId, saveGen) as Array<Record<string, unknown>>;
      for (const row of opRows) {
        const peers: Array<[string, number]> = [
          [String(row.initiator_save_id || ''), Number(row.initiator_save_gen) || 0],
          [String(row.target_save_id || ''), Number(row.target_save_gen) || 0],
        ];
        for (const [sid, sgen] of peers) {
          if (!sid || sid === saveId && sgen === saveGen) continue;
          const hold = this.getSaveHoldInTx(sid, sgen);
          if (hold) return { saveId: sid, saveGen: sgen, kind: hold.kind, reason: hold.reason };
        }
      }
      // 未建单的待决预占（A 为 source save）：查同请求另一方执行者的隔离态
      const linkRows = this.db
        .prepare(
          `SELECT client_request_id, origin_hub_uuid, role, executor_save_id, executor_save_gen, status
           FROM duo_coop_preauth_links
           WHERE source_save_instance_id = ? AND source_save_generation = ?
             AND status IN ('PREAUTH_PENDING','PREAUTHED','RELEASE_PENDING')`,
        )
        .all(saveId, saveGen) as Array<Record<string, unknown>>;
      const seenReq = new Set<string>();
      for (const l of linkRows) {
        const reqKey = `${String(l.origin_hub_uuid || '')}:${String(l.client_request_id || '')}`;
        if (seenReq.has(reqKey)) continue;
        seenReq.add(reqKey);
        const all = this.db
          .prepare(
            `SELECT role, executor_save_id, executor_save_gen, status FROM duo_coop_preauth_links
             WHERE source_save_instance_id = ? AND source_save_generation = ? AND origin_hub_uuid = ? AND client_request_id = ?`,
          )
          .all(saveId, saveGen, String(l.origin_hub_uuid || ''), String(l.client_request_id || '')) as Array<Record<string, unknown>>;
        for (const p of all) {
          if (String(p.role) === 'initiator') continue;
          const sid = String(p.executor_save_id || '');
          const sgen = Number(p.executor_save_gen) || 0;
          if (!sid || sid === saveId && sgen === saveGen) continue;
          const hold = this.getSaveHoldInTx(sid, sgen);
          if (hold) return { saveId: sid, saveGen: sgen, kind: hold.kind, reason: hold.reason };
        }
      }
      // 作为目标方参与预占时，也要核验发起方/来源档代的隔离状态（对称暂停）
      const targetLinkRows = this.db
        .prepare(
          `SELECT source_save_instance_id, source_save_generation, origin_hub_uuid, client_request_id
           FROM duo_coop_preauth_links
           WHERE role = 'target' AND executor_save_id = ? AND executor_save_gen = ?
             AND status IN ('PREAUTH_PENDING','PREAUTHED','RELEASE_PENDING')`,
        )
        .all(saveId, saveGen) as Array<Record<string, unknown>>;
      for (const l of targetLinkRows) {
        const srcId = String(l.source_save_instance_id || '');
        const srcGen = Number(l.source_save_generation) || 0;
        if (!srcId || (srcId === saveId && srcGen === saveGen)) continue;
        const hold = this.getSaveHoldInTx(srcId, srcGen);
        if (hold) return { saveId: srcId, saveGen: srcGen, kind: hold.kind, reason: hold.reason };
      }
    } catch { /* ignore */ }
    return null;
  }

  private checkPartyNotHeldInTx(label: string, saveId: string, saveGen: number): void {
    const hold = this.getSaveHoldInTx(saveId, saveGen);
    if (hold) {
      throw new CoopError(
        'COOP_RECONCILE_HOLD',
        `${label}处于对账隔离（${hold.reason || hold.kind || '待核'}），禁止预占/建单/封单/首次执行。`,
        409,
      );
    }
  }

  private reserveDailyLimit(
    saveInstanceId: string,
    saveGeneration: number,
    serviceDate: string,
    bucket: string,
    opId: string,
    nowMs: number,
    amount = 1,
  ): void {
    const limitKey = `${saveInstanceId}:${saveGeneration}:${serviceDate}:${bucket}:${opId}`;
    this.db
      .prepare(
        `INSERT INTO duo_coop_daily_limits (
          limit_key, save_instance_id, save_generation, service_date, bucket, op_id, amount, status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)
        ON CONFLICT(limit_key) DO UPDATE SET status = 'ACTIVE', amount = excluded.amount, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(limitKey, saveInstanceId, saveGeneration, serviceDate, bucket, opId, amount, nowMs, nowMs);
  }

  private releaseDailyLimitsForOp(opId: string, nowMs: number): void {
    this.db
      .prepare("UPDATE duo_coop_daily_limits SET status = 'RELEASED', updated_at_ms = ? WHERE op_id = ? AND status = 'ACTIVE'")
      .run(nowMs, opId);
  }

  private getHubSaveFloor(saveInstanceId: string, saveGeneration: number): number {
    const row1 = this.db
      .prepare(
        'SELECT COALESCE(MAX(MAX(min_receipt_seq, pending_floor_seq)), 0) AS m FROM duo_coop_save_floors WHERE save_instance_id = ? AND save_generation = ?',
      )
      .get(saveInstanceId, saveGeneration) as { m?: number } | undefined;
    const row2 = this.db
      .prepare(
        'SELECT COALESCE(MAX(receipt_seq), 0) AS m FROM duo_coop_receipt_acks WHERE save_instance_id = ? AND save_generation = ?',
      )
      .get(saveInstanceId, saveGeneration) as { m?: number } | undefined;
    return Math.max(Number(row1?.m ?? 0), Number(row2?.m ?? 0));
  }

  upsertHubSaveFloor(saveInstanceId: string, saveGeneration: number, minReceiptSeq: number, originHubUuid?: string, nowMs = Date.now()): number {
    const meta = this.getHubMeta();
    const hubUuid = originHubUuid || meta.hubUuid;
    const seq = Math.max(0, Math.floor(Number(minReceiptSeq) || 0));
    return this.withTx(() => {
      this.upsertHubSaveFloorInTx(saveInstanceId, saveGeneration, seq, hubUuid, nowMs);
      return this.getHubSaveFloor(saveInstanceId, saveGeneration);
    });
  }

  private upsertHubSaveFloorInTx(
    saveInstanceId: string,
    saveGeneration: number,
    minReceiptSeq: number,
    originHubUuid: string,
    nowMs: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO duo_coop_save_floors (
          save_instance_id, save_generation, origin_hub_uuid, min_receipt_seq, pending_floor_seq, updated_at_ms
        ) VALUES (?, ?, ?, ?, 0, ?)
        ON CONFLICT(save_instance_id, save_generation, origin_hub_uuid) DO UPDATE SET
          min_receipt_seq = MAX(min_receipt_seq, excluded.min_receipt_seq),
          pending_floor_seq = 0,
          updated_at_ms = excluded.updated_at_ms`,
      )
      .run(saveInstanceId, saveGeneration, originHubUuid, Math.max(0, Math.floor(minReceiptSeq)), nowMs);
  }

  private evaluateEffectiveFloorInTx(
    saveInstanceId: string,
    saveGeneration: number,
    reportedStateSeq: number,
    legacyFloorCheck: LegacyHubFloorCheckInput | undefined,
    nowMs: number,
  ): {
    effectiveFloor: number;
    reconcileHold: boolean;
    reconcileHoldReason?: string;
    missingLegacyHubUuids: string[];
  } {
    const meta = this.getHubMeta();
    const hubSeenFloor = this.getHubSaveFloor(saveInstanceId, saveGeneration);
    const mergedLegacy = Math.max(0, Math.floor(Number(legacyFloorCheck?.mergedLegacyFloor) || 0));
    const missing = Array.isArray(legacyFloorCheck?.missingLegacyHubUuids) ? [...legacyFloorCheck!.missingLegacyHubUuids!] : [];
    const needsRepair = Array.isArray(legacyFloorCheck?.needsRepairLegacyHubUuids) ? [...legacyFloorCheck!.needsRepairLegacyHubUuids!] : [];
    const missingProof = !legacyFloorCheck;
    const legacyProofMissing = Boolean(
      missingProof
      || legacyFloorCheck?.registryCorrupt
      || !legacyFloorCheck?.legacyProofComplete
      || legacyFloorCheck?.hasPendingFloorUpdate
      || missing.length > 0
      || needsRepair.length > 0,
    );
    if (mergedLegacy > 0 && !legacyProofMissing) {
      // 仅在证明已核验全部已知历史库下界时，才动态合并落本库（缺证隔离期间绝不采信未证下界）
      this.upsertHubSaveFloorInTx(saveInstanceId, saveGeneration, mergedLegacy, meta.hubUuid, nowMs);
    }
    const effectiveFloor = Math.max(hubSeenFloor, legacyProofMissing ? 0 : mergedLegacy);

    if (legacyProofMissing) {
      const mergedMissing = [...missing, ...needsRepair].filter(Boolean);
      return {
        effectiveFloor,
        reconcileHold: true,
        reconcileHoldReason: missingProof
          ? '缺少历史库下界核验证明（legacyFloorCheck 缺省），一律对账隔离。'
          : legacyFloorCheck?.registryCorrupt
            ? '独立水位登记表损坏或被截断，拒绝按水位 0 放行，保持对账隔离。'
            : mergedMissing.length > 0
              ? `历史库下界暂不可证（缺失/待补写库：${[...new Set(mergedMissing)].join(', ')}），保持对账隔离。`
              : '存在未完成的历史库水位写入，等待核对收敛。',
        missingLegacyHubUuids: mergedMissing,
      };
    }

    if (reportedStateSeq < effectiveFloor) {
      return {
        effectiveFloor,
        reconcileHold: true,
        reconcileHoldReason: `主档序号回退或落后（reportedStateSeq=${reportedStateSeq} < effectiveFloor=${effectiveFloor}），已触发对账隔离。`,
        missingLegacyHubUuids: [],
      };
    }

    return {
      effectiveFloor,
      reconcileHold: false,
      missingLegacyHubUuids: [],
    };
  }

  private validatePreauthEnvelopeMatches(
    preauth: CoopPreauthInput,
    expectedRole: CoopExecutorRole,
    expected: {
      originHubUuid: string;
      roomUuid: string;
      roomGeneration: number;
      leaseId: string;
      initiatorDuoId: string;
      initiatorSaveId: string;
      initiatorSaveGen: number;
      targetDuoId: string;
      targetSaveId: string;
      targetSaveGen: number;
      actionType: CoopActionType;
      paramsHash: string;
      trustedAmountCents: number;
      originDateKey: string;
      sourceSaveInstanceId: string;
      sourceSaveGeneration: number;
      clientRequestId: string;
    },
  ): void {
    const expectedKey = buildPreauthKey({
      originHubUuid: expected.originHubUuid,
      sourceSaveInstanceId: expected.sourceSaveInstanceId,
      sourceSaveGeneration: expected.sourceSaveGeneration,
      clientRequestId: expected.clientRequestId,
      role: expectedRole,
    });
    if (preauth.role !== expectedRole || preauth.preauthKey !== expectedKey || preauth.envelope.preauthKey !== expectedKey) {
      throw new CoopError('PREAUTH_CONFLICT', `${expectedRole} 预占键与请求不匹配。`, 409);
    }
    const env = preauth.envelope;
    const mismatch =
      env.role !== expectedRole ||
      env.originHubUuid !== expected.originHubUuid ||
      env.roomUuid !== expected.roomUuid ||
      env.roomGeneration !== expected.roomGeneration ||
      env.leaseId !== expected.leaseId ||
      env.initiatorDuoId !== expected.initiatorDuoId ||
      env.initiatorSaveId !== expected.initiatorSaveId ||
      env.initiatorSaveGen !== expected.initiatorSaveGen ||
      env.targetDuoId !== expected.targetDuoId ||
      env.targetSaveId !== expected.targetSaveId ||
      env.targetSaveGen !== expected.targetSaveGen ||
      env.actionType !== expected.actionType ||
      env.paramsHash !== expected.paramsHash ||
      env.trustedAmountCents !== expected.trustedAmountCents ||
      env.originDateKey !== expected.originDateKey;
    if (mismatch) {
      throw new CoopError('LEASE_PREAUTH_MISMATCH', `${expectedRole} 预占信封与当前活跃租约/双方/参数不一致，禁止复用。`, 409);
    }
  }

  private enqueueStageTicketInTx(ticket: CoopStageTicket): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO duo_coop_stage_outbox (
          ticket_id, op_id, stage, executor_role, executor_duo_id, executor_save_id, executor_save_gen,
          preauth_key, payload_json, status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
      )
      .run(
        ticket.ticketId,
        ticket.opId ?? null,
        ticket.stage,
        ticket.executor.executorRole,
        ticket.executor.executorDuoId,
        ticket.executor.executorSaveId,
        ticket.executor.executorSaveGen,
        ticket.preauthKey ?? null,
        JSON.stringify(ticket),
        ticket.createdAtMs,
        ticket.createdAtMs,
      );
  }

  private withdrawPendingTicketsInTx(opId: string, stages: readonly CoopTicketStage[], nowMs: number): void {
    if (!stages.length) return;
    const ph = stages.map(() => '?').join(',');
    this.db
      .prepare(`UPDATE duo_coop_stage_outbox SET status = 'WITHDRAWN', updated_at_ms = ? WHERE op_id = ? AND stage IN (${ph}) AND status = 'PENDING'`)
      .run(nowMs, opId, ...stages);
  }

  private withdrawPreauthSpendTicketsInTx(preauthKey: string, nowMs: number): void {
    this.db
      .prepare("UPDATE duo_coop_stage_outbox SET status = 'WITHDRAWN', updated_at_ms = ? WHERE stage = 'preauth_spend' AND preauth_key = ? AND status = 'PENDING'")
      .run(nowMs, preauthKey);
  }

  /** 生成并写入 `preauth_spend` 票（建单前或建单时补发；按 preauthKey 幂等）。 */
  private ensurePreauthSpendTicketInTx(params: {
    role: CoopExecutorRole;
    preauthKey: string;
    envelope: CoopPreauthEnvelope;
    params?: Record<string, unknown>;
    preauthId?: string;
    opId?: string;
    createdAtMs: number;
  }): CoopStageTicket {
    const ticketId = `psp_${params.preauthKey}`;
    const existing = this.db
      .prepare('SELECT payload_json FROM duo_coop_stage_outbox WHERE ticket_id = ?')
      .get(ticketId) as { payload_json?: string } | undefined;
    if (existing?.payload_json) return JSON.parse(existing.payload_json) as CoopStageTicket;
    const env = params.envelope;
    const ticket: CoopStageTicket = {
      protocolVersion: 2,
      schemaVersion: 1,
      ticketId,
      stage: 'preauth_spend',
      ...(params.opId ? { opId: params.opId } : {}),
      originHubUuid: env.originHubUuid,
      roomUuid: env.roomUuid,
      roomGeneration: env.roomGeneration,
      leaseId: env.leaseId,
      actionType: env.actionType,
      params: params.params && typeof params.params === 'object' ? { ...params.params } : {},
      paramsHash: env.paramsHash,
      serviceDate: env.originDateKey,
      trustedAmountCents: env.trustedAmountCents,
      executor: {
        executorRole: params.role,
        executorDuoId: params.role === 'initiator' ? env.initiatorDuoId : env.targetDuoId,
        executorSaveId: params.role === 'initiator' ? env.initiatorSaveId : env.targetSaveId,
        executorSaveGen: params.role === 'initiator' ? env.initiatorSaveGen : env.targetSaveGen,
      },
      preauthKey: params.preauthKey,
      ...(params.preauthId ? { preauthId: params.preauthId } : {}),
      preauthEnvelope: env,
      createdAtMs: params.createdAtMs,
    };
    this.enqueueStageTicketInTx(ticket);
    return ticket;
  }

  private getPreauthLinkRow(preauthKey: string): Record<string, unknown> | undefined {
    return this.db
      .prepare('SELECT * FROM duo_coop_preauth_links WHERE preauth_key = ?')
      .get(preauthKey) as Record<string, unknown> | undefined;
  }

  private getOpPreauthLinksInTx(opId: string): Record<CoopExecutorRole, Record<string, unknown> | undefined> {
    const rows = this.db.prepare('SELECT * FROM duo_coop_preauth_links WHERE op_id = ?').all(opId) as Array<Record<string, unknown>>;
    return {
      initiator: rows.find((r) => String(r.role) === 'initiator'),
      target: rows.find((r) => String(r.role) === 'target'),
    };
  }

  private bothPreauthsConfirmedInTx(opId: string): boolean {
    const links = this.getOpPreauthLinksInTx(opId);
    const ready = (l: Record<string, unknown> | undefined) => Boolean(
      l && String(l.status) === 'PREAUTHED' && String(l.preauth_id || '').trim().length > 0,
    );
    return ready(links.initiator) && ready(links.target);
  }

  private opExecutionTicketExistsInTx(opId: string): boolean {
    const row = this.db
      .prepare("SELECT ticket_id FROM duo_coop_stage_outbox WHERE op_id = ? AND stage IN ('out','in','cancel_out','cancel_in','refund','reward') ORDER BY created_at_ms ASC LIMIT 1")
      .get(opId) as { ticket_id?: string } | undefined;
    return Boolean(row?.ticket_id);
  }

  private isPartyV2CapableInTx(duoId: string): boolean {
    const capsComplete = (caps: CoopLifeCapabilities | undefined): boolean => Boolean(
      Number(caps?.coopProtocolVersion || 0) >= 2
      && caps?.supportsPreauth === true
      && caps?.supportsDualTrackAuth === true
      && caps?.supportsSaveFloor === true,
    );
    const petRow = this.db.prepare('SELECT json FROM pets WHERE pet_id = ?').get(duoId) as { json?: string } | undefined;
    let petJson: Record<string, unknown> | null = null;
    try { petJson = petRow?.json ? JSON.parse(petRow.json) as Record<string, unknown> : null; } catch { petJson = null; }
    if (petJson?.duoCoopV2 !== true) return false;
    const sess = this.getLatestSessionForPet(duoId);
    return Boolean(sess && sess.duoProtocolVersion >= 2 && capsComplete(sess.lifeCapabilities));
  }

  /** 两侧不可变预占均确认（PREAUTHED 且非空 preauthId）且租约活跃、能力仍有效后才签发首次 out/in 执行票。 */
  private issueInitialExecutionTicketInTx(op: CoopOpRecord, nowMs: number): CoopStageTicket | null {
    if (op.state !== 'OUT_PENDING' && op.state !== 'IN_PENDING') return null;
    if (!this.bothPreauthsConfirmedInTx(op.opId)) return null;
    const isHelp = isHelpCoopAction(op.actionType);
    const ticketId = isHelp ? `in_${op.opId}` : `out_${op.opId}`;
    const existing = this.db.prepare('SELECT ticket_id FROM duo_coop_stage_outbox WHERE ticket_id = ?').get(ticketId) as { ticket_id?: string } | undefined;
    if (existing?.ticket_id) return null;
    if (
      this.getSaveHoldInTx(op.initiatorSaveId, op.initiatorSaveGen)
      || this.getSaveHoldInTx(op.targetSaveId, op.targetSaveGen)
    ) return null;
    if (!this.isPreExecutionEligibleInTx(op)) {
      this.transitionToVoidedInTx(op, 'lease_capability_availability_invalid_before_first_execution', nowMs);
      return null;
    }
    if (isHelp) {
      const row = this.getPreauthLinkRow(buildPreauthKey({
        originHubUuid: op.originHubUuid,
        sourceSaveInstanceId: op.sourceSaveInstanceId,
        sourceSaveGeneration: op.sourceSaveGeneration,
        clientRequestId: op.clientRequestId,
        role: 'target',
      }));
      if (!row) return null;
      const env = parseJsonSafe<CoopPreauthEnvelope | undefined>(row.envelope_json, undefined) ?? this.buildEnvelopeFromRow(row);
      const ticket: CoopStageTicket = {
        protocolVersion: 2,
        schemaVersion: 1,
        ticketId,
        stage: 'in',
        opId: op.opId,
        originHubUuid: op.originHubUuid,
        roomUuid: op.roomUuid,
        roomGeneration: op.roomGeneration,
        leaseId: op.leaseId,
        actionType: op.actionType,
        params: op.params,
        paramsHash: op.paramsHash,
        serviceDate: op.serviceDate,
        helperRewardDate: op.helperRewardDate,
        trustedAmountCents: 0,
        executor: {
          executorRole: 'target',
          executorDuoId: op.targetDuoId,
          executorSaveId: op.targetSaveId,
          executorSaveGen: op.targetSaveGen,
        },
        preauthKey: String(row.preauth_key),
        preauthId: String(row.preauth_id || ''),
        preauthEnvelope: env,
        deadlineMs: op.inDeadlineMs,
        createdAtMs: op.createdAtMs || nowMs,
      };
      this.enqueueStageTicketInTx(ticket);
      return ticket;
    }
    const row = this.getPreauthLinkRow(buildPreauthKey({
      originHubUuid: op.originHubUuid,
      sourceSaveInstanceId: op.sourceSaveInstanceId,
      sourceSaveGeneration: op.sourceSaveGeneration,
      clientRequestId: op.clientRequestId,
      role: 'initiator',
    }));
    if (!row) return null;
    const env = parseJsonSafe<CoopPreauthEnvelope | undefined>(row.envelope_json, undefined) ?? this.buildEnvelopeFromRow(row);
    const ticket: CoopStageTicket = {
      protocolVersion: 2,
      schemaVersion: 1,
      ticketId,
      stage: 'out',
      opId: op.opId,
      originHubUuid: op.originHubUuid,
      roomUuid: op.roomUuid,
      roomGeneration: op.roomGeneration,
      leaseId: op.leaseId,
      actionType: op.actionType,
      params: op.params,
      paramsHash: op.paramsHash,
      serviceDate: op.serviceDate,
      trustedAmountCents: op.trustedAmountCents,
      executor: {
        executorRole: 'initiator',
        executorDuoId: op.initiatorDuoId,
        executorSaveId: op.initiatorSaveId,
        executorSaveGen: op.initiatorSaveGen,
      },
      preauthKey: String(row.preauth_key),
      preauthId: String(row.preauth_id || ''),
      preauthEnvelope: env,
      deadlineMs: op.outDeadlineMs,
      createdAtMs: op.createdAtMs || nowMs,
    };
    this.enqueueStageTicketInTx(ticket);
    return ticket;
  }

  private emitPreauthReleasesForOpInTx(op: CoopOpRecord, nowMs: number): void {
    // 查该 op 已绑定的全部角色预占（以及保底覆盖 initiator / target）
    const links = this.db
      .prepare('SELECT * FROM duo_coop_preauth_links WHERE op_id = ? ORDER BY role ASC')
      .all(op.opId) as Array<Record<string, unknown>>;

    const seenRoles = new Set<CoopExecutorRole>();
    for (const row of links) {
      const role = String(row.role) as CoopExecutorRole;
      seenRoles.add(role);
      const preauthKey = String(row.preauth_key);
      // 释放语义优先：撤回尚未投递的 preauth_spend，避免先占后释的冗余；已执行者由释放票结清。
      this.withdrawPreauthSpendTicketsInTx(preauthKey, nowMs);
      if (String(row.status) === 'RELEASED') continue;
      this.db
        .prepare("UPDATE duo_coop_preauth_links SET status = 'RELEASE_PENDING', updated_at_ms = ? WHERE preauth_key = ? AND status != 'RELEASED'")
        .run(nowMs, preauthKey);
      const envelope = parseJsonSafe<CoopPreauthEnvelope | undefined>(row.envelope_json, undefined)
        ?? this.buildEnvelopeFromRow(row);
      const ticketId = `prel_${op.opId}_${role}`;
      this.enqueueStageTicketInTx({
        protocolVersion: 2,
        schemaVersion: 1,
        ticketId,
        stage: 'preauth_release',
        opId: op.opId,
        originHubUuid: op.originHubUuid,
        roomUuid: op.roomUuid,
        roomGeneration: op.roomGeneration,
        leaseId: op.leaseId,
        actionType: op.actionType,
        params: op.params,
        paramsHash: op.paramsHash,
        serviceDate: op.serviceDate,
        trustedAmountCents: op.trustedAmountCents,
        executor: {
          executorRole: role,
          executorDuoId: String(row.executor_duo_id),
          executorSaveId: String(row.executor_save_id),
          executorSaveGen: Number(row.executor_save_gen) || 0,
        },
        preauthKey,
        preauthId: String(row.preauth_id || ''),
        preauthEnvelope: envelope,
        noRefundAssets: true, // 铁律：释放票只清未消费预占与名额，严禁退还任何钱物！
        createdAtMs: nowMs,
      });
    }

    // 即使某角色预占未回填到 preauth_links，仍按确定性 preauthKey 补发释放票（确保双端零残占）
    for (const role of ['initiator', 'target'] as const) {
      if (seenRoles.has(role)) continue;
      const preauthKey = buildPreauthKey({
        originHubUuid: op.originHubUuid,
        sourceSaveInstanceId: op.sourceSaveInstanceId,
        sourceSaveGeneration: op.sourceSaveGeneration,
        clientRequestId: op.clientRequestId,
        role,
      });
      const existingByKey = this.db
        .prepare('SELECT status FROM duo_coop_preauth_links WHERE preauth_key = ?')
        .get(preauthKey) as { status?: string } | undefined;
      if (existingByKey?.status === 'RELEASED') continue;
      this.withdrawPreauthSpendTicketsInTx(preauthKey, nowMs);
      const execDuo = role === 'initiator' ? op.initiatorDuoId : op.targetDuoId;
      const execSave = role === 'initiator' ? op.initiatorSaveId : op.targetSaveId;
      const execGen = role === 'initiator' ? op.initiatorSaveGen : op.targetSaveGen;
      const env: CoopPreauthEnvelope = {
        preauthKey,
        role,
        originHubUuid: op.originHubUuid,
        roomUuid: op.roomUuid,
        roomGeneration: op.roomGeneration,
        leaseId: op.leaseId,
        initiatorDuoId: op.initiatorDuoId,
        initiatorSaveId: op.initiatorSaveId,
        initiatorSaveGen: op.initiatorSaveGen,
        targetDuoId: op.targetDuoId,
        targetSaveId: op.targetSaveId,
        targetSaveGen: op.targetSaveGen,
        actionType: op.actionType,
        paramsHash: op.paramsHash,
        trustedAmountCents: op.trustedAmountCents,
        originDateKey: op.serviceDate,
      };
      this.db
        .prepare(
          `INSERT OR IGNORE INTO duo_coop_preauth_links (
            preauth_key, op_id, role, preauth_id, origin_hub_uuid, room_uuid, room_generation, lease_id,
            source_save_instance_id, source_save_generation, client_request_id,
            executor_duo_id, executor_save_id, executor_save_gen, envelope_json, status, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RELEASE_PENDING', ?, ?)`,
        )
        .run(
          preauthKey,
          op.opId,
          role,
          op.originHubUuid,
          op.roomUuid,
          op.roomGeneration,
          op.leaseId,
          op.sourceSaveInstanceId,
          op.sourceSaveGeneration,
          op.clientRequestId,
          execDuo,
          execSave,
          execGen,
          JSON.stringify(env),
          nowMs,
          nowMs,
        );
      this.enqueueStageTicketInTx({
        protocolVersion: 2,
        schemaVersion: 1,
        ticketId: `prel_${op.opId}_${role}`,
        stage: 'preauth_release',
        opId: op.opId,
        originHubUuid: op.originHubUuid,
        roomUuid: op.roomUuid,
        roomGeneration: op.roomGeneration,
        leaseId: op.leaseId,
        actionType: op.actionType,
        params: op.params,
        paramsHash: op.paramsHash,
        serviceDate: op.serviceDate,
        trustedAmountCents: op.trustedAmountCents,
        executor: {
          executorRole: role,
          executorDuoId: execDuo,
          executorSaveId: execSave,
          executorSaveGen: execGen,
        },
        preauthKey,
        preauthEnvelope: env,
        noRefundAssets: true,
        createdAtMs: nowMs,
      });
    }
  }

  private buildEnvelopeFromRow(row: Record<string, unknown>): CoopPreauthEnvelope {
    return {
      preauthKey: String(row.preauth_key),
      role: String(row.role) as CoopExecutorRole,
      originHubUuid: String(row.origin_hub_uuid),
      roomUuid: String(row.room_uuid),
      roomGeneration: Number(row.room_generation) || 1,
      leaseId: String(row.lease_id),
      initiatorDuoId: String(row.initiator_duo_id || row.executor_duo_id || ''),
      initiatorSaveId: String(row.initiator_save_id || row.source_save_instance_id || ''),
      initiatorSaveGen: Number(row.initiator_save_gen ?? row.source_save_generation ?? 0) || 0,
      targetDuoId: String(row.target_duo_id || ''),
      targetSaveId: String(row.target_save_id || ''),
      targetSaveGen: Number(row.target_save_gen || 0) || 0,
      actionType: (String(row.action_type || 'share_meal') as CoopActionType),
      paramsHash: String(row.params_hash || ''),
      trustedAmountCents: Number(row.trusted_amount_cents || 0) || 0,
      originDateKey: String(row.service_date || ''),
    };
  }

  /**
   * 建单（`POST /api/coop/create`）：
   * - 与 `sealCreateKey` 在同一 `BEGIN IMMEDIATE` 事务中严格互斥；
   * - 既有结果优先回放（同键同参同房代幂等返原单）；
   * - 跨日首次建单（`originDateKey !== currentServiceDate`）拒绝重建；
   * - 校验当前 `ACTIVE` 租约、五方能力、双端预占与租约/双方匹配、日额检查排除本单防自阻；
   * - 互助类直发 `in` 时同事务原子置 `in_published_at_ms = nowMs`。
   */
  /** 解析参与方稳定档代：会话登记与请求声明的档代必须一致（同 ID 异代硬拒）。 */
  private resolvePartySaveIdentity(
    sess: CoopHubSession,
    requestedSaveId: unknown,
    requestedSaveGen: unknown,
    label: string,
  ): { saveId: string; saveGen: number } {
    const sessSave = String(sess.saveInstanceId || '').trim();
    const reqSave = typeof requestedSaveId === 'string' ? requestedSaveId.trim() : '';
    const sessGen = Number.isInteger(Number(sess.saveGeneration)) ? Number(sess.saveGeneration) : 0;
    const reqGen = Number.isInteger(Number(requestedSaveGen)) ? Number(requestedSaveGen) : 0;
    if (!sessSave || sessGen < 1) {
      throw new CoopError('COOP_SAVE_IDENTITY_MISSING', `${label} 会话缺少稳定存档身份（禁止空身份参与新协作）。`, 409);
    }
    if (reqSave && sessSave !== reqSave) {
      throw new CoopError('COOP_SAVE_GEN_MISMATCH', `${label} 请求档代与会话登记档代不一致（同 ID 异代禁止代封/代领）。`, 409);
    }
    if (reqSave && reqSave === sessSave && reqGen !== sessGen) {
      throw new CoopError('COOP_SAVE_GEN_MISMATCH', `${label} 请求档代代次与会话登记不一致。`, 409);
    }
    return { saveId: sessSave, saveGen: sessGen };
  }

  /**
   * 建单前双端唯一预占登记（`POST /api/coop/preauth`）：
   * - 依据 Hub 当前 ACTIVE 租约 + 双方会话登记的稳定档代构建全量不可变信封；
   * - 同 `preauthKey` + 全字段一致幂等返回原 preauthId；任一字段不一致硬拒 `PREAUTH_CONFLICT`；
   * - 向 initiator / target 各自原档代次独立投递 `preauth_spend` 票。
   */
  preparePreauth(session: CoopHubSession, req: CoopPreparePreauthRequest): CoopPreparePreauthResult {
    const nowMs = req.nowMs ?? Date.now();
    const originCreatedAtMs = normalizeOriginCreatedAtMs(req.originCreatedAtMs, nowMs);
    const clientRequestId = String(req.clientRequestId || '').trim();
    if (!clientRequestId || clientRequestId.length > 80) {
      throw new CoopError('COOP_INVALID_REQUEST_ID', 'clientRequestId 必填且不超过 80 字。', 400);
    }
    if (!isCoopActionType(req.actionType)) {
      throw new CoopError('COOP_INVALID_ACTION', `不支持的协作动作：${String(req.actionType)}`, 400);
    }
    const serviceDate = String(req.serviceDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) {
      throw new CoopError('COOP_INVALID_SERVICE_DATE', 'serviceDate 必须为 YYYY-MM-DD（取自 Life herLocalMoment）。', 400);
    }
    const { params, paramsHash, trustedAmountCents } = normalizeCoopActionParams(req.actionType, req.params, req.trustedAmountCents);
    if (req.actionType === 'care_sick' && !String(params.expectedSickEpisodeId ?? '').trim()) {
      throw new CoopError('COOP_SICK_EPISODE_MISSING', '首次照料必须绑定可信病次 expectedSickEpisodeId，病次不明时拒绝建票。', 409);
    }

    return this.withTx(() => {
      const meta = this.getHubMeta();
      const initiatorDuoId = session.petId;
      const targetDuoId = String(req.targetDuoId || '').trim();
      if (!targetDuoId || targetDuoId === initiatorDuoId) {
        throw new CoopError('COOP_INVALID_TARGET', '目标室友 petId 无效。', 400);
      }
      const initiatorSave = this.resolvePartySaveIdentity(session, req.initiatorSaveId, req.initiatorSaveGen, '发起方');

      // 既有建单结果优先回放（重启同 clientRequestId 重放）
      const existingRow = this.db
        .prepare('SELECT * FROM duo_coop_ops WHERE source_save_instance_id = ? AND source_save_generation = ? AND client_request_id = ?')
        .get(initiatorSave.saveId, initiatorSave.saveGen, clientRequestId) as Record<string, unknown> | undefined;
      if (existingRow) {
        const existing = rowToOp(existingRow)!;
        if (existing.state === 'CREATE_SEALED') {
          throw new CoopError('COOP_CREATE_SEALED', '该请求键已被永久封键（create_rejected_sealed），禁止重建。', 409);
        }
        if (existing.paramsHash !== paramsHash || existing.actionType !== req.actionType || existing.roomUuid !== meta.roomUuid || existing.roomGeneration !== meta.roomGeneration) {
          throw new CoopError('COOP_REQUEST_CONFLICT', '同 clientRequestId 异参或跨房代冲突。', 409);
        }
        if (existing.targetDuoId !== targetDuoId || existing.initiatorDuoId !== initiatorDuoId) {
          throw new CoopError('COOP_REQUEST_CONFLICT', '同 clientRequestId 参与方冲突。', 409);
        }
        const initiatorLink = this.getPreauthLinkRow(buildPreauthKey({
          originHubUuid: meta.hubUuid, sourceSaveInstanceId: initiatorSave.saveId, sourceSaveGeneration: initiatorSave.saveGen,
          clientRequestId, role: 'initiator',
        }));
        const targetLink = this.getPreauthLinkRow(buildPreauthKey({
          originHubUuid: meta.hubUuid, sourceSaveInstanceId: initiatorSave.saveId, sourceSaveGeneration: initiatorSave.saveGen,
          clientRequestId, role: 'target',
        }));
        const slotOf = (role: CoopExecutorRole, rowLink: Record<string, unknown> | undefined): CoopPreauthSlot => {
          const preauthKey = buildPreauthKey({
            originHubUuid: meta.hubUuid, sourceSaveInstanceId: initiatorSave.saveId, sourceSaveGeneration: initiatorSave.saveGen,
            clientRequestId, role,
          });
          const env = (rowLink ? parseJsonSafe<CoopPreauthEnvelope | undefined>(rowLink.envelope_json, undefined) : undefined) ?? {
            preauthKey,
            role,
            originHubUuid: existing.originHubUuid,
            roomUuid: existing.roomUuid,
            roomGeneration: existing.roomGeneration,
            leaseId: existing.leaseId,
            initiatorDuoId: existing.initiatorDuoId,
            initiatorSaveId: existing.initiatorSaveId,
            initiatorSaveGen: existing.initiatorSaveGen,
            targetDuoId: existing.targetDuoId,
            targetSaveId: existing.targetSaveId,
            targetSaveGen: existing.targetSaveGen,
            actionType: existing.actionType,
            paramsHash: existing.paramsHash,
            trustedAmountCents: existing.trustedAmountCents,
            originDateKey: existing.serviceDate,
          };
          return {
            role,
            preauthKey,
            envelope: env,
            ...(rowLink?.preauth_id ? { preauthId: String(rowLink.preauth_id) } : {}),
            status: String(rowLink?.status || 'PREAUTHED'),
          };
        };
        return {
          hubMeta: meta,
          leaseId: existing.leaseId,
          serviceDate: existing.serviceDate,
          trustedAmountCents: existing.trustedAmountCents,
          initiator: slotOf('initiator', initiatorLink),
          target: slotOf('target', targetLink),
          existingOp: existing,
          tickets: this.listPendingTicketsForOpInTx(existing.opId),
        };
      }

      // 非回放的首次预占/建单若已跨日，禁止按新日期重建（既有结果优先回放）
      if (req.currentServiceDate && /^\d{4}-\d{2}-\d{2}$/.test(req.currentServiceDate) && req.currentServiceDate !== serviceDate) {
        throw new CoopError('COOP_CROSS_DAY_EXPIRED', `原请求日期（${serviceDate}）已跨日（当前 ${req.currentServiceDate}），拒绝跨日首次预占。`, 409);
      }

      {
        const floorEval = this.evaluateEffectiveFloorInTx(
          initiatorSave.saveId,
          initiatorSave.saveGen,
          req.reportedStateSeq ?? 0,
          req.legacyFloorCheck,
          nowMs,
        );
        if (floorEval.reconcileHold) {
          throw new CoopError('COOP_RECONCILE_HOLD', floorEval.reconcileHoldReason || '主档/历史库水位待核对，暂禁预占/建单。', 409);
        }
        if ((req.reportedStateSeq ?? -1) < 0) {
          throw new CoopError('COOP_RECONCILE_HOLD', '缺少经核验的同档主档序号，暂禁预占。', 409);
        }
      }

      const lease = this.getActiveSharedLeaseForPair(initiatorDuoId, targetDuoId);
      if (!lease) {
        throw new CoopError('COOP_NO_ACTIVE_LEASE', '当前双方无生效中的合租合约（ACTIVE），无法发起同居协作。', 409);
      }
      this.assertFivePartyCapabilities(session, targetDuoId, initiatorSave.saveId, initiatorSave.saveGen, '', 0);
      if (isHelpCoopAction(req.actionType) || req.actionType === 'share_meal') {
        this.assertHelpAvailabilityInTx(initiatorDuoId, targetDuoId, 'prepare');
      }
      if (req.actionType === 'help_pet') this.assertHelpPetCompanionEnabled(session, targetDuoId);
      const targetSession = this.getLatestSessionForPet(targetDuoId)!;
      const targetSave = this.resolvePartySaveIdentity(targetSession, '', 0, '目标方');
      this.checkPartyNotHeldInTx('发起方', initiatorSave.saveId, initiatorSave.saveGen);
      this.checkPartyNotHeldInTx('目标方', targetSave.saveId, targetSave.saveGen);

      const makeEnv = (role: CoopExecutorRole): CoopPreauthEnvelope => ({
        preauthKey: buildPreauthKey({
          originHubUuid: meta.hubUuid,
          sourceSaveInstanceId: initiatorSave.saveId,
          sourceSaveGeneration: initiatorSave.saveGen,
          clientRequestId,
          role,
        }),
        role,
        originHubUuid: meta.hubUuid,
        roomUuid: meta.roomUuid,
        roomGeneration: meta.roomGeneration,
        leaseId: lease.lease_id,
        initiatorDuoId,
        initiatorSaveId: initiatorSave.saveId,
        initiatorSaveGen: initiatorSave.saveGen,
        targetDuoId,
        targetSaveId: targetSave.saveId,
        targetSaveGen: targetSave.saveGen,
        actionType: req.actionType,
        paramsHash,
        trustedAmountCents,
        originDateKey: serviceDate,
      });

      const slots: Record<CoopExecutorRole, CoopPreauthSlot> = {
        initiator: { role: 'initiator', preauthKey: makeEnv('initiator').preauthKey, envelope: makeEnv('initiator'), status: 'PREAUTH_PENDING' },
        target: { role: 'target', preauthKey: makeEnv('target').preauthKey, envelope: makeEnv('target'), status: 'PREAUTH_PENDING' },
      };
      const tickets: CoopStageTicket[] = [];
      for (const role of ['initiator', 'target'] as const) {
        const env = slots[role].envelope;
        const existingLink = this.getPreauthLinkRow(slots[role].preauthKey);
        if (existingLink) {
          const st = String(existingLink.status || '');
          if (st === 'RELEASED' || st === 'RELEASE_PENDING' || st === 'PREAUTH_REJECTED') {
            throw new CoopError('PREAUTH_CONFLICT', `${role} 预占键已进入释放/拒绝态（${st}），禁止重新占用。`, 409);
          }
          if (existingLink.op_id && String(existingLink.op_id)) {
            throw new CoopError('PREAUTH_CONFLICT', `${role} 预占键已绑定其他协作单。`, 409);
          }
          const stored = parseJsonSafe<CoopPreauthEnvelope | undefined>(existingLink.envelope_json, undefined);
          if (stored && stableCanonicalJson(stored) !== stableCanonicalJson(env)) {
            throw new CoopError('PREAUTH_CONFLICT', `${role} 同 preauthKey 信封字段不一致（换租/改金额/改收件人），硬拒绝。`, 409);
          }
          slots[role].preauthId = existingLink.preauth_id ? String(existingLink.preauth_id) : undefined;
          slots[role].status = st || 'PREAUTH_PENDING';
          if (st !== 'PREAUTHED') {
            tickets.push(this.ensurePreauthSpendTicketInTx({
              role,
              preauthKey: slots[role].preauthKey,
              envelope: env,
              params,
              preauthId: slots[role].preauthId,
              createdAtMs: originCreatedAtMs,
            }));
          }
          continue;
        }
        this.db
          .prepare(
            `INSERT INTO duo_coop_preauth_links (
              preauth_key, op_id, role, preauth_id, origin_hub_uuid, room_uuid, room_generation, lease_id,
              source_save_instance_id, source_save_generation, client_request_id,
              executor_duo_id, executor_save_id, executor_save_gen, envelope_json, status, created_at_ms, updated_at_ms
            ) VALUES (?, NULL, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PREAUTH_PENDING', ?, ?)`,
          )
          .run(
            slots[role].preauthKey,
            role,
            meta.hubUuid,
            meta.roomUuid,
            meta.roomGeneration,
            lease.lease_id,
            initiatorSave.saveId,
            initiatorSave.saveGen,
            clientRequestId,
            role === 'initiator' ? initiatorDuoId : targetDuoId,
            role === 'initiator' ? initiatorSave.saveId : targetSave.saveId,
            role === 'initiator' ? initiatorSave.saveGen : targetSave.saveGen,
            JSON.stringify(env),
            originCreatedAtMs,
            nowMs,
          );
        tickets.push(this.ensurePreauthSpendTicketInTx({
          role,
          preauthKey: slots[role].preauthKey,
          envelope: env,
          params,
          createdAtMs: originCreatedAtMs,
        }));
      }
      return {
        hubMeta: meta,
        leaseId: lease.lease_id,
        serviceDate,
        trustedAmountCents,
        initiator: slots.initiator,
        target: slots.target,
        tickets,
      };
    });
  }

  createOp(session: CoopHubSession, req: CoopCreateRequest): {
    op: CoopOpRecord;
    created: boolean;
    tickets: CoopStageTicket[];
  } {
    const nowMs = req.nowMs ?? Date.now();
    const originCreatedAtMs = normalizeOriginCreatedAtMs(req.originCreatedAtMs, nowMs);
    const clientRequestId = String(req.clientRequestId || '').trim();
    if (!clientRequestId || clientRequestId.length > 80) {
      throw new CoopError('COOP_INVALID_REQUEST_ID', 'clientRequestId 必填且不超过 80 字。', 400);
    }
    if (!isCoopActionType(req.actionType)) {
      throw new CoopError('COOP_INVALID_ACTION', `不支持的协作动作：${String(req.actionType)}`, 400);
    }
    const serviceDate = String(req.serviceDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) {
      throw new CoopError('COOP_INVALID_SERVICE_DATE', 'serviceDate 必须为 YYYY-MM-DD（取自 Life herLocalMoment）。', 400);
    }
    const { params, paramsHash, trustedAmountCents } = normalizeCoopActionParams(req.actionType, req.params, req.trustedAmountCents);
    if (req.actionType === 'care_sick' && !String(params.expectedSickEpisodeId ?? '').trim()) {
      throw new CoopError('COOP_SICK_EPISODE_MISSING', '首次照料必须绑定可信病次 expectedSickEpisodeId，病次不明时拒绝建票。', 409);
    }
    const initiatorSave = this.resolvePartySaveIdentity(session, req.initiatorSaveId, req.initiatorSaveGen, '发起方');

    return this.withTx(() => {
      const meta = this.getHubMeta();

      // 1) 既有结果优先回放（唯一建单键；create 与 create_rejected_sealed 同事务互斥）
      const existingRow = this.db
        .prepare(
          'SELECT * FROM duo_coop_ops WHERE source_save_instance_id = ? AND source_save_generation = ? AND client_request_id = ?',
        )
        .get(initiatorSave.saveId, initiatorSave.saveGen, clientRequestId) as Record<string, unknown> | undefined;

      if (existingRow) {
        const existing = rowToOp(existingRow)!;
        if (existing.state === 'CREATE_SEALED') {
          throw new CoopError('COOP_CREATE_SEALED', '该请求键已被永久封键（create_rejected_sealed），禁止重建。', 409);
        }
        if (
          existing.paramsHash !== paramsHash ||
          existing.roomUuid !== meta.roomUuid ||
          existing.roomGeneration !== meta.roomGeneration ||
          existing.actionType !== req.actionType ||
          existing.initiatorDuoId !== session.petId ||
          (req.targetDuoId && existing.targetDuoId !== String(req.targetDuoId || '').trim()) ||
          (req.targetSaveId && existing.targetSaveId && existing.targetSaveId !== req.targetSaveId)
        ) {
          throw new CoopError('COOP_REQUEST_CONFLICT', '同 clientRequestId 异参、异参与方或跨房代冲突。', 409);
        }
        return {
          op: existing,
          created: false,
          tickets: this.listPendingTicketsForOpInTx(existing.opId),
        };
      }

      // 2) 跨日首次建单硬拒绝（三项必验注意 ③：非回放的首次建单若已跨日，禁止按新日期重建）
      if (req.currentServiceDate && /^\d{4}-\d{2}-\d{2}$/.test(req.currentServiceDate) && req.currentServiceDate !== serviceDate) {
        throw new CoopError(
          'COOP_CROSS_DAY_EXPIRED',
          `原请求日期（${serviceDate}）已跨日（当前 ${req.currentServiceDate}），拒绝跨日首次重建。`,
          409,
        );
      }

      // 3) 验当前 ACTIVE 租约（严格大写 'ACTIVE'）
      const initiatorDuoId = session.petId;
      const targetDuoId = String(req.targetDuoId || '').trim();
      if (!targetDuoId || targetDuoId === initiatorDuoId) {
        throw new CoopError('COOP_INVALID_TARGET', '目标室友 petId 无效。', 400);
      }

      // 4) 缺省证明/缺证或回退一律拦截建单；主档序号使用经核验的 guard 值
      {
        const floorEval = this.evaluateEffectiveFloorInTx(
          initiatorSave.saveId,
          initiatorSave.saveGen,
          req.reportedStateSeq ?? 0,
          req.legacyFloorCheck,
          nowMs,
        );
        if (floorEval.reconcileHold) {
          throw new CoopError('COOP_RECONCILE_HOLD', floorEval.reconcileHoldReason || '主档/历史库水位待核对，暂禁新建协作单。', 409);
        }
        if ((req.reportedStateSeq ?? -1) < 0) {
          throw new CoopError('COOP_RECONCILE_HOLD', '缺少经核验的同档主档序号，暂禁新建协作单。', 409);
        }
      }

      const lease = this.getActiveSharedLeaseForPair(initiatorDuoId, targetDuoId);
      if (!lease) {
        throw new CoopError('COOP_NO_ACTIVE_LEASE', '当前双方无生效中的合租合约（ACTIVE），无法发起同居协作。', 409);
      }

      // 5) 五方能力硬闸 + 互助同城清醒居家
      this.assertFivePartyCapabilities(
        session,
        targetDuoId,
        initiatorSave.saveId,
        initiatorSave.saveGen,
        '',
        0,
      );
      if (isHelpCoopAction(req.actionType) || req.actionType === 'share_meal') {
        this.assertHelpAvailabilityInTx(initiatorDuoId, targetDuoId, 'create');
      }
      if (req.actionType === 'help_pet') this.assertHelpPetCompanionEnabled(session, targetDuoId);
      const targetSession = this.getLatestSessionForPet(targetDuoId)!;
      const targetSave = this.resolvePartySaveIdentity(targetSession, req.targetSaveId, req.targetSaveGen, '目标方');
      if (initiatorSave.saveId === targetSave.saveId && initiatorSave.saveGen === targetSave.saveGen) {
        throw new CoopError('COOP_SAME_SAVE_FORBIDDEN', '发起方与目标方为同一存档代次，禁止自协作。', 409);
      }
      const targetPetRow = this.db.prepare('SELECT json FROM pets WHERE pet_id = ?').get(targetDuoId) as { json?: string } | undefined;
      let targetServiceDate = serviceDate;
      try {
        const tp = targetPetRow?.json ? JSON.parse(targetPetRow.json) as Record<string, unknown> : null;
        const cand = typeof tp?.serviceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(tp.serviceDate) ? tp.serviceDate : '';
        if (cand) targetServiceDate = cand;
        else if (typeof req.targetServiceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.targetServiceDate)) targetServiceDate = req.targetServiceDate;
      } catch { /* use initiator serviceDate fallback */ }

      // 6) 验双端预占信封与当前 ACTIVE 租约/双方完全一致（换租绝不允许把原预占转给新室友）
      const envExpected = {
        originHubUuid: meta.hubUuid,
        roomUuid: meta.roomUuid,
        roomGeneration: meta.roomGeneration,
        leaseId: lease.lease_id,
        initiatorDuoId,
        initiatorSaveId: initiatorSave.saveId,
        initiatorSaveGen: initiatorSave.saveGen,
        targetDuoId,
        targetSaveId: targetSave.saveId,
        targetSaveGen: targetSave.saveGen,
        actionType: req.actionType,
        paramsHash,
        trustedAmountCents,
        originDateKey: serviceDate,
        sourceSaveInstanceId: initiatorSave.saveId,
        sourceSaveGeneration: initiatorSave.saveGen,
        clientRequestId,
      };
      const makeEnv = (role: CoopExecutorRole): CoopPreauthEnvelope => ({
        preauthKey: buildPreauthKey({
          originHubUuid: meta.hubUuid,
          sourceSaveInstanceId: initiatorSave.saveId,
          sourceSaveGeneration: initiatorSave.saveGen,
          clientRequestId,
          role,
        }),
        role,
        originHubUuid: meta.hubUuid,
        roomUuid: meta.roomUuid,
        roomGeneration: meta.roomGeneration,
        leaseId: lease.lease_id,
        initiatorDuoId,
        initiatorSaveId: initiatorSave.saveId,
        initiatorSaveGen: initiatorSave.saveGen,
        targetDuoId,
        targetSaveId: targetSave.saveId,
        targetSaveGen: targetSave.saveGen,
        actionType: req.actionType,
        paramsHash,
        trustedAmountCents,
        originDateKey: serviceDate,
      });
      const suppliedPreauths: Record<CoopExecutorRole, CoopPreauthInput | undefined> = {
        initiator: req.initiatorPreauth,
        target: req.targetPreauth,
      };
      if (!suppliedPreauths.initiator || !suppliedPreauths.target) {
        throw new CoopError('COOP_PREAUTH_REQUIRED', '建单必须同时提交双端不可变预占信封（initiatorPreauth + targetPreauth）。', 409);
      }
      for (const role of ['initiator', 'target'] as const) {
        const supplied = suppliedPreauths[role]!;
        const suppliedId = typeof supplied.preauthId === 'string' ? supplied.preauthId.trim() : '';
        if (!suppliedId) {
          throw new CoopError('COOP_PREAUTH_NOT_CONFIRMED', `${role} 预占尚未获得原档真实肯定回执（preauthId 为空），禁止建单。`, 409);
        }
        this.validatePreauthEnvelopeMatches(supplied, role, envExpected);
        const preauthKey = buildPreauthKey({
          originHubUuid: meta.hubUuid,
          sourceSaveInstanceId: initiatorSave.saveId,
          sourceSaveGeneration: initiatorSave.saveGen,
          clientRequestId,
          role,
        });
        const link = this.getPreauthLinkRow(preauthKey);
        if (!link) throw new CoopError('COOP_PREAUTH_NOT_CONFIRMED', `${role} 预占映射不存在，禁止无预占建单。`, 409);
        if (link.op_id) throw new CoopError('COOP_PREAUTH_CONFLICT', `${role} 预占已绑定其他协作单，禁止重复建单。`, 409);
        if (String(link.role) !== role) throw new CoopError('COOP_PREAUTH_OWNER_MISMATCH', `${role} 预占角色不匹配。`, 409);
        if (String(link.status) !== 'PREAUTHED' || !String(link.preauth_id || '').trim()) {
          throw new CoopError('COOP_PREAUTH_NOT_CONFIRMED', `${role} 预占尚未确认（${String(link.status || '')}），禁止建单。`, 409);
        }
        if (String(link.preauth_id) !== suppliedId) {
          throw new CoopError('COOP_PREAUTH_ID_CONFLICT', `${role} 建单提交的 preauthId 与原档确认回执不一致。`, 409);
        }
        const expDuo = role === 'initiator' ? initiatorDuoId : targetDuoId;
        const expSave = role === 'initiator' ? initiatorSave.saveId : targetSave.saveId;
        const expGen = role === 'initiator' ? initiatorSave.saveGen : targetSave.saveGen;
        if (
          String(link.executor_duo_id) !== expDuo
          || String(link.executor_save_id) !== expSave
          || Number(link.executor_save_gen) !== expGen
        ) {
          throw new CoopError('COOP_PREAUTH_OWNER_MISMATCH', `${role} 预占执行者与原档/参与者不一致，禁止建单。`, 409);
        }
        const storedEnv = parseJsonSafe<CoopPreauthEnvelope | undefined>(link.envelope_json, undefined)
          ?? this.buildEnvelopeFromRow(link);
        if (stableCanonicalJson(storedEnv) !== stableCanonicalJson(supplied.envelope)) {
          throw new CoopError('COOP_PREAUTH_CONFLICT', `${role} 建单信封与原预占信封不一致（换租/改金额/改收件人），硬拒绝。`, 409);
        }
      }

      const opId = `coop_${randomUUID().slice(0, 12)}`;

      // 7) 双方日额权威核验（按各主体稳定档代 + 各自服务日；排除本单防自阻；拼桌第 3 餐仍可吃仅 Life 停社交增益）
      this.checkPartyNotHeldInTx('发起方', initiatorSave.saveId, initiatorSave.saveGen);
      this.checkPartyNotHeldInTx('目标方', targetSave.saveId, targetSave.saveGen);
      const mergedExternalUsage = this.collectExternalUsage(req.externalDailyUsage, initiatorSave, targetSave);
      const externalHelperRewardBase = this.externalUsageCount(
        mergedExternalUsage,
        initiatorSave.saveId,
        initiatorSave.saveGen,
        serviceDate,
        'helper_reward',
        clientRequestId,
      );
      const quotasToReserve: Array<{ saveId: string; saveGen: number; serviceDate: string; bucket: string }> = [];
      const usageOf = (saveId: string, saveGen: number, date: string, bucket: string) =>
        this.getDailyUsageExcludingOp(saveId, saveGen, date, bucket, opId)
        + this.externalUsageCount(mergedExternalUsage, saveId, saveGen, date, bucket, clientRequestId);
      if (req.actionType === 'care_sick') {
        if (usageOf(initiatorSave.saveId, initiatorSave.saveGen, serviceDate, 'care_sick_out') >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '发起方今日生病照料已达上限（2 次/日）。', 429);
        }
        if (usageOf(targetSave.saveId, targetSave.saveGen, targetServiceDate, 'care_sick_in') >= 1) {
          throw new CoopError('COOP_DAILY_LIMIT', '目标方今日已接受过生病照料（1 次/日）。', 429);
        }
        quotasToReserve.push(
          { saveId: initiatorSave.saveId, saveGen: initiatorSave.saveGen, serviceDate, bucket: 'care_sick_out' },
          { saveId: targetSave.saveId, saveGen: targetSave.saveGen, serviceDate: targetServiceDate, bucket: 'care_sick_in' },
        );
      } else if (req.actionType === 'gift_roommate') {
        if (usageOf(targetSave.saveId, targetSave.saveGen, targetServiceDate, 'gift_roommate_in') >= 1) {
          throw new CoopError('COOP_DAILY_LIMIT', '目标方今日已收过同居赠礼（1 次/日）。', 429);
        }
        quotasToReserve.push({ saveId: targetSave.saveId, saveGen: targetSave.saveGen, serviceDate: targetServiceDate, bucket: 'gift_roommate_in' });
      } else if (req.actionType === 'help_farm') {
        if (usageOf(initiatorSave.saveId, initiatorSave.saveGen, serviceDate, 'help_farm_out') >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '发起方今日帮浇水已达上限（2 次/日）。', 429);
        }
        if (usageOf(targetSave.saveId, targetSave.saveGen, targetServiceDate, 'help_farm_in') >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '目标方今日接受帮浇水已达上限（2 次/日）。', 429);
        }
        quotasToReserve.push(
          { saveId: initiatorSave.saveId, saveGen: initiatorSave.saveGen, serviceDate, bucket: 'help_farm_out' },
          { saveId: targetSave.saveId, saveGen: targetSave.saveGen, serviceDate: targetServiceDate, bucket: 'help_farm_in' },
        );
      } else if (req.actionType === 'help_pet') {
        if (usageOf(initiatorSave.saveId, initiatorSave.saveGen, serviceDate, 'help_pet_out') >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '发起方今日代照宠已达上限（2 次/日）。', 429);
        }
        if (usageOf(targetSave.saveId, targetSave.saveGen, targetServiceDate, 'help_pet_in') >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '目标方今日接受代照宠已达上限（2 次/日）。', 429);
        }
        quotasToReserve.push(
          { saveId: initiatorSave.saveId, saveGen: initiatorSave.saveGen, serviceDate, bucket: 'help_pet_out' },
          { saveId: targetSave.saveId, saveGen: targetSave.saveGen, serviceDate: targetServiceDate, bucket: 'help_pet_in' },
        );
      }

      const isHelp = isHelpCoopAction(req.actionType);
      const initialState: CoopOpState = isHelp ? 'IN_PENDING' : 'OUT_PENDING';
      // 注意 ①：互助类直发 `in` 时同事务原子置 `in_published_at_ms = nowMs`！
      const inPublishedAtMs = isHelp ? nowMs : null;
      const outDeadlineMs = isHelp ? null : nowMs + COOP_OUT_TTL_MS;
      const inDeadlineMs = isHelp ? nowMs + COOP_IN_TTL_MS : null;

      this.db
        .prepare(
          `INSERT INTO duo_coop_ops (
            op_id, origin_hub_uuid, room_uuid, room_generation, lease_id,
            source_save_instance_id, source_save_generation, client_request_id,
            action_type, params_json, params_hash,
            initiator_duo_id, initiator_save_id, initiator_save_gen,
            target_duo_id, target_save_id, target_save_gen,
            service_date, target_service_date, external_helper_reward, helper_reward_date, trusted_amount_cents,
            state, version, in_published_at_ms, in_never_published,
            out_deadline_ms, in_deadline_ms, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, ?, ?, ?, ?)`,
        )
        .run(
          opId,
          meta.hubUuid,
          meta.roomUuid,
          meta.roomGeneration,
          lease.lease_id,
          initiatorSave.saveId,
          initiatorSave.saveGen,
          clientRequestId,
          req.actionType,
          JSON.stringify(params),
          paramsHash,
          initiatorDuoId,
          initiatorSave.saveId,
          initiatorSave.saveGen,
          targetDuoId,
          targetSave.saveId,
          targetSave.saveGen,
          serviceDate,
          targetServiceDate,
          externalHelperRewardBase,
          serviceDate,
          trustedAmountCents,
          initialState,
          inPublishedAtMs,
          outDeadlineMs,
          inDeadlineMs,
          originCreatedAtMs,
          nowMs,
        );

      // 8) 建立双唯一约束预占映射 `UNIQUE(preauth_key)` + `UNIQUE(op_id, role)`，并补发建单前预占票
      const boundLinks: Record<CoopExecutorRole, { preauthKey: string; preauthId: string; envelope: CoopPreauthEnvelope; status: string }> = {
        initiator: { preauthKey: '', preauthId: '', envelope: makeEnv('initiator'), status: 'PREAUTH_PENDING' },
        target: { preauthKey: '', preauthId: '', envelope: makeEnv('target'), status: 'PREAUTH_PENDING' },
      };
      for (const role of ['initiator', 'target'] as const) {
        const supplied = suppliedPreauths[role];
        const expectedEnv = makeEnv(role);
        const preauthKey = supplied?.preauthKey ?? expectedEnv.preauthKey;
        const env = supplied?.envelope ?? expectedEnv;
        const existingLink = this.getPreauthLinkRow(preauthKey);
        if (existingLink) {
          const st = String(existingLink.status || '');
          if (st === 'RELEASED' || st === 'RELEASE_PENDING' || st === 'PREAUTH_REJECTED') {
            throw new CoopError('PREAUTH_CONFLICT', `${role} 预占键已释放/拒绝（${st}），禁止建单占用。`, 409);
          }
          if (existingLink.op_id && String(existingLink.op_id)) {
            throw new CoopError('PREAUTH_CONFLICT', `${role} 预占键已绑定其他协作单。`, 409);
          }
          const stored = parseJsonSafe<CoopPreauthEnvelope | undefined>(existingLink.envelope_json, undefined);
          if (stored && stableCanonicalJson(stored) !== stableCanonicalJson(env)) {
            throw new CoopError('PREAUTH_CONFLICT', `${role} 同 preauthKey 信封字段不一致（换租/改金额/改收件人）。`, 409);
          }
        }
        const priorPreauthId = String(existingLink?.preauth_id || '');
        if (supplied?.preauthId && priorPreauthId && supplied.preauthId !== priorPreauthId) {
          throw new CoopError('PREAUTH_CONFLICT', `${role} 建单提交的 preauthId 与原预占不一致。`, 409);
        }
        const preauthId = supplied?.preauthId || priorPreauthId;
        const execDuo = role === 'initiator' ? initiatorDuoId : targetDuoId;
        const execSave = role === 'initiator' ? initiatorSave.saveId : targetSave.saveId;
        const execGen = role === 'initiator' ? initiatorSave.saveGen : targetSave.saveGen;
        const nextStatus = existingLink && String(existingLink.status) === 'PREAUTHED' && priorPreauthId ? 'PREAUTHED' : 'PREAUTH_PENDING';
        this.db
          .prepare(
            `INSERT INTO duo_coop_preauth_links (
              preauth_key, op_id, role, preauth_id, origin_hub_uuid, room_uuid, room_generation, lease_id,
              source_save_instance_id, source_save_generation, client_request_id,
              executor_duo_id, executor_save_id, executor_save_gen, envelope_json, status, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(preauth_key) DO UPDATE SET
              op_id = excluded.op_id,
              preauth_id = CASE WHEN duo_coop_preauth_links.preauth_id != '' THEN duo_coop_preauth_links.preauth_id WHEN excluded.preauth_id != '' THEN excluded.preauth_id ELSE '' END,
              status = CASE WHEN duo_coop_preauth_links.status = 'PREAUTHED' AND duo_coop_preauth_links.preauth_id != '' THEN 'PREAUTHED' ELSE 'PREAUTH_PENDING' END,
              updated_at_ms = excluded.updated_at_ms`,
          )
          .run(
            preauthKey,
            opId,
            role,
            preauthId,
            meta.hubUuid,
            meta.roomUuid,
            meta.roomGeneration,
            lease.lease_id,
            initiatorSave.saveId,
            initiatorSave.saveGen,
            clientRequestId,
            execDuo,
            execSave,
            execGen,
            JSON.stringify(env),
            nextStatus,
            originCreatedAtMs,
            nowMs,
          );
        // 把已有 preauth_spend 票绑定到本单，冻结隔离时可按 opId 一并拦截
        this.db
          .prepare("UPDATE duo_coop_stage_outbox SET op_id = ? WHERE stage = 'preauth_spend' AND preauth_key = ? AND op_id IS NULL")
          .run(opId, preauthKey);
        if (nextStatus !== 'PREAUTHED') {
          // 补发预占票同样沿用首次发起时点
          this.ensurePreauthSpendTicketInTx({
            role,
            preauthKey,
            envelope: env,
            params,
            preauthId: preauthId || undefined,
            opId,
            createdAtMs: originCreatedAtMs,
          });
        }
        boundLinks[role] = { preauthKey, preauthId, envelope: env, status: nextStatus };
      }

      // 9) 写入日额占位（各主体按各自权威服务日）
      for (const q of quotasToReserve) {
        this.reserveDailyLimit(q.saveId, q.saveGen, q.serviceDate, q.bucket, opId, nowMs, 1);
      }

      // 10) 仅当两侧不可变预占均确认后才签发首张执行票（携带角色预占键/信封）
      const op = this.getOpByIdInTx(opId)!;
      this.issueInitialExecutionTicketInTx(op, nowMs);
      const opAfter = this.getOpByIdInTx(opId)!;

      return {
        op: opAfter,
        created: true,
        tickets: this.listPendingTicketsForOpInTx(opId),
      };
    });
  }

  /**
   * 建单前原子封键（`POST /api/coop/seal-create`）：
   * - 与 `createOp` 在同一 `BEGIN IMMEDIATE` 事务内严格互斥；
   * - 若已建单，返回原单供续追；若未建单，永久写入 `CREATE_SEALED` 墓碑并向双端各角色补投无 `opId` 的 `preauth_release`。
   */
  sealCreateKey(session: CoopHubSession, req: CoopSealCreateRequest): {
    sealed: boolean;
    alreadyCreated: boolean;
    op?: CoopOpRecord;
    sealProof?: CoopSealProof;
    releaseTickets: CoopStageTicket[];
  } {
    const nowMs = req.nowMs ?? Date.now();
    return this.withTx(() => {
      const meta = this.getHubMeta();
      const existingRow = this.db
        .prepare(
          'SELECT * FROM duo_coop_ops WHERE source_save_instance_id = ? AND source_save_generation = ? AND client_request_id = ?',
        )
        .get(req.sourceSaveInstanceId, req.sourceSaveGeneration, req.clientRequestId) as Record<string, unknown> | undefined;

      if (existingRow) {
        const existing = rowToOp(existingRow)!;
        if (existing.state !== 'CREATE_SEALED') {
          return {
            sealed: false,
            alreadyCreated: true,
            op: existing,
            releaseTickets: [],
          };
        }
        // 已封键：幂等返回原封键证明与待 ACK 的释放票
        const pending = this.db
          .prepare("SELECT payload_json FROM duo_coop_stage_outbox WHERE stage = 'preauth_release' AND preauth_key IN (?, ?) AND status = 'PENDING'")
          .all(
            buildPreauthKey({
              originHubUuid: meta.hubUuid,
              sourceSaveInstanceId: req.sourceSaveInstanceId,
              sourceSaveGeneration: req.sourceSaveGeneration,
              clientRequestId: req.clientRequestId,
              role: 'initiator',
            }),
            buildPreauthKey({
              originHubUuid: meta.hubUuid,
              sourceSaveInstanceId: req.sourceSaveInstanceId,
              sourceSaveGeneration: req.sourceSaveGeneration,
              clientRequestId: req.clientRequestId,
              role: 'target',
            }),
          ) as Array<{ payload_json: string }>;
        return {
          sealed: true,
          alreadyCreated: false,
          sealProof: existing.sealProof ?? undefined,
          releaseTickets: pending.map((r) => JSON.parse(r.payload_json) as CoopStageTicket),
        };
      }

      if (session.petId !== req.initiatorDuoId) {
        throw new CoopError('COOP_FORBIDDEN', '仅发起方本人同代会话可封键未建单请求。', 403);
      }
      if (
        !session.saveInstanceId
        || session.saveInstanceId !== req.sourceSaveInstanceId
        || session.saveGeneration !== req.sourceSaveGeneration
        || req.initiatorSaveId !== req.sourceSaveInstanceId
        || req.initiatorSaveGen !== req.sourceSaveGeneration
      ) {
        throw new CoopError('COOP_SAVE_GEN_MISMATCH', '封键请求的发起档代/代次与会话或原信封不一致（同 ID 异代禁止封键）。', 409);
      }
      this.checkPartyNotHeldInTx('发起方', req.sourceSaveInstanceId, req.sourceSaveGeneration);
      this.checkPartyNotHeldInTx('目标方', req.targetSaveId, req.targetSaveGen);
      // 缺证/水位回退时严禁封票（但已封键的幂等回放已在上面放行）
      {
        const floorEval = this.evaluateEffectiveFloorInTx(
          req.sourceSaveInstanceId,
          req.sourceSaveGeneration,
          req.reportedStateSeq ?? 0,
          req.legacyFloorCheck,
          nowMs,
        );
        if (floorEval.reconcileHold) {
          throw new CoopError('COOP_RECONCILE_HOLD', floorEval.reconcileHoldReason || '主档/历史库水位待核对，暂禁封票。', 409);
        }
        if ((req.reportedStateSeq ?? -1) < 0) {
          throw new CoopError('COOP_RECONCILE_HOLD', '缺少经核验的同档主档序号，暂禁封票。', 409);
        }
      }

      const sealProof: CoopSealProof = {
        sealed: true,
        sealType: 'create_rejected_sealed',
        originHubUuid: meta.hubUuid,
        roomUuid: meta.roomUuid,
        roomGeneration: meta.roomGeneration,
        sourceSaveInstanceId: req.sourceSaveInstanceId,
        sourceSaveGeneration: req.sourceSaveGeneration,
        clientRequestId: req.clientRequestId,
        paramsHash: req.paramsHash,
        sealedAtMs: nowMs,
      };
      const internalSealRowId = `seal_${createHash('sha256')
        .update(`${meta.hubUuid}:${req.sourceSaveInstanceId}:${req.sourceSaveGeneration}:${req.clientRequestId}`)
        .digest('hex')
        .slice(0, 16)}`;

      this.db
        .prepare(
          `INSERT INTO duo_coop_ops (
            op_id, origin_hub_uuid, room_uuid, room_generation, lease_id,
            source_save_instance_id, source_save_generation, client_request_id,
            action_type, params_json, params_hash,
            initiator_duo_id, initiator_save_id, initiator_save_gen,
            target_duo_id, target_save_id, target_save_gen,
            service_date, helper_reward_date, trusted_amount_cents,
            state, version, in_published_at_ms, in_never_published,
            terminal_reason, seal_proof_json, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CREATE_SEALED', 1, NULL, 1, ?, ?, ?, ?)`,
        )
        .run(
          internalSealRowId,
          meta.hubUuid,
          meta.roomUuid,
          meta.roomGeneration,
          req.leaseId,
          req.sourceSaveInstanceId,
          req.sourceSaveGeneration,
          req.clientRequestId,
          req.actionType,
          req.paramsHash,
          req.initiatorDuoId,
          req.initiatorSaveId,
          req.initiatorSaveGen,
          req.targetDuoId,
          req.targetSaveId,
          req.targetSaveGen,
          req.originDateKey,
          req.originDateKey,
          req.trustedAmountCents,
          req.reason || 'create_rejected_sealed',
          JSON.stringify(sealProof),
          normalizeOriginCreatedAtMs(req.originCreatedAtMs, nowMs),
          nowMs,
        );

      const releaseTickets: CoopStageTicket[] = [];
      for (const role of ['initiator', 'target'] as const) {
        const preauthKey = buildPreauthKey({
          originHubUuid: meta.hubUuid,
          sourceSaveInstanceId: req.sourceSaveInstanceId,
          sourceSaveGeneration: req.sourceSaveGeneration,
          clientRequestId: req.clientRequestId,
          role,
        });
        const execDuo = role === 'initiator' ? req.initiatorDuoId : req.targetDuoId;
        const execSave = role === 'initiator' ? req.initiatorSaveId : req.targetSaveId;
        const execGen = role === 'initiator' ? req.initiatorSaveGen : req.targetSaveGen;
        const preauthId = role === 'initiator' ? (req.initiatorPreauthId || '') : (req.targetPreauthId || '');
        const envelope: CoopPreauthEnvelope = {
          preauthKey,
          role,
          originHubUuid: meta.hubUuid,
          roomUuid: meta.roomUuid,
          roomGeneration: meta.roomGeneration,
          leaseId: req.leaseId,
          initiatorDuoId: req.initiatorDuoId,
          initiatorSaveId: req.initiatorSaveId,
          initiatorSaveGen: req.initiatorSaveGen,
          targetDuoId: req.targetDuoId,
          targetSaveId: req.targetSaveId,
          targetSaveGen: req.targetSaveGen,
          actionType: req.actionType,
          paramsHash: req.paramsHash,
          trustedAmountCents: req.trustedAmountCents,
          originDateKey: req.originDateKey,
        };
        // 封键与建单互斥：若该键已被建单占用，绝不能再写入释放票
        const occupied = this.getPreauthLinkRow(preauthKey);
        if (occupied?.op_id && String(occupied.op_id)) {
          throw new CoopError('COOP_REQUEST_CONFLICT', '该请求键已建单，禁止封键。', 409);
        }
        if (occupied) {
          const storedEnv = parseJsonSafe<CoopPreauthEnvelope | undefined>(occupied.envelope_json, undefined);
          if (
            storedEnv && (
              storedEnv.role !== role ||
              storedEnv.originHubUuid !== envelope.originHubUuid ||
              storedEnv.roomUuid !== envelope.roomUuid ||
              storedEnv.roomGeneration !== envelope.roomGeneration ||
              storedEnv.leaseId !== envelope.leaseId ||
              storedEnv.initiatorDuoId !== envelope.initiatorDuoId ||
              storedEnv.initiatorSaveId !== envelope.initiatorSaveId ||
              storedEnv.initiatorSaveGen !== envelope.initiatorSaveGen ||
              storedEnv.targetDuoId !== envelope.targetDuoId ||
              storedEnv.targetSaveId !== envelope.targetSaveId ||
              storedEnv.targetSaveGen !== envelope.targetSaveGen ||
              storedEnv.actionType !== envelope.actionType ||
              storedEnv.paramsHash !== envelope.paramsHash ||
              storedEnv.trustedAmountCents !== envelope.trustedAmountCents ||
              storedEnv.originDateKey !== envelope.originDateKey
            )
          ) {
            throw new CoopError('PREAUTH_CONFLICT', '封键请求信封与原预占信封不一致（改金额/换租/改收件人），硬拒绝。', 409);
          }
        }
        this.withdrawPreauthSpendTicketsInTx(preauthKey, nowMs);
        this.db
          .prepare(
            `INSERT INTO duo_coop_preauth_links (
              preauth_key, op_id, role, preauth_id, origin_hub_uuid, room_uuid, room_generation, lease_id,
              source_save_instance_id, source_save_generation, client_request_id,
              executor_duo_id, executor_save_id, executor_save_gen, envelope_json, status, created_at_ms, updated_at_ms
            ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RELEASE_PENDING', ?, ?)
            ON CONFLICT(preauth_key) DO UPDATE SET
              role = excluded.role,
              preauth_id = CASE WHEN excluded.preauth_id != '' THEN excluded.preauth_id ELSE duo_coop_preauth_links.preauth_id END,
              lease_id = excluded.lease_id,
              envelope_json = excluded.envelope_json,
              status = 'RELEASE_PENDING',
              updated_at_ms = excluded.updated_at_ms`,
          )
          .run(
            preauthKey,
            role,
            preauthId,
            meta.hubUuid,
            meta.roomUuid,
            meta.roomGeneration,
            req.leaseId,
            req.sourceSaveInstanceId,
            req.sourceSaveGeneration,
            req.clientRequestId,
            execDuo,
            execSave,
            execGen,
            JSON.stringify(envelope),
            nowMs,
            nowMs,
          );
        const ticket: CoopStageTicket = {
          protocolVersion: 2,
          schemaVersion: 1,
          ticketId: `prel_seal_${internalSealRowId}_${role}`,
          stage: 'preauth_release',
          // 未建单封键明确不含 opId！
          originHubUuid: meta.hubUuid,
          roomUuid: meta.roomUuid,
          roomGeneration: meta.roomGeneration,
          leaseId: req.leaseId,
          actionType: req.actionType,
          params: {},
          paramsHash: req.paramsHash,
          serviceDate: req.originDateKey,
          trustedAmountCents: req.trustedAmountCents,
          executor: {
            executorRole: role,
            executorDuoId: execDuo,
            executorSaveId: execSave,
            executorSaveGen: execGen,
          },
          preauthKey,
          ...(preauthId ? { preauthId } : {}),
          preauthEnvelope: envelope,
          sealProof,
          noRefundAssets: true,
          createdAtMs: nowMs,
        };
        this.enqueueStageTicketInTx(ticket);
        releaseTickets.push(ticket);
      }

      return {
        sealed: true,
        alreadyCreated: false,
        sealProof,
        releaseTickets,
      };
    });
  }

  /**
   * 主动撤销 `OUT_PENDING`（例如用户或调用方在 `out` 完成前撤单）：
   * 同事务核实 `in_published_at_ms IS NULL` 并立即原子置 `in_never_published = 1`。
   */
  requestCancelOut(session: CoopHubSession, opId: string, nowMs = Date.now()): CoopOpRecord {
    return this.withTx(() => {
      const op = this.getOpByIdInTx(opId);
      if (!op) throw new CoopError('COOP_OP_NOT_FOUND', '协作单不存在。', 404);
      if (op.initiatorDuoId !== session.petId) {
        throw new CoopError('COOP_FORBIDDEN', '仅发起方可撤销待扣款协作单。', 403);
      }
      if (
        !session.saveInstanceId
        || session.saveInstanceId !== op.initiatorSaveId
        || session.saveGeneration !== op.initiatorSaveGen
      ) {
        throw new CoopError('COOP_SAVE_GEN_MISMATCH', '同 ID 异代会话禁止撤销原档代协作单。', 409);
      }
      if (op.state !== 'OUT_PENDING') {
        throw new CoopError('COOP_INVALID_TRANSITION', `当前状态 ${op.state} 不允许进入 OUT_CANCEL_PENDING。`, 409);
      }
      if (op.inPublishedAtMs !== null) {
        throw new CoopError('COOP_IN_ALREADY_PUBLISHED', '已发布目标执行票，禁止进入 OUT_CANCEL_PENDING。', 409);
      }
      this.transitionToOutCancelPendingInTx(op, nowMs);
      return this.getOpByIdInTx(opId)!;
    });
  }

  /**
   * 租约/能力失效或超时撤回已交付执行票时，给执行端档代加临时隔离，直到其本人同步拿到撤销票：
   * 防止执行端 Life 在尚未同步前仅凭本地旧票就首次转托管/进食（旧票已作废但本地文件未更新）。
   * 已有隔离（floor_hold/legacy 留证等）保留原文证据，不覆盖；执行端干净同步时按既有 ownHold 规则自动清除。
   */
  private pauseExecutorForCancelPendingInTx(op: CoopOpRecord, stage: 'out' | 'in', nowMs: number): void {
    const execSaveId = stage === 'in' ? op.targetSaveId : op.initiatorSaveId;
    const execSaveGen = stage === 'in' ? op.targetSaveGen : op.initiatorSaveGen;
    if (!execSaveId || !(execSaveGen >= 1)) return;
    if (this.getSaveHoldInTx(execSaveId, execSaveGen)) return;
    this.setSaveHoldInTx(
      execSaveId,
      execSaveGen,
      'cancel_hold',
      `协作单 ${op.opId} 已进入撤销核对（租约/能力失效或超时），暂停执行端旧票首次执行，待同步撤销票后恢复。`,
      { kind: 'cancel_pending_hold', opId: op.opId, stage: stage === 'in' ? 'cancel_in' : 'cancel_out' },
      nowMs,
    );
  }

  private transitionToOutCancelPendingInTx(op: CoopOpRecord, nowMs: number, pauseExecutor = false): void {
    // 铁律：进入 OUT_CANCEL_PENDING 必须同事务核实 in_published_at_ms IS NULL 并原子置 in_never_published = 1
    const res = this.db
      .prepare(
        `UPDATE duo_coop_ops
         SET state = 'OUT_CANCEL_PENDING', in_never_published = 1, version = version + 1, updated_at_ms = ?
         WHERE op_id = ? AND state = 'OUT_PENDING' AND in_published_at_ms IS NULL`,
      )
      .run(nowMs, op.opId);
    if (Number(res.changes || 0) === 0) return;
    this.withdrawPendingTicketsInTx(op.opId, ['out'], nowMs);
    if (pauseExecutor) this.pauseExecutorForCancelPendingInTx(op, 'out', nowMs);
    this.enqueueStageTicketInTx({
      protocolVersion: 2,
      schemaVersion: 1,
      ticketId: `cout_${op.opId}`,
      stage: 'cancel_out',
      opId: op.opId,
      originHubUuid: op.originHubUuid,
      roomUuid: op.roomUuid,
      roomGeneration: op.roomGeneration,
      leaseId: op.leaseId,
      actionType: op.actionType,
      params: op.params,
      paramsHash: op.paramsHash,
      serviceDate: op.serviceDate,
      trustedAmountCents: op.trustedAmountCents,
      executor: {
        executorRole: 'initiator',
        executorDuoId: op.initiatorDuoId,
        executorSaveId: op.initiatorSaveId,
        executorSaveGen: op.initiatorSaveGen,
      },
      createdAtMs: nowMs,
    });
  }

  private transitionToInCancelPendingInTx(op: CoopOpRecord, nowMs: number, pauseExecutor = false): void {
    // 铁律：已发 `in`（in_published_at_ms IS NOT NULL）必走 IN_CANCEL_PENDING，严禁直接退款！
    const res = this.db
      .prepare(
        `UPDATE duo_coop_ops
         SET state = 'IN_CANCEL_PENDING', version = version + 1, updated_at_ms = ?
         WHERE op_id = ? AND state = 'IN_PENDING' AND in_published_at_ms IS NOT NULL`,
      )
      .run(nowMs, op.opId);
    if (Number(res.changes || 0) === 0) return;
    this.withdrawPendingTicketsInTx(op.opId, ['in'], nowMs);
    if (pauseExecutor) this.pauseExecutorForCancelPendingInTx(op, 'in', nowMs);
    this.enqueueStageTicketInTx({
      protocolVersion: 2,
      schemaVersion: 1,
      ticketId: `cin_${op.opId}`,
      stage: 'cancel_in',
      opId: op.opId,
      originHubUuid: op.originHubUuid,
      roomUuid: op.roomUuid,
      roomGeneration: op.roomGeneration,
      leaseId: op.leaseId,
      actionType: op.actionType,
      params: op.params,
      paramsHash: op.paramsHash,
      serviceDate: op.serviceDate,
      helperRewardDate: op.helperRewardDate,
      trustedAmountCents: op.trustedAmountCents,
      executor: {
        executorRole: 'target',
        executorDuoId: op.targetDuoId,
        executorSaveId: op.targetSaveId,
        executorSaveGen: op.targetSaveGen,
      },
      createdAtMs: nowMs,
    });
  }

  /** 写入源托管原件（仅首次；已存在时任何不同副本/摘要都拒绝，托管原件不可变）。 */
  private storeSourceEscrowInTx(op: CoopOpRecord, escrowPayload: unknown, escrowDigest: unknown, nowMs: number): boolean {
    if (!escrowPayload || typeof escrowPayload !== 'object' || Array.isArray(escrowPayload)) return false;
    const digest = typeof escrowDigest === 'string' ? escrowDigest.trim() : '';
    if (!digest) return false;
    const payload = escrowPayload as Record<string, unknown>;
    if (op.escrowPayload || op.escrowDigest) {
      if (!op.escrowPayload || !op.escrowDigest) return false;
      if (op.escrowDigest !== digest) return false;
      return stableCanonicalJson(op.escrowPayload) === stableCanonicalJson(payload);
    }
    this.db
      .prepare('UPDATE duo_coop_ops SET escrow_payload_json = ?, escrow_digest = ?, updated_at_ms = ? WHERE op_id = ?')
      .run(JSON.stringify(payload), digest, nowMs, op.opId);
    return true;
  }

  private transitionToRefundPendingInTx(
    op: CoopOpRecord,
    targetProof: Record<string, unknown> | null,
    setInNeverPublished: boolean,
    nowMs: number,
  ): void {
    // 铁律：退款只认发起端已持久化的源托管原件与摘要，绝不接受目标方随拒绝附带的载荷/摘要重建。
    const fresh = this.getOpByIdInTx(op.opId) ?? op;
    const nextEscrow = fresh.escrowPayload;
    const nextDigest = fresh.escrowDigest;
    if (!nextEscrow && !nextDigest) {
      throw new CoopError('COOP_ESCROW_MISSING', '缺少源托管原件与摘要，禁止进入退款分支。', 409);
    }
    const nextProof = targetProof ?? fresh.targetProof;
    this.db
      .prepare(
        `UPDATE duo_coop_ops
         SET state = 'REFUND_PENDING',
             in_never_published = CASE WHEN ? = 1 THEN 1 ELSE in_never_published END,
             target_proof_json = ?,
             version = version + 1,
             updated_at_ms = ?
         WHERE op_id = ?`,
      )
      .run(
        setInNeverPublished ? 1 : 0,
        nextProof ? JSON.stringify(nextProof) : null,
        nowMs,
        fresh.opId,
      );
    this.withdrawPendingTicketsInTx(fresh.opId, ['out', 'cancel_out', 'in', 'cancel_in'], nowMs);
    this.enqueueStageTicketInTx({
      protocolVersion: 2,
      schemaVersion: 1,
      ticketId: `ref_${fresh.opId}`,
      stage: 'refund',
      opId: fresh.opId,
      originHubUuid: fresh.originHubUuid,
      roomUuid: fresh.roomUuid,
      roomGeneration: fresh.roomGeneration,
      leaseId: fresh.leaseId,
      actionType: fresh.actionType,
      params: fresh.params,
      paramsHash: fresh.paramsHash,
      serviceDate: fresh.serviceDate,
      trustedAmountCents: fresh.trustedAmountCents,
      executor: {
        executorRole: 'initiator',
        executorDuoId: fresh.initiatorDuoId,
        executorSaveId: fresh.initiatorSaveId,
        executorSaveGen: fresh.initiatorSaveGen,
      },
      escrowPayload: nextEscrow,
      escrowDigest: nextDigest,
      createdAtMs: nowMs,
    });
  }

  private transitionToVoidedInTx(op: CoopOpRecord, reason: string, nowMs: number): void {
    this.db
      .prepare(
        `UPDATE duo_coop_ops
         SET state = 'VOIDED', terminal_reason = ?, version = version + 1, updated_at_ms = ?
         WHERE op_id = ?`,
      )
      .run(reason, nowMs, op.opId);
    this.withdrawPendingTicketsInTx(op.opId, ['out', 'cancel_out', 'in', 'cancel_in', 'refund', 'reward'], nowMs);
    this.releaseDailyLimitsForOp(op.opId, nowMs);
    const fresh = this.getOpByIdInTx(op.opId)!;
    this.emitPreauthReleasesForOpInTx(fresh, nowMs);
  }

  private transitionToFrozenInTx(
    op: CoopOpRecord,
    reason: string,
    evidence: Record<string, unknown> | null,
    nowMs: number,
  ): void {
    if (COOP_TERMINAL_STATES.has(op.state)) return;
    const fromState = op.state === 'FROZEN_RECONCILE' ? op.frozenFromState : op.state;
    this.db
      .prepare(
        `UPDATE duo_coop_ops
         SET state = 'FROZEN_RECONCILE',
             frozen_from_state = ?,
             frozen_reason = ?,
             frozen_evidence_json = ?,
             version = version + 1,
             updated_at_ms = ?
         WHERE op_id = ?`,
      )
      .run(fromState, reason, evidence ? JSON.stringify(evidence) : null, nowMs, op.opId);
  }

  /**
   * 统一目标实工/入账结算入口（`settleTargetWorkReceipt`）：
   * 正向 `IN_PENDING`、迟到 `in`、`IN_CANCEL_PENDING(already_applied)`、`FROZEN_RECONCILE` 恢复全部复用此函数！
   */
  private settleTargetWorkReceiptInTx(
    op: CoopOpRecord,
    receipt: CoopReceiptInput,
    nowMs: number,
  ): { acked: boolean; code?: string; reason?: string } {
    const isTransfer = isTransferCoopAction(op.actionType);
    const isAppliedStatus = receipt.status === 'committed' || receipt.status === 'already_applied';

    if (isTransfer) {
      if (isAppliedStatus) {
        // 转移类必须归属与摘要一致（有源托管）：原件/摘要只认发起端 out 阶段固化的那份，绝不被回执覆盖
        const rcDigest = typeof receipt.escrowDigest === 'string' ? receipt.escrowDigest.trim() : '';
        if (!op.escrowDigest || !op.escrowPayload) {
          return { acked: false, code: 'COOP_ESCROW_MISSING', reason: '缺少已固化的源托管原件与摘要，拒绝 APPLIED。' };
        }
        if (!rcDigest || rcDigest !== op.escrowDigest) {
          return { acked: false, code: 'COOP_ESCROW_DIGEST_MISMATCH', reason: '目标入账摘要与源托管摘要不一致，拒绝 APPLIED。' };
        }
        if (receipt.escrowPayload) {
          if (!receipt.escrowPayload || stableCanonicalJson(receipt.escrowPayload) !== stableCanonicalJson(op.escrowPayload)) {
            return { acked: false, code: 'COOP_ESCROW_MISMATCH', reason: '目标回执携带的托管原件与源托管不一致，拒绝 APPLIED。' };
          }
        }
        this.db
          .prepare(
            `UPDATE duo_coop_ops
             SET state = 'APPLIED', target_proof_json = ?,
                 terminal_reason = 'applied', version = version + 1, updated_at_ms = ?
             WHERE op_id = ?`,
          )
          .run(
            receipt.targetProof ? JSON.stringify(receipt.targetProof) : null,
            nowMs,
            op.opId,
          );
        this.withdrawPendingTicketsInTx(op.opId, ['in', 'cancel_in'], nowMs);
        this.enqueueStageTicketInTx({
          protocolVersion: 2,
          schemaVersion: 1,
          ticketId: `erel_${op.opId}`,
          stage: 'escrow_release',
          opId: op.opId,
          originHubUuid: op.originHubUuid,
          roomUuid: op.roomUuid,
          roomGeneration: op.roomGeneration,
          leaseId: op.leaseId,
          actionType: op.actionType,
          params: op.params,
          paramsHash: op.paramsHash,
          serviceDate: op.serviceDate,
          trustedAmountCents: op.trustedAmountCents,
          executor: {
            executorRole: 'initiator',
            executorDuoId: op.initiatorDuoId,
            executorSaveId: op.initiatorSaveId,
            executorSaveGen: op.initiatorSaveGen,
          },
          escrowDigest: op.escrowDigest,
          createdAtMs: nowMs,
        });
        return { acked: true };
      }
      // 转移类目标拒收 / 封票：凭源扣+目标拒收证明进 REFUND_PENDING（沿用已固化源托管，不采信目标载荷）
      this.transitionToRefundPendingInTx(
        op,
        receipt.targetProof ?? { status: receipt.status, reason: receipt.reason || 'target_rejected' },
        false,
        nowMs,
      );
      return { acked: true };
    }

    // 互助类（help_farm / help_pet）：严禁发 escrow_release，严禁发 refund！
    const rawWorkCount = receipt.workDoneCount;
    const hasWorkCount = rawWorkCount !== undefined && rawWorkCount !== null && rawWorkCount !== ''
      && Number.isFinite(Number(rawWorkCount));
    if (isAppliedStatus && !hasWorkCount) {
      // 已确认有工但缺少实工数：未核实前不得当零工释放，保留原单/隔离等待补证
      return { acked: false, code: 'COOP_WORK_COUNT_MISSING', reason: '目标实工回执缺少 workDoneCount，未核实前不得按零工释放或入账。' };
    }
    const workDoneCount = Math.max(0, Math.floor(Number(rawWorkCount) || 0));
    if (isAppliedStatus && workDoneCount > 0) {
      this.withdrawPendingTicketsInTx(op.opId, ['in', 'cancel_in'], nowMs);
      // 按原 helperRewardDate 核 3 奖（排除本单防自阻；跨库外部奖励占用一并计入；奖满 3 不拦合法实工！）
      const rewardUsed = this.getDailyUsageExcludingOp(
        op.initiatorSaveId,
        op.initiatorSaveGen,
        op.helperRewardDate,
        'helper_reward',
        op.opId,
      ) + Math.max(0, Number(op.externalHelperRewardCount) || 0);
      if (rewardUsed < 3) {
        this.reserveDailyLimit(op.initiatorSaveId, op.initiatorSaveGen, op.helperRewardDate, 'helper_reward', op.opId, nowMs, 1);
        this.db
          .prepare(
            `UPDATE duo_coop_ops
             SET state = 'REWARD_PENDING', work_done_count = ?, reward_capped = 0,
                 target_proof_json = ?, version = version + 1, updated_at_ms = ?
             WHERE op_id = ?`,
          )
          .run(workDoneCount, receipt.targetProof ? JSON.stringify(receipt.targetProof) : null, nowMs, op.opId);
        this.enqueueStageTicketInTx({
          protocolVersion: 2,
          schemaVersion: 1,
          ticketId: `rew_${op.opId}`,
          stage: 'reward',
          opId: op.opId,
          originHubUuid: op.originHubUuid,
          roomUuid: op.roomUuid,
          roomGeneration: op.roomGeneration,
          leaseId: op.leaseId,
          actionType: op.actionType,
          params: op.params,
          paramsHash: op.paramsHash,
          serviceDate: op.serviceDate,
          helperRewardDate: op.helperRewardDate,
          trustedAmountCents: 0,
          workDoneCount,
          executor: {
            executorRole: 'initiator',
            executorDuoId: op.initiatorDuoId,
            executorSaveId: op.initiatorSaveId,
            executorSaveGen: op.initiatorSaveGen,
          },
          createdAtMs: nowMs,
        });
      } else {
        // 第 4 次合法实工：标 rewardCapped 直入 APPLIED，免发奖、不发 escrow_release
        this.db
          .prepare(
            `UPDATE duo_coop_ops
             SET state = 'APPLIED', work_done_count = ?, reward_capped = 1,
                 target_proof_json = ?, terminal_reason = 'applied_reward_capped',
                 version = version + 1, updated_at_ms = ?
             WHERE op_id = ?`,
          )
          .run(workDoneCount, receipt.targetProof ? JSON.stringify(receipt.targetProof) : null, nowMs, op.opId);
      }
      return { acked: true };
    }

    // 互助拒收 / 封票 / 零实工（workDoneCount === 0）：进 VOIDED，释放双方原日互助额并向双端补投 preauth_release
    this.db
      .prepare('UPDATE duo_coop_ops SET work_done_count = 0, target_proof_json = ? WHERE op_id = ?')
      .run(receipt.targetProof ? JSON.stringify(receipt.targetProof) : null, op.opId);
    this.transitionToVoidedInTx(op, receipt.reason || (workDoneCount === 0 ? 'zero_work' : 'target_rejected'), nowMs);
    return { acked: true };
  }

  /** 超时扫描：OUT_PENDING→OUT_CANCEL_PENDING、IN_PENDING→IN_CANCEL_PENDING、7 天未决→FROZEN_RECONCILE。 */
  tickTimeouts(nowMs = Date.now()): void {
    this.withTx(() => {
      this.tickTimeoutsInTx(nowMs);
    });
  }

  private tickTimeoutsInTx(nowMs: number): void {
    const outExpired = this.db
      .prepare("SELECT * FROM duo_coop_ops WHERE state = 'OUT_PENDING' AND out_deadline_ms IS NOT NULL AND out_deadline_ms <= ?")
      .all(nowMs) as Array<Record<string, unknown>>;
    for (const r of outExpired) {
      const op = rowToOp(r)!;
      if (op.inPublishedAtMs === null) {
        this.transitionToOutCancelPendingInTx(op, nowMs);
      }
    }

    const inExpired = this.db
      .prepare("SELECT * FROM duo_coop_ops WHERE state = 'IN_PENDING' AND in_deadline_ms IS NOT NULL AND in_deadline_ms <= ?")
      .all(nowMs) as Array<Record<string, unknown>>;
    for (const r of inExpired) {
      const op = rowToOp(r)!;
      if (op.inPublishedAtMs !== null) {
        this.transitionToInCancelPendingInTx(op, nowMs);
      }
    }

    const freezeCutoff = nowMs - COOP_FROZEN_TIMEOUT_MS;
    const staleMid = this.db
      .prepare(
        "SELECT * FROM duo_coop_ops WHERE state IN ('OUT_CANCEL_PENDING','IN_CANCEL_PENDING','REFUND_PENDING','REWARD_PENDING') AND updated_at_ms <= ?",
      )
      .all(freezeCutoff) as Array<Record<string, unknown>>;
    for (const r of staleMid) {
      const op = rowToOp(r)!;
      this.transitionToFrozenInTx(op, '超过 7 天未收敛，冻结待对账（严禁盲退款）。', { kind: 'stale_timeout', staleSinceMs: op.updatedAtMs }, nowMs);
    }
  }

  /**
   * 同步主入口（`POST /api/coop/sync`）：
   * - 按 `X-Duo-Session` 验权 `callerPetId`；
   * - 动态合并历史库高水位，缺证或回退即报 `reconcile_hold`（严禁执行、封票、退款、推进 ACK）；
   * - 逐条校验双轨授权（同 ID 异代硬拒绝，退租后允许原单换新会话收敛）；
   * - 稀疏 ACK（只返回本批成功落库的 `ackedTicketIds` 与 `ackedSeqs`，如 ACK 1、3 必保留 2）。
   */
  private holdResult(session: CoopHubSession, reason: string, floor = 0, missing: string[] = [], meta?: CoopHubMeta): CoopSyncResult {
    const hubMeta = meta ?? this.getHubMeta();
    return {
      ok: true,
      reconcileHold: true,
      reconcileHoldReason: reason,
      effectiveFloor: floor,
      missingLegacyHubUuids: missing,
      ackedTicketIds: [],
      ackedSeqs: [],
      ackedReceipts: [],
      rejectedReceipts: [],
      tickets: [],
      opsSummary: this.listOpsSummaryInTx(),
      hubMeta,
    };
  }

  private freezeOpsForFloorHoldInTx(
    saveId: string,
    saveGen: number,
    reason: string,
    evidence: Record<string, unknown>,
    nowMs: number,
  ): void {
    const ops = this.db
      .prepare(
        `SELECT * FROM duo_coop_ops
         WHERE state IN ('OUT_PENDING','OUT_CANCEL_PENDING','IN_PENDING','IN_CANCEL_PENDING','REFUND_PENDING','REWARD_PENDING')
           AND ((initiator_save_id = ? AND initiator_save_gen = ?) OR (target_save_id = ? AND target_save_gen = ?))`,
      )
      .all(saveId, saveGen, saveId, saveGen) as Array<Record<string, unknown>>;
    for (const r of ops) {
      const op = rowToOp(r)!;
      this.transitionToFrozenInTx(op, reason, { kind: 'floor_hold', saveInstanceId: saveId, saveGeneration: saveGen, ...evidence }, nowMs);
    }
  }

  private enqueueInTicketForOpInTx(
    op: CoopOpRecord,
    inDeadline: number | null,
    nowMs: number,
    escrowPayload: Record<string, unknown> | null,
    escrowDigest: string | null,
  ): void {
    const targetKey = buildPreauthKey({
      originHubUuid: op.originHubUuid,
      sourceSaveInstanceId: op.sourceSaveInstanceId,
      sourceSaveGeneration: op.sourceSaveGeneration,
      clientRequestId: op.clientRequestId,
      role: 'target',
    });
    const row = this.getPreauthLinkRow(targetKey);
    const env = row
      ? (parseJsonSafe<CoopPreauthEnvelope | undefined>(row.envelope_json, undefined) ?? this.buildEnvelopeFromRow(row))
      : undefined;
    this.enqueueStageTicketInTx({
      protocolVersion: 2,
      schemaVersion: 1,
      ticketId: `in_${op.opId}`,
      stage: 'in',
      opId: op.opId,
      originHubUuid: op.originHubUuid,
      roomUuid: op.roomUuid,
      roomGeneration: op.roomGeneration,
      leaseId: op.leaseId,
      actionType: op.actionType,
      params: op.params,
      paramsHash: op.paramsHash,
      serviceDate: op.serviceDate,
      helperRewardDate: op.helperRewardDate,
      trustedAmountCents: op.trustedAmountCents,
      executor: {
        executorRole: 'target',
        executorDuoId: op.targetDuoId,
        executorSaveId: op.targetSaveId,
        executorSaveGen: op.targetSaveGen,
      },
      ...(row
        ? {
            preauthKey: String(row.preauth_key),
            ...(row.preauth_id ? { preauthId: String(row.preauth_id) } : {}),
          }
        : {}),
      ...(env ? { preauthEnvelope: env } : {}),
      escrowPayload,
      escrowDigest,
      deadlineMs: inDeadline,
      createdAtMs: nowMs,
    });
  }

  /** 首次执行前已退租/失活/降级的未启动协作单：仅处理确证未投递的 OUT_PENDING，撤回预占票并作废释额。
   *  IN_PENDING 已发布或旧表投递史未知的单绝不当未启动撤销，交由 enforceFirstExecutionEligibilityInTx 走目标核对。 */
  private voidUnexecutedInactiveLeaseOpsInTx(saveId: string, saveGen: number, nowMs: number): void {
    const rows = this.db
      .prepare(
        `SELECT * FROM duo_coop_ops
         WHERE state = 'OUT_PENDING'
           AND in_published_at_ms IS NULL
           AND ((initiator_save_id = ? AND initiator_save_gen = ?) OR (target_save_id = ? AND target_save_gen = ?))
           AND NOT EXISTS (
             SELECT 1 FROM duo_coop_stage_outbox o
             WHERE o.op_id = duo_coop_ops.op_id AND o.stage IN ('out','in')
               AND (o.delivered_at_ms IS NOT NULL OR o.delivery_unknown = 1 OR o.status = 'ACKED')
           )`,
      )
      .all(saveId, saveGen, saveId, saveGen) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const op = rowToOp(r)!;
      if (
        this.getSaveHoldInTx(op.initiatorSaveId, op.initiatorSaveGen)
        || this.getSaveHoldInTx(op.targetSaveId, op.targetSaveGen)
      ) continue;
      if (!this.isPreExecutionEligibleInTx(op)) {
        this.transitionToVoidedInTx(op, 'lease_capability_availability_invalid_before_first_execution', nowMs);
      }
    }
  }

  private handleLatePreauthDenialInTx(op: CoopOpRecord, _rc: CoopReceiptInput, nowMs: number): void {
    const fresh = this.getOpByIdInTx(op.opId);
    if (!fresh || COOP_TERMINAL_STATES.has(fresh.state) || fresh.state === 'FROZEN_RECONCILE') return;
    if (fresh.state === 'REWARD_PENDING' || fresh.state === 'REFUND_PENDING' || fresh.state === 'IN_CANCEL_PENDING' || fresh.state === 'OUT_CANCEL_PENDING') return;
    const execExists = this.opExecutionTicketExistsInTx(fresh.opId);
    const hasEscrow = Boolean(fresh.escrowPayload || fresh.escrowDigest);
    if (fresh.state === 'OUT_PENDING') {
      if (!execExists) {
        this.transitionToVoidedInTx(fresh, 'preauth_rejected', nowMs);
      } else {
        this.transitionToOutCancelPendingInTx(fresh, nowMs);
      }
      return;
    }
    if (fresh.state === 'IN_PENDING') {
      if (execExists && fresh.inPublishedAtMs !== null) {
        this.transitionToInCancelPendingInTx(fresh, nowMs);
      } else if (hasEscrow) {
        this.transitionToRefundPendingInTx(fresh, { reason: 'preauth_denied_with_escrow' }, true, nowMs);
      } else {
        this.transitionToVoidedInTx(fresh, 'preauth_rejected', nowMs);
      }
    }
  }

  /** 两阶段同步预览：在 SAVEPOINT 中试跑回执并回滚（不落状态/ACK/库水位），仅持久化待确认快照。 */
  previewSync(session: CoopHubSession, req: CoopSyncRequest): CoopSyncResult {
    const nowMs = req.nowMs ?? Date.now();
    const receipts = Array.isArray(req.receipts) ? req.receipts : [];
    if (!receipts.length) return this.withTx(() => this.syncReceiptsApplyInTx(session, req, nowMs));
    return this.withTx(() => {
      this.db.exec('SAVEPOINT coop_preview;');
      let res: CoopSyncResult;
      try {
        res = this.syncReceiptsApplyInTx(session, req, nowMs);
      } catch (err) {
        try { this.db.exec('ROLLBACK TO coop_preview; RELEASE coop_preview;'); } catch { /* ignore */ }
        throw err;
      }
      this.db.exec('ROLLBACK TO coop_preview; RELEASE coop_preview;');
      const meta = this.getHubMeta();
      if (res.reconcileHold) {
        // 预览回滚了冻结操作；这里把回档隔离事实落盘，保证任何一方都无法继续推进该单
        const saveId = String(req.saveInstanceId || session.saveInstanceId || '').trim();
        const saveGen = Number.isInteger(Number(req.saveGeneration)) ? Number(req.saveGeneration) : Number(session.saveGeneration) || 0;
        if (saveId && res.reconcileHoldReason) {
          const hasReconcile = receipts.some((r) => r && String(r.status) === 'reconcile_hold');
          const hasLocalHold = Boolean(String(req.localHoldReason || '').trim());
          // 仅因对端隔离导致的暂停：不把己方也持久化标记为 floor/local hold（恢复须逐方闭合，避免互锁）
          const partnerHoldOnly = !hasReconcile && !hasLocalHold && /对端存档/.test(String(res.reconcileHoldReason || ''));
          if (partnerHoldOnly) {
            return this.holdResult(session, res.reconcileHoldReason || 'reconcile_hold', res.effectiveFloor, res.missingLegacyHubUuids, meta);
          }
          const holdKind = hasReconcile ? 'receipt_hold' : (hasLocalHold ? 'local_hold' : 'floor_hold');
          this.setSaveHoldInTx(saveId, saveGen, holdKind, res.reconcileHoldReason, {
            reportedSeq: Number(req.reportedStateSeq) || 0,
            effectiveFloor: res.effectiveFloor,
            missingLegacyHubUuids: res.missingLegacyHubUuids,
            reason: res.reconcileHoldReason,
          }, nowMs);
          this.freezeOpsForFloorHoldInTx(saveId, saveGen, res.reconcileHoldReason, {
            reason: res.reconcileHoldReason,
            effectiveFloor: res.effectiveFloor,
            missingLegacyHubUuids: res.missingLegacyHubUuids,
          }, nowMs);
        }
        return this.holdResult(session, res.reconcileHoldReason || 'reconcile_hold', res.effectiveFloor, res.missingLegacyHubUuids, meta);
      }
      const saveId = String(req.saveInstanceId || session.saveInstanceId || '').trim();
      const saveGen = Number.isInteger(Number(req.saveGeneration)) ? Number(req.saveGeneration) : Number(session.saveGeneration) || 0;
      const reportedSeq = Math.max(0, Math.floor(Number(req.reportedStateSeq) || 0));
      const pendingId = `ps_${randomUUID()}`;
      const expiresAtMs = nowMs + 120_000;
      this.db.prepare(
        `INSERT INTO duo_coop_pending_sync (
          pending_id, session_token, pet_id, save_instance_id, save_generation, reported_state_seq,
          current_service_date, receipts_json, legacy_check_json, now_ms, created_at_ms, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        pendingId,
        session.sessionToken,
        session.petId,
        saveId,
        saveGen,
        reportedSeq,
        req.currentServiceDate ?? null,
        JSON.stringify(receipts),
        req.legacyFloorCheck ? JSON.stringify(req.legacyFloorCheck) : null,
        nowMs,
        nowMs,
        expiresAtMs,
      );
      return {
        ok: true,
        reconcileHold: false,
        effectiveFloor: res.effectiveFloor,
        missingLegacyHubUuids: [],
        ackedTicketIds: [],
        ackedSeqs: [],
        ackedReceipts: [],
        pendingAckId: pendingId,
        rejectedReceipts: res.rejectedReceipts,
        tickets: [],
        opsSummary: this.listOpsSummaryInTx(),
        hubMeta: meta,
      };
    });
  }

  /** 两阶段同步确认：独立水位文件已确认后，由 Hub 在单一事务内落业务状态、ACK 与库水位。 */
  confirmPendingSync(session: CoopHubSession, pendingAckId: string, req: CoopSyncRequest): CoopSyncResult {
    // 过期以到达 Hub 的实际时间为准，不因报文中 nowMs 较旧（在途延迟）而接受已过期确认
    const reqNow = Number(req.nowMs);
    const nowMs = Math.max(Number.isFinite(reqNow) ? reqNow : 0, Date.now());
    return this.withTx(() => {
      const row = this.db.prepare('SELECT * FROM duo_coop_pending_sync WHERE pending_id = ?').get(pendingAckId) as Record<string, unknown> | undefined;
      if (!row) throw new CoopError('COOP_PENDING_ACK_NOT_FOUND', '待确认同步不存在、已过期或已确认。', 409);
      if (String(row.session_token) !== session.sessionToken || String(row.pet_id) !== session.petId) {
        throw new CoopError('COOP_PENDING_ACK_FORBIDDEN', '待确认同步不属于当前会话。', 403);
      }
      if (Number(row.expires_at_ms) < nowMs) {
        // 未证实水位不可因超时删除：保留旧预览待覆盖清理，过期仅拒绝本次确认
        throw new CoopError('COOP_PENDING_ACK_EXPIRED', '待确认同步已过期，请重新上报回执。', 409);
      }
      const storedReq: CoopSyncRequest = {
        saveInstanceId: String(row.save_instance_id || ''),
        saveGeneration: Number(row.save_generation) || 0,
        reportedStateSeq: Number(row.reported_state_seq) || 0,
        currentServiceDate: typeof row.current_service_date === 'string' ? row.current_service_date : undefined,
        receipts: parseJsonSafe<CoopReceiptInput[]>(row.receipts_json, []),
        legacyFloorCheck: row.legacy_check_json
          ? parseJsonSafe<LegacyHubFloorCheckInput | undefined>(row.legacy_check_json, undefined)
          : undefined,
        nowMs: Number(row.now_ms) || nowMs,
      };
      const result = this.syncReceiptsApplyInTx(session, storedReq, Number(row.now_ms) || nowMs);
      // 对端/本地隔离导致本次未落任何确认时，未确认预览必须保留到票据全部被覆盖核实后再清理
      if (!result.reconcileHold) {
        this.db.prepare('DELETE FROM duo_coop_pending_sync WHERE pending_id = ?').run(pendingAckId);
      }
      return result;
    });
  }

  syncReceipts(session: CoopHubSession, req: CoopSyncRequest): CoopSyncResult {
    const nowMs = req.nowMs ?? Date.now();
    if (req.pendingAckId && String(req.pendingAckId).trim()) {
      return this.confirmPendingSync(session, String(req.pendingAckId).trim(), req);
    }
    return this.withTx(() => this.syncReceiptsApplyInTx(session, req, nowMs));
  }

  private syncReceiptsApplyInTx(session: CoopHubSession, req: CoopSyncRequest, nowMs: number): CoopSyncResult {
    const meta = this.getHubMeta();
    const sessSaveId = String(session.saveInstanceId || '').trim();
    const sessGen = Number.isInteger(Number(session.saveGeneration)) ? Number(session.saveGeneration) : 0;
    const saveId = String(req.saveInstanceId || sessSaveId || '').trim();
    const saveGen = Number.isInteger(Number(req.saveGeneration)) ? Number(req.saveGeneration) : sessGen;
    if (!sessSaveId || sessGen < 1 || !saveId) {
      return this.holdResult(session, '缺少稳定存档身份（会话/请求为空），拒绝同步、发牌与推进 ACK。', 0, ['save_identity_missing'], meta);
    }
    if (saveId !== sessSaveId || saveGen !== sessGen) {
      return this.holdResult(session, `同步请求档代与会话登记不一致（session=${sessSaveId}:${sessGen}, req=${saveId}:${saveGen}），保持对账隔离。`, 0, ['save_identity_mismatch'], meta);
    }
    if (Array.isArray(req.externalDailyUsage)) {
      this.storeReportedExternalUsageInTx(session.petId, saveId, saveGen, req.externalDailyUsage, nowMs);
    }
    const reportedSeq = Math.max(0, Math.floor(Number(req.reportedStateSeq) || 0));
    const localHoldReason = String(req.localHoldReason || '').trim();
    if (localHoldReason) {
      const incomingLegacy = req.legacyEscrowHold && req.legacyEscrowHold.opId
        && req.legacyEscrowHold.saveInstanceId === saveId
        && Number(req.legacyEscrowHold.saveGeneration) === saveGen
        ? req.legacyEscrowHold : null;
      const prevHold = this.getSaveHoldInTx(saveId, saveGen);
      const prevLegacy = prevHold?.evidence && prevHold.evidence.kind === 'legacy_voided_escrow_reconcile' ? prevHold.evidence : null;
      const holdEvidence = incomingLegacy
        ? {
            kind: 'legacy_voided_escrow_reconcile',
            reportedSeq,
            opId: incomingLegacy.opId,
            terminalReason: incomingLegacy.terminalReason || '',
            escrowDigest: incomingLegacy.escrowDigest || '',
          }
        : prevLegacy
          ? { ...prevLegacy, reportedSeq }
          : { reportedSeq, reason: localHoldReason };
      this.setSaveHoldInTx(saveId, saveGen, 'local_hold', localHoldReason, holdEvidence, nowMs);
      return this.holdResult(session, `本地档案待核：${localHoldReason}`, 0, ['local_hold'], meta);
    }
    const floorEval = this.evaluateEffectiveFloorInTx(saveId, saveGen, reportedSeq, req.legacyFloorCheck, nowMs);
    // 旧版异常终态 VOIDED 仍留有源托管实扣：仅隔离留证供独立对账，绝不翻转终态或批退。
    // 先于 floor_hold 判定返回，以便原库自身遇到旧异常时带出准确来源证据，不被另一库临时 floor_hold 掩盖。
    const legacyVoidedBad = this.db
      .prepare(
        `SELECT op_id, terminal_reason, escrow_digest, escrow_payload_json FROM duo_coop_ops
         WHERE state = 'VOIDED'
           AND ((escrow_digest IS NOT NULL AND escrow_digest != '') OR (escrow_payload_json IS NOT NULL AND escrow_payload_json != ''))
           AND ((initiator_save_id = ? AND initiator_save_gen = ?) OR (target_save_id = ? AND target_save_gen = ?))
         ORDER BY created_at_ms ASC LIMIT 1`,
      )
      .get(saveId, saveGen, saveId, saveGen) as { op_id?: string; terminal_reason?: string | null; escrow_digest?: string | null } | undefined;
    if (legacyVoidedBad?.op_id) {
      const reason = `历史已取消单 ${legacyVoidedBad.op_id} 仍留存源托管实扣证据（${String(legacyVoidedBad.terminal_reason || 'legacy_voided')}），已隔离留证待独立对账，不自动翻转终态或退款。`;
      this.setSaveHoldInTx(saveId, saveGen, 'local_hold', reason, {
        kind: 'legacy_voided_escrow_reconcile',
        reportedSeq,
        opId: legacyVoidedBad.op_id,
        terminalReason: legacyVoidedBad.terminal_reason || '',
        escrowDigest: legacyVoidedBad.escrow_digest || '',
      }, nowMs);
      return {
        ...this.holdResult(session, reason, floorEval.effectiveFloor, [], meta),
        legacyEscrowHold: {
          saveInstanceId: saveId,
          saveGeneration: saveGen,
          opId: legacyVoidedBad.op_id,
          terminalReason: String(legacyVoidedBad.terminal_reason || 'legacy_voided'),
          escrowDigest: String(legacyVoidedBad.escrow_digest || ''),
        },
      };
    }
    if (floorEval.reconcileHold) {
      const reason = floorEval.reconcileHoldReason || 'reconcile_hold';
      this.setSaveHoldInTx(saveId, saveGen, 'floor_hold', reason, {
        reportedSeq,
        effectiveFloor: floorEval.effectiveFloor,
        missingLegacyHubUuids: floorEval.missingLegacyHubUuids,
      }, nowMs);
      this.freezeOpsForFloorHoldInTx(saveId, saveGen, reason, {
        reportedSeq,
        effectiveFloor: floorEval.effectiveFloor,
        missingLegacyHubUuids: floorEval.missingLegacyHubUuids,
        reason,
      }, nowMs);
      return this.holdResult(session, reason, floorEval.effectiveFloor, floorEval.missingLegacyHubUuids, meta);
    }

    const receipts = Array.isArray(req.receipts) ? req.receipts : [];
    let maxReceiptSeq = 0;
    for (const rc of receipts) {
      const seq = Number((rc as CoopReceiptInput | null)?.receiptSeq);
      if (Number.isInteger(seq) && seq > maxReceiptSeq) maxReceiptSeq = seq;
    }
    if (maxReceiptSeq > 0 && maxReceiptSeq > reportedSeq) {
      const reason = `回执序号 ${maxReceiptSeq} 高于经核验的同档 guard 主档序号 ${reportedSeq}，拒绝推进 ACK。`;
      const floor = Math.max(floorEval.effectiveFloor, maxReceiptSeq);
      this.setSaveHoldInTx(saveId, saveGen, 'floor_hold', reason, { reportedSeq, effectiveFloor: floor }, nowMs);
      this.freezeOpsForFloorHoldInTx(saveId, saveGen, reason, {
        reportedSeq,
        effectiveFloor: floor,
        reason,
      }, nowMs);
      return this.holdResult(session, reason, floor, [], meta);
    }

    // 对端显式 reconcile_hold 回执：记录己方隔离并冻结相关单，本轮不确认任何回执/不发牌
    const reconcileReceipts = receipts.filter((rc) => rc && String(rc.status) === 'reconcile_hold');
    if (reconcileReceipts.length) {
      const first = reconcileReceipts[0]!;
      const reason = String(first.reason || '对端上报 reconcile_hold');
      this.setSaveHoldInTx(saveId, saveGen, 'receipt_hold', reason, {
        reportedSeq,
        ticketId: String(first.ticketId || ''),
        receiptSeq: Number(first.receiptSeq) || 0,
        preauthKey: String(first.preauthKey || ''),
      }, nowMs);
      for (const rc of reconcileReceipts) {
        const ticketId = String(rc.ticketId || '');
        let opId = '';
        if (ticketId) {
          const tr = this.db.prepare('SELECT op_id FROM duo_coop_stage_outbox WHERE ticket_id = ?').get(ticketId) as { op_id?: string | null } | undefined;
          if (tr?.op_id) opId = String(tr.op_id);
        }
        if (!opId && rc.preauthKey) {
          const link = this.getPreauthLinkRow(String(rc.preauthKey));
          if (link?.op_id) opId = String(link.op_id);
        }
        if (opId) {
          const op = this.getOpByIdInTx(opId);
          if (op && !COOP_TERMINAL_STATES.has(op.state)) {
            this.transitionToFrozenInTx(op, reason, {
              kind: 'peer_hold', heldBySaveId: saveId, heldBySaveGen: saveGen,
              heldByRole: String(rc.executorRole || ''), ticketId,
              holdReceiptSeq: Number(rc.receiptSeq) || 0,
            }, nowMs);
          }
        }
      }
      this.freezeOpsForFloorHoldInTx(saveId, saveGen, `对端上报 reconcile_hold：${reason}`, {
        reportedSeq, effectiveFloor: floorEval.effectiveFloor, reason, peerHold: true,
      }, nowMs);
      return this.holdResult(session, `对端上报 reconcile_hold：${reason}`, floorEval.effectiveFloor, [], meta);
    }

    // 己方旧隔离解除：floor_hold 需已上报达到隔离时水位；local/receipt hold 在本次干净同步即可解除
    const ownHold = this.getSaveHoldInTx(saveId, saveGen);
    if (ownHold) {
      if (ownHold.kind === 'floor_hold') {
        const needFloor = Math.max(0, Number(ownHold.evidence?.effectiveFloor) || 0);
        if (reportedSeq < needFloor) {
          return this.holdResult(session, ownHold.reason || `主档序号回退或落后（${reportedSeq} < ${needFloor}），保持隔离。`, needFloor, [], meta);
        }
      }
      this.clearSaveHoldInTx(saveId, saveGen);
    }

    // 任一方仍隔离则暂停本方：不推进确认、不发票、不解冻，直至对端各自由干净同步闭合
    const partnerHold = this.findCounterpartHoldInTx(saveId, saveGen);
    if (partnerHold) {
      const reason = `对端存档（${partnerHold.saveId}:${partnerHold.saveGen}）仍需对账隔离（${partnerHold.reason || partnerHold.kind}），己方暂停确认与执行票交付。`;
      return this.holdResult(session, reason, floorEval.effectiveFloor, [], meta);
    }

    this.recoverFrozenOpsForSaveInTx(saveId, saveGen, reportedSeq, nowMs);
    // 尚未解除的水位回档隔离：本轮继续报告 reconcile_hold，禁止推进任何回执/建单/发牌
    const stillFrozen = this.db
      .prepare(
        `SELECT op_id, frozen_reason, frozen_evidence_json FROM duo_coop_ops
         WHERE state = 'FROZEN_RECONCILE'
           AND ((initiator_save_id = ? AND initiator_save_gen = ?) OR (target_save_id = ? AND target_save_gen = ?))
         LIMIT 20`,
      )
      .all(saveId, saveGen, saveId, saveGen) as Array<{ op_id: string; frozen_reason?: string; frozen_evidence_json?: string }>;
    const pendingFloorHold = stillFrozen.find((f) => {
      const ev = parseJsonSafe<Record<string, unknown> | null>(f.frozen_evidence_json, null);
      return ev?.kind === 'floor_hold';
    });
    if (pendingFloorHold) {
      const ev = parseJsonSafe<Record<string, unknown> | null>(pendingFloorHold.frozen_evidence_json, null);
      const floor = Math.max(Number(ev?.effectiveFloor || 0), reportedSeq);
      const reason = String(pendingFloorHold.frozen_reason || '主档回档隔离尚未解除，等待同档核验恢复。');
      return this.holdResult(session, reason, floor, [], meta);
    }
    this.tickTimeoutsInTx(nowMs);

    const ackedPairs: Array<{ ticketId: string; receiptSeq: number | null }> = [];
    const rejected: Array<{ ticketId: string; receiptSeq: number; code: string; reason: string }> = [];
    for (const rc of receipts) {
      const res = this.processSingleReceiptInTx(session.petId, saveId, saveGen, rc, nowMs);
      if (res.acked) {
        const ticketId = String(rc?.ticketId || '');
        const seq = Number(rc?.receiptSeq);
        if (ticketId) {
          this.db
            .prepare("UPDATE duo_coop_stage_outbox SET status = 'ACKED', updated_at_ms = ? WHERE ticket_id = ? AND status IN ('PENDING','WITHDRAWN')")
            .run(nowMs, ticketId);
          if (Number.isInteger(seq) && seq > 0) {
            const fp = this.receiptAckFingerprintInTx(rc);
            this.db
              .prepare(
                `INSERT INTO duo_coop_receipt_acks (save_instance_id, save_generation, receipt_seq, ticket_id, acked_at_ms, status, fingerprint)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(save_instance_id, save_generation, receipt_seq) DO UPDATE SET
                   ticket_id = excluded.ticket_id, acked_at_ms = excluded.acked_at_ms,
                   status = excluded.status, fingerprint = excluded.fingerprint`,
              )
              .run(saveId, saveGen, seq, ticketId, nowMs, String(rc?.status || ''), fp);
          }
        }
        ackedPairs.push({ ticketId, receiptSeq: Number.isInteger(seq) && seq > 0 ? seq : null });
      } else {
        rejected.push({
          ticketId: String(rc?.ticketId || ''),
          receiptSeq: Number(rc?.receiptSeq) || 0,
          code: res.code || 'COOP_RECEIPT_REJECTED',
          reason: res.reason || '回执未通过校验',
        });
      }
    }
    this.voidUnexecutedInactiveLeaseOpsInTx(saveId, saveGen, nowMs);
    this.enforceFirstExecutionEligibilityInTx(saveId, saveGen, nowMs);

    let nextFloor = floorEval.effectiveFloor;
    for (const p of ackedPairs) {
      if (p.receiptSeq !== null && p.receiptSeq > nextFloor) nextFloor = p.receiptSeq;
    }
    if (nextFloor > 0) this.upsertHubSaveFloorInTx(saveId, saveGen, nextFloor, meta.hubUuid, nowMs);
    this.cleanupCoveredPendingSyncInTx(saveId, saveGen, nextFloor, nowMs);
    const tickets = this.listPendingTicketsForExecutorInTx(session.petId, saveId, saveGen, nowMs);
    return {
      ok: true,
      reconcileHold: false,
      effectiveFloor: nextFloor,
      missingLegacyHubUuids: [],
      ackedTicketIds: ackedPairs.map((p) => p.ticketId),
      ackedSeqs: ackedPairs.map((p) => p.receiptSeq).filter((n): n is number => n !== null),
      ackedReceipts: ackedPairs,
      rejectedReceipts: rejected,
      tickets,
      opsSummary: this.listOpsSummaryInTx(),
      hubMeta: meta,
    };
  }

  /**
   * 清理同档同代已被确认结果完整覆盖的旧 pending_sync 预览残留：
   * 仅当旧预览水位不超过当前确认水位，且其中每一条回执都已在 ack 表中按同票、同序号、同指纹确认才删除；
   * 绝不因过期/超时删除未证实水位。
   */
  private cleanupCoveredPendingSyncInTx(saveId: string, saveGen: number, confirmedFloor: number, _nowMs: number): void {
    const rows = this.db
      .prepare('SELECT pending_id, reported_state_seq, receipts_json FROM duo_coop_pending_sync WHERE save_instance_id = ? AND save_generation = ?')
      .all(saveId, saveGen) as Array<{ pending_id?: string; reported_state_seq?: number; receipts_json?: string }>;
    for (const row of rows) {
      if (!row.pending_id) continue;
      const pendingSeq = Math.max(0, Math.floor(Number(row.reported_state_seq) || 0));
      if (confirmedFloor < pendingSeq) continue;
      const receipts = parseJsonSafe<CoopReceiptInput[]>(row.receipts_json, []);
      let maxSeq = 0;
      let covered = true;
      for (const rc of Array.isArray(receipts) ? receipts : []) {
        const seq = Number(rc?.receiptSeq);
        if (!Number.isInteger(seq) || seq <= 0) { covered = false; break; }
        maxSeq = Math.max(maxSeq, seq);
        const ack = this.db
          .prepare('SELECT ticket_id, fingerprint FROM duo_coop_receipt_acks WHERE save_instance_id = ? AND save_generation = ? AND receipt_seq = ?')
          .get(saveId, saveGen, seq) as { ticket_id?: string; fingerprint?: string } | undefined;
        if (!ack?.ticket_id || String(ack.ticket_id) !== String(rc?.ticketId || '')) { covered = false; break; }
        const fp = String(ack.fingerprint || '');
        if (!fp || fp !== this.receiptAckFingerprintInTx(rc)) { covered = false; break; }
      }
      if (!covered || confirmedFloor < maxSeq) continue;
      this.db.prepare('DELETE FROM duo_coop_pending_sync WHERE pending_id = ?').run(row.pending_id);
    }
  }

  private recoverFrozenOpsForSaveInTx(saveId: string, saveGen: number, reportedStateSeq: number, nowMs: number): void {
    const frozenRows = this.db
      .prepare(
        `SELECT * FROM duo_coop_ops
         WHERE state = 'FROZEN_RECONCILE' AND frozen_from_state IS NOT NULL
           AND ((initiator_save_id = ? AND initiator_save_gen = ?) OR (target_save_id = ? AND target_save_gen = ?))`,
      )
      .all(saveId, saveGen, saveId, saveGen) as Array<Record<string, unknown>>;
    for (const r of frozenRows) {
      const op = rowToOp(r)!;
      if (!op.frozenFromState) continue;
      const ev = op.frozenEvidence && typeof op.frozenEvidence === 'object' ? op.frozenEvidence as Record<string, unknown> : null;
      // 只恢复由同一档代本次核验通过的水位冻结；异角色/旧回执/其他冻结原因绝不解冻
      if (ev?.kind !== 'floor_hold') continue;
      if (String(ev.saveInstanceId || '') !== saveId || Number(ev.saveGeneration || 0) !== saveGen) continue;
      if (reportedStateSeq < Number(ev.effectiveFloor || 0)) continue;
      this.db
        .prepare(
          `UPDATE duo_coop_ops
           SET state = ?, frozen_from_state = NULL, frozen_reason = NULL, frozen_evidence_json = NULL,
               version = version + 1, updated_at_ms = ?
           WHERE op_id = ?`,
        )
        .run(op.frozenFromState, nowMs, op.opId);
      const recovered = this.getOpByIdInTx(op.opId)!;
      if (recovered.state === 'OUT_PENDING' || recovered.state === 'IN_PENDING') {
        this.issueInitialExecutionTicketInTx(recovered, nowMs);
      }
    }
  }

  private validateReceiptContext(
    rc: CoopReceiptInput,
    expected: { originHubUuid: string; roomUuid: string; roomGeneration: number; leaseId: string; serviceDate?: string },
  ): { ok: true } | { ok: false; code: string; reason: string } {
    const checks: Array<[string, unknown, unknown]> = [
      ['originHubUuid', rc.originHubUuid, expected.originHubUuid],
      ['roomUuid', rc.roomUuid, expected.roomUuid],
      ['roomGeneration', rc.roomGeneration, expected.roomGeneration],
      ['leaseId', rc.leaseId, expected.leaseId],
    ];
    if (expected.serviceDate) checks.push(['serviceDate', rc.serviceDate, expected.serviceDate]);
    for (const [key, got, want] of checks) {
      if (got === undefined || got === null || got === '') continue;
      if (String(got) !== String(want)) {
        return { ok: false, code: 'COOP_CONTEXT_MISMATCH', reason: `回执 ${key} 与原协作单上下文不一致，拒绝处理。` };
      }
    }
    return { ok: true };
  }

  private receiptAckFingerprintInTx(rc: CoopReceiptInput): string {
    return stableCanonicalJson({
      stage: String(rc?.stage || ''),
      status: String(rc?.status || ''),
      opId: String(rc?.opId || ''),
      preauthId: String(rc?.preauthId || ''),
      escrowDigest: String(rc?.escrowDigest || ''),
      escrowPayload: rc?.escrowPayload ?? null,
      workDoneCount: rc?.workDoneCount ?? null,
      targetProof: rc?.targetProof ?? null,
      helperRewardDate: rc?.helperRewardDate ?? null,
      noRefundAssets: rc?.noRefundAssets ?? null,
    });
  }

  private recordAckReceiptConflictInTx(rc: CoopReceiptInput, nowMs: number): void {
    let op: CoopOpRecord | null = null;
    const opId = String(rc?.opId || '');
    if (opId) op = this.getOpByIdInTx(opId);
    if (!op) {
      try {
        const tr = this.db.prepare('SELECT op_id FROM duo_coop_stage_outbox WHERE ticket_id = ?').get(String(rc?.ticketId || '')) as { op_id?: string | null } | undefined;
        if (tr?.op_id) op = this.getOpByIdInTx(String(tr.op_id));
      } catch { /* ignore */ }
    }
    if (!op) return;
    if (COOP_TERMINAL_STATES.has(op.state)) {
      this.recordTerminalConflictInTx(op, rc, nowMs);
      return;
    }
    // 非终态矛盾重投：只记录冲突证据待核，不武断冻结/推翻既有进行中单
    const prev = op.frozenEvidence && typeof op.frozenEvidence === 'object' ? op.frozenEvidence as Record<string, unknown> : {};
    const next = {
      ...prev,
      conflict: `receipt_replay_${rc.stage}_${rc.status}`,
      conflictReceipt: {
        ticketId: rc.ticketId, stage: rc.stage, status: rc.status, receiptSeq: rc.receiptSeq,
        executorRole: rc.executorRole, executorDuoId: rc.executorDuoId, executorSaveId: rc.executorSaveId, executorSaveGen: rc.executorSaveGen,
      },
    };
    this.db
      .prepare('UPDATE duo_coop_ops SET frozen_evidence_json = ?, updated_at_ms = ? WHERE op_id = ?')
      .run(JSON.stringify(next), nowMs, op.opId);
  }

  private recordTerminalConflictInTx(op: CoopOpRecord, rc: CoopReceiptInput, nowMs: number): void {
    const prev = op.frozenEvidence && typeof op.frozenEvidence === 'object' ? op.frozenEvidence as Record<string, unknown> : {};
    const next = {
      ...prev,
      conflict: `terminal_${op.state}_vs_${rc.stage}_${rc.status}`,
      conflictReceipt: {
        ticketId: rc.ticketId, stage: rc.stage, status: rc.status, receiptSeq: rc.receiptSeq,
        executorRole: rc.executorRole, executorDuoId: rc.executorDuoId, executorSaveId: rc.executorSaveId, executorSaveGen: rc.executorSaveGen,
      },
    };
    this.db
      .prepare('UPDATE duo_coop_ops SET frozen_evidence_json = ?, updated_at_ms = ? WHERE op_id = ?')
      .run(JSON.stringify(next), nowMs, op.opId);
  }

  private processSingleReceiptInTx(
    callerPetId: string,
    callerSaveId: string,
    callerSaveGen: number,
    rc: CoopReceiptInput,
    nowMs: number,
  ): { acked: boolean; code?: string; reason?: string } {
    const reject = (code: string, reason: string) => ({ acked: false, code, reason });
    if (!rc || typeof rc !== 'object') return reject('COOP_INVALID_RECEIPT', '回执格式无效。');
    const ticketId = String(rc.ticketId || '').trim();
    if (!ticketId) return reject('COOP_MISSING_TICKET_ID', '回执缺少 ticketId。');
    const seq = Number(rc.receiptSeq);
    if (!Number.isInteger(seq) || seq <= 0) return reject('COOP_INVALID_RECEIPT_SEQ', 'receiptSeq 必须为正整数。');
    if (String(rc.executorDuoId || '') !== callerPetId) return reject('COOP_ACTOR_MISMATCH', '回执执行者与会话身份不符。');
    if (!callerSaveId || String(rc.executorSaveId || '') !== callerSaveId || Number(rc.executorSaveGen) !== callerSaveGen) {
      return reject('COOP_SAVE_GEN_MISMATCH', '同 ID 异代禁止代封/代领/代回执。');
    }
    const fpNow = this.receiptAckFingerprintInTx(rc);
    const ackRow = this.db
      .prepare('SELECT ticket_id, status, fingerprint FROM duo_coop_receipt_acks WHERE save_instance_id = ? AND save_generation = ? AND receipt_seq = ?')
      .get(callerSaveId, callerSaveGen, seq) as { ticket_id?: string; status?: string; fingerprint?: string } | undefined;
    if (ackRow?.ticket_id) {
      if (String(ackRow.ticket_id) !== ticketId) {
        return reject('COOP_RECEIPT_SEQ_CONFLICT', '同 receiptSeq 已被另一张票占用，拒绝冲突回执。');
      }
      const fpStored = String(ackRow.fingerprint || '');
      const statusStored = String(ackRow.status || '');
      const statusChanged = Boolean(statusStored) && statusStored !== String(rc.status || '');
      const contentChanged = Boolean(fpStored) && fpStored !== fpNow;
      if (statusChanged || contentChanged) {
        this.recordAckReceiptConflictInTx(rc, nowMs);
        return reject('COOP_RECEIPT_CONFLICT', '同票同序号回执内容与已确认结果矛盾，保持原结论并显式记录冲突待核。');
      }
      return { acked: true };
    }
    const ticketRow = this.db.prepare('SELECT * FROM duo_coop_stage_outbox WHERE ticket_id = ?').get(ticketId) as Record<string, unknown> | undefined;
    if (!ticketRow) return reject('COOP_TICKET_NOT_FOUND', '回执引用了不存在或已撤销的出站票。');
    const ticket = parseJsonSafe<CoopStageTicket | undefined>(ticketRow.payload_json, undefined);
    if (!ticket || ticket.stage !== rc.stage) return reject('COOP_TICKET_STAGE_MISMATCH', '回执 stage 与出站票不符。');
    const tex = ticket.executor;
    if (
      !tex
      || tex.executorRole !== rc.executorRole
      || tex.executorDuoId !== rc.executorDuoId
      || tex.executorSaveId !== rc.executorSaveId
      || Number(tex.executorSaveGen) !== Number(rc.executorSaveGen)
    ) {
      return reject('COOP_TICKET_BINDING_MISMATCH', '回执执行者与出站票绑定不一致。');
    }
    if (ticket.preauthKey && rc.preauthKey && String(ticket.preauthKey) !== String(rc.preauthKey)) {
      return reject('COOP_TICKET_BINDING_MISMATCH', '回执 preauthKey 与出站票不符。');
    }
    if (ticket.preauthId && String(rc.preauthId || '') !== String(ticket.preauthId)) {
      return reject('COOP_PREAUTH_ID_MISMATCH', '回执 preauthId 与出站票已确认绑定不符。');
    }
    if (ticket.stage === 'escrow_release' && ticket.escrowDigest && rc.escrowDigest !== undefined && String(rc.escrowDigest) !== String(ticket.escrowDigest)) {
      return reject('COOP_ESCROW_DIGEST_MISMATCH', 'escrow_release 回执摘要与原托管不一致。');
    }
    const rowOpId = ticketRow.op_id ? String(ticketRow.op_id) : '';
    if (rc.opId && rowOpId && String(rc.opId) !== rowOpId) {
      return reject('COOP_TICKET_BINDING_MISMATCH', '回执 opId 与出站票不符。');
    }
    if (rowOpId && !rc.opId && rc.stage !== 'preauth_spend') {
      return reject('COOP_MISSING_OP_ID', '回执缺少 opId。');
    }

    // 1) preauth_spend
    if (rc.stage === 'preauth_spend') {
      const preauthKey = String(rc.preauthKey || ticket.preauthKey || '').trim();
      if (!preauthKey) return reject('COOP_MISSING_PREAUTH_KEY', 'preauth_spend 回执缺少 preauthKey。');
      const link = this.getPreauthLinkRow(preauthKey);
      if (!link) return reject('COOP_PREAUTH_NOT_FOUND', '未找到对应 preauthKey 预占映射。');
      if (String(link.role) !== rc.executorRole || String(link.executor_duo_id) !== callerPetId || String(link.executor_save_id) !== rc.executorSaveId || Number(link.executor_save_gen) !== rc.executorSaveGen) {
        return reject('COOP_PREAUTH_OWNER_MISMATCH', '预占回执与原角色或档代不匹配。');
      }
      const env = parseJsonSafe<CoopPreauthEnvelope | undefined>(link.envelope_json, undefined) ?? this.buildEnvelopeFromRow(link);
      const ctx = this.validateReceiptContext(rc, {
        originHubUuid: String(link.origin_hub_uuid || env.originHubUuid),
        roomUuid: String(link.room_uuid || env.roomUuid),
        roomGeneration: Number(link.room_generation || env.roomGeneration),
        leaseId: String(link.lease_id || env.leaseId),
        serviceDate: String(env.originDateKey || ''),
      });
      if (!ctx.ok) return reject(ctx.code, ctx.reason);
      if (rc.status === 'reconcile_hold') {
        if (link.op_id) {
          const op = this.getOpByIdInTx(String(link.op_id));
          if (op) {
            this.transitionToFrozenInTx(op, rc.reason || '对端上报 reconcile_hold', {
              kind: 'peer_hold', heldBySaveId: callerSaveId, heldBySaveGen: callerSaveGen, heldByRole: rc.executorRole,
              ticketId, holdReceiptSeq: seq,
            }, nowMs);
          }
        }
        return reject('COOP_FROZEN_RECONCILE', '对端报 reconcile_hold，保留预占票待重投。');
      }
      if (rc.status === 'committed' || rc.status === 'already_committed') {
        const preauthId = typeof rc.preauthId === 'string' ? rc.preauthId.trim() : '';
        if (!preauthId) return reject('COOP_PREAUTH_ID_MISSING', '预占确认必须携带非空 preauthId。');
        const st = String(link.status || '');
        if (st === 'RELEASED' || st === 'RELEASE_PENDING') {
          // 释放优先：迟到确认绝不复活释放态、不改写预占 ID；回执幂等确认以停止重投
          return { acked: true };
        }
        if (st === 'PREAUTH_REJECTED') return reject('COOP_PREAUTH_CONFLICT', '预占已被拒绝，迟到确认不得复活。');
        const existingPid = String(link.preauth_id || '');
        if (existingPid && existingPid !== preauthId) {
          return reject('COOP_PREAUTH_ID_CONFLICT', '同一预占键已绑定 preauthId，重发不得改写。');
        }
        if (link.op_id) {
          const op = this.getOpByIdInTx(String(link.op_id));
          if (!op) return reject('COOP_OP_NOT_FOUND', '预占绑定的协作单不存在。');
          if (op.state === 'FROZEN_RECONCILE') return reject('COOP_FROZEN_RECONCILE', '协作单冻结待核对，暂不接受预占确认。');
          if (COOP_TERMINAL_STATES.has(op.state)) return reject('COOP_PREAUTH_CONFLICT', '协作单已终态，拒绝迟到预占确认。');
          this.db
            .prepare("UPDATE duo_coop_preauth_links SET preauth_id = ?, status = 'PREAUTHED', updated_at_ms = ? WHERE preauth_key = ?")
            .run(preauthId, nowMs, preauthKey);
          const freshOp = this.getOpByIdInTx(op.opId)!;
          this.issueInitialExecutionTicketInTx(freshOp, nowMs);
          return { acked: true };
        }
        this.db
          .prepare("UPDATE duo_coop_preauth_links SET preauth_id = ?, status = 'PREAUTHED', updated_at_ms = ? WHERE preauth_key = ?")
          .run(preauthId, nowMs, preauthKey);
        return { acked: true };
      }
      if (rc.status === 'rejected' || rc.status === 'cancelled_sealed') {
        const st = String(link.status || '');
        if (st === 'RELEASED' || st === 'RELEASE_PENDING') return { acked: true };
        if (link.op_id) {
          const preOp = this.getOpByIdInTx(String(link.op_id));
          if (preOp && preOp.state === 'FROZEN_RECONCILE') {
            return reject('COOP_FROZEN_RECONCILE', '协作单冻结待核对，拒绝预占拒绝回执且不改写预占映射。');
          }
        }
        this.db
          .prepare("UPDATE duo_coop_preauth_links SET status = 'PREAUTH_REJECTED', updated_at_ms = ? WHERE preauth_key = ?")
          .run(nowMs, preauthKey);
        if (!link.op_id) return { acked: true };
        const op = this.getOpByIdInTx(String(link.op_id));
        if (!op) return { acked: true };
        if (COOP_TERMINAL_STATES.has(op.state)) {
          if (op.state === 'APPLIED') {
            this.recordTerminalConflictInTx(op, rc, nowMs);
            return reject('COOP_TERMINAL_CONFLICT', '已生效协作单收到迟到预占拒绝，已记录冲突但不翻转终态。');
          }
          return { acked: true };
        }
        this.handleLatePreauthDenialInTx(op, rc, nowMs);
        return { acked: true };
      }
      return reject('COOP_RECEIPT_STATUS_INVALID', `preauth_spend 不接受状态 ${String(rc.status)}。`);
    }

    // 2) preauth_release
    if (rc.stage === 'preauth_release') {
      const preauthKey = String(rc.preauthKey || ticket.preauthKey || '').trim();
      if (!preauthKey) return reject('COOP_MISSING_PREAUTH_KEY', 'preauth_release 回执缺少 preauthKey。');
      const link = this.getPreauthLinkRow(preauthKey);
      if (!link) return reject('COOP_PREAUTH_NOT_FOUND', '未找到对应 preauthKey 释放映射。');
      if (String(link.role) !== rc.executorRole || String(link.executor_duo_id) !== callerPetId || String(link.executor_save_id) !== rc.executorSaveId || Number(link.executor_save_gen) !== callerSaveGen) {
        return reject('COOP_PREAUTH_OWNER_MISMATCH', '预占释放回执与原角色或档代不匹配。');
      }
      const linkOpId = link.op_id ? String(link.op_id) : '';
      if (linkOpId) {
        if (!rc.opId || String(rc.opId) !== linkOpId) return reject('COOP_PREAUTH_OP_MISMATCH', '预占释放 opId 与原单映射不符。');
      } else if (rc.opId) {
        return reject('COOP_PREAUTH_OP_MISMATCH', '未建单封键释放票不应携带 opId。');
      }
      const env = parseJsonSafe<CoopPreauthEnvelope | undefined>(link.envelope_json, undefined) ?? this.buildEnvelopeFromRow(link);
      const ctx = this.validateReceiptContext(rc, {
        originHubUuid: String(link.origin_hub_uuid || env.originHubUuid),
        roomUuid: String(link.room_uuid || env.roomUuid),
        roomGeneration: Number(link.room_generation || env.roomGeneration),
        leaseId: String(link.lease_id || env.leaseId),
        serviceDate: String(env.originDateKey || ''),
      });
      if (!ctx.ok) return reject(ctx.code, ctx.reason);
      if (rc.preauthId && String(link.preauth_id || '') && String(rc.preauthId) !== String(link.preauth_id)) {
        return reject('COOP_PREAUTH_ID_CONFLICT', 'preauth_release 回执 preauthId 与原预占不一致。');
      }
      if (rc.status === 'reconcile_hold') {
        if (linkOpId) {
          const op = this.getOpByIdInTx(linkOpId);
          if (op) {
            this.transitionToFrozenInTx(op, rc.reason || '对端上报 reconcile_hold', {
              kind: 'peer_hold', heldBySaveId: callerSaveId, heldBySaveGen: callerSaveGen, heldByRole: rc.executorRole,
              ticketId, holdReceiptSeq: seq,
            }, nowMs);
          }
        }
        return reject('COOP_FROZEN_RECONCILE', '对端报 reconcile_hold，保留 preauth_release 待重投。');
      }
      if (rc.status === 'acked' || rc.status === 'committed') {
        this.db
          .prepare("UPDATE duo_coop_preauth_links SET status = 'RELEASED', released_at_ms = COALESCE(released_at_ms, ?), updated_at_ms = ? WHERE preauth_key = ?")
          .run(nowMs, nowMs, preauthKey);
        return { acked: true };
      }
      // 释放 rejected/cancelled 绝不是成功：不清票、不标 RELEASED，保留重投至真正 ACK
      return reject('COOP_RELEASE_REJECTED', `preauth_release 尚未成功（${String(rc.status)}），保留票据重投。`);
    }

    // 3) 其余阶段关联 opId
    const opId = String(rc.opId || rowOpId || '').trim();
    if (!opId) return reject('COOP_MISSING_OP_ID', '缺少 opId。');
    let op = this.getOpByIdInTx(opId);
    if (!op) return reject('COOP_OP_NOT_FOUND', '协作单不存在。');
    const ctx = this.validateReceiptContext(rc, {
      originHubUuid: op.originHubUuid,
      roomUuid: op.roomUuid,
      roomGeneration: op.roomGeneration,
      leaseId: op.leaseId,
      serviceDate: op.serviceDate,
    });
    if (!ctx.ok) return reject(ctx.code, ctx.reason);
    const isInitiatorStage = rc.stage === 'out' || rc.stage === 'cancel_out' || rc.stage === 'refund' || rc.stage === 'reward' || rc.stage === 'escrow_release';
    const expectedRole: CoopExecutorRole = isInitiatorStage ? 'initiator' : 'target';
    if (rc.executorRole !== expectedRole || String(op.initiatorDuoId || '') === '') {
      return reject('COOP_EXECUTOR_MISMATCH', '回执角色或档代与原单不匹配。');
    }
    const expectedSave = expectedRole === 'initiator' ? op.initiatorSaveId : op.targetSaveId;
    const expectedGen = expectedRole === 'initiator' ? op.initiatorSaveGen : op.targetSaveGen;
    if (rc.executorSaveId !== expectedSave || Number(rc.executorSaveGen) !== expectedGen) {
      return reject('COOP_EXECUTOR_MISMATCH', '回执角色或档代与原单不匹配（同 ID 异代硬拒）。');
    }

    // 对端显式 reconcile_hold：冻结原单并保留恢复证据（绑定报出方档代/角色/序号）
    if (rc.status === 'reconcile_hold') {
      this.transitionToFrozenInTx(op, rc.reason || '对端上报 reconcile_hold', {
        kind: 'peer_hold', heldBySaveId: callerSaveId, heldBySaveGen: callerSaveGen, heldByRole: rc.executorRole,
        ticketId, holdReceiptSeq: seq,
      }, nowMs);
      return reject('COOP_FROZEN_RECONCILE', '对端报 reconcile_hold，已冻结待核。');
    }

    // 冻结单恢复规则：水位冻结仅由同档同步恢复；peer/stale 需对应档代新回执
    let frozenSnapshot: { frozenFromState: CoopOpState; frozenReason: string | null; frozenEvidenceJson: string | null } | null = null;
    if (op.state === 'FROZEN_RECONCILE') {
      const ev = op.frozenEvidence && typeof op.frozenEvidence === 'object' ? op.frozenEvidence as Record<string, unknown> : null;
      const kind = String(ev?.kind || '');
      if (kind === 'floor_hold') {
        return reject('COOP_FROZEN_RECONCILE', '水位回档隔离中，仅可由同档同步核验恢复；拒绝回执解冻。');
      }
      if (kind === 'peer_hold') {
        if (
          String(ev?.heldBySaveId || '') !== callerSaveId
          || Number(ev?.heldBySaveGen || 0) !== callerSaveGen
          || String(ev?.heldByRole || '') !== rc.executorRole
          || seq <= Number(ev?.holdReceiptSeq || 0)
          || String(ev?.ticketId || '') === ticketId && seq <= Number(ev?.holdReceiptSeq || 0)
        ) {
          return reject('COOP_FROZEN_RECONCILE', '该冻结由对端/原回执触发，异角色或旧回执不得解除。');
        }
      } else if (kind !== 'stale_timeout') {
        return reject('COOP_FROZEN_RECONCILE', '冻结原因缺少可验证恢复证据，保持隔离。');
      }
      if (!op.frozenFromState) return reject('COOP_FROZEN_NO_ORIGIN', '冻结单缺少原状态，需人工核对。');
      frozenSnapshot = {
        frozenFromState: op.frozenFromState,
        frozenReason: op.frozenReason,
        frozenEvidenceJson: op.frozenEvidence ? JSON.stringify(op.frozenEvidence) : null,
      };
      this.db
        .prepare('UPDATE duo_coop_ops SET state = ?, frozen_from_state = NULL, frozen_reason = NULL, frozen_evidence_json = NULL, version = version + 1, updated_at_ms = ? WHERE op_id = ?')
        .run(op.frozenFromState, nowMs, op.opId);
      op = this.getOpByIdInTx(op.opId)!;
    }
    const fail = (code: string, reason: string) => {
      if (frozenSnapshot) {
        this.db
          .prepare('UPDATE duo_coop_ops SET state = ?, frozen_from_state = ?, frozen_reason = ?, frozen_evidence_json = ?, updated_at_ms = ? WHERE op_id = ?')
          .run('FROZEN_RECONCILE', frozenSnapshot.frozenFromState, frozenSnapshot.frozenReason, frozenSnapshot.frozenEvidenceJson, nowMs, opId);
      }
      return { acked: false, code, reason };
    };
    const isAppliedStatus = rc.status === 'committed' || rc.status === 'already_applied';
    const settleSafe = (rr: CoopReceiptInput): { acked: boolean; code?: string; reason?: string } => {
      const res = this.settleTargetWorkReceiptInTx(op, rr, nowMs);
      if (res.acked) return res;
      return fail(res.code || 'COOP_SETTLE_REJECTED', res.reason || '目标结算证据未通过核验，保持原状态/冻结原因待核。');
    };

    // 4) escrow_release（仅转移类 APPLIED；拒绝绝不当作成功清票）
    if (rc.stage === 'escrow_release') {
      if (!isTransferCoopAction(op.actionType) || op.state !== 'APPLIED') {
        return fail('COOP_ESCROW_RELEASE_INVALID', '非转移类已生效单不接受 escrow_release。');
      }
      if (rc.status === 'committed' || rc.status === 'acked') return { acked: true };
      return fail('COOP_ESCROW_RELEASE_REJECTED', `escrow_release 尚未成功（${String(rc.status)}），保留重投。`);
    }

    // 5) 终态：只确认与终态一致的重复证据；矛盾证据仅记录告警隔离，绝不翻转
    if (COOP_TERMINAL_STATES.has(op.state)) {
      const consistent = (() => {
        if (op.state === 'APPLIED') {
          if (op.actionType && isTransferCoopAction(op.actionType) && rc.stage === 'in') {
            const d = typeof rc.escrowDigest === 'string' ? rc.escrowDigest.trim() : '';
            if (rc.status === 'committed' || rc.status === 'already_applied') {
              return Boolean(d && op.escrowDigest && d === op.escrowDigest);
            }
            return false;
          }
          if (op.actionType && isHelpCoopAction(op.actionType) && rc.stage === 'in') {
            return rc.status === 'committed' || rc.status === 'already_applied';
          }
          if (rc.stage === 'out') return rc.status === 'committed' || rc.status === 'already_committed';
          if (rc.stage === 'cancel_in' || rc.stage === 'cancel_out') return rc.status === 'already_applied' || rc.status === 'already_committed' || rc.status === 'committed';
          if (rc.stage === 'reward') return rc.status === 'committed' || rc.status === 'already_applied' || rc.status === 'already_capped';
          return false;
        }
        if (op.state === 'VOIDED') {
          if (rc.stage === 'out' || rc.stage === 'in') return rc.status === 'rejected' || rc.status === 'cancelled_sealed';
          if (rc.stage === 'cancel_out' || rc.stage === 'cancel_in') return rc.status === 'rejected' || rc.status === 'cancelled_sealed';
          return false;
        }
        if (op.state === 'REFUNDED') {
          if (rc.stage === 'refund') {
            if (rc.status !== 'committed' && rc.status !== 'already_applied') return false;
            const d = typeof rc.escrowDigest === 'string' ? rc.escrowDigest.trim() : '';
            return Boolean(d && op.escrowDigest && d === op.escrowDigest);
          }
          if (rc.stage === 'out' && (rc.status === 'committed' || rc.status === 'already_committed')) {
            // 退款完成后重投的迟到重复扣款回执：摘要仍必须匹配源托管原件，才可幂等确认
            const d = typeof rc.escrowDigest === 'string' ? rc.escrowDigest.trim() : '';
            return Boolean(d && op.escrowDigest && d === op.escrowDigest);
          }
          if (rc.stage === 'out' || rc.stage === 'in' || rc.stage === 'cancel_out' || rc.stage === 'cancel_in') {
            return rc.status === 'rejected' || rc.status === 'cancelled_sealed';
          }
          return false;
        }
        return false;
      })();
      if (consistent) return { acked: true };
      this.recordTerminalConflictInTx(op, rc, nowMs);
      return fail('COOP_TERMINAL_CONFLICT', '终态冲突告警：回执与既有终态矛盾，已隔离记录且不翻转。');
    }

    // 6) 状态转移表分派
    if (op.state === 'OUT_PENDING') {
      if (rc.stage === 'out' && (rc.status === 'committed' || rc.status === 'already_committed')) {
        if (!this.bothPreauthsConfirmedInTx(op.opId)) {
          return fail('COOP_PREAUTH_NOT_CONFIRMED', '双端预占尚未全部确认，禁止受理目标扣款回执。');
        }
        if (!this.storeSourceEscrowInTx(op, rc.escrowPayload, rc.escrowDigest, nowMs)) {
          return fail('COOP_ESCROW_MISSING', 'out 回执必须携带源托管原件与摘要，且不得与已固化托管冲突。');
        }
        const fresh = this.getOpByIdInTx(op.opId)!;
        const outExpired = fresh.outDeadlineMs !== null && nowMs > fresh.outDeadlineMs;
        const leaseActive = this.isLeaseStillActive(fresh.leaseId, fresh.initiatorDuoId, fresh.targetDuoId);
        if (!outExpired && leaseActive && !fresh.inNeverPublished && fresh.inPublishedAtMs === null) {
          const inDeadline = nowMs + COOP_IN_TTL_MS;
          this.db
            .prepare(
              `UPDATE duo_coop_ops
               SET state = 'IN_PENDING', in_published_at_ms = ?, in_deadline_ms = ?, version = version + 1, updated_at_ms = ?
               WHERE op_id = ? AND state = 'OUT_PENDING' AND in_never_published = 0`,
            )
            .run(nowMs, inDeadline, nowMs, fresh.opId);
          this.withdrawPendingTicketsInTx(fresh.opId, ['out'], nowMs);
          this.enqueueInTicketForOpInTx(fresh, inDeadline, nowMs, fresh.escrowPayload, fresh.escrowDigest);
          return { acked: true };
        }
        if (fresh.inPublishedAtMs === null) {
          this.transitionToRefundPendingInTx(
            fresh,
            { reason: !leaseActive ? 'lease_inactive_before_in' : 'out_deadline_exceeded_before_in' },
            true,
            nowMs,
          );
          return { acked: true };
        }
        return fail('COOP_IN_PUBLISHED_GUARD', '已发布 in 票的协作单不得停留在 OUT_PENDING。');
      }
      if (rc.stage === 'out' && (rc.status === 'rejected' || rc.status === 'cancelled_sealed')) {
        this.transitionToVoidedInTx(op, rc.reason || 'out_rejected', nowMs);
        return { acked: true };
      }
      return fail('COOP_STAGE_MISMATCH', `OUT_PENDING 不接受 ${rc.stage}/${String(rc.status)}。`);
    }

    if (op.state === 'OUT_CANCEL_PENDING') {
      if (
        (rc.stage === 'cancel_out' && (rc.status === 'cancelled_sealed' || rc.status === 'rejected')) ||
        (rc.stage === 'out' && (rc.status === 'rejected' || rc.status === 'cancelled_sealed'))
      ) {
        this.transitionToVoidedInTx(op, rc.reason || 'out_cancelled_sealed', nowMs);
        return { acked: true };
      }
      if (
        (rc.stage === 'cancel_out' && (rc.status === 'already_committed' || rc.status === 'committed')) ||
        (rc.stage === 'out' && (rc.status === 'committed' || rc.status === 'already_committed'))
      ) {
        if (!op.inNeverPublished || op.inPublishedAtMs !== null) {
          return fail('COOP_IN_PUBLISHED_GUARD', '违反 in_never_published 守卫，禁止直退。');
        }
        if (!this.storeSourceEscrowInTx(op, rc.escrowPayload, rc.escrowDigest, nowMs)) {
          return fail('COOP_ESCROW_MISSING', '迟到实扣缺少源托管原件/摘要或与已固化托管冲突，拒绝直退。');
        }
        const fresh = this.getOpByIdInTx(op.opId)!;
        this.transitionToRefundPendingInTx(fresh, { reason: 'already_committed_on_cancel_out' }, true, nowMs);
        return { acked: true };
      }
      return fail('COOP_STAGE_MISMATCH', `OUT_CANCEL_PENDING 不接受 ${rc.stage}/${String(rc.status)}。`);
    }

    if (op.state === 'IN_PENDING') {
      if (rc.stage === 'in' && (rc.status === 'committed' || rc.status === 'already_applied')) {
        if (!this.bothPreauthsConfirmedInTx(op.opId)) {
          return fail('COOP_PREAUTH_NOT_CONFIRMED', '双端预占尚未全部确认，禁止受理目标执行回执。');
        }
        return settleSafe(rc);
      }
      if (rc.stage === 'in' && (rc.status === 'rejected' || rc.status === 'cancelled_sealed')) {
        if (isTransferCoopAction(op.actionType)) {
          if (!op.escrowPayload || !op.escrowDigest) return fail('COOP_ESCROW_MISSING', '缺少源托管原件，禁止进入退款。');
          this.transitionToRefundPendingInTx(op, rc.targetProof ?? { status: rc.status, reason: rc.reason || 'target_rejected' }, false, nowMs);
          return { acked: true };
        }
        return settleSafe({ ...rc, status: 'rejected' });
      }
      if (rc.stage === 'out' && (rc.status === 'committed' || rc.status === 'already_committed')) {
        const d = typeof rc.escrowDigest === 'string' ? rc.escrowDigest.trim() : '';
        if (!op.escrowDigest || d !== op.escrowDigest) return fail('COOP_ESCROW_DIGEST_MISMATCH', '重复 out 回执摘要与源托管不一致。');
        return { acked: true };
      }
      return fail('COOP_STAGE_MISMATCH', `IN_PENDING 不接受 ${rc.stage}/${String(rc.status)}。`);
    }

    if (op.state === 'IN_CANCEL_PENDING') {
      if (
        (rc.stage === 'cancel_in' && (rc.status === 'already_applied' || rc.status === 'committed')) ||
        (rc.stage === 'in' && (rc.status === 'committed' || rc.status === 'already_applied'))
      ) {
        return settleSafe(rc);
      }
      if (
        (rc.stage === 'cancel_in' && (rc.status === 'cancelled_sealed' || rc.status === 'rejected')) ||
        (rc.stage === 'in' && (rc.status === 'rejected' || rc.status === 'cancelled_sealed'))
      ) {
        if (isTransferCoopAction(op.actionType)) {
          if (!op.escrowPayload || !op.escrowDigest) return fail('COOP_ESCROW_MISSING', '缺少源托管原件，禁止进入退款。');
          this.transitionToRefundPendingInTx(op, rc.targetProof ?? { status: rc.status, reason: rc.reason || 'target_rejected' }, false, nowMs);
          return { acked: true };
        }
        return settleSafe({ ...rc, status: 'rejected' });
      }
      if (rc.stage === 'out' || rc.stage === 'cancel_out') return { acked: true };
      return fail('COOP_STAGE_MISMATCH', `IN_CANCEL_PENDING 不接受 ${rc.stage}/${String(rc.status)}。`);
    }

    if (op.state === 'REFUND_PENDING') {
      if (rc.stage === 'refund' && (rc.status === 'committed' || rc.status === 'already_applied')) {
        if (!op.escrowPayload || !op.escrowDigest) return fail('COOP_ESCROW_MISSING', '缺少源托管原件/摘要，拒绝 REFUNDED。');
        const d = typeof rc.escrowDigest === 'string' ? rc.escrowDigest.trim() : '';
        if (!d || d !== op.escrowDigest) {
          return fail('COOP_REFUND_DIGEST_MISMATCH', '退款确认摘要与源托管不一致，拒绝 REFUNDED。');
        }
        if (rc.escrowPayload && stableCanonicalJson(rc.escrowPayload) !== stableCanonicalJson(op.escrowPayload)) {
          return fail('COOP_ESCROW_MISMATCH', '退款回执携带的托管原件与源托管不一致。');
        }
        this.db
          .prepare(
            `UPDATE duo_coop_ops
             SET state = 'REFUNDED', terminal_reason = 'refunded', version = version + 1, updated_at_ms = ?
             WHERE op_id = ?`,
          )
          .run(nowMs, op.opId);
        this.withdrawPendingTicketsInTx(op.opId, ['refund'], nowMs);
        this.releaseDailyLimitsForOp(op.opId, nowMs);
        const fresh = this.getOpByIdInTx(op.opId)!;
        this.emitPreauthReleasesForOpInTx(fresh, nowMs);
        return { acked: true };
      }
      if ((rc.stage === 'out' || rc.stage === 'in' || rc.stage === 'cancel_out' || rc.stage === 'cancel_in') && rc.status === 'rejected') {
        return { acked: true };
      }
      if (rc.stage === 'out' && (rc.status === 'committed' || rc.status === 'already_committed')) {
        const d = typeof rc.escrowDigest === 'string' ? rc.escrowDigest.trim() : '';
        if (op.escrowDigest && d === op.escrowDigest) return { acked: true };
      }
      return fail('COOP_STAGE_MISMATCH', `REFUND_PENDING 不接受 ${rc.stage}/${String(rc.status)}。`);
    }

    if (op.state === 'REWARD_PENDING') {
      if (
        rc.stage === 'reward' &&
        (rc.status === 'committed' || rc.status === 'already_applied' || rc.status === 'already_capped')
      ) {
        const capped = rc.status === 'already_capped' ? 1 : 0;
        this.db
          .prepare(
            `UPDATE duo_coop_ops
             SET state = 'APPLIED', reward_capped = CASE WHEN ? = 1 THEN 1 ELSE reward_capped END,
                 terminal_reason = 'reward_settled', version = version + 1, updated_at_ms = ?
             WHERE op_id = ?`,
          )
          .run(capped, nowMs, op.opId);
        this.withdrawPendingTicketsInTx(op.opId, ['reward'], nowMs);
        if (capped) {
          this.db
            .prepare("UPDATE duo_coop_daily_limits SET status = 'RELEASED', updated_at_ms = ? WHERE op_id = ? AND bucket = 'helper_reward' AND status = 'ACTIVE'")
            .run(nowMs, op.opId);
        }
        return { acked: true };
      }
      if (rc.stage === 'in' || rc.stage === 'cancel_in') return { acked: true };
      return fail('COOP_STAGE_MISMATCH', `REWARD_PENDING 不接受 ${rc.stage}/${String(rc.status)}。`);
    }

    return fail('COOP_UNHANDLED_STATE', `未处理的状态转移：${op.state}`);
  }

  getOpById(opId: string): CoopOpRecord | null {
    return this.getOpByIdInTx(opId);
  }

  lookupOpByClientRequest(
    sourceSaveInstanceId: string,
    sourceSaveGeneration: number,
    clientRequestId: string,
  ): CoopOpRecord | null {
    const r = this.db
      .prepare(
        'SELECT * FROM duo_coop_ops WHERE source_save_instance_id = ? AND source_save_generation = ? AND client_request_id = ?',
      )
      .get(sourceSaveInstanceId, sourceSaveGeneration, clientRequestId) as Record<string, unknown> | undefined;
    return rowToOp(r);
  }

  private getOpByIdInTx(opId: string): CoopOpRecord | null {
    const r = this.db.prepare('SELECT * FROM duo_coop_ops WHERE op_id = ?').get(opId) as Record<string, unknown> | undefined;
    return rowToOp(r);
  }

  private listPendingTicketsForOpInTx(opId: string): CoopStageTicket[] {
    const rows = this.db
      .prepare(
        `SELECT payload_json FROM duo_coop_stage_outbox
         WHERE op_id = ? AND status = 'PENDING'
           AND NOT EXISTS (SELECT 1 FROM duo_coop_ops p WHERE p.op_id = duo_coop_stage_outbox.op_id AND p.state = 'FROZEN_RECONCILE')
         ORDER BY created_at_ms ASC, rowid ASC`,
      )
      .all(opId) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as CoopStageTicket);
  }

  private listPendingTicketsForExecutorInTx(petId: string, saveId: string, saveGen: number, nowMs = Date.now()): CoopStageTicket[] {
    // 绝不按空档代兜底投递他人票：名册必须精确命中 executor_duo_id + executor_save_id + executor_save_gen
    if (!petId || !saveId || !Number.isInteger(saveGen) || saveGen < 1) return [];
    const rows = this.db
      .prepare(
        `SELECT ticket_id, stage, payload_json FROM duo_coop_stage_outbox
         WHERE executor_duo_id = ? AND executor_save_id = ? AND executor_save_gen = ? AND status = 'PENDING'
           AND (op_id IS NULL OR NOT EXISTS (SELECT 1 FROM duo_coop_ops p WHERE p.op_id = duo_coop_stage_outbox.op_id AND p.state = 'FROZEN_RECONCILE'))
         ORDER BY created_at_ms ASC, rowid ASC`,
      )
      .all(petId, saveId, saveGen) as Array<{ ticket_id: string; stage: string; payload_json: string }>;
    const mark = this.db.prepare('UPDATE duo_coop_stage_outbox SET delivered_at_ms = COALESCE(delivered_at_ms, ?), delivery_unknown = 0 WHERE ticket_id = ?');
    for (const r of rows) {
      if (r.stage === 'out' || r.stage === 'in') mark.run(nowMs, r.ticket_id);
    }
    return rows.map((r) => JSON.parse(r.payload_json) as CoopStageTicket);
  }

  lookupPreauthLinksByRequest(
    saveInstanceId: string,
    saveGeneration: number,
    clientRequestId: string,
  ): Array<{ role: CoopExecutorRole; preauthKey: string; preauthId: string; status: string; opId: string | null; envelope: CoopPreauthEnvelope }> {
    const rows = this.db
      .prepare(
        `SELECT * FROM duo_coop_preauth_links
         WHERE source_save_instance_id = ? AND source_save_generation = ? AND client_request_id = ?
         ORDER BY role ASC`,
      )
      .all(saveInstanceId, saveGeneration, clientRequestId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      role: String(r.role) as CoopExecutorRole,
      preauthKey: String(r.preauth_key),
      preauthId: String(r.preauth_id || ''),
      status: String(r.status || ''),
      opId: r.op_id ? String(r.op_id) : null,
      envelope: parseJsonSafe<CoopPreauthEnvelope | undefined>(r.envelope_json, undefined) ?? this.buildEnvelopeFromRow(r),
    }));
  }

  listPreauthLinks(opId?: string): Array<{
    preauthKey: string;
    opId: string | null;
    role: CoopExecutorRole;
    preauthId: string;
    status: string;
    executorDuoId: string;
    executorSaveId: string;
    executorSaveGen: number;
  }> {
    const rows = (opId
      ? this.db.prepare('SELECT * FROM duo_coop_preauth_links WHERE op_id = ? ORDER BY role ASC').all(opId)
      : this.db.prepare('SELECT * FROM duo_coop_preauth_links ORDER BY created_at_ms DESC LIMIT 100').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      preauthKey: String(r.preauth_key),
      opId: r.op_id ? String(r.op_id) : null,
      role: String(r.role) as CoopExecutorRole,
      preauthId: String(r.preauth_id || ''),
      status: String(r.status),
      executorDuoId: String(r.executor_duo_id),
      executorSaveId: String(r.executor_save_id),
      executorSaveGen: Number(r.executor_save_gen) || 0,
    }));
  }

  listOpsSummary(limit = 30): CoopOpSummaryItem[] {
    return this.listOpsSummaryInTx(limit);
  }

  private listOpsSummaryInTx(limit = 30): CoopOpSummaryItem[] {
    const rows = this.db
      .prepare("SELECT * FROM duo_coop_ops WHERE state != 'CREATE_SEALED' ORDER BY updated_at_ms DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const o = rowToOp(r)!;
      return {
        opId: o.opId,
        actionType: o.actionType,
        state: o.state,
        initiatorDuoId: o.initiatorDuoId,
        targetDuoId: o.targetDuoId,
        initiatorSaveId: o.initiatorSaveId,
        initiatorSaveGen: o.initiatorSaveGen,
        targetSaveId: o.targetSaveId,
        targetSaveGen: o.targetSaveGen,
        serviceDate: o.serviceDate,
        targetServiceDate: o.targetServiceDate,
        helperRewardDate: o.helperRewardDate,
        trustedAmountCents: o.trustedAmountCents,
        workDoneCount: o.workDoneCount,
        rewardCapped: o.rewardCapped,
        frozenFromState: o.frozenFromState,
        frozenReason: o.frozenReason,
        createdAtMs: o.createdAtMs,
        updatedAtMs: o.updatedAtMs,
      };
    });
  }

  getAckedSeqs(saveInstanceId: string, saveGeneration: number): number[] {
    const rows = this.db
      .prepare('SELECT receipt_seq FROM duo_coop_receipt_acks WHERE save_instance_id = ? AND save_generation = ? ORDER BY receipt_seq ASC')
      .all(saveInstanceId, saveGeneration) as Array<{ receipt_seq: number }>;
    return rows.map((r) => Number(r.receipt_seq));
  }
}
