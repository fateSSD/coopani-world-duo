/**
 * coopani-world-duo 双宠合租与房租平分主控引擎（Phase 2B · 按总规格书 §3.3 / §3.4 契约实现）
 *
 * 核心保证：
 * - duo 本机 Hub SQLite 是合租状态唯一事实源（单写者 + IMMEDIATE 事务）；严禁直接改任何 life-state.json；
 * - 跨实例通过「每实例 dataDir 票据（duo 写/life 读）+ 回执（life 写/duo 读并由本实例 duo 上报 Hub）」闭环；
 * - 十项防作弊硬校验（全部按规格书）：
 *   ① 禁止自审自签（counter / accept 要求 petId !== last_actor_pet_id）；
 *   ② 双方 `lock_commit` 回执全齐才转 ACTIVE；任一方 `lock_failed` 或锁定超 10m 转 FAILED_ROLLBACK 并对实收押金发起退回；
 *   ③ 24h 票据鲜度锁（票据带 updatedAtMs，life 侧超时自动回退全额房租）；
 *   ④ 单边退租 `dissolve` 即时生效（DISSOLVED）并退回实收押金，各自家具不丢失；
 *   ⑤ 7 天失联自动解约（双方宠物投影心跳任一超 7 天未更新即 DISSOLVED）；
 *   ⑥ 押金/垫付/还钱严格只走 ownCash（由 life 本机钱包 debitWallet own_only 权威扣款；duo 绝不信任入参 ownCash/online）；
 *   ⑦ 垫付单笔 ≤ 7 天半额房租、累计未还 ≤ ¥600（60000 分）、垫付方扣后 ownCash ≥ ¥80（life 本机强制校验）；
 *   ⑧ transferId / requestId / opKey 全部落盘幂等去重；
 *   ⑨ 公共四区（living_room/kitchen/bathroom/balcony）家具合并共享、卧室 bedroom 严格隔离（只传物品 id，数值由 life 查目录封顶）；
 *   ⑩ 同城同档合并居住免二次押金（¥0）；异城迁入或同城换档新房按 myDeposit = round(fullMonthly*2*ratio) 收押金。
 * - 资金 1:1 守恒：所有垫付与还钱均走两阶段转账（先扣付款方 ownCash 并收到 ok 回执，才向收款方发放入账指令），
 *   绝不允许一方未扣款、另一方先收到钱。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export const SHARED_LEASE_TICKET_FILE = 'duo-shared-lease.json';
export const SHARED_LEASE_RECEIPTS_FILE = 'duo-shared-lease-receipts.json';

export const SHARED_LEASE_FRESHNESS_MS = 24 * 3_600_000;
export const SHARED_LEASE_DRAFT_TIMEOUT_MS = 48 * 3_600_000; // 协商 48h
export const SHARED_LEASE_LOCK_TIMEOUT_MS = 10 * 60_000; // 锁定 10m
export const SHARED_LEASE_OFFLINE_DISSOLVE_MS = 7 * 86_400_000; // 失联 7d
export const SHARED_LEASE_ONLINE_WINDOW_MS = 5 * 60_000;
export const SHARED_LEASE_RATIO_MIN = 0.3;
export const SHARED_LEASE_RATIO_MAX = 0.7;
export const SHARED_LEASE_MAX_OPEN_DEBT_CENTS = 60_000; // ¥600
export const SHARED_LEASE_MOVING_DEPOSIT_MONTHS = 2;

export const SHARED_PUBLIC_ROOMS = ['living_room', 'kitchen', 'bathroom', 'balcony'] as const;
export type SharedPublicRoom = (typeof SHARED_PUBLIC_ROOMS)[number];
export type SharedHomeTier = 'urban-village' | 'old' | 'new' | 'villa';
export type SharedLeaseStatus =
  | 'NONE' | 'DRAFTING' | 'LOCKING' | 'ACTIVE'
  | 'DISSOLVED' | 'CANCELLED' | 'FAILED_ROLLBACK' | 'SUPERSEDED';

export const HOME_TIER_BASE_MONTHLY: Record<SharedHomeTier, number> = {
  'urban-village': 450,
  old: 1200,
  new: 2200,
  villa: 5400,
};

export function clampRentMultVal(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.max(0.3, Math.min(5, Math.round(n * 1000) / 1000));
}

export function calcFullMonthlyRent(tier: SharedHomeTier, rentMult = 1): number {
  const base = HOME_TIER_BASE_MONTHLY[tier] ?? HOME_TIER_BASE_MONTHLY.old;
  const m = clampRentMultVal(rentMult);
  return m === 1 ? base : Math.max(50, Math.round(base * m));
}

export function clampSplitRatio(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(SHARED_LEASE_RATIO_MIN, Math.min(SHARED_LEASE_RATIO_MAX, Math.round(n * 1000) / 1000));
}

export function calcAdvanceSingleCapCents(dailyRentYuan: number): number {
  return Math.max(100, Math.round(Number(dailyRentYuan || 0) * 7 * 0.5 * 100));
}

export function normalizeHomeTier(raw: unknown): SharedHomeTier {
  const s = String(raw ?? '').trim();
  return (s in HOME_TIER_BASE_MONTHLY ? s : 'old') as SharedHomeTier;
}

export interface SharedDecorItem {
  id: string;
  room: SharedPublicRoom;
  slot?: string;
  name?: string;
  ownerPetId?: string;
}

/** 原子公共装饰快照（契约 v2.4 P1-2：与采样时间、来源档代、租约、共享开关一体传递）。 */
export interface SharedPublicDecorSnapshot {
  items: SharedDecorItem[];
  decorSampledAtMs: number;
  sourceSaveId: string;
  sourceSaveGen: number;
  leaseId: string;
  sharingEnabled: boolean;
}

export interface SharedLeaseRecord {
  leaseId: string;
  status: SharedLeaseStatus;
  townId: string;
  townName: string;
  street: string;
  homeTier: SharedHomeTier;
  rentMult: number;
  fullMonthly: number;
  proposerPetId: string;
  partnerPetId: string;
  proposerRatio: number;
  partnerRatio: number;
  allowRentAdvance: boolean;
  counterRounds: number;
  lastActorPetId: string;
  note: string;
  effectiveAtMs: number | null;
  dissolvedAtMs: number | null;
  dissolveReason: string;
  createdAtMs: number;
  updatedAtMs: number;
  lockDeadlineMs: number | null;
  proposerDepositCents: number;
  partnerDepositCents: number;
  proposerLocked: boolean;
  partnerLocked: boolean;
  proposerPaidCents: number;
  partnerPaidCents: number;
  upgradeFromLeaseId?: string;
}

