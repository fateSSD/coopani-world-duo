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
}

export interface LegacyHubFloorCheckInput {
  /** 已核验的历史库最高确认下界 */
  mergedLegacyFloor: number;
  /** 是否能证明已核验全部已知历史库的最新下界（任意旧库离线/中断未闭环为 false） */
  legacyProofComplete: boolean;
  /** 缺失证明的历史库 UUID 列表 */
  missingLegacyHubUuids?: string[];
  /** 是否存在未完成写入的挂起水位 */
  hasPendingFloorUpdate?: boolean;
}

export interface CoopSyncRequest {
  saveInstanceId: string;
  saveGeneration: number;
  reportedStateSeq: number;
  currentServiceDate?: string;
  receipts?: CoopReceiptInput[];
  legacyFloorCheck?: LegacyHubFloorCheckInput;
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
  rejectedReceipts: Array<{ ticketId: string; receiptSeq: number; code: string; reason: string }>;
  tickets: CoopStageTicket[];
  opsSummary: CoopOpSummaryItem[];
  hubMeta: CoopHubMeta;
}

export interface CoopOpSummaryItem {
  opId: string;
  actionType: CoopActionType;
  state: CoopOpState;
  initiatorDuoId: string;
  targetDuoId: string;
  serviceDate: string;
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
  trustedAmountCents?: number;
  initiatorPreauth?: CoopPreauthInput;
  targetPreauth?: CoopPreauthInput;
  legacyFloorCheck?: LegacyHubFloorCheckInput;
  reportedStateSeq?: number;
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
      if (parsed && typeof parsed === 'object' && parsed.saves && typeof parsed.saves === 'object') {
        return {
          protocolVersion: 2,
          schemaVersion: 1,
          updatedAtMs: Number(parsed.updatedAtMs) || 0,
          saves: parsed.saves,
        };
      }
    } catch {
      // fall through to fresh
    }
  }
  return {
    protocolVersion: 2,
    schemaVersion: 1,
    updatedAtMs: 0,
    saves: {},
  };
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
  };
  /** 检测到文件有 pendingFloor 且旧库已恢复在线时，自动补写旧库完成中断恢复 */
  repairHubFloor?: (hubDir: string, hubUuid: string, saveInstanceId: string, saveGeneration: number, floorSeq: number) => boolean;
  nowMs?: number;
}): LegacyHubFloorCheckInput {
  const nowMs = params.nowMs ?? Date.now();
  const file = loadSaveFloorsFile(params.dataDir);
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
        return { reachable: false, minReceiptSeq: 0, pendingFloorSeq: 0 };
      }
      return {
        reachable: true,
        minReceiptSeq: Number(row?.m ?? 0),
        pendingFloorSeq: Number(row?.p ?? 0),
      };
    } catch {
      return { reachable: false, minReceiptSeq: 0, pendingFloorSeq: 0 };
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  };

  const defaultRepair = (hubDir: string, hubUuid: string, saveId: string, saveGen: number, floorSeq: number): boolean => {
    const dbPath = join(hubDir, 'duo-hub.sqlite');
    if (!existsSync(dbPath)) return false;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 2000;');
      withSqliteBusyRetry(() => {
        db!.exec('BEGIN IMMEDIATE;');
        try {
          db!.prepare(
            `INSERT INTO duo_coop_save_floors (save_instance_id, save_generation, origin_hub_uuid, min_receipt_seq, pending_floor_seq, updated_at_ms)
             VALUES (?, ?, ?, ?, 0, ?)
             ON CONFLICT(save_instance_id, save_generation, origin_hub_uuid) DO UPDATE SET
               min_receipt_seq = MAX(min_receipt_seq, excluded.min_receipt_seq),
               pending_floor_seq = 0,
               updated_at_ms = excluded.updated_at_ms`,
          ).run(saveId, saveGen, hubUuid, floorSeq, nowMs);
          db!.exec('COMMIT;');
        } catch (err) {
          try { db!.exec('ROLLBACK;'); } catch { /* ignore */ }
          throw err;
        }
      });
      return true;
    } catch {
      return false;
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  };

  const probe = params.probeHubFloor ?? defaultProbe;
  const repair = params.repairHubFloor ?? defaultRepair;

  for (const entry of Object.values(rec.hubs)) {
    mergedFloor = Math.max(mergedFloor, entry.confirmedFloor || 0, entry.pendingFloor || 0);
    if (entry.hubUuid === params.currentHubUuid) {
      if ((entry.pendingFloor || 0) > (entry.confirmedFloor || 0)) {
        // 当前库自身的未完成水位更新先尝试补齐
        if (repair(entry.hubDir || params.currentHubDir, entry.hubUuid, params.saveInstanceId, params.saveGeneration, entry.pendingFloor)) {
          entry.confirmedFloor = Math.max(entry.confirmedFloor, entry.pendingFloor);
          entry.pendingFloor = 0;
          entry.lastVerifiedAtMs = nowMs;
          dirty = true;
        } else {
          allVerified = false;
          missing.push(entry.hubUuid);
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
    const dbFloor = Math.max(res.minReceiptSeq || 0, res.pendingFloorSeq || 0);
    const targetFloor = Math.max(entry.confirmedFloor || 0, entry.pendingFloor || 0, dbFloor);
    mergedFloor = Math.max(mergedFloor, targetFloor);
    // 如果文件或旧库存在未闭环的 pendingFloor 或文件>旧库，自动补写修复后再放行
    const needRepair = (entry.pendingFloor || 0) > 0 || (res.pendingFloorSeq || 0) > 0 || targetFloor > (res.minReceiptSeq || 0);
    if (needRepair) {
      const fixed = repair(entry.hubDir, entry.hubUuid, params.saveInstanceId, params.saveGeneration, targetFloor);
      if (!fixed) {
        allVerified = false;
        missing.push(entry.hubUuid);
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

  const remainingPending = Object.values(rec.hubs).reduce((m, h) => Math.max(m, h.pendingFloor || 0), 0);
  if (dirty || mergedFloor > rec.globalConfirmedFloor || rec.pendingFloor !== remainingPending) {
    rec.globalConfirmedFloor = Math.max(rec.globalConfirmedFloor || 0, mergedFloor);
    rec.pendingFloor = remainingPending;
    rec.updatedAtMs = nowMs;
    file.updatedAtMs = nowMs;
    saveSaveFloorsFile(params.dataDir, file);
  }

  return {
    mergedLegacyFloor: mergedFloor,
    legacyProofComplete: allVerified && remainingPending === 0,
    missingLegacyHubUuids: missing,
    hasPendingFloorUpdate: remainingPending > 0,
  };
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
  if (idx >= 0) list[idx] = { ...list[idx], ...intent };
  else list.push(intent);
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
    serviceDate?: string;
    updatedAtMs?: number;
  },
): string {
  const fp = join(dataDir, COOP_ACTIONS_FILE);
  mkdirSync(dirname(fp), { recursive: true });
  const ackedTicketIds = Array.isArray(payload.ackedTicketIds) ? payload.ackedTicketIds : [];
  const ackedSeqs = Array.isArray(payload.ackedSeqs) ? payload.ackedSeqs : [];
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
        effectiveFloor: payload.effectiveFloor,
        reconcileHold: payload.reconcileHold,
        ...(payload.reconcileHoldReason ? { reconcileHoldReason: payload.reconcileHoldReason } : {}),
        ...(payload.serviceDate ? { serviceDate: payload.serviceDate } : {}),
        /** 已由 Hub 确认落库的回执（Life 据此从发件箱逐票裁剪并维护稀疏水位） */
        ackedTicketIds,
        ackedSeqs,
        ackedReceipts: ackedTicketIds.map((ticketId, idx) => ({ ticketId, receiptSeq: ackedSeqs[idx] ?? null })),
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
      PRIMARY KEY (save_instance_id, save_generation, receipt_seq)
    );
  `);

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

  /** 五方能力硬闸：Hub v2 + 双 Duo v2 + 双 Life v2 + 非同档（档代由调用方结合会话校验）。 */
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
    if (initiatorSession.duoProtocolVersion < 2 || Number(initiatorSession.lifeCapabilities?.coopProtocolVersion || 0) < 2) {
      throw new CoopError('COOP_INITIATOR_CAP_MISSING', '发起方 Duo 或 Life 尚未就绪 v2 协作能力。', 409);
    }
    const targetSession = this.getLatestSessionForPet(targetDuoId);
    if (
      !targetSession ||
      targetSession.duoProtocolVersion < 2 ||
      Number(targetSession.lifeCapabilities?.coopProtocolVersion || 0) < 2
    ) {
      throw new CoopError('COOP_TARGET_CAP_MISSING', '室友侧 Duo 或 Life 尚未就绪 v2 协作能力。', 409);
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
    const legacyProofMissing = Boolean(
      legacyFloorCheck && (!legacyFloorCheck.legacyProofComplete || legacyFloorCheck.hasPendingFloorUpdate || missing.length > 0),
    );
    if (mergedLegacy > 0 && !legacyProofMissing) {
      // 仅在证明已核验全部已知历史库下界时，才动态合并落本库（缺证隔离期间绝不采信未证下界）
      this.upsertHubSaveFloorInTx(saveInstanceId, saveGeneration, mergedLegacy, meta.hubUuid, nowMs);
    }
    const effectiveFloor = Math.max(hubSeenFloor, legacyProofMissing ? 0 : mergedLegacy);

    if (legacyProofMissing) {
      return {
        effectiveFloor,
        reconcileHold: true,
        reconcileHoldReason: missing.length > 0
          ? `历史库下界暂不可证（缺失库：${missing.join(', ')}），保持对账隔离。`
          : '存在未完成的历史库水位写入，等待核对收敛。',
        missingLegacyHubUuids: missing,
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
      params: {},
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
    if (sessSave && reqSave && sessSave !== reqSave) {
      throw new CoopError('COOP_SAVE_GEN_MISMATCH', `${label} 请求档代与会话登记档代不一致（同 ID 异代禁止代封/代领）。`, 409);
    }
    if (sessSave && reqSave && sessSave === reqSave && reqGen !== sessGen) {
      throw new CoopError('COOP_SAVE_GEN_MISMATCH', `${label} 请求档代代次与会话登记不一致。`, 409);
    }
    const saveId = sessSave || reqSave;
    if (!saveId) throw new CoopError('COOP_SAVE_IDENTITY_MISSING', `${label} 缺少稳定存档身份。`, 400);
    return { saveId, saveGen: sessSave ? sessGen : reqGen };
  }

  /**
   * 建单前双端唯一预占登记（`POST /api/coop/preauth`）：
   * - 依据 Hub 当前 ACTIVE 租约 + 双方会话登记的稳定档代构建全量不可变信封；
   * - 同 `preauthKey` + 全字段一致幂等返回原 preauthId；任一字段不一致硬拒 `PREAUTH_CONFLICT`；
   * - 向 initiator / target 各自原档代次独立投递 `preauth_spend` 票。
   */
  preparePreauth(session: CoopHubSession, req: CoopPreparePreauthRequest): CoopPreparePreauthResult {
    const nowMs = req.nowMs ?? Date.now();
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

      if (req.reportedStateSeq !== undefined || req.legacyFloorCheck !== undefined) {
        const floorEval = this.evaluateEffectiveFloorInTx(
          initiatorSave.saveId,
          initiatorSave.saveGen,
          req.reportedStateSeq ?? Number.MAX_SAFE_INTEGER,
          req.legacyFloorCheck,
          nowMs,
        );
        if (floorEval.reconcileHold) {
          throw new CoopError('COOP_RECONCILE_HOLD', floorEval.reconcileHoldReason || '主档水位待核对，暂禁预占/建单。', 409);
        }
      }

      const lease = this.getActiveSharedLeaseForPair(initiatorDuoId, targetDuoId);
      if (!lease) {
        throw new CoopError('COOP_NO_ACTIVE_LEASE', '当前双方无生效中的合租合约（ACTIVE），无法发起同居协作。', 409);
      }
      this.assertFivePartyCapabilities(session, targetDuoId, initiatorSave.saveId, initiatorSave.saveGen, '', 0);
      const targetSession = this.getLatestSessionForPet(targetDuoId)!;
      const targetSave = this.resolvePartySaveIdentity(targetSession, '', 0, '目标方');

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
              preauthId: slots[role].preauthId,
              createdAtMs: nowMs,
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
            nowMs,
            nowMs,
          );
        tickets.push(this.ensurePreauthSpendTicketInTx({
          role,
          preauthKey: slots[role].preauthKey,
          envelope: env,
          createdAtMs: nowMs,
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

      // 4) 若携带水位核对，先验动态高水位（缺证或回退拦截建单）
      if (req.reportedStateSeq !== undefined || req.legacyFloorCheck !== undefined) {
        const floorEval = this.evaluateEffectiveFloorInTx(
          initiatorSave.saveId,
          initiatorSave.saveGen,
          req.reportedStateSeq ?? Number.MAX_SAFE_INTEGER,
          req.legacyFloorCheck,
          nowMs,
        );
        if (floorEval.reconcileHold) {
          throw new CoopError('COOP_RECONCILE_HOLD', floorEval.reconcileHoldReason || '主档水位待核对，暂禁新建协作单。', 409);
        }
      }

      const lease = this.getActiveSharedLeaseForPair(initiatorDuoId, targetDuoId);
      if (!lease) {
        throw new CoopError('COOP_NO_ACTIVE_LEASE', '当前双方无生效中的合租合约（ACTIVE），无法发起同居协作。', 409);
      }

      // 5) 五方能力硬闸
      this.assertFivePartyCapabilities(
        session,
        targetDuoId,
        initiatorSave.saveId,
        initiatorSave.saveGen,
        '',
        0,
      );
      const targetSession = this.getLatestSessionForPet(targetDuoId)!;
      const targetSave = this.resolvePartySaveIdentity(targetSession, req.targetSaveId, req.targetSaveGen, '目标方');
      if (initiatorSave.saveId === targetSave.saveId && initiatorSave.saveGen === targetSave.saveGen) {
        throw new CoopError('COOP_SAME_SAVE_FORBIDDEN', '发起方与目标方为同一存档代次，禁止自协作。', 409);
      }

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
      for (const role of ['initiator', 'target'] as const) {
        const supplied = suppliedPreauths[role];
        if (supplied) this.validatePreauthEnvelopeMatches(supplied, role, envExpected);
      }

      const opId = `coop_${randomUUID().slice(0, 12)}`;

      // 7) 双方日额权威核验（按稳定档代 + Life serviceDate，排除本单防自阻；帮手 3 奖满绝不拦截合法实工！）
      const quotasToReserve: Array<{ saveId: string; saveGen: number; bucket: string }> = [];
      if (req.actionType === 'share_meal') {
        if (this.getDailyUsageExcludingOp(targetSave.saveId, targetSave.saveGen, serviceDate, 'share_meal_in', opId) >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '目标方今日拼桌社交已达上限（2 次/日）。', 429);
        }
        quotasToReserve.push({ saveId: targetSave.saveId, saveGen: targetSave.saveGen, bucket: 'share_meal_in' });
      } else if (req.actionType === 'care_sick') {
        if (this.getDailyUsageExcludingOp(initiatorSave.saveId, initiatorSave.saveGen, serviceDate, 'care_sick_out', opId) >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '发起方今日生病照料已达上限（2 次/日）。', 429);
        }
        if (this.getDailyUsageExcludingOp(targetSave.saveId, targetSave.saveGen, serviceDate, 'care_sick_in', opId) >= 1) {
          throw new CoopError('COOP_DAILY_LIMIT', '目标方今日已接受过生病照料（1 次/日）。', 429);
        }
        quotasToReserve.push(
          { saveId: initiatorSave.saveId, saveGen: initiatorSave.saveGen, bucket: 'care_sick_out' },
          { saveId: targetSave.saveId, saveGen: targetSave.saveGen, bucket: 'care_sick_in' },
        );
      } else if (req.actionType === 'gift_roommate') {
        if (this.getDailyUsageExcludingOp(targetSave.saveId, targetSave.saveGen, serviceDate, 'gift_roommate_in', opId) >= 1) {
          throw new CoopError('COOP_DAILY_LIMIT', '目标方今日已收过同居赠礼（1 次/日）。', 429);
        }
        quotasToReserve.push({ saveId: targetSave.saveId, saveGen: targetSave.saveGen, bucket: 'gift_roommate_in' });
      } else if (req.actionType === 'help_farm') {
        if (this.getDailyUsageExcludingOp(initiatorSave.saveId, initiatorSave.saveGen, serviceDate, 'help_farm_out', opId) >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '发起方今日帮浇水已达上限（2 次/日）。', 429);
        }
        if (this.getDailyUsageExcludingOp(targetSave.saveId, targetSave.saveGen, serviceDate, 'help_farm_in', opId) >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '目标方今日接受帮浇水已达上限（2 次/日）。', 429);
        }
        quotasToReserve.push(
          { saveId: initiatorSave.saveId, saveGen: initiatorSave.saveGen, bucket: 'help_farm_out' },
          { saveId: targetSave.saveId, saveGen: targetSave.saveGen, bucket: 'help_farm_in' },
        );
      } else if (req.actionType === 'help_pet') {
        if (this.getDailyUsageExcludingOp(initiatorSave.saveId, initiatorSave.saveGen, serviceDate, 'help_pet_out', opId) >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '发起方今日代照宠已达上限（2 次/日）。', 429);
        }
        if (this.getDailyUsageExcludingOp(targetSave.saveId, targetSave.saveGen, serviceDate, 'help_pet_in', opId) >= 2) {
          throw new CoopError('COOP_DAILY_LIMIT', '目标方今日接受代照宠已达上限（2 次/日）。', 429);
        }
        quotasToReserve.push(
          { saveId: initiatorSave.saveId, saveGen: initiatorSave.saveGen, bucket: 'help_pet_out' },
          { saveId: targetSave.saveId, saveGen: targetSave.saveGen, bucket: 'help_pet_in' },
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
            service_date, helper_reward_date, trusted_amount_cents,
            state, version, in_published_at_ms, in_never_published,
            out_deadline_ms, in_deadline_ms, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, ?, ?, ?, ?)`,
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
          serviceDate,
          trustedAmountCents,
          initialState,
          inPublishedAtMs,
          outDeadlineMs,
          inDeadlineMs,
          nowMs,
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
        const preauthId = supplied?.preauthId || priorPreauthId;
        const execDuo = role === 'initiator' ? initiatorDuoId : targetDuoId;
        const execSave = role === 'initiator' ? initiatorSave.saveId : targetSave.saveId;
        const execGen = role === 'initiator' ? initiatorSave.saveGen : targetSave.saveGen;
        const nextStatus = existingLink && String(existingLink.status) === 'PREAUTHED' ? 'PREAUTHED' : 'PREAUTH_PENDING';
        this.db
          .prepare(
            `INSERT INTO duo_coop_preauth_links (
              preauth_key, op_id, role, preauth_id, origin_hub_uuid, room_uuid, room_generation, lease_id,
              source_save_instance_id, source_save_generation, client_request_id,
              executor_duo_id, executor_save_id, executor_save_gen, envelope_json, status, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(preauth_key) DO UPDATE SET
              op_id = excluded.op_id,
              preauth_id = CASE WHEN excluded.preauth_id != '' THEN excluded.preauth_id ELSE duo_coop_preauth_links.preauth_id END,
              status = CASE WHEN duo_coop_preauth_links.status = 'PREAUTHED' THEN 'PREAUTHED' ELSE 'PREAUTH_PENDING' END,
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
            nowMs,
            nowMs,
          );
        if (nextStatus !== 'PREAUTHED') {
          // 预占票 createdAtMs 早于 out/in 票，保证文件桥投递顺序为先预占后执行
          this.ensurePreauthSpendTicketInTx({
            role,
            preauthKey,
            envelope: env,
            preauthId: preauthId || undefined,
            opId,
            createdAtMs: Math.max(0, nowMs - 1),
          });
        }
        boundLinks[role] = { preauthKey, preauthId, envelope: env, status: nextStatus };
      }

      // 9) 写入日额占位
      for (const q of quotasToReserve) {
        this.reserveDailyLimit(q.saveId, q.saveGen, serviceDate, q.bucket, opId, nowMs, 1);
      }

      // 10) 签发首张执行票（携带角色预占键/信封供 Life 校验归属与首次执行）
      const op = this.getOpByIdInTx(opId)!;
      if (isHelp) {
        const tLink = boundLinks.target;
        this.enqueueStageTicketInTx({
          protocolVersion: 2,
          schemaVersion: 1,
          ticketId: `in_${opId}`,
          stage: 'in',
          opId,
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
          preauthKey: tLink.preauthKey,
          ...(tLink.preauthId ? { preauthId: tLink.preauthId } : {}),
          preauthEnvelope: tLink.envelope,
          deadlineMs: op.inDeadlineMs,
          createdAtMs: nowMs,
        });
      } else {
        const iLink = boundLinks.initiator;
        this.enqueueStageTicketInTx({
          protocolVersion: 2,
          schemaVersion: 1,
          ticketId: `out_${opId}`,
          stage: 'out',
          opId,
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
          preauthKey: iLink.preauthKey,
          ...(iLink.preauthId ? { preauthId: iLink.preauthId } : {}),
          preauthEnvelope: iLink.envelope,
          deadlineMs: op.outDeadlineMs,
          createdAtMs: nowMs,
        });
      }

      return {
        op,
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

      if (session.petId !== req.initiatorDuoId && session.petId !== req.targetDuoId) {
        throw new CoopError('COOP_FORBIDDEN', '仅协作双方当事人可封键未建单请求。', 403);
      }
      if (session.petId === req.initiatorDuoId) {
        const sessSave = String(session.saveInstanceId || '').trim();
        if (sessSave && sessSave !== req.sourceSaveInstanceId) {
          throw new CoopError('COOP_SAVE_GEN_MISMATCH', '封键请求的发起档代与会话不一致。', 409);
        }
      }
      // 缺证/水位回退时严禁封票（但已封键的幂等回放已在上面放行）
      if (req.reportedStateSeq !== undefined || req.legacyFloorCheck !== undefined) {
        const floorEval = this.evaluateEffectiveFloorInTx(
          req.sourceSaveInstanceId,
          req.sourceSaveGeneration,
          req.reportedStateSeq ?? Number.MAX_SAFE_INTEGER,
          req.legacyFloorCheck,
          nowMs,
        );
        if (floorEval.reconcileHold) {
          throw new CoopError('COOP_RECONCILE_HOLD', floorEval.reconcileHoldReason || '主档水位待核对，暂禁封票。', 409);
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
          nowMs,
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

  private transitionToOutCancelPendingInTx(op: CoopOpRecord, nowMs: number): void {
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

  private transitionToInCancelPendingInTx(op: CoopOpRecord, nowMs: number): void {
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

  private transitionToRefundPendingInTx(
    op: CoopOpRecord,
    escrowPayload: Record<string, unknown> | null,
    escrowDigest: string | null,
    targetProof: Record<string, unknown> | null,
    setInNeverPublished: boolean,
    nowMs: number,
  ): void {
    const nextEscrow = escrowPayload ?? op.escrowPayload;
    const nextDigest = escrowDigest ?? op.escrowDigest;
    const nextProof = targetProof ?? op.targetProof;
    this.db
      .prepare(
        `UPDATE duo_coop_ops
         SET state = 'REFUND_PENDING',
             in_never_published = CASE WHEN ? = 1 THEN 1 ELSE in_never_published END,
             escrow_payload_json = ?,
             escrow_digest = ?,
             target_proof_json = ?,
             version = version + 1,
             updated_at_ms = ?
         WHERE op_id = ?`,
      )
      .run(
        setInNeverPublished ? 1 : 0,
        nextEscrow ? JSON.stringify(nextEscrow) : null,
        nextDigest,
        nextProof ? JSON.stringify(nextProof) : null,
        nowMs,
        op.opId,
      );
    this.withdrawPendingTicketsInTx(op.opId, ['out', 'cancel_out', 'in', 'cancel_in'], nowMs);
    this.enqueueStageTicketInTx({
      protocolVersion: 2,
      schemaVersion: 1,
      ticketId: `ref_${op.opId}`,
      stage: 'refund',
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
        // 转移类必须归属与摘要一致（有源托管）；若双方均给出摘要必须严格一致
        const rcDigest = receipt.escrowDigest ?? null;
        if (op.escrowDigest && rcDigest && rcDigest !== op.escrowDigest) {
          return { acked: false, code: 'COOP_ESCROW_DIGEST_MISMATCH', reason: '目标入账摘要与源托管摘要不一致，拒绝 APPLIED。' };
        }
        const nextEscrow = receipt.escrowPayload ?? op.escrowPayload;
        const nextDigest = rcDigest ?? op.escrowDigest;
        // 转移类 `APPLIED`：撤 `in`/`cancel_in`，仅转移类下发可重投 `escrow_release`！
        this.db
          .prepare(
            `UPDATE duo_coop_ops
             SET state = 'APPLIED', target_proof_json = ?,
                 escrow_payload_json = ?, escrow_digest = ?,
                 terminal_reason = 'applied', version = version + 1, updated_at_ms = ?
             WHERE op_id = ?`,
          )
          .run(
            receipt.targetProof ? JSON.stringify(receipt.targetProof) : null,
            nextEscrow ? JSON.stringify(nextEscrow) : null,
            nextDigest,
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
          escrowDigest: nextDigest,
          createdAtMs: nowMs,
        });
        return { acked: true };
      }
      // 转移类目标拒收 / 封票：凭源扣+目标拒收证明进 `REFUND_PENDING`
      this.transitionToRefundPendingInTx(
        op,
        receipt.escrowPayload ?? null,
        receipt.escrowDigest ?? null,
        receipt.targetProof ?? { status: receipt.status, reason: receipt.reason || 'target_rejected' },
        false,
        nowMs,
      );
      return { acked: true };
    }

    // 互助类（help_farm / help_pet）：严禁发 `escrow_release`，严禁发 `refund`！
    const workDoneCount = Math.max(0, Math.floor(Number(receipt.workDoneCount) || 0));
    if (isAppliedStatus && workDoneCount > 0) {
      this.withdrawPendingTicketsInTx(op.opId, ['in', 'cancel_in'], nowMs);
      // 按原 `helperRewardDate` 核 3 奖（排除本单防自阻；奖满 3 不拦合法实工！）
      const rewardUsed = this.getDailyUsageExcludingOp(
        op.initiatorSaveId,
        op.initiatorSaveGen,
        op.helperRewardDate,
        'helper_reward',
        op.opId,
      );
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
        // 第 4 次合法实工：标 `rewardCapped` 直入 `APPLIED`，免发奖、不发 `escrow_release`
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

    // 互助拒收 / 封票 / 零实工（workDoneCount === 0）：进 `VOIDED`，释放双方原日互助额并向双端补投 `preauth_release`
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
  syncReceipts(session: CoopHubSession, req: CoopSyncRequest): CoopSyncResult {
    const nowMs = req.nowMs ?? Date.now();
    const callerPetId = session.petId;
    const saveId = String(req.saveInstanceId || session.saveInstanceId || '').trim();
    const saveGen = Number.isInteger(Number(req.saveGeneration)) ? Number(req.saveGeneration) : session.saveGeneration;
    const reportedSeq = Math.max(0, Math.floor(Number(req.reportedStateSeq) || 0));

    return this.withTx(() => {
      const meta = this.getHubMeta();
      // 刷新会话里的档代记录
      if (saveId) {
        this.db
          .prepare('UPDATE duo_hub_sessions SET save_instance_id = ?, save_generation = ?, updated_at_ms = ? WHERE session_token = ?')
          .run(saveId, saveGen, nowMs, session.sessionToken);
      }

      // 1) 每次同步实时评估动态合并高水位
      const floorEval = this.evaluateEffectiveFloorInTx(saveId, saveGen, reportedSeq, req.legacyFloorCheck, nowMs);
      if (floorEval.reconcileHold) {
        // 铁律：reconcile_hold 严禁执行、封票、退款和推进 ACK！
        // 将本档相关进行中的非终态单标记为 FROZEN_RECONCILE（保留原状态供恢复），但不退不封不推 ACK
        if (saveId) {
          const activeOps = this.db
            .prepare(
              `SELECT * FROM duo_coop_ops
               WHERE state IN ('OUT_PENDING','OUT_CANCEL_PENDING','IN_PENDING','IN_CANCEL_PENDING','REFUND_PENDING','REWARD_PENDING')
                 AND ((initiator_save_id = ? AND initiator_save_gen = ?) OR (target_save_id = ? AND target_save_gen = ?))`,
            )
            .all(saveId, saveGen, saveId, saveGen) as Array<Record<string, unknown>>;
          for (const r of activeOps) {
            this.transitionToFrozenInTx(rowToOp(r)!, floorEval.reconcileHoldReason || 'reconcile_hold', {
              kind: 'floor_hold',
              reportedSeq,
              effectiveFloor: floorEval.effectiveFloor,
              missingLegacyHubUuids: floorEval.missingLegacyHubUuids,
            }, nowMs);
          }
        }
        return {
          ok: true,
          reconcileHold: true,
          reconcileHoldReason: floorEval.reconcileHoldReason,
          effectiveFloor: floorEval.effectiveFloor,
          missingLegacyHubUuids: floorEval.missingLegacyHubUuids,
          ackedTicketIds: [],
          ackedSeqs: [],
          rejectedReceipts: [],
          tickets: [], // hold 期间不下发任何可执行/封票/退款票！
          opsSummary: this.listOpsSummaryInTx(),
          hubMeta: meta,
        };
      }

      // 2) 若此前因 reconcile_hold 冻结的协作单如今水位已恢复，自动从 frozenFromState 恢复原分支继续收敛
      if (saveId) {
        this.recoverFrozenOpsForSaveInTx(saveId, saveGen, nowMs);
      }

      // 3) 推进超时扫描
      this.tickTimeoutsInTx(nowMs);

      const ackedTicketIds: string[] = [];
      const ackedSeqs: number[] = [];
      const rejectedReceipts: Array<{ ticketId: string; receiptSeq: number; code: string; reason: string }> = [];
      const receipts = Array.isArray(req.receipts) ? req.receipts : [];

      let maxAckedSeq = floorEval.effectiveFloor;

      for (const rc of receipts) {
        const res = this.processSingleReceiptInTx(callerPetId, saveId, saveGen, rc, nowMs);
        if (res.acked) {
          ackedTicketIds.push(rc.ticketId);
          if (Number.isInteger(rc.receiptSeq) && rc.receiptSeq > 0) {
            ackedSeqs.push(rc.receiptSeq);
            this.db
              .prepare(
                'INSERT OR IGNORE INTO duo_coop_receipt_acks (save_instance_id, save_generation, receipt_seq, ticket_id, acked_at_ms) VALUES (?, ?, ?, ?, ?)',
              )
              .run(saveId, saveGen, rc.receiptSeq, rc.ticketId, nowMs);
            if (rc.receiptSeq > maxAckedSeq) maxAckedSeq = rc.receiptSeq;
          }
        } else {
          rejectedReceipts.push({
            ticketId: rc.ticketId,
            receiptSeq: rc.receiptSeq,
            code: res.code || 'COOP_RECEIPT_REJECTED',
            reason: res.reason || '回执未通过校验',
          });
        }
      }

      // 更新本库可见最高已确认序号（注意：迟结场景由外层按严格写序先落文件+库再回传 ACK）
      const nextFloor = Math.max(floorEval.effectiveFloor, maxAckedSeq);
      if (saveId && nextFloor > 0) {
        this.upsertHubSaveFloorInTx(saveId, saveGen, nextFloor, meta.hubUuid, nowMs);
      }

      // 4) 查询该执行者所有待投递票据（含双轨授权的历史补偿/释放/销托管票）
      const tickets = this.listPendingTicketsForExecutorInTx(callerPetId, saveId, saveGen);

      return {
        ok: true,
        reconcileHold: false,
        effectiveFloor: nextFloor,
        missingLegacyHubUuids: [],
        ackedTicketIds,
        ackedSeqs,
        rejectedReceipts,
        tickets,
        opsSummary: this.listOpsSummaryInTx(),
        hubMeta: meta,
      };
    });
  }

  private recoverFrozenOpsForSaveInTx(saveId: string, saveGen: number, nowMs: number): void {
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
      // 仅水位核对类冻结在水位恢复后自动回原分支；7 天无终局/对端 hold 类须等有效收敛回执/证据才恢复。
      const evidence = op.frozenEvidence && typeof op.frozenEvidence === 'object' ? op.frozenEvidence as Record<string, unknown> : null;
      if (evidence?.kind !== 'floor_hold') continue;
      this.db
        .prepare(
          `UPDATE duo_coop_ops
           SET state = ?, frozen_from_state = NULL, frozen_reason = NULL, frozen_evidence_json = NULL, version = version + 1, updated_at_ms = ?
           WHERE op_id = ?`,
        )
        .run(op.frozenFromState, nowMs, op.opId);
    }
  }

  /**
   * 单条回执处理与双轨授权核验：
   * - `preauth_release`：未建单核原请求信封 + 封键证明 + 角色 `preauthKey` + 原档代次；已建单追加核 `(opId, role)`；
   * - `escrow_release`：仅核发起原档代次与 `opId`；
   * - 所有执行/核对/退款/奖励票严格核原单归属 `(executorRole, executorDuoId, executorSaveId, executorSaveGen)`，
   *   同 ID 异代硬拒！
   */
  private processSingleReceiptInTx(
    callerPetId: string,
    callerSaveId: string,
    callerSaveGen: number,
    rc: CoopReceiptInput,
    nowMs: number,
  ): { acked: boolean; code?: string; reason?: string } {
    if (rc.executorDuoId !== callerPetId) {
      return { acked: false, code: 'COOP_ACTOR_MISMATCH', reason: '回执执行者与会话身份不符。' };
    }
    if (callerSaveId && (rc.executorSaveId !== callerSaveId || rc.executorSaveGen !== callerSaveGen)) {
      return { acked: false, code: 'COOP_SAVE_GEN_MISMATCH', reason: '同 ID 异代禁止代封/代领/代回执。' };
    }

    // 1) `preauth_spend` 回执（建单前预占确认；可按 preauthKey 归属，无 opId）
    if (rc.stage === 'preauth_spend') {
      const preauthKey = String(rc.preauthKey || '').trim();
      if (!preauthKey) {
        return { acked: false, code: 'COOP_MISSING_PREAUTH_KEY', reason: 'preauth_spend 回执缺少 preauthKey。' };
      }
      const link = this.getPreauthLinkRow(preauthKey);
      if (!link) {
        return { acked: false, code: 'COOP_PREAUTH_NOT_FOUND', reason: '未找到对应 preauthKey 预占映射。' };
      }
      if (
        String(link.role) !== rc.executorRole ||
        String(link.executor_duo_id) !== callerPetId ||
        String(link.executor_save_id) !== rc.executorSaveId ||
        Number(link.executor_save_gen) !== rc.executorSaveGen
      ) {
        return { acked: false, code: 'COOP_PREAUTH_OWNER_MISMATCH', reason: '预占回执与原角色或档代不匹配（同 ID 异代硬拒）。' };
      }
      if (link.op_id && rc.opId && String(link.op_id) !== rc.opId) {
        return { acked: false, code: 'COOP_PREAUTH_OP_MISMATCH', reason: '预占回执 opId 与原单映射不符。' };
      }
      if (rc.status === 'reconcile_hold') {
        if (link.op_id) {
          const op = this.getOpByIdInTx(String(link.op_id));
          if (op) this.transitionToFrozenInTx(op, rc.reason || '对端报 reconcile_hold', { kind: 'peer_hold', ticketId: rc.ticketId, stage: rc.stage }, nowMs);
        }
        return { acked: false, code: 'COOP_FROZEN_RECONCILE', reason: '对端报 reconcile_hold，保留预占票待重投。' };
      }
      if (rc.status === 'committed' || rc.status === 'already_committed' || rc.status === 'acked') {
        const preauthId = String(rc.preauthId || link.preauth_id || '').trim();
        const curStatus = String(link.status || '');
        if (curStatus === 'RELEASED' || curStatus === 'RELEASE_PENDING') {
          // 释放优先：即使迟到预占确认也保持释放态，等待释放票 ACK 收敛
          this.db
            .prepare('UPDATE duo_coop_preauth_links SET preauth_id = CASE WHEN ? != \'\' THEN ? ELSE preauth_id END, updated_at_ms = ? WHERE preauth_key = ?')
            .run(preauthId, preauthId, nowMs, preauthKey);
        } else {
          this.db
            .prepare("UPDATE duo_coop_preauth_links SET preauth_id = CASE WHEN ? != '' THEN ? ELSE preauth_id END, status = 'PREAUTHED', updated_at_ms = ? WHERE preauth_key = ?")
            .run(preauthId, preauthId, nowMs, preauthKey);
        }
        this.db
          .prepare("UPDATE duo_coop_stage_outbox SET status = 'ACKED', updated_at_ms = ? WHERE (ticket_id = ? OR (stage = 'preauth_spend' AND preauth_key = ?)) AND status = 'PENDING'")
          .run(nowMs, rc.ticketId, preauthKey);
        return { acked: true };
      }
      if (rc.status === 'rejected' || rc.status === 'cancelled_sealed') {
        if (String(link.status) === 'RELEASED' || String(link.status) === 'RELEASE_PENDING') {
          this.db
            .prepare("UPDATE duo_coop_stage_outbox SET status = 'ACKED', updated_at_ms = ? WHERE (ticket_id = ? OR (stage = 'preauth_spend' AND preauth_key = ?)) AND status = 'PENDING'")
            .run(nowMs, rc.ticketId, preauthKey);
          return { acked: true };
        }
        this.db
          .prepare("UPDATE duo_coop_preauth_links SET status = 'PREAUTH_REJECTED', updated_at_ms = ? WHERE preauth_key = ?")
          .run(nowMs, preauthKey);
        this.db
          .prepare("UPDATE duo_coop_stage_outbox SET status = 'ACKED', updated_at_ms = ? WHERE (ticket_id = ? OR (stage = 'preauth_spend' AND preauth_key = ?)) AND status = 'PENDING'")
          .run(nowMs, rc.ticketId, preauthKey);
        if (link.op_id) {
          const op = this.getOpByIdInTx(String(link.op_id));
          if (op && !COOP_TERMINAL_STATES.has(op.state)) {
            this.transitionToVoidedInTx(op, rc.reason || 'preauth_rejected', nowMs);
          }
        }
        return { acked: true };
      }
      return { acked: false, code: 'COOP_RECEIPT_STATUS_INVALID', reason: `preauth_spend 不接受状态 ${rc.status}。` };
    }

    // 2) `preauth_release` 回执（覆盖建单前封键无 opId 与建单后有 opId 两种情况）
    if (rc.stage === 'preauth_release') {
      const preauthKey = String(rc.preauthKey || '').trim();
      if (!preauthKey) {
        return { acked: false, code: 'COOP_MISSING_PREAUTH_KEY', reason: 'preauth_release 回执缺少 preauthKey。' };
      }
      const link = this.getPreauthLinkRow(preauthKey);
      if (!link) {
        return { acked: false, code: 'COOP_PREAUTH_NOT_FOUND', reason: '未找到对应 preauthKey 映射。' };
      }
      if (rc.status === 'reconcile_hold') {
        return { acked: false, code: 'COOP_FROZEN_RECONCILE', reason: '对端报 reconcile_hold，保留 preauth_release 待重投。' };
      }
      // 严核归属与原档代次
      if (
        String(link.role) !== rc.executorRole ||
        String(link.executor_duo_id) !== callerPetId ||
        String(link.executor_save_id) !== rc.executorSaveId ||
        Number(link.executor_save_gen) !== rc.executorSaveGen
      ) {
        return { acked: false, code: 'COOP_PREAUTH_OWNER_MISMATCH', reason: '预占释放回执与原角色或档代不匹配。' };
      }
      // 若已建单，追加核 (opId, role)；未建单封键证明票据不得冒充已建单
      if (link.op_id) {
        if (!rc.opId || String(link.op_id) !== rc.opId) {
          return { acked: false, code: 'COOP_PREAUTH_OP_MISMATCH', reason: '预占释放 opId 与原单映射不符。' };
        }
      } else if (rc.opId) {
        return { acked: false, code: 'COOP_PREAUTH_OP_MISMATCH', reason: '未建单封键释放票不应携带 opId。' };
      }
      this.db
        .prepare("UPDATE duo_coop_preauth_links SET status = 'RELEASED', released_at_ms = COALESCE(released_at_ms, ?), updated_at_ms = ? WHERE preauth_key = ?")
        .run(nowMs, nowMs, preauthKey);
      this.db
        .prepare("UPDATE duo_coop_stage_outbox SET status = 'ACKED', updated_at_ms = ? WHERE (ticket_id = ? OR (stage = 'preauth_release' AND preauth_key = ?)) AND status = 'PENDING'")
        .run(nowMs, rc.ticketId, preauthKey);
      return { acked: true };
    }

    // 3) 其余阶段均关联 `opId`
    const opId = String(rc.opId || '').trim();
    if (!opId) {
      return { acked: false, code: 'COOP_MISSING_OP_ID', reason: '缺少 opId。' };
    }
    const op = this.getOpByIdInTx(opId);
    if (!op) {
      return { acked: false, code: 'COOP_OP_NOT_FOUND', reason: '协作单不存在。' };
    }

    // 核原单 13 元组核心归属（允许退租后换新会话收敛，严禁同 ID 异代冒领/代封！）
    const isInitiatorStage =
      rc.stage === 'out' ||
      rc.stage === 'cancel_out' ||
      rc.stage === 'refund' ||
      rc.stage === 'reward' ||
      rc.stage === 'escrow_release';
    const expectedRole: CoopExecutorRole = isInitiatorStage ? 'initiator' : 'target';
    const expectedDuo = expectedRole === 'initiator' ? op.initiatorDuoId : op.targetDuoId;
    const expectedSave = expectedRole === 'initiator' ? op.initiatorSaveId : op.targetSaveId;
    const expectedGen = expectedRole === 'initiator' ? op.initiatorSaveGen : op.targetSaveGen;

    if (
      rc.executorRole !== expectedRole ||
      rc.executorDuoId !== expectedDuo ||
      rc.executorSaveId !== expectedSave ||
      rc.executorSaveGen !== expectedGen
    ) {
      return { acked: false, code: 'COOP_EXECUTOR_MISMATCH', reason: '回执角色或档代与原单不匹配（同 ID 异代硬拒）。' };
    }

    // 3) 对端主动上报 `reconcile_hold`：直接冻结原单，保存 `frozenFromState`，绝不盲退款！
    if (rc.status === 'reconcile_hold') {
      this.transitionToFrozenInTx(op, rc.reason || '对端上报 reconcile_hold', { kind: 'peer_hold', ticketId: rc.ticketId, stage: rc.stage }, nowMs);
      return { acked: false, code: 'COOP_FROZEN_RECONCILE', reason: '对端报 reconcile_hold，已冻结待核。' };
    }

    // 4) `escrow_release` ACK（仅转移类 APPLIED）
    if (rc.stage === 'escrow_release') {
      if (!isTransferCoopAction(op.actionType) || op.state !== 'APPLIED') {
        return { acked: false, code: 'COOP_ESCROW_RELEASE_INVALID', reason: '非转移类已生效单不接受 escrow_release。' };
      }
      this.db
        .prepare("UPDATE duo_coop_stage_outbox SET status = 'ACKED', updated_at_ms = ? WHERE op_id = ? AND stage = 'escrow_release' AND status = 'PENDING'")
        .run(nowMs, op.opId);
      return { acked: true };
    }

    // 5) 终态重放/迟到票：终态永不翻转，撤残余执行/核对票并返原结果 ACK；冲突告警不翻转
    if (COOP_TERMINAL_STATES.has(op.state)) {
      this.withdrawPendingTicketsInTx(op.opId, ['out', 'cancel_out', 'in', 'cancel_in', 'refund', 'reward'], nowMs);
      // 冲突检测：例如已 REFUNDED 却收到迟到 in committed，记录告警证据但不翻转终态
      if (op.state === 'REFUNDED' && rc.stage === 'in' && (rc.status === 'committed' || rc.status === 'already_applied')) {
        this.db
          .prepare('UPDATE duo_coop_ops SET frozen_evidence_json = ?, updated_at_ms = ? WHERE op_id = ?')
          .run(JSON.stringify({ conflict: 'late_in_committed_after_refunded', receipt: rc }), nowMs, op.opId);
        return { acked: false, code: 'COOP_TERMINAL_CONFLICT', reason: '终态冲突告警：已退款单收到迟到入账，已隔离。' };
      }
      return { acked: true };
    }

    // 6) 若当前处于 `FROZEN_RECONCILE`，且此次收到有效收敛回执，先恢复原状态 `frozenFromState` 再走原分支
    let curOp = op;
    if (op.state === 'FROZEN_RECONCILE') {
      if (!op.frozenFromState) {
        return { acked: false, code: 'COOP_FROZEN_NO_ORIGIN', reason: '冻结单缺少原状态，需人工核对。' };
      }
      const stageMatchesFrozen: Record<string, CoopTicketStage[]> = {
        OUT_PENDING: ['out'],
        OUT_CANCEL_PENDING: ['cancel_out', 'out'],
        IN_PENDING: ['in'],
        IN_CANCEL_PENDING: ['cancel_in', 'in'],
        REFUND_PENDING: ['refund'],
        REWARD_PENDING: ['reward'],
      };
      const allowedStages = stageMatchesFrozen[op.frozenFromState] || [];
      if (!allowedStages.includes(rc.stage)) {
        return { acked: false, code: 'COOP_STAGE_MISMATCH', reason: `冻结单原状态 ${op.frozenFromState} 不接受 ${rc.stage}/${rc.status}。` };
      }
      this.db
        .prepare('UPDATE duo_coop_ops SET state = ?, frozen_from_state = NULL, frozen_reason = NULL, version = version + 1, updated_at_ms = ? WHERE op_id = ?')
        .run(op.frozenFromState, nowMs, op.opId);
      curOp = this.getOpByIdInTx(op.opId)!;
    }

    // 7) 按状态转移表精确分派
    if (curOp.state === 'OUT_PENDING') {
      if (rc.stage === 'out' && (rc.status === 'committed' || rc.status === 'already_committed')) {
        const outExpired = curOp.outDeadlineMs !== null && nowMs > curOp.outDeadlineMs;
        const leaseActive = this.isLeaseStillActive(curOp.leaseId, curOp.initiatorDuoId, curOp.targetDuoId);
        if (!outExpired && leaseActive && !curOp.inNeverPublished && curOp.inPublishedAtMs === null) {
          // 正常进入 IN_PENDING，原子置 in_published_at_ms = nowMs
          const inDeadline = nowMs + COOP_IN_TTL_MS;
          this.db
            .prepare(
              `UPDATE duo_coop_ops
               SET state = 'IN_PENDING',
                   escrow_payload_json = ?,
                   escrow_digest = ?,
                   in_published_at_ms = ?,
                   in_deadline_ms = ?,
                   version = version + 1,
                   updated_at_ms = ?
               WHERE op_id = ? AND in_never_published = 0`,
            )
            .run(
              rc.escrowPayload ? JSON.stringify(rc.escrowPayload) : null,
              rc.escrowDigest ?? null,
              nowMs,
              inDeadline,
              nowMs,
              curOp.opId,
            );
          this.withdrawPendingTicketsInTx(curOp.opId, ['out'], nowMs);
          const targetLinkRow = this.db
            .prepare("SELECT * FROM duo_coop_preauth_links WHERE op_id = ? AND role = 'target'")
            .get(curOp.opId) as Record<string, unknown> | undefined;
          const targetEnv = targetLinkRow
            ? (parseJsonSafe<CoopPreauthEnvelope | undefined>(targetLinkRow.envelope_json, undefined) ?? this.buildEnvelopeFromRow(targetLinkRow))
            : undefined;
          this.enqueueStageTicketInTx({
            protocolVersion: 2,
            schemaVersion: 1,
            ticketId: `in_${curOp.opId}`,
            stage: 'in',
            opId: curOp.opId,
            originHubUuid: curOp.originHubUuid,
            roomUuid: curOp.roomUuid,
            roomGeneration: curOp.roomGeneration,
            leaseId: curOp.leaseId,
            actionType: curOp.actionType,
            params: curOp.params,
            paramsHash: curOp.paramsHash,
            serviceDate: curOp.serviceDate,
            trustedAmountCents: curOp.trustedAmountCents,
            executor: {
              executorRole: 'target',
              executorDuoId: curOp.targetDuoId,
              executorSaveId: curOp.targetSaveId,
              executorSaveGen: curOp.targetSaveGen,
            },
            ...(targetLinkRow
              ? {
                  preauthKey: String(targetLinkRow.preauth_key),
                  ...(targetLinkRow.preauth_id ? { preauthId: String(targetLinkRow.preauth_id) } : {}),
                }
              : {}),
            ...(targetEnv ? { preauthEnvelope: targetEnv } : {}),
            escrowPayload: rc.escrowPayload ?? null,
            escrowDigest: rc.escrowDigest ?? null,
            deadlineMs: inDeadline,
            createdAtMs: nowMs,
          });
          return { acked: true };
        }
        // 已扣款但已超时或租约已失效，且从未发 in：原子置 in_never_published=1，绝不发 in，直进 REFUND_PENDING！
        if (curOp.inPublishedAtMs === null) {
          this.transitionToRefundPendingInTx(
            curOp,
            rc.escrowPayload ?? null,
            rc.escrowDigest ?? null,
            { reason: !leaseActive ? 'lease_inactive_before_in' : 'out_deadline_exceeded_before_in' },
            true,
            nowMs,
          );
          return { acked: true };
        }
        return { acked: false, code: 'COOP_IN_PUBLISHED_GUARD', reason: '已发布 in 票的协作单不得停留在 OUT_PENDING。' };
      }
      if (rc.stage === 'out' && (rc.status === 'rejected' || rc.status === 'cancelled_sealed')) {
        this.transitionToVoidedInTx(curOp, rc.reason || 'out_rejected', nowMs);
        return { acked: true };
      }
      if (rc.stage === 'cancel_out') {
        // 迟到撤销回执：out 未终结前已转入其他状态，按未扣确认/核对处理
        if (rc.status === 'cancelled_sealed' || rc.status === 'rejected') {
          this.transitionToVoidedInTx(curOp, rc.reason || 'out_cancelled_sealed', nowMs);
          return { acked: true };
        }
      }
      return { acked: false, code: 'COOP_STAGE_MISMATCH', reason: `OUT_PENDING 不接受 ${rc.stage}/${rc.status}。` };
    }

    if (curOp.state === 'OUT_CANCEL_PENDING') {
      if (
        (rc.stage === 'cancel_out' && (rc.status === 'cancelled_sealed' || rc.status === 'rejected')) ||
        (rc.stage === 'out' && (rc.status === 'rejected' || rc.status === 'cancelled_sealed'))
      ) {
        this.transitionToVoidedInTx(curOp, rc.reason || 'out_cancelled_sealed', nowMs);
        return { acked: true };
      }
      if (
        (rc.stage === 'cancel_out' && (rc.status === 'already_committed' || rc.status === 'committed')) ||
        (rc.stage === 'out' && (rc.status === 'committed' || rc.status === 'already_committed'))
      ) {
        if (!curOp.inNeverPublished || curOp.inPublishedAtMs !== null) {
          return { acked: false, code: 'COOP_IN_PUBLISHED_GUARD', reason: '违反 in_never_published 守卫，禁止直退。' };
        }
        this.transitionToRefundPendingInTx(
          curOp,
          rc.escrowPayload ?? null,
          rc.escrowDigest ?? null,
          { reason: 'already_committed_on_cancel_out' },
          true,
          nowMs,
        );
        return { acked: true };
      }
      return { acked: false, code: 'COOP_STAGE_MISMATCH', reason: `OUT_CANCEL_PENDING 不接受 ${rc.stage}/${rc.status}。` };
    }

    if (curOp.state === 'IN_PENDING') {
      if (rc.stage === 'in' && (rc.status === 'committed' || rc.status === 'already_applied' || rc.status === 'rejected' || rc.status === 'cancelled_sealed')) {
        return this.settleTargetWorkReceiptInTx(curOp, rc, nowMs);
      }
      if (rc.stage === 'out' && (rc.status === 'committed' || rc.status === 'already_committed')) {
        return { acked: true }; // 上一阶段重复回执幂等确认
      }
      return { acked: false, code: 'COOP_STAGE_MISMATCH', reason: `IN_PENDING 不接受 ${rc.stage}/${rc.status}。` };
    }

    if (curOp.state === 'IN_CANCEL_PENDING') {
      if (
        (rc.stage === 'cancel_in' && (rc.status === 'already_applied' || rc.status === 'committed')) ||
        (rc.stage === 'in' && (rc.status === 'committed' || rc.status === 'already_applied'))
      ) {
        // 绝不退款！复用与 IN_PENDING 完全相同的结算分支
        return this.settleTargetWorkReceiptInTx(curOp, rc, nowMs);
      }
      if (
        (rc.stage === 'cancel_in' && (rc.status === 'cancelled_sealed' || rc.status === 'rejected')) ||
        (rc.stage === 'in' && (rc.status === 'rejected' || rc.status === 'cancelled_sealed'))
      ) {
        return this.settleTargetWorkReceiptInTx(curOp, { ...rc, status: 'rejected' }, nowMs);
      }
      if (rc.stage === 'out' || rc.stage === 'cancel_out' || rc.stage === 'in') {
        return { acked: true }; // 已结算过的旧阶段重复回执幂等确认
      }
      return { acked: false, code: 'COOP_STAGE_MISMATCH', reason: `IN_CANCEL_PENDING 不接受 ${rc.stage}/${rc.status}。` };
    }

    if (curOp.state === 'REFUND_PENDING') {
      if (rc.stage === 'refund' && (rc.status === 'committed' || rc.status === 'already_applied')) {
        this.db
          .prepare(
            `UPDATE duo_coop_ops
             SET state = 'REFUNDED', terminal_reason = 'refunded', version = version + 1, updated_at_ms = ?
             WHERE op_id = ?`,
          )
          .run(nowMs, curOp.opId);
        this.withdrawPendingTicketsInTx(curOp.opId, ['refund'], nowMs);
        this.releaseDailyLimitsForOp(curOp.opId, nowMs);
        // 铁律：REFUNDED 后必须向所有未消费预占角色（尤其目标方受赠/照料名额）补投 preauth_release 至各自 ACK（noRefundAssets=true）
        const fresh = this.getOpByIdInTx(curOp.opId)!;
        this.emitPreauthReleasesForOpInTx(fresh, nowMs);
        return { acked: true };
      }
      if (rc.stage === 'out' || rc.stage === 'cancel_out' || rc.stage === 'in' || rc.stage === 'cancel_in') {
        return { acked: true }; // 旧阶段重复回执幂等确认
      }
      return { acked: false, code: 'COOP_STAGE_MISMATCH', reason: `REFUND_PENDING 不接受 ${rc.stage}/${rc.status}。` };
    }

    if (curOp.state === 'REWARD_PENDING') {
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
          .run(capped, nowMs, curOp.opId);
        this.withdrawPendingTicketsInTx(curOp.opId, ['reward'], nowMs);
        if (capped) {
          this.db
            .prepare("UPDATE duo_coop_daily_limits SET status = 'RELEASED', updated_at_ms = ? WHERE op_id = ? AND bucket = 'helper_reward' AND status = 'ACTIVE'")
            .run(nowMs, curOp.opId);
        }
        // 互助类绝不发 escrow_release！
        return { acked: true };
      }
      if (rc.stage === 'in' || rc.stage === 'cancel_in') {
        return { acked: true }; // 旧阶段重复回执幂等确认
      }
      return { acked: false, code: 'COOP_STAGE_MISMATCH', reason: `REWARD_PENDING 不接受 ${rc.stage}/${rc.status}。` };
    }

    return { acked: false, code: 'COOP_UNHANDLED_STATE', reason: `未处理的状态转移：${curOp.state}` };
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

  private listPendingTicketsForExecutorInTx(petId: string, saveId: string, saveGen: number): CoopStageTicket[] {
    const rows = (saveId
      ? this.db
          .prepare(
            `SELECT payload_json FROM duo_coop_stage_outbox
             WHERE executor_duo_id = ? AND executor_save_id = ? AND executor_save_gen = ? AND status = 'PENDING'
               AND (op_id IS NULL OR NOT EXISTS (SELECT 1 FROM duo_coop_ops p WHERE p.op_id = duo_coop_stage_outbox.op_id AND p.state = 'FROZEN_RECONCILE'))
             ORDER BY created_at_ms ASC, rowid ASC`,
          )
          .all(petId, saveId, saveGen)
      : this.db
          .prepare(
            `SELECT payload_json FROM duo_coop_stage_outbox
             WHERE executor_duo_id = ? AND status = 'PENDING'
               AND (op_id IS NULL OR NOT EXISTS (SELECT 1 FROM duo_coop_ops p WHERE p.op_id = duo_coop_stage_outbox.op_id AND p.state = 'FROZEN_RECONCILE'))
             ORDER BY created_at_ms ASC, rowid ASC`,
          )
          .all(petId)) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as CoopStageTicket);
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
        serviceDate: o.serviceDate,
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