export interface SharedLeaseDebtRecord {
  debtId: string;
  leaseId: string;
  debtorPetId: string;
  creditorPetId: string;
  amountCents: number;
  remainingCents: number;
  reason: string;
  status: 'OPEN' | 'SETTLED' | 'WAIVED';
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SharedLeaseSnapshot {
  lease: SharedLeaseRecord | null;
  debts: SharedLeaseDebtRecord[];
  /** 正数表示对方（partner）欠提议方（proposer），单位元，展示兼容字段 */
  netDebtBToA: number;
  cooldownUntilMs: number | null;
  counterLimit: number;
}

export interface LeasePendingTransferView {
  transferId: string;
  kind: 'advance_pay' | 'advance_in' | 'repay_out' | 'repay_in' | 'deposit_refund';
  amountCents: number;
  peerPetId: string;
  peerName: string;
  leaseId: string;
  createdAtMs: number;
  purpose?: string;
}

export interface DuoSharedLeaseTicket {
  schemaVersion: 1;
  updatedAtMs: number;
  selfPetId: string;
  partnerPetId: string;
  partnerName: string;
  activeLease: {
    leaseId: string;
    status: 'LOCKING' | 'ACTIVE' | 'DISSOLVED' | 'FAILED_ROLLBACK';
    townId: string;
    townName: string;
    street: string;
    homeTier: SharedHomeTier;
    rentMult: number;
    fullMonthly: number;
    mySplitRatio: number;
    myDailyRent: number;
    myDepositRequired: number;
    allowRentAdvance: boolean;
    effectiveAtMs: number;
    lockDeadlineMs?: number;
    dissolvedAtMs?: number;
    dissolveReason?: string;
  } | null;
  partnerPublicDecor: SharedDecorItem[];
  /** v2.4 原子公共装饰快照（含采样时间、来源档代、租约与共享态，schemaVersion 仍保持 1 向后兼容）。 */
  partnerPublicDecorSnapshot?: SharedPublicDecorSnapshot;
  pendingTransfers: LeasePendingTransferView[];
}

export interface PeerProjectionLike {
  petId: string;
  petName?: string;
  townId?: string;
  lifeCity?: string;
  homeTier?: string;
  ownCash?: number;
  updatedAtMs?: number;
  publicDecor?: unknown;
}

interface TransferRow {
  transfer_id: string;
  lease_id: string;
  stage: string;
  out_transfer_id: string;
  in_transfer_id: string;
  payer_pet_id: string;
  payee_pet_id: string;
  kind: string;
  amount_cents: number;
  purpose: string;
  created_at_ms: number;
  updated_at_ms: number;
}

export function initSharedLeaseTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_leases (
      lease_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      town_name TEXT NOT NULL,
      street TEXT NOT NULL,
      home_tier TEXT NOT NULL,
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
  `);
  // 兼容早期表结构补充扩展列（幂等）
  const addCol = (ddl: string) => { try { db.exec(ddl); } catch { /* exists */ } };
  addCol("ALTER TABLE shared_leases ADD COLUMN town_id TEXT NOT NULL DEFAULT ''");
  addCol("ALTER TABLE shared_leases ADD COLUMN proposer_deposit_cents INTEGER NOT NULL DEFAULT 0");
  addCol("ALTER TABLE shared_leases ADD COLUMN partner_deposit_cents INTEGER NOT NULL DEFAULT 0");
  addCol("ALTER TABLE shared_leases ADD COLUMN lock_deadline_ms INTEGER");
  addCol("ALTER TABLE shared_leases ADD COLUMN proposer_locked INTEGER NOT NULL DEFAULT 0");
  addCol("ALTER TABLE shared_leases ADD COLUMN partner_locked INTEGER NOT NULL DEFAULT 0");
  addCol("ALTER TABLE shared_leases ADD COLUMN proposer_paid_cents INTEGER NOT NULL DEFAULT 0");
  addCol("ALTER TABLE shared_leases ADD COLUMN partner_paid_cents INTEGER NOT NULL DEFAULT 0");
  addCol("ALTER TABLE shared_leases ADD COLUMN upgrade_from_lease_id TEXT NOT NULL DEFAULT ''");

  db.exec(`
    CREATE TABLE IF NOT EXISTS shared_lease_debts (
      debt_id TEXT PRIMARY KEY,
      lease_id TEXT NOT NULL,
      debtor_pet_id TEXT NOT NULL,
      creditor_pet_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      remaining_cents INTEGER NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shared_lease_ops (
      op_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      lease_id TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shared_lease_transfers (
      transfer_id TEXT PRIMARY KEY,
      lease_id TEXT NOT NULL,
      stage TEXT NOT NULL,
      out_transfer_id TEXT NOT NULL,
      in_transfer_id TEXT NOT NULL,
      payer_pet_id TEXT NOT NULL,
      payee_pet_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      purpose TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shared_lease_public_decor (
      pet_id TEXT PRIMARY KEY,
      decor_json TEXT NOT NULL DEFAULT '[]',
      heartbeat_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL
    );
  `);
  addCol("ALTER TABLE shared_lease_public_decor ADD COLUMN decor_sampled_at_ms INTEGER NOT NULL DEFAULT 0");
  addCol("ALTER TABLE shared_lease_public_decor ADD COLUMN source_save_id TEXT NOT NULL DEFAULT ''");
  addCol("ALTER TABLE shared_lease_public_decor ADD COLUMN source_save_gen INTEGER NOT NULL DEFAULT 0");
  addCol("ALTER TABLE shared_lease_public_decor ADD COLUMN lease_id TEXT NOT NULL DEFAULT ''");
  addCol("ALTER TABLE shared_lease_public_decor ADD COLUMN sharing_enabled INTEGER NOT NULL DEFAULT 1");
}

/** 确知当前实例无合租时的清空投影票据（仅清本机展示/共享缓存，不删 Hub 历史单、退款或待核依据）。 */
export function buildClearedDuoSharedLeaseTicket(selfPetId: string, nowMs = Date.now()): DuoSharedLeaseTicket {
  return {
    schemaVersion: 1,
    updatedAtMs: nowMs,
    selfPetId: String(selfPetId || ''),
    partnerPetId: '',
    partnerName: '',
    activeLease: null,
    partnerPublicDecor: [],
    partnerPublicDecorSnapshot: {
      items: [],
      decorSampledAtMs: 0,
      sourceSaveId: '',
      sourceSaveGen: 0,
      leaseId: '',
      sharingEnabled: false,
    },
    pendingTransfers: [],
  };
}

export function writeDuoSharedLeaseTicket(dataDir: string, ticket: DuoSharedLeaseTicket): string {
  const file = join(dataDir, SHARED_LEASE_TICKET_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(tmp, JSON.stringify(ticket, null, 2), 'utf8');
  renameSync(tmp, file);
  return file;
}

export function readLocalLeaseReceiptFile(dataDir: string): Record<string, unknown> | null {
  if (!dataDir) return null;
  try {
    const f = join(dataDir, SHARED_LEASE_RECEIPTS_FILE);
    if (!existsSync(f)) return null;
    const raw = JSON.parse(readFileSync(f, 'utf8'));
    return raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function sanitizeDecorList(raw: unknown): SharedDecorItem[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(SHARED_PUBLIC_ROOMS);
  const out: SharedDecorItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const room = String(o.room ?? '').trim();
    if (!allowed.has(room)) continue;
    const id = String(o.id ?? '').trim();
    if (!id || id.length > 120) continue;
    const slot = typeof o.slot === 'string' && o.slot.trim() ? o.slot.trim().slice(0, 24) : undefined;
    const key = `${room}.${slot || ''}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id,
      room: room as SharedPublicRoom,
      ...(slot ? { slot } : {}),
      ...(typeof o.name === 'string' && o.name ? { name: o.name.slice(0, 60) } : {}),
      ...(typeof o.ownerPetId === 'string' && o.ownerPetId ? { ownerPetId: o.ownerPetId } : {}),
    });
    if (out.length >= 15) break;
  }
  return out;
}

function rowToLease(r: Record<string, unknown> | undefined): SharedLeaseRecord | null {
  if (!r) return null;
  return {
    leaseId: String(r.lease_id),
    status: String(r.status) as SharedLeaseStatus,
    townId: String(r.town_id ?? ''),
    townName: String(r.town_name ?? ''),
    street: String(r.street ?? ''),
    homeTier: normalizeHomeTier(r.home_tier),
    rentMult: Number(r.rent_mult) || 1,
    fullMonthly: Number(r.full_monthly) || 0,
    proposerPetId: String(r.proposer_pet_id),
    partnerPetId: String(r.partner_pet_id),
    proposerRatio: Number(r.proposer_ratio) || 0.5,
    partnerRatio: Number(r.partner_ratio) || 0.5,
    allowRentAdvance: Number(r.allow_rent_advance) !== 0,
    counterRounds: Number(r.counter_rounds) || 0,
    lastActorPetId: String(r.last_actor_pet_id ?? ''),
    note: String(r.note ?? ''),
    effectiveAtMs: r.effective_at_ms !== null && r.effective_at_ms !== undefined ? Number(r.effective_at_ms) : null,
    dissolvedAtMs: r.dissolved_at_ms !== null && r.dissolved_at_ms !== undefined ? Number(r.dissolved_at_ms) : null,
    dissolveReason: String(r.dissolve_reason ?? ''),
    createdAtMs: Number(r.created_at_ms) || 0,
    updatedAtMs: Number(r.updated_at_ms) || 0,
    lockDeadlineMs: r.lock_deadline_ms !== null && r.lock_deadline_ms !== undefined ? Number(r.lock_deadline_ms) : null,
    proposerDepositCents: Number(r.proposer_deposit_cents) || 0,
    partnerDepositCents: Number(r.partner_deposit_cents) || 0,
    proposerLocked: Number(r.proposer_locked) === 1,
    partnerLocked: Number(r.partner_locked) === 1,
    proposerPaidCents: Number(r.proposer_paid_cents) || 0,
    partnerPaidCents: Number(r.partner_paid_cents) || 0,
    ...(r.upgrade_from_lease_id ? { upgradeFromLeaseId: String(r.upgrade_from_lease_id) } : {}),
  };
}

export class SharedLeaseEngine {
  private readonly db: DatabaseSync;
  /** 由宿主 HubStore 注入：按 petId 查询 pets 表真实投影（含 updatedAtMs / townId / lifeCity），不接受工具入参伪造 */
  public peerLookup: ((petId: string) => PeerProjectionLike | null) | null = null;

  constructor(db: DatabaseSync, peerLookup?: (petId: string) => PeerProjectionLike | null) {
    this.db = db;
    this.peerLookup = peerLookup ?? null;
    initSharedLeaseTables(db);
  }

  private getPeer(petId: string): PeerProjectionLike | null {
    return this.peerLookup ? this.peerLookup(petId) : null;
  }

  private isPeerOnline(petId: string, nowMs: number): boolean {
    const p = this.getPeer(petId);
    if (!p || !p.updatedAtMs) return false;
    return nowMs - Number(p.updatedAtMs) <= SHARED_LEASE_ONLINE_WINDOW_MS;
  }

  private getPeerDecorSnapshot(petId: string, activeLeaseId: string): SharedPublicDecorSnapshot {
    const row = this.db
      .prepare(
        'SELECT decor_json, decor_sampled_at_ms, source_save_id, source_save_gen, lease_id, sharing_enabled FROM shared_lease_public_decor WHERE pet_id = ?',
      )
      .get(petId) as
      | {
          decor_json?: string;
          decor_sampled_at_ms?: number;
          source_save_id?: string;
          source_save_gen?: number;
          lease_id?: string;
          sharing_enabled?: number;
        }
      | undefined;
    if (row) {
      const sharingEnabled = Number(row.sharing_enabled ?? 1) !== 0;
      const sampledAtMs = Number(row.decor_sampled_at_ms ?? 0);
      const rowLeaseId = String(row.lease_id || '');
      const leaseMismatch = Boolean(rowLeaseId && activeLeaseId && rowLeaseId !== activeLeaseId);
      // 关共享 / 缺采样 / 旧租约快照一律清空，原子快照才可被采信
      if (!sharingEnabled || !Number.isFinite(sampledAtMs) || sampledAtMs <= 0 || leaseMismatch) {
        return {
          items: [],
          decorSampledAtMs: 0,
          sourceSaveId: String(row.source_save_id ?? ''),
          sourceSaveGen: Number(row.source_save_gen ?? 0),
          leaseId: leaseMismatch ? '' : rowLeaseId,
          sharingEnabled: false,
        };
      }
      let items: SharedDecorItem[] = [];
      if (row.decor_json) {
        try {
          items = sanitizeDecorList(JSON.parse(row.decor_json));
        } catch {
          items = [];
        }
      }
      return {
        items,
        decorSampledAtMs: sampledAtMs,
        sourceSaveId: String(row.source_save_id ?? ''),
        sourceSaveGen: Number(row.source_save_gen ?? 0),
        leaseId: rowLeaseId || activeLeaseId,
        sharingEnabled: true,
      };
    }
    const p = this.getPeer(petId);
    const items = p?.publicDecor ? sanitizeDecorList(p.publicDecor) : [];
    return {
      items,
      decorSampledAtMs: Number(p?.updatedAtMs ?? 0),
      sourceSaveId: '',
      sourceSaveGen: 0,
      leaseId: activeLeaseId,
      sharingEnabled: items.length > 0,
    };
  }

  getLeaseById(leaseId: string): SharedLeaseRecord | null {
    const r = this.db.prepare('SELECT * FROM shared_leases WHERE lease_id = ?').get(leaseId) as Record<string, unknown> | undefined;
    return rowToLease(r);
  }

  getActiveOrPendingLease(): SharedLeaseRecord | null {
    const r = this.db.prepare(
      "SELECT * FROM shared_leases WHERE status IN ('DRAFTING','LOCKING','ACTIVE','FAILED_ROLLBACK') ORDER BY updated_at_ms DESC, created_at_ms DESC LIMIT 1",
    ).get() as Record<string, unknown> | undefined;
    const l = rowToLease(r);
    if (l && l.status === 'FAILED_ROLLBACK') {
      // FAILED_ROLLBACK 若退款指令均已完结则不再阻塞新发起
      const pending = this.countPendingTransfersForLease(l.leaseId);
      if (pending === 0) return null;
    }
    return l;
  }

  getLatestLease(): SharedLeaseRecord | null {
    const r = this.db.prepare('SELECT * FROM shared_leases ORDER BY created_at_ms DESC, updated_at_ms DESC LIMIT 1').get() as Record<string, unknown> | undefined;
    return rowToLease(r);
  }

  listDebts(leaseId?: string, limit = 50): SharedLeaseDebtRecord[] {
    const rows = (leaseId
      ? this.db.prepare('SELECT * FROM shared_lease_debts WHERE lease_id = ? ORDER BY created_at_ms ASC LIMIT ?').all(leaseId, limit)
      : this.db.prepare('SELECT * FROM shared_lease_debts ORDER BY created_at_ms DESC LIMIT ?').all(limit)) as Record<string, unknown>[];
    return rows.map((r) => ({
      debtId: String(r.debt_id),
      leaseId: String(r.lease_id),
      debtorPetId: String(r.debtor_pet_id),
      creditorPetId: String(r.creditor_pet_id),
      amountCents: Number(r.amount_cents) || 0,
      remainingCents: Number(r.remaining_cents) || 0,
      reason: String(r.reason ?? ''),
      status: String(r.status) as SharedLeaseDebtRecord['status'],
      createdAtMs: Number(r.created_at_ms) || 0,
      updatedAtMs: Number(r.updated_at_ms) || 0,
    }));
  }

  private openDebtCents(debtorPetId: string, creditorPetId?: string): number {
    const row = (creditorPetId
      ? this.db.prepare("SELECT COALESCE(SUM(remaining_cents), 0) AS s FROM shared_lease_debts WHERE debtor_pet_id = ? AND creditor_pet_id = ? AND status = 'OPEN'").get(debtorPetId, creditorPetId)
      : this.db.prepare("SELECT COALESCE(SUM(remaining_cents), 0) AS s FROM shared_lease_debts WHERE debtor_pet_id = ? AND status = 'OPEN'").get(debtorPetId)) as { s?: number } | undefined;
    return Number(row?.s ?? 0);
  }

  computeNetDebtBToA(lease: SharedLeaseRecord): number {
    // 正数表示 partner（受邀方 B）欠 proposer（提议方 A），单位元
    const row = this.db.prepare(
      "SELECT COALESCE(SUM(CASE WHEN debtor_pet_id = ? THEN remaining_cents ELSE -remaining_cents END), 0) AS s FROM shared_lease_debts WHERE lease_id = ? AND status = 'OPEN'",
    ).get(lease.partnerPetId, lease.leaseId) as { s?: number } | undefined;
    return Math.round(Number(row?.s ?? 0)) / 100;
  }

  private countPendingTransfersForLease(leaseId: string): number {
    const r = this.db.prepare("SELECT COUNT(*) AS c FROM shared_lease_transfers WHERE lease_id = ? AND stage NOT IN ('done', 'failed')").get(leaseId) as { c?: number } | undefined;
    return Number(r?.c ?? 0);
  }

  private markOpProcessed(opKey: string, kind: string, leaseId: string, nowMs: number): boolean {
    const r = this.db.prepare('INSERT OR IGNORE INTO shared_lease_ops (op_key, kind, lease_id, created_at_ms) VALUES (?, ?, ?, ?)')
      .run(opKey, kind, leaseId, nowMs);
    return Number(r.changes || 0) > 0;
  }

  getSnapshot(nowMs = Date.now()): SharedLeaseSnapshot {
    this.leaseTick(nowMs);
    const lease = this.getActiveOrPendingLease() ?? this.getLatestLease();
    const debts = this.listDebts(lease?.leaseId, 50);
    const netDebtBToA = lease ? this.computeNetDebtBToA(lease) : 0;
    return { lease, debts, netDebtBToA, cooldownUntilMs: null, counterLimit: 3 };
  }

  private recomputeDeposits(l: SharedLeaseRecord, newRatioProposer: number, newTier: SharedHomeTier, newTownName: string, newTownId: string, nowMs: number): void {
    const fullMonthly = calcFullMonthlyRent(newTier, l.rentMult);
    const ratioP = clampSplitRatio(newRatioProposer);
    const ratioB = Math.round((1 - ratioP) * 1000) / 1000;
    const pa = this.getPeer(l.proposerPetId);
    const pb = this.getPeer(l.partnerPetId);
    const bothSameCity = String(pa?.townId ?? '') && String(pa?.townId ?? '') === String(pb?.townId ?? '');
    const sameTownAndTier = (bothSameCity || (pa?.lifeCity && pa.lifeCity === newTownName && pb?.lifeCity === newTownName))
      && normalizeHomeTier(pa?.homeTier) === newTier && normalizeHomeTier(pb?.homeTier) === newTier;
    const depP = sameTownAndTier ? 0 : Math.round(fullMonthly * SHARED_LEASE_MOVING_DEPOSIT_MONTHS * ratioP * 100);
    const depB = sameTownAndTier ? 0 : Math.round(fullMonthly * SHARED_LEASE_MOVING_DEPOSIT_MONTHS * ratioB * 100);
    void nowMs;
    this.db.prepare(
      `UPDATE shared_leases SET full_monthly = ?, proposer_ratio = ?, partner_ratio = ?, home_tier = ?, town_name = ?, town_id = ?,
       proposer_deposit_cents = ?, partner_deposit_cents = ? WHERE lease_id = ?`,
    ).run(fullMonthly, ratioP, ratioB, newTier, newTownName, newTownId, depP, depB, l.leaseId);
  }

  propose(params: {
    petId: string;
    petName: string;
    partnerPetId: string;
    homeTier?: string;
    townName?: string;
    townId?: string;
    street?: string;
    rentMult?: number;
    splitRatio?: number;
    allowRentAdvance?: boolean;
    note?: string;
    upgradeFromLeaseId?: string;
    nowMs?: number;
  }): { ok: boolean; note: string; lease?: SharedLeaseRecord | null } {
    const nowMs = params.nowMs ?? Date.now();
    this.leaseTick(nowMs);
    const existing = this.getActiveOrPendingLease();
    if (existing && !params.upgradeFromLeaseId) {
      return { ok: false, note: `当前已有进行中或生效中的合租合约（${existing.status}），无法重复发起。` };
    }
    const proposer = this.getPeer(params.petId);
    const partner = this.getPeer(params.partnerPetId);
    if (!proposer || !partner) {
      return { ok: false, note: '双方宠物投影未就绪（请确认双方均已上线连入本机同居 Hub）。' };
    }
    if (params.petId === params.partnerPetId) {
      return { ok: false, note: '不能与自己合租。' };
    }
    if (!this.isPeerOnline(params.petId, nowMs) || !this.isPeerOnline(params.partnerPetId, nowMs)) {
      return { ok: false, note: '发起合租需要双方当前均在线（5 分钟内有真实心跳）。' };
    }

    // 若 ACTIVE 换房带 upgradeFromLeaseId：旧约标 SUPERSEDED（仅在双方确认/新约 ACTIVE 时拆旧约更稳；一期允许显式换房先冻结旧约）
    const homeTier = normalizeHomeTier(params.homeTier ?? proposer.homeTier);
    const rentMult = clampRentMultVal(params.rentMult ?? 1);
    const townName = String(params.townName ?? proposer.lifeCity ?? '').trim();
    if (!townName) return { ok: false, note: '缺少合租城市名 townName。' };
    const townId = String(params.townId ?? proposer.townId ?? '').trim();
    const ratioP = clampSplitRatio(params.splitRatio ?? 0.5);
    const leaseId = `lease_${randomUUID().slice(0, 12)}`;
    const fullMonthly = calcFullMonthlyRent(homeTier, rentMult);
    const ratioB = Math.round((1 - ratioP) * 1000) / 1000;
    const paTown = String(proposer.townId ?? '');
    const pbTown = String(partner.townId ?? '');
    const sameTownNow = (paTown && paTown === pbTown) || (proposer.lifeCity && proposer.lifeCity === partner.lifeCity);
    const sameTierNow = normalizeHomeTier(proposer.homeTier) === homeTier && normalizeHomeTier(partner.homeTier) === homeTier;
    const waiveDeposit = Boolean(sameTownNow && sameTierNow && !params.upgradeFromLeaseId);
    const depP = waiveDeposit ? 0 : Math.round(fullMonthly * SHARED_LEASE_MOVING_DEPOSIT_MONTHS * ratioP * 100);
    const depB = waiveDeposit ? 0 : Math.round(fullMonthly * SHARED_LEASE_MOVING_DEPOSIT_MONTHS * ratioB * 100);

    this.db.prepare(
      `INSERT INTO shared_leases (
        lease_id, status, town_name, street, home_tier, rent_mult, full_monthly,
        proposer_pet_id, partner_pet_id, proposer_ratio, partner_ratio, allow_rent_advance,
        counter_rounds, last_actor_pet_id, note, created_at_ms, updated_at_ms,
        town_id, proposer_deposit_cents, partner_deposit_cents, upgrade_from_lease_id
      ) VALUES (?, 'DRAFTING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      leaseId, townName, String(params.street ?? '').slice(0, 40), homeTier, rentMult, fullMonthly,
      params.petId, params.partnerPetId, ratioP, ratioB, params.allowRentAdvance === false ? 0 : 1,
      params.petId, String(params.note ?? '').slice(0, 120), nowMs, nowMs,
      townId, depP, depB, String(params.upgradeFromLeaseId ?? ''),
    );
    const lease = this.getLeaseById(leaseId);
    return {
      ok: true,
      lease,
      note: `已向 ${partner.petName || params.partnerPetId} 发起合租提案：${townName} · ${homeTier}（月租 ¥${fullMonthly}，你承担 ${(ratioP * 100).toFixed(0)}% / 对方 ${(ratioB * 100).toFixed(0)}%；押金各 ¥${(depP / 100).toFixed(0)} / ¥${(depB / 100).toFixed(0)}${waiveDeposit ? '（同城同档免二次押金）' : ''}）。需对方用 duo_lease(action="counter") 还价或 accept 同意后双方缴押金生效。`,
    };
  }

  counter(params: { petId: string; splitRatio?: number; homeTier?: string; townName?: string; rentMult?: number; note?: string; nowMs?: number }): { ok: boolean; note: string; lease?: SharedLeaseRecord | null } {
    const nowMs = params.nowMs ?? Date.now();
    this.leaseTick(nowMs);
    const l = this.getActiveOrPendingLease();
    if (!l || l.status !== 'DRAFTING') return { ok: false, note: '当前没有处于协商中（DRAFTING）的合租草案。' };
    if (params.petId !== l.proposerPetId && params.petId !== l.partnerPetId) {
      return { ok: false, note: '非本合租草案当事人，无权还价。' };
    }
    if (params.petId === l.lastActorPetId) {
      return { ok: false, note: '不能连续两次由同一方改价（禁止自审自签）；请等对方回应。' };
    }
    if (l.counterRounds >= 3) {
      return { ok: false, note: '还价已达最多 3 轮上限，请直接 accept 接受当前方案或 cancel 取消后重新提案。' };
    }
    const nextRatioP = params.splitRatio !== undefined ? clampSplitRatio(params.splitRatio) : l.proposerRatio;
    const nextTier = params.homeTier !== undefined ? normalizeHomeTier(params.homeTier) : l.homeTier;
    const nextTown = params.townName !== undefined && String(params.townName).trim() ? String(params.townName).trim() : l.townName;
    if (params.rentMult !== undefined) {
      this.db.prepare('UPDATE shared_leases SET rent_mult = ? WHERE lease_id = ?').run(clampRentMultVal(params.rentMult), l.leaseId);
      l.rentMult = clampRentMultVal(params.rentMult);
    }
    this.recomputeDeposits(l, nextRatioP, nextTier, nextTown, l.townId, nowMs);
    this.db.prepare(
      "UPDATE shared_leases SET counter_rounds = counter_rounds + 1, last_actor_pet_id = ?, note = COALESCE(?, note), updated_at_ms = ? WHERE lease_id = ?",
    ).run(params.petId, params.note !== undefined ? String(params.note).slice(0, 120) : null, nowMs, l.leaseId);
    const updated = this.getLeaseById(l.leaseId)!;
    return {
      ok: true,
      lease: updated,
      note: `已更新合租方案（第 ${updated.counterRounds}/3 轮）：${updated.townName} · ${updated.homeTier}（月租 ¥${updated.fullMonthly}，比例 ${(updated.proposerRatio * 100).toFixed(0)}%/${(updated.partnerRatio * 100).toFixed(0)}%，押金各 ¥${(updated.proposerDepositCents / 100).toFixed(0)} / ¥${(updated.partnerDepositCents / 100).toFixed(0)}），请对方 accept 或继续 counter。`,
    };
  }

  accept(params: { petId: string; nowMs?: number }): { ok: boolean; note: string; lease?: SharedLeaseRecord | null } {
    const nowMs = params.nowMs ?? Date.now();
    this.leaseTick(nowMs);
    const l = this.getActiveOrPendingLease();
    if (!l || l.status !== 'DRAFTING') return { ok: false, note: '当前没有可接受的合租草案（DRAFTING）。' };
    if (params.petId !== l.proposerPetId && params.petId !== l.partnerPetId) {
      return { ok: false, note: '非本合租草案当事人，无权接受。' };
    }
    if (params.petId === l.lastActorPetId) {
      return { ok: false, note: '不能自审自签：请由对方回应接受（last_actor_pet_id 不可接受自己最后提交的方案）。' };
    }
    if (!this.isPeerOnline(l.proposerPetId, nowMs) || !this.isPeerOnline(l.partnerPetId, nowMs)) {
      return { ok: false, note: '锁定前双方须均在线。' };
    }
    const deadline = nowMs + SHARED_LEASE_LOCK_TIMEOUT_MS;
    this.db.prepare(
      "UPDATE shared_leases SET status = 'LOCKING', lock_deadline_ms = ?, updated_at_ms = ? WHERE lease_id = ?",
    ).run(deadline, nowMs, l.leaseId);
    if (l.upgradeFromLeaseId) {
      this.db.prepare("UPDATE shared_leases SET status = 'SUPERSEDED', updated_at_ms = ? WHERE lease_id = ? AND status = 'ACTIVE'")
        .run(nowMs, l.upgradeFromLeaseId);
    }
    return {
      ok: true,
      lease: this.getLeaseById(l.leaseId),
      note: `合租草案已锁定（LOCKING，10 分钟内有效）。双方 life 将自动迁入目标城市/房型（如需）并仅从 ownCash 扣缴押金（各 ¥${(l.proposerDepositCents / 100).toFixed(0)} / ¥${(l.partnerDepositCents / 100).toFixed(0)}，同城同档为 0），双 lock_commit 回执齐全后自动进入 ACTIVE。`,
    };
  }

  cancel(params: { petId: string; nowMs?: number }): { ok: boolean; note: string } {
    const nowMs = params.nowMs ?? Date.now();
    this.leaseTick(nowMs);
    const l = this.getActiveOrPendingLease();
    if (!l || l.status !== 'DRAFTING') return { ok: false, note: '当前没有处于协商中的草案可取消；生效中的合租请使用 dissolve。' };
    if (params.petId !== l.proposerPetId && params.petId !== l.partnerPetId) return { ok: false, note: '非当事人无权取消。' };
    this.db.prepare("UPDATE shared_leases SET status = 'CANCELLED', dissolved_at_ms = ?, dissolve_reason = '协商期取消', updated_at_ms = ? WHERE lease_id = ?")
      .run(nowMs, nowMs, l.leaseId);
    return { ok: true, note: '合租草案已取消（CANCELLED），双方未扣任何押金，可重新 propose。' };
  }

  /**
   * 终态（DISSOLVED / FAILED_ROLLBACK）差额退款收敛（幂等）：
   * 应退 = 该宠实收押金；已派发 = 所有未失败 deposit_refund 指令总额；有差额才补发新指令。
   * 保证「lock_failed / dissolve 在前、对方 lock_commit 晚到」的乱序场景下，已扣押金 100% 退回，不多退也不少退。
   */
  private ensureClosedLeaseRefunds(l: SharedLeaseRecord, nowMs: number): void {
    if (!l || !['DISSOLVED', 'FAILED_ROLLBACK', 'SUPERSEDED'].includes(l.status)) return;
    const items: Array<{ who: string; petId: string; paidCents: number }> = [
      { who: 'p', petId: l.proposerPetId, paidCents: l.proposerPaidCents },
      { who: 'b', petId: l.partnerPetId, paidCents: l.partnerPaidCents },
    ];
    for (const it of items) {
      if (it.paidCents <= 0) continue;
      const r = this.db.prepare(
        "SELECT COALESCE(SUM(amount_cents), 0) AS s FROM shared_lease_transfers WHERE kind = 'deposit_refund' AND payee_pet_id = ? AND lease_id = ? AND stage != 'failed'",
      ).get(it.petId, l.leaseId) as { s?: number } | undefined;
      const already = Number(r?.s ?? 0);
      const diff = it.paidCents - already;
      if (diff <= 0) continue;
      const rowId = `refund_${l.leaseId}_${it.who}_${diff}_${randomUUID().slice(0, 6)}`;
      this.db.prepare(
        `INSERT INTO shared_lease_transfers (transfer_id, lease_id, stage, out_transfer_id, in_transfer_id, payer_pet_id, payee_pet_id, kind, amount_cents, purpose, created_at_ms, updated_at_ms)
         VALUES (?, ?, 'await_in', '', ?, ?, ?, 'deposit_refund', ?, 'deposit_refund', ?, ?)`,
      ).run(rowId, l.leaseId, `in_${rowId}`, it.petId, it.petId, diff, nowMs, nowMs);
    }
  }

  private terminateLease(l: SharedLeaseRecord, targetStatus: 'DISSOLVED' | 'FAILED_ROLLBACK', reason: string, nowMs: number): void {
    this.db.prepare(
      "UPDATE shared_leases SET status = ?, dissolved_at_ms = ?, dissolve_reason = ?, updated_at_ms = ? WHERE lease_id = ?",
    ).run(targetStatus, nowMs, reason, nowMs, l.leaseId);
    const fresh = this.getLeaseById(l.leaseId)!;
    this.ensureClosedLeaseRefunds(fresh, nowMs);
  }

  dissolve(params: { petId: string; reason?: string; nowMs?: number }): { ok: boolean; note: string; refundA?: number; refundB?: number } {
    const nowMs = params.nowMs ?? Date.now();
    this.leaseTick(nowMs);
    const l = this.getActiveOrPendingLease();
    if (!l || !['ACTIVE', 'LOCKING', 'DRAFTING'].includes(l.status)) {
      return { ok: false, note: '当前没有可解除的合租合约（DRAFTING 请用 cancel）。' };
    }
    if (params.petId !== l.proposerPetId && params.petId !== l.partnerPetId) {
      return { ok: false, note: '非本合租合约当事人无权退租。' };
    }
    const refundA = l.proposerPaidCents / 100;
    const refundB = l.partnerPaidCents / 100;
    this.terminateLease(l, 'DISSOLVED', String(params.reason ?? '一方申请和平退租').slice(0, 120) || '一方申请和平退租', nowMs);
    return {
      ok: true,
      refundA,
      refundB,
      note: `合租已即时解除（DISSOLVED）：房租立即恢复各自全额独居结算、双方公共家居停止共享且各自家具全部保留；实收押金将按原路退回各自 ownCash（实收 A ¥${refundA} / B ¥${refundB}，以 life 入账回执为准）。`,
    };
  }

  /** 主动还款入口（repay_advance）：按欠款人未结 OPEN 债务夹逼金额，启动两阶段还钱转账 */
  repayAdvance(params: { petId: string; amountYuan: number; nowMs?: number }): { ok: boolean; note: string } {
    const nowMs = params.nowMs ?? Date.now();
    this.leaseTick(nowMs);
    const l = this.getActiveOrPendingLease();
    if (!l || l.status !== 'ACTIVE') return { ok: false, note: '仅在合租生效中（ACTIVE）可归还垫付款。' };
    const isParty = params.petId === l.proposerPetId || params.petId === l.partnerPetId;
    if (!isParty) return { ok: false, note: '非本合租当事人无权还款。' };
    const openTotal = this.openDebtCents(params.petId);
    if (openTotal <= 0) return { ok: false, note: '当前你没有未结清的室友垫付欠款，无需还款。' };
    const wantCents = Math.round(Number(params.amountYuan) * 100);
    if (!Number.isFinite(wantCents) || wantCents <= 0) return { ok: false, note: '还款金额必须为正数。' };
    const repayCents = Math.min(wantCents, openTotal);
    // 单笔垫付/还款上限同样受 7 天半租约束（防止超额异常单）
    const dailyRent = (l.fullMonthly * (params.petId === l.proposerPetId ? l.proposerRatio : l.partnerRatio)) / 30;
    const capCents = calcAdvanceSingleCapCents(dailyRent);
    const finalCents = Math.min(repayCents, capCents);
    const peerPetId = this.listDebts(l.leaseId).find((d) => d.debtorPetId === params.petId && d.status === 'OPEN')?.creditorPetId
      || (params.petId === l.proposerPetId ? l.partnerPetId : l.proposerPetId);
    this.createTwoPhaseTransfer(l.leaseId, 'repay', params.petId, peerPetId, finalCents, 'repay_advance', nowMs);
    return {
      ok: true,
      note: `已发起归还垫付款 ¥${(finalCents / 100).toFixed(2)}（共欠 ¥${(openTotal / 100).toFixed(2)}）：先从你的 ownCash 扣款（不动用零花钱），扣款回执成功后入对方 ownCash 并核销欠条。`,
    };
  }

  private createTwoPhaseTransfer(leaseId: string, kind: 'advance' | 'repay', payerPetId: string, payeePetId: string, amountCents: number, purpose: string, nowMs: number): string {
    const rowId = `tf_${randomUUID().slice(0, 12)}`;
    this.db.prepare(
      `INSERT INTO shared_lease_transfers (transfer_id, lease_id, stage, out_transfer_id, in_transfer_id, payer_pet_id, payee_pet_id, kind, amount_cents, purpose, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'await_pay', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(rowId, leaseId, `out_${rowId}`, `in_${rowId}`, payerPetId, payeePetId, kind, amountCents, purpose, nowMs, nowMs);
    return rowId;
  }

  /** 消费短租缺口请求（日租未凑齐且开启 allowRentAdvance）：校验单笔/累计上限后由垫方本机校验 ¥80 底钱 */
  private handleShortfallRequest(req: { requestId: string; leaseId: string; petId: string; shortfallCents: number }, nowMs: number): void {
    if (!req.requestId || req.shortfallCents <= 0) return;
    if (!this.markOpProcessed(`shortfall:${req.requestId}`, 'shortfall', req.leaseId, nowMs)) return;
    const l = this.getLeaseById(req.leaseId);
    if (!l || l.status !== 'ACTIVE' || !l.allowRentAdvance) return;
    if (req.petId !== l.proposerPetId && req.petId !== l.partnerPetId) return;
    const isProp = req.petId === l.proposerPetId;
    const ratio = isProp ? l.proposerRatio : l.partnerRatio;
    const dailyRent = (l.fullMonthly * ratio) / 30;
    const capCents = calcAdvanceSingleCapCents(dailyRent);
    const amtCents = Math.min(req.shortfallCents, capCents);
    const openAlready = this.openDebtCents(req.petId);
    if (openAlready + amtCents > SHARED_LEASE_MAX_OPEN_DEBT_CENTS) return; // 累计未还超 ¥600 拦截
    const lenderId = isProp ? l.partnerPetId : l.proposerPetId;
    // 同一请求若已有在途或完成的 advance 转账则不再重复创建
    const dup = this.db.prepare("SELECT transfer_id FROM shared_lease_transfers WHERE lease_id = ? AND payee_pet_id = ? AND purpose = ? AND stage != 'failed' LIMIT 1")
      .get(l.leaseId, req.petId, `rent_shortfall:${req.requestId}`);
    if (dup) return;
    this.createTwoPhaseTransfer(l.leaseId, 'advance', lenderId, req.petId, amtCents, `rent_shortfall:${req.requestId}`, nowMs);
  }

  /** 由实例 duo 上报本实例 life 回执文件内容（幂等消费 + 推进状态机） */
  ingestInstanceSync(input: {
    petId: string;
    leaseReceipts?: unknown;
    transferReceipts?: unknown;
    rentShortfallRequests?: unknown;
    publicDecor?: unknown;
    decorSampledAtMs?: number;
    sourceSaveId?: string;
    sourceSaveGen?: number;
    leaseId?: string;
    sharingEnabled?: boolean;
    heartbeatAtMs?: number;
    nowMs?: number;
  }): void {
    const nowMs = input.nowMs ?? Date.now();
    const petId = String(input.petId || '').trim();
    if (!petId) return;

    // 原子公共装饰快照（P1-2）：关共享显式清空废缓存；严格拒任何未来时间戳（0 秒宽限）！
    const hb = Number.isFinite(Number(input.heartbeatAtMs)) && Number(input.heartbeatAtMs) > 0 ? Number(input.heartbeatAtMs) : nowMs;
    const sharingEnabled = input.sharingEnabled !== false;
    const rawSampled = input.decorSampledAtMs !== undefined && Number.isFinite(Number(input.decorSampledAtMs))
      ? Number(input.decorSampledAtMs)
      : 0;
    const isFutureSample = sharingEnabled && rawSampled > nowMs;
    // 未来样本不可信：不覆盖既有可信缓存（保留上次快照）；关共享/缺采样才显式清空
    if (!sharingEnabled || rawSampled <= 0) {
      // 关共享 / 缺采样：显式清空旧缓存，绝不保留废家具或伪造采样时间
      this.db.prepare(
        `INSERT INTO shared_lease_public_decor (
          pet_id, decor_json, heartbeat_at_ms, updated_at_ms,
          decor_sampled_at_ms, source_save_id, source_save_gen, lease_id, sharing_enabled
        ) VALUES (?, '[]', ?, ?, 0, ?, ?, ?, 0)
        ON CONFLICT(pet_id) DO UPDATE SET
          decor_json = '[]',
          heartbeat_at_ms = excluded.heartbeat_at_ms,
          updated_at_ms = excluded.updated_at_ms,
          decor_sampled_at_ms = 0,
          source_save_id = excluded.source_save_id,
          source_save_gen = excluded.source_save_gen,
          lease_id = excluded.lease_id,
          sharing_enabled = 0`,
      ).run(
        petId,
        hb,
        nowMs,
        String(input.sourceSaveId ?? '').slice(0, 128),
        Number.isInteger(Number(input.sourceSaveGen)) ? Number(input.sourceSaveGen) : 0,
        String(input.leaseId ?? '').slice(0, 64),
      );
    } else if (!isFutureSample) {
      const decor = sanitizeDecorList(input.publicDecor);
      const sampledAtMs = Math.floor(rawSampled);
      this.db.prepare(
        `INSERT INTO shared_lease_public_decor (
          pet_id, decor_json, heartbeat_at_ms, updated_at_ms,
          decor_sampled_at_ms, source_save_id, source_save_gen, lease_id, sharing_enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(pet_id) DO UPDATE SET
          decor_json = excluded.decor_json,
          heartbeat_at_ms = excluded.heartbeat_at_ms,
          updated_at_ms = excluded.updated_at_ms,
          decor_sampled_at_ms = excluded.decor_sampled_at_ms,
          source_save_id = excluded.source_save_id,
          source_save_gen = excluded.source_save_gen,
          lease_id = excluded.lease_id,
          sharing_enabled = 1`,
      ).run(
        petId,
        JSON.stringify(decor),
        hb,
        nowMs,
        sampledAtMs,
        String(input.sourceSaveId ?? '').slice(0, 128),
        Number.isInteger(Number(input.sourceSaveGen)) ? Number(input.sourceSaveGen) : 0,
        String(input.leaseId ?? '').slice(0, 64),
      );
    }

    this.leaseTick(nowMs);

    // 1) 押金锁定回执
    if (Array.isArray(input.leaseReceipts)) {
      for (const raw of input.leaseReceipts) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const kind = String(r.kind ?? '');
        const leaseId = String(r.leaseId ?? '');
        if (!leaseId) continue;
        if (kind === 'lock_commit') {
          if (!this.markOpProcessed(`lock_commit:${leaseId}:${petId}`, kind, leaseId, nowMs)) continue;
          const l = this.getLeaseById(leaseId);
          if (!l) continue;
          if (petId !== l.proposerPetId && petId !== l.partnerPetId) continue;
          if (!['LOCKING', 'FAILED_ROLLBACK', 'DISSOLVED', 'ACTIVE'].includes(l.status)) continue;
          const amt = Math.max(0, Math.round(Number(r.amountCents) || 0));
          // 迟到资金回执也必须如实记账实收押金（绝不允许因回滚/退租在前而丢弃已扣资金）
          const paidCents = petId === l.proposerPetId ? Math.max(l.proposerPaidCents, amt) : l.proposerPaidCents;
          const paidB = petId === l.partnerPetId ? Math.max(l.partnerPaidCents, amt) : l.partnerPaidCents;
          if (l.status === 'LOCKING') {
            const lockP = petId === l.proposerPetId ? 1 : (l.proposerLocked ? 1 : 0);
            const lockB = petId === l.partnerPetId ? 1 : (l.partnerLocked ? 1 : 0);
            const both = lockP === 1 && lockB === 1;
            this.db.prepare(
              "UPDATE shared_leases SET proposer_locked = ?, partner_locked = ?, proposer_paid_cents = ?, partner_paid_cents = ?, status = ?, effective_at_ms = COALESCE(effective_at_ms, ?), updated_at_ms = ? WHERE lease_id = ?",
            ).run(lockP, lockB, paidCents, paidB, both ? 'ACTIVE' : 'LOCKING', both ? nowMs : null, nowMs, leaseId);
          } else {
            // 终态下补记实收金额，不恢复 ACTIVE（下方统一按差额补发退款）
            this.db.prepare(
              "UPDATE shared_leases SET proposer_paid_cents = ?, partner_paid_cents = ?, updated_at_ms = ? WHERE lease_id = ?",
            ).run(paidCents, paidB, nowMs, leaseId);
          }
          this.ensureClosedLeaseRefunds(this.getLeaseById(leaseId)!, nowMs);
        } else if (kind === 'lock_failed') {
          if (!this.markOpProcessed(`lock_failed:${leaseId}:${petId}`, kind, leaseId, nowMs)) continue;
          const l = this.getLeaseById(leaseId);
          if (!l || l.status !== 'LOCKING') continue;
          if (petId !== l.proposerPetId && petId !== l.partnerPetId) continue;
          this.terminateLease(l, 'FAILED_ROLLBACK', `一方押金锁定失败：${String(r.reason ?? 'ownCash 不足').slice(0, 100)}`, nowMs);
        }
      }
    }

    // 2) 转账回执推进两阶段 Saga
    if (Array.isArray(input.transferReceipts)) {
      for (const raw of input.transferReceipts) {
        if (!raw || typeof raw !== 'object') continue;
        const r = raw as Record<string, unknown>;
        const transferId = String(r.transferId ?? '');
        if (!transferId) continue;
        if (!this.markOpProcessed(`tfr:${transferId}`, 'transfer_receipt', String(r.leaseId ?? ''), nowMs)) continue;
        const ok = r.ok === true;
        // 先匹配 out 阶段
        const rowOut = this.db.prepare('SELECT * FROM shared_lease_transfers WHERE out_transfer_id = ?').get(transferId) as TransferRow | undefined;
        if (rowOut && rowOut.stage === 'await_pay') {
          if (ok) {
            this.db.prepare("UPDATE shared_lease_transfers SET stage = 'await_in', updated_at_ms = ? WHERE transfer_id = ?").run(nowMs, rowOut.transfer_id);
          } else {
            this.db.prepare("UPDATE shared_lease_transfers SET stage = 'failed', updated_at_ms = ? WHERE transfer_id = ?").run(nowMs, rowOut.transfer_id);
          }
          continue;
        }
        const rowIn = this.db.prepare('SELECT * FROM shared_lease_transfers WHERE in_transfer_id = ?').get(transferId) as TransferRow | undefined;
        if (rowIn && rowIn.stage === 'await_in') {
          if (ok) {
            this.db.prepare("UPDATE shared_lease_transfers SET stage = 'done', updated_at_ms = ? WHERE transfer_id = ?").run(nowMs, rowIn.transfer_id);
            if (rowIn.kind === 'advance') {
              this.db.prepare(
                `INSERT OR IGNORE INTO shared_lease_debts (debt_id, lease_id, debtor_pet_id, creditor_pet_id, amount_cents, remaining_cents, reason, status, created_at_ms, updated_at_ms)
                 VALUES (?, ?, ?, ?, ?, ?, 'rent_advance', 'OPEN', ?, ?)`,
              ).run(`debt_${rowIn.transfer_id}`, rowIn.lease_id, rowIn.payee_pet_id, rowIn.payer_pet_id, rowIn.amount_cents, rowIn.amount_cents, nowMs, nowMs);
            } else if (rowIn.kind === 'repay') {
              this.settleRepayment(rowIn.payer_pet_id, rowIn.amount_cents, nowMs);
            }
          } else {
            this.db.prepare("UPDATE shared_lease_transfers SET stage = 'failed', updated_at_ms = ? WHERE transfer_id = ?").run(nowMs, rowIn.transfer_id);
          }
        }
      }
    }

    // 3) 短租缺口申请（每次遍历，内部 markOpProcessed 幂等）
    if (Array.isArray(input.rentShortfallRequests)) {
      for (const raw of input.rentShortfallRequests) {
        if (!raw || typeof raw !== 'object') continue;
        const o = raw as Record<string, unknown>;
        this.handleShortfallRequest({
          requestId: String(o.requestId ?? ''),
          leaseId: String(o.leaseId ?? ''),
          petId: petId,
          shortfallCents: Math.max(0, Math.round(Number(o.shortfallCents) || 0)),
        }, nowMs);
      }
    }

    this.leaseTick(nowMs);
  }

  private settleRepayment(debtorPetId: string, amountCents: number, nowMs: number): void {
    // repay：payer 是还钱人（debtor），payee 是债主（creditor）；调用处传 payer_pet_id 作为 debtor
    if (!debtorPetId || amountCents <= 0) return;
    const debts = this.db.prepare(
      "SELECT debt_id, remaining_cents FROM shared_lease_debts WHERE debtor_pet_id = ? AND status = 'OPEN' ORDER BY created_at_ms ASC",
    ).all(debtorPetId) as Array<{ debt_id: string; remaining_cents: number }>;
    let left = amountCents;
    for (const d of debts) {
      if (left <= 0) break;
      const cut = Math.min(Number(d.remaining_cents) || 0, left);
      const nextRem = Math.max(0, Number(d.remaining_cents) - cut);
      this.db.prepare("UPDATE shared_lease_debts SET remaining_cents = ?, status = ?, updated_at_ms = ? WHERE debt_id = ?")
        .run(nextRem, nextRem === 0 ? 'SETTLED' : 'OPEN', nowMs, d.debt_id);
      left -= cut;
    }
  }

  /** 定时/请求触发维护：超时协商取消、锁定超时回滚、7 天失联解约 */
  leaseTick(nowMs = Date.now()): void {
    const latestClosed = this.getLatestLease();
    if (latestClosed && (latestClosed.status === 'DISSOLVED' || latestClosed.status === 'FAILED_ROLLBACK')) {
      this.ensureClosedLeaseRefunds(latestClosed, nowMs);
    }
    const l = this.getActiveOrPendingLease();
    if (!l) return;
    if (l.status === 'DRAFTING' && nowMs - l.createdAtMs > SHARED_LEASE_DRAFT_TIMEOUT_MS) {
      this.db.prepare("UPDATE shared_leases SET status = 'CANCELLED', dissolved_at_ms = ?, dissolve_reason = '协商超过48小时未达成自动取消', updated_at_ms = ? WHERE lease_id = ?")
        .run(nowMs, nowMs, l.leaseId);
      return;
    }
    if (l.status === 'LOCKING') {
      const dl = l.lockDeadlineMs ?? (l.updatedAtMs + SHARED_LEASE_LOCK_TIMEOUT_MS);
      if (nowMs > dl) {
        this.terminateLease(l, 'FAILED_ROLLBACK', '押金锁定超过 10 分钟未完成，自动回滚退押金', nowMs);
        return;
      }
    }
    if (l.status === 'ACTIVE') {
      // 7 天失联解约：双方宠物心跳（pets.updated_at_ms 或 life 回执心跳）任一超 7 天未更新
      const hA = this.getHeartbeatMs(l.proposerPetId);
      const hB = this.getHeartbeatMs(l.partnerPetId);
      if ((hA > 0 && nowMs - hA > SHARED_LEASE_OFFLINE_DISSOLVE_MS) || (hB > 0 && nowMs - hB > SHARED_LEASE_OFFLINE_DISSOLVE_MS)) {
        this.terminateLease(l, 'DISSOLVED', '一方超过 7 天未上线（失联），自动解约并退实收押金', nowMs);
      }
    }
  }

  private getHeartbeatMs(petId: string): number {
    let hb = 0;
    const row = this.db.prepare('SELECT heartbeat_at_ms FROM shared_lease_public_decor WHERE pet_id = ?').get(petId) as { heartbeat_at_ms?: number } | undefined;
    if (row?.heartbeat_at_ms) hb = Math.max(hb, Number(row.heartbeat_at_ms));
    const p = this.getPeer(petId);
    if (p?.updatedAtMs) hb = Math.max(hb, Number(p.updatedAtMs));
    return hb;
  }

  /** 生成给指定 pet 视角的本实例票据（life 只读消费） */
  buildTicketForPet(petId: string, nowMs = Date.now()): DuoSharedLeaseTicket | null {
    this.leaseTick(nowMs);
    const l = this.getActiveOrPendingLease() ?? this.getLatestLease();
    if (!l) return null;
    if (petId !== l.proposerPetId && petId !== l.partnerPetId) return null;
    const isP = petId === l.proposerPetId;
    const partnerPetId = isP ? l.partnerPetId : l.proposerPetId;
    const partnerPeer = this.getPeer(partnerPetId);
    const myRatio = isP ? l.proposerRatio : l.partnerRatio;
    const myDailyRent = Math.max(1, Math.round((l.fullMonthly / 30) * myRatio * 100) / 100);
    const myDepositRequiredCents = isP ? l.proposerDepositCents : l.partnerDepositCents;
    const myDepositRequired = Math.round(myDepositRequiredCents) / 100; // 票据给 life 的金额单位统一为元（与 fullMonthly 一致）

    // 组装 pendingTransfers：当前轮到本 pet 执行且未完结的指令
    const pending: LeasePendingTransferView[] = [];
    const tRows = this.db.prepare(
      "SELECT * FROM shared_lease_transfers WHERE lease_id = ? AND stage IN ('await_pay', 'await_in') ORDER BY created_at_ms ASC LIMIT 20",
    ).all(l.leaseId) as unknown as TransferRow[];
    for (const t of tRows) {
      if (t.stage === 'await_pay' && t.payer_pet_id === petId) {
        pending.push({
          transferId: t.out_transfer_id,
          kind: t.kind === 'repay' ? 'repay_out' : 'advance_pay',
          amountCents: t.amount_cents,
          peerPetId: t.payee_pet_id,
          peerName: String(this.getPeer(t.payee_pet_id)?.petName ?? ''),
          leaseId: l.leaseId,
          createdAtMs: t.created_at_ms,
          purpose: t.purpose,
        });
      } else if (t.stage === 'await_in' && t.payee_pet_id === petId) {
        const inKind = t.kind === 'deposit_refund' ? 'deposit_refund' : (t.kind === 'repay' ? 'repay_in' : 'advance_in');
        pending.push({
          transferId: t.in_transfer_id,
          kind: inKind,
          amountCents: t.amount_cents,
          peerPetId: t.payer_pet_id,
          peerName: String(this.getPeer(t.payer_pet_id)?.petName ?? ''),
          leaseId: l.leaseId,
          createdAtMs: t.created_at_ms,
          purpose: inKind === 'advance_in' ? 'rent_advance' : t.purpose,
        });
      }
    }

    // 票据 activeLease：DRAFTING / CANCELLED 阶段不下发资金视图（activeLease = null，life 不扣任何钱）
    let activeLease: DuoSharedLeaseTicket['activeLease'] = null;
    if (['LOCKING', 'ACTIVE', 'DISSOLVED', 'FAILED_ROLLBACK'].includes(l.status)) {
      activeLease = {
        leaseId: l.leaseId,
        status: l.status as 'LOCKING' | 'ACTIVE' | 'DISSOLVED' | 'FAILED_ROLLBACK',
        townId: l.townId,
        townName: l.townName,
        street: l.street,
        homeTier: l.homeTier,
        rentMult: l.rentMult,
        fullMonthly: l.fullMonthly,
        mySplitRatio: myRatio,
        myDailyRent,
        myDepositRequired,
        allowRentAdvance: l.allowRentAdvance,
        effectiveAtMs: l.effectiveAtMs ?? l.updatedAtMs,
        ...(l.lockDeadlineMs !== null ? { lockDeadlineMs: l.lockDeadlineMs } : {}),
        ...(l.dissolvedAtMs !== null ? { dissolvedAtMs: l.dissolvedAtMs } : {}),
        ...(l.dissolveReason ? { dissolveReason: l.dissolveReason } : {}),
      };
    }

    const partnerDecorSnap: SharedPublicDecorSnapshot = l.status === 'ACTIVE'
      ? this.getPeerDecorSnapshot(partnerPetId, l.leaseId)
      : {
          items: [],
          decorSampledAtMs: 0,
          sourceSaveId: '',
          sourceSaveGen: 0,
          leaseId: l.leaseId,
          sharingEnabled: false,
        };
    const partnerDecor = partnerDecorSnap.sharingEnabled ? partnerDecorSnap.items : [];
    // 如果本机刚退租（l 是旧 DISSOLVED 约，但后来又新建了 DRAFTING 草案，getActiveOrPendingLease 会优先返回 DRAFTING -> activeLease=null，
    // 此时 life 应立即停止共享；pendingTransfers 仍带上旧退款指令以确保押金退回 —— 补充查询跨租约的本人待退押金）
    const extraRefunds = this.db.prepare(
      "SELECT * FROM shared_lease_transfers WHERE kind = 'deposit_refund' AND stage = 'await_in' AND payee_pet_id = ? ORDER BY created_at_ms ASC LIMIT 10",
    ).all(petId) as unknown as TransferRow[];
    for (const t of extraRefunds) {
      if (pending.some((p) => p.transferId === t.in_transfer_id)) continue;
      pending.push({
        transferId: t.in_transfer_id,
        kind: 'deposit_refund',
        amountCents: t.amount_cents,
        peerPetId: t.payer_pet_id,
        peerName: String(this.getPeer(t.payer_pet_id)?.petName ?? ''),
        leaseId: t.lease_id,
        createdAtMs: t.created_at_ms,
        purpose: 'deposit_refund',
      });
    }

    return {
      schemaVersion: 1,
      updatedAtMs: nowMs,
      selfPetId: petId,
      partnerPetId,
      partnerName: String(partnerPeer?.petName ?? '合租搭子').trim() || '合租搭子',
      activeLease,
      partnerPublicDecor: partnerDecor,
      partnerPublicDecorSnapshot: partnerDecorSnap,
      pendingTransfers: pending,
    };
  }
}
