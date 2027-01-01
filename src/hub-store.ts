import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildAutoDigestDraft,
  charNgramJaccard,
  clipChars,
  clipUtf16,
  digestTag,
  humanTarget,
  DIGEST_CIRCUIT_FAIL_THRESHOLD,
  DIGEST_CIRCUIT_OPEN_MS,
  DIGEST_DAILY_PIN_CAP,
  DIGEST_SECOND_DAILY_CAP,
  DIGEST_SECOND_NOTE_MAX,
  DIGEST_SOURCE_KINDS,
  DIGEST_TAG_TYPES,
  DIGEST_WRITE_COOLDOWN_MS,
  type DigestQueryOptions,
  type DigestListResult,
  type DigestReason,
  type DigestSaveRequest,
  type DigestSaveResult,
  type DigestSecondRequest,
  type DigestSecondResult,
  type DigestSourceKind,
  type DigestSupersedeRequest,
  type DigestSupersedeResult,
  type DigestTagType,
  type DigestTier,
  type DuoDigest,
  type DuoMessage,
  type FridgeNote,
  FRIDGE_DAILY_CAP,
  FRIDGE_MAX_ACTIVE,
  FRIDGE_TEXT_MAX,
  type GovernanceState,
  type HouseholdState,
  type HubPolicyOptions,
  type HubSnapshot,
  type HumanSayRequest,
  type HumanSayResult,
  type InboxScope,
  isExpiredFridgeNote,
  localDateKey,
  localIso,
  normalizeWakeTier,
  pruneExpiredFridgeNotes,
  sanitizeDigestExcerpt,
  sanitizeFridgeText,
  topicZhLabel,
  wrapHumanContent,
  wrapRoommateContent,
  writeMergedTripDiaries,
  type PetProjection,
  type RoleMode,
  type SayRequest,
  type SayResult,
  type TripPhase,
  type TripState,
  type TripDiscussionNote,
  type TripRouteStop,
} from './protocol.ts';
import { agreedPair, normalizeRouteStops, sanitizePlannedRouteProjection } from './bridge-ticket.ts';
import { DuoCoopEngine, withSqliteBusyRetry } from './coop-ops.ts';
import { SharedLeaseEngine, SHARED_LEASE_ONLINE_WINDOW_MS, type SharedLeaseSnapshot } from './shared-lease.ts';

export type { HubPolicyOptions };

export interface HouseholdMutationResult {
  household: HouseholdState;
  note: string;
  emitEvent?: SayRequest;
  fridgeNote?: FridgeNote | null;
  wasTruncated?: boolean;
  removedNote?: FridgeNote | null;
  autoArchived?: boolean;
  readByPetIds?: string[];
}

function assertNonEmptyPetId(petId: unknown, field = 'petId'): string {
  const s = typeof petId === 'string' ? petId.trim() : '';
  if (!s) throw new Error(`${field} 不能为空。`);
  return s;
}

function sanitizeProfileSummary(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = clipUtf16(v.replace(/\s+/g, ' ').trim(), 200);
  return s || undefined;
}

function sanitizeStringList(v: unknown, maxItems: number, maxLen: number, maxTotal: number): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const raw of v) {
    if (out.length >= maxItems) break;
    if (typeof raw !== 'string') continue;
    const s = clipUtf16(raw.replace(/\s+/g, ' ').trim(), maxLen);
    if (!s || out.includes(s)) continue;
    if (JSON.stringify([...out, s]).length > maxTotal) break;
    out.push(s);
  }
  return out;
}

function cleanDiscussionText(v: unknown): string {
  return typeof v === 'string' ? clipUtf16(v.replace(/\s+/g, ' ').trim(), 300) : '';
}

export const PAIR_PAUSED = '双人房登记超过两位或身份不符，已暂停共享与操作。请核对原两位标识，新住户请先选「仅本机客厅」。';

export class DuoHubStore {
  readonly hubDir: string;
  readonly dbPath: string;
  readonly diariesDir: string;
  private readonly db: DatabaseSync;
  readonly leaseEngine: SharedLeaseEngine;
  readonly coopEngine: DuoCoopEngine;
  private policy: Required<HubPolicyOptions>;
  private closed = false;
  /** 已检测到本机时钟回拨的实例（仅存 Hub 内存，不落共享库）。 */
  private readonly clockFrozenPets = new Set<string>();

  /** 回拨冻结期间不做过期清理、冷却自动清零与日额跨日重置。 */
  setClockRollbackFrozen(petId: string, frozen: boolean): void {
    if (frozen) this.clockFrozenPets.add(petId);
    else this.clockFrozenPets.delete(petId);
  }

  isClockRollbackFrozen(petId: string): boolean {
    return this.clockFrozenPets.has(petId);
  }

  private get clockFrozen(): boolean {
    return this.clockFrozenPets.size > 0;
  }

  constructor(hubDir: string, policy: HubPolicyOptions = {}) {
    this.hubDir = hubDir;
    this.diariesDir = join(hubDir, 'diaries');
    this.dbPath = join(hubDir, 'duo-hub.sqlite');
    this.policy = this.clampPolicy(policy);

    mkdirSync(this.hubDir, { recursive: true });
    mkdirSync(this.diariesDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    try {
      // 先设 busy_timeout 再开 WAL，且设 200 页自动 checkpoint 防 WAL 膨胀
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA wal_autocheckpoint = 200;');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS pets (
          pet_id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(pet_id)) > 0),
          json TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS kv_state (
          key TEXT PRIMARY KEY,
          json TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          origin_pet_id TEXT NOT NULL,
          origin_pet_name TEXT NOT NULL,
          origin_kind TEXT NOT NULL DEFAULT 'pet',
          target_pet_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          scope TEXT NOT NULL,
          topic TEXT NOT NULL,
          role TEXT NOT NULL,
          text TEXT NOT NULL,
          wrapped_text TEXT NOT NULL,
          burst_turn INTEGER NOT NULL,
          final_turn INTEGER NOT NULL,
          delivered_mode TEXT NOT NULL,
          read_by_json TEXT NOT NULL,
          hops INTEGER NOT NULL,
          visible_after_ms INTEGER NOT NULL DEFAULT 0,
          ts_ms INTEGER NOT NULL,
          ts_local TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_target_id ON messages(target_pet_id, id DESC);
        CREATE TABLE IF NOT EXISTS duo_digests (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          digest_key        TEXT NOT NULL UNIQUE,
          source            TEXT NOT NULL CHECK (source IN ('auto', 'pet')),
          author_pet_id     TEXT NOT NULL DEFAULT '',
          author_pet_name   TEXT NOT NULL DEFAULT '',
          topic             TEXT NOT NULL DEFAULT 'daily',
          title             TEXT NOT NULL,
          summary           TEXT NOT NULL,
          raw_excerpt       TEXT NOT NULL DEFAULT '',
          participants_json TEXT NOT NULL DEFAULT '[]',
          tags_json         TEXT NOT NULL DEFAULT '[]',
          turn_count        INTEGER NOT NULL DEFAULT 0,
          first_msg_id      INTEGER NOT NULL DEFAULT 0,
          last_msg_id       INTEGER NOT NULL DEFAULT 0,
          started_at_ms     INTEGER NOT NULL DEFAULT 0,
          ended_at_ms       INTEGER NOT NULL DEFAULT 0,
          created_at_ms     INTEGER NOT NULL,
          created_at_local  TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_duo_digests_created ON duo_digests(created_at_ms DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_duo_digests_source ON duo_digests(source, created_at_ms DESC);
        CREATE TABLE IF NOT EXISTS duo_digest_guard_ledger (
          pet_id TEXT NOT NULL,
          local_day TEXT NOT NULL,
          pet_pin_used INTEGER NOT NULL DEFAULT 0,
          second_used INTEGER NOT NULL DEFAULT 0,
          last_write_ts_ms INTEGER NOT NULL DEFAULT 0,
          consecutive_rejects INTEGER NOT NULL DEFAULT 0,
          circuit_open_until_ms INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (pet_id, local_day)
        );
      `);

      // 兼容既有数据库表幂等迁移 visible_after_ms / origin_kind
      const cols = this.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'visible_after_ms')) {
        this.db.exec('ALTER TABLE messages ADD COLUMN visible_after_ms INTEGER NOT NULL DEFAULT 0;');
      }
      if (!cols.some((c) => c.name === 'origin_kind')) {
        this.db.exec("ALTER TABLE messages ADD COLUMN origin_kind TEXT NOT NULL DEFAULT 'pet';");
      }
      for (const name of ['request_id', 'reply_to', 'retired']) {
        if (!cols.some(c => c.name === name)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${name} TEXT;`);
      }
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS sent_once ON messages(origin_pet_id,request_id) WHERE request_id IS NOT NULL');

      // 轨道三 A：duo_digests 幂等增量加列（既有历史记录与 auto 纪要默认 T2_RESONANT 零回归）
      const digestCols = new Set(
        (this.db.prepare('PRAGMA table_info(duo_digests)').all() as Array<{ name: string }>).map((c) => c.name),
      );
      const digestMigrations: Array<[string, string]> = [
        ['tier', "ALTER TABLE duo_digests ADD COLUMN tier TEXT NOT NULL DEFAULT 'T2_RESONANT';"],
        ['tag_type', "ALTER TABLE duo_digests ADD COLUMN tag_type TEXT NOT NULL DEFAULT 'general';"],
        ['source_kind', "ALTER TABLE duo_digests ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'none';"],
        ['source_ref_id', 'ALTER TABLE duo_digests ADD COLUMN source_ref_id TEXT;'],
        ['due_local_date', 'ALTER TABLE duo_digests ADD COLUMN due_local_date TEXT;'],
        ['seconded_by_pet_id', 'ALTER TABLE duo_digests ADD COLUMN seconded_by_pet_id TEXT;'],
        ['seconded_at_ms', 'ALTER TABLE duo_digests ADD COLUMN seconded_at_ms INTEGER;'],
        ['seconded_note', 'ALTER TABLE duo_digests ADD COLUMN seconded_note TEXT;'],
        ['invalidated_at_ms', 'ALTER TABLE duo_digests ADD COLUMN invalidated_at_ms INTEGER;'],
        ['superseded_by_id', 'ALTER TABLE duo_digests ADD COLUMN superseded_by_id INTEGER;'],
        ['superseded_reason', 'ALTER TABLE duo_digests ADD COLUMN superseded_reason TEXT;'],
        ['updated_at_ms', 'ALTER TABLE duo_digests ADD COLUMN updated_at_ms INTEGER NOT NULL DEFAULT 0;'],
      ];
      for (const [colName, ddl] of digestMigrations) {
        if (!digestCols.has(colName)) {
          this.db.exec(ddl);
        }
      }
      this.db.exec('UPDATE duo_digests SET updated_at_ms = created_at_ms WHERE updated_at_ms = 0;');
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_duo_digests_tier ON duo_digests(tier, updated_at_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_duo_digests_updated ON duo_digests(updated_at_ms ASC, id ASC);
      `);
      // 旧库升级：把已有主动记要按（宠物，本地日）回填到配额账本，只补缺失行，避免当日次数清零
      const legacyPinRows = this.db
        .prepare("SELECT author_pet_id AS pet_id, created_at_ms FROM duo_digests WHERE source = 'pet' AND trim(author_pet_id) != ''")
        .all() as Array<{ pet_id: string; created_at_ms: number }>;
      if (legacyPinRows.length > 0) {
        const byDay = new Map<string, { petId: string; day: string; count: number; maxTs: number }>();
        for (const r of legacyPinRows) {
          const ms = Number(r.created_at_ms);
          if (!Number.isFinite(ms) || ms <= 0) continue;
          const day = localDateKey(ms);
          const k = `${r.pet_id}\0${day}`;
          const cur = byDay.get(k) ?? { petId: r.pet_id, day, count: 0, maxTs: 0 };
          cur.count += 1;
          cur.maxTs = Math.max(cur.maxTs, ms);
          byDay.set(k, cur);
        }
        const ins = this.db.prepare(
          'INSERT OR IGNORE INTO duo_digest_guard_ledger (pet_id, local_day, pet_pin_used, last_write_ts_ms) VALUES (?, ?, ?, ?)',
        );
        for (const v of byDay.values()) ins.run(v.petId, v.day, v.count, v.maxTs);
      }
      // 清理历史上可能残留的 NULL pet_id 脏行
      this.db.exec("DELETE FROM pets WHERE pet_id IS NULL OR trim(pet_id) = '';");

      this.leaseEngine = new SharedLeaseEngine(this.db, (pid) => this.getPet(pid));
      this.coopEngine = new DuoCoopEngine(this.db);
      this.ensureDefaults();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private withImmediateTx<T>(fn: () => T): T {
    return withSqliteBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.assertPair();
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

  private clampPolicy(policy: HubPolicyOptions): Required<HubPolicyOptions> {
    return {
      maxBurstTurns: Math.min(8, Math.max(2, Number.isFinite(policy.maxBurstTurns) ? Number(policy.maxBurstTurns) : 4)),
      burstCooldownMin: Math.min(30, Math.max(5, Number.isFinite(policy.burstCooldownMin) ? Number(policy.burstCooldownMin) : 12)),
      dailyChatCap: Math.min(200, Math.max(5, Number.isFinite(policy.dailyChatCap) ? Number(policy.dailyChatCap) : 40)),
      ttsMutexMaxSec: Math.min(25, Math.max(3, Number.isFinite(policy.ttsMutexMaxSec) ? Number(policy.ttsMutexMaxSec) : 12)),
      dailyPinCap: Math.min(20, Math.max(1, Number.isFinite(policy.dailyPinCap) ? Math.floor(Number(policy.dailyPinCap)) : DIGEST_DAILY_PIN_CAP)),
      dailySecondCap: Math.min(20, Math.max(1, Number.isFinite(policy.dailySecondCap) ? Math.floor(Number(policy.dailySecondCap)) : DIGEST_SECOND_DAILY_CAP)),
      digestWriteCooldownMs: Math.min(
        3_600_000,
        Math.max(0, Number.isFinite(policy.digestWriteCooldownMs) ? Math.floor(Number(policy.digestWriteCooldownMs)) : DIGEST_WRITE_COOLDOWN_MS),
      ),
    };
  }

  updatePolicy(policy: HubPolicyOptions, nowMs: number = Date.now()): GovernanceState {
    this.policy = this.clampPolicy({ ...this.policy, ...policy });
    const gov = this.getGovernance(nowMs);
    gov.maxBurstTurns = this.policy.maxBurstTurns;
    gov.dailyChatCap = this.policy.dailyChatCap;
    this.setKv('governance', gov, nowMs);
    return gov;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore
    }
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private getKv<T>(key: string): T | null {
    const row = this.db.prepare('SELECT json FROM kv_state WHERE key = ?').get(key) as { json?: string } | undefined;
    if (!row?.json) return null;
    try {
      return JSON.parse(row.json) as T;
    } catch {
      return null;
    }
  }

  private setKv(key: string, val: unknown, nowMs: number = Date.now()): void {
    const ms = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    this.db
      .prepare('INSERT INTO kv_state (key, json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json=excluded.json, updated_at_ms=excluded.updated_at_ms')
      .run(key, JSON.stringify(val), ms);
  }

  private ensureDefaults(): void {
    const now = Date.now();
    if (!this.getKv<HouseholdState>('household')) {
      const initialHousehold: HouseholdState = {
        homeCity: '兰州',
        sharedSavings: 0,
        lastMealByPetId: '',
        lastMealTitle: '',
        lastMealAtLocal: '',
        sharedPantry: [],
        choreBoard: [
          { id: 'chore-cook', title: '轮流做晚饭', assigneePetId: '', done: false, updatedAtLocal: localIso(now) },
          { id: 'chore-clean', title: '收拾桌面与客厅', assigneePetId: '', done: false, updatedAtLocal: localIso(now) },
        ],
        fridgeNotes: [],
        updatedAtMs: now,
        updatedAtLocal: localIso(now),
      };
      this.setKv('household', initialHousehold, now);
    }
    if (!this.getKv<GovernanceState>('governance')) {
      const gov: GovernanceState = {
        floorHolderPetId: '',
        floorExpiresAtMs: 0,
        burstTurns: 0,
        maxBurstTurns: this.policy.maxBurstTurns,
        burstTopic: '',
        cooldownUntilMs: 0,
        cooldownTopic: '',
        lastMessageTsMs: 0,
        dailyCounts: {},
        dailyDate: localDateKey(now),
        dailyChatCap: this.policy.dailyChatCap,
        nextRolePetId: '',
        blockedEchoCount: 0,
        blockedRepeatCount: 0,
        ttsDelayedCount: 0,
      };
      this.setKv('governance', gov, now);
    }
  }

  assertPair(actor = ''): void {
    const ids = this.db.prepare('SELECT pet_id FROM pets LIMIT 3').all();
    if (ids.length > 2 || (actor && ids.length === 2 && !ids.some(p => p.pet_id === actor))) throw new Error(PAIR_PAUSED);
  }

  upsertPet(proj: PetProjection): PetProjection {
    return this.withImmediateTx(() => {
      this.assertPair(proj?.petId?.trim());
      return this.writePet(proj);
    });
  }

  private writePet(proj: PetProjection): PetProjection {
    const petId = typeof proj?.petId === 'string' ? proj.petId.trim() : '';
    if (!petId || petId === 'human' || petId === 'all') {
      throw new Error('请设置唯一 petId，不能留空或使用保留标识 human / all。');
    }
    const nowMs = Number.isFinite(proj.updatedAtMs) ? Math.floor(proj.updatedAtMs) : Date.now();
    const existing = this.getPet(petId);
    // 绝不让定时 syncPet 的默认值 0 或较短刷新覆盖更长进行中的 TTS 播报窗口
    const incomingTts = proj.ttsSpeakingUntilMs && proj.ttsSpeakingUntilMs > nowMs ? proj.ttsSpeakingUntilMs : 0;
    const existingTts = existing && existing.ttsSpeakingUntilMs > nowMs ? existing.ttsSpeakingUntilMs : 0;
    const effectiveTtsUntil = Math.max(incomingTts, existingTts);

    const { profileSummary: _ps, thoughts: _th, wishlist: _wl, plannedRoute: _pr, ...projBase } = proj as PetProjection & Record<string, unknown>;
    const cleanProfile = sanitizeProfileSummary(proj.profileSummary);
    const cleanThoughts = sanitizeStringList(proj.thoughts, 3, 80, 200);
    const cleanWishlist = sanitizeStringList(proj.wishlist, 20, 40, 300);
    const cleanRoute = sanitizePlannedRouteProjection(proj.plannedRoute);
    const normalized: PetProjection = {
      ...(projBase as PetProjection),
      petId,
      petName: String(proj.petName || petId).trim(),
      wakeTier: normalizeWakeTier(proj.wakeTier),
      ttsSpeakingUntilMs: effectiveTtsUntil,
      updatedAtMs: nowMs,
      updatedAtLocal: proj.updatedAtLocal || localIso(nowMs),
      ...(cleanProfile ? { profileSummary: cleanProfile } : {}),
      ...(cleanThoughts.length ? { thoughts: cleanThoughts } : {}),
      ...(cleanWishlist.length ? { wishlist: cleanWishlist } : {}),
      ...(cleanRoute !== undefined
        ? { plannedRoute: cleanRoute }
        : (proj.plannedRoute === null ? { plannedRoute: null } : {})),
    };
    this.db
      .prepare('INSERT INTO pets (pet_id, json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(pet_id) DO UPDATE SET json=excluded.json, updated_at_ms=excluded.updated_at_ms')
      .run(normalized.petId, JSON.stringify(normalized), normalized.updatedAtMs);
    return normalized;
  }

  listPets(maxAgeMs?: number, nowMs: number = Date.now()): PetProjection[] {
    const rows = this.db.prepare("SELECT json FROM pets WHERE pet_id IS NOT NULL AND trim(pet_id) != '' ORDER BY updated_at_ms DESC, pet_id ASC").all() as Array<{ json: string }>;
    const all = rows.map((r) => JSON.parse(r.json) as PetProjection);
    if (maxAgeMs === undefined) return all;
    return all.filter((p) => nowMs - p.updatedAtMs <= maxAgeMs);
  }

  getPet(petId: string): PetProjection | null {
    if (!petId) return null;
    const row = this.db.prepare('SELECT json FROM pets WHERE pet_id = ?').get(petId) as { json?: string } | undefined;
    return row?.json ? (JSON.parse(row.json) as PetProjection) : null;
  }

  getGovernance(nowMs: number = Date.now()): GovernanceState {
    const gov = this.getKv<GovernanceState>('governance')!;
    const today = localDateKey(nowMs);
    let dirty = false;
    // 自然跨日才重置日额；本机时钟回拨冻结期间禁止跨日重置（防把时钟拨回昨天无限刷日额）
    if (!this.clockFrozen && (gov.dailyDate !== today || gov.digestDailyDate !== today)) {
      if (gov.dailyDate !== today) {
        gov.dailyDate = today;
        gov.dailyCounts = {};
      }
      if (gov.digestDailyDate !== today) {
        gov.digestDailyDate = today;
        gov.digestDailyCounts = {};
      }
      dirty = true;
    }
    // 冷却期一旦自然到期，立刻自动清零 burstTurns，解决 burstCooldownMin<10 分钟时的二次死锁
    if (!this.clockFrozen && gov.cooldownUntilMs > 0 && gov.cooldownUntilMs <= nowMs) {
      gov.cooldownUntilMs = 0;
      gov.cooldownTopic = '';
      gov.burstTurns = 0;
      gov.floorHolderPetId = '';
      gov.floorExpiresAtMs = 0;
      dirty = true;
    }
    gov.maxBurstTurns = this.policy.maxBurstTurns;
    gov.dailyChatCap = this.policy.dailyChatCap;
    if (dirty) this.setKv('governance', gov, nowMs);
    return gov;
  }

  removePet(petId: string): boolean {
    const clean = typeof petId === 'string' ? petId.trim() : '';
    if (!clean) return false;
    return this.withImmediateTx(() => {
      const res = this.db.prepare('DELETE FROM pets WHERE pet_id = ?').run(clean);
      if (res.changes) this.db.prepare("UPDATE messages SET retired='yes' WHERE origin_pet_id=? OR target_pet_id=?").run(clean, clean);
      return Number(res.changes) > 0;
    });
  }

  setPetWakeTier(petId: string, wakeTier: unknown): PetProjection | null {
    const clean = assertNonEmptyPetId(petId);
    const pet = this.getPet(clean);
    if (!pet) return null;
    pet.wakeTier = normalizeWakeTier(wakeTier);
    return this.upsertPet(pet);
  }

  setTtsSpeaking(petId: string, speaking: boolean, durationMs: number = 10_000, nowMs: number = Date.now()): PetProjection | null {
    const clean = assertNonEmptyPetId(petId);
    const pet = this.getPet(clean);
    if (!pet) return null;
    const safeDur = Number.isFinite(durationMs) ? durationMs : 10_000;
    pet.ttsSpeakingUntilMs = speaking ? nowMs + Math.min(this.policy.ttsMutexMaxSec * 1000, Math.max(1000, safeDur)) : 0;
    // 只更新 JSON 内 TTS 到期时间，严禁刷新 updated_at_ms 伪造在线心跳
    this.db
      .prepare('UPDATE pets SET json = ? WHERE pet_id = ?')
      .run(JSON.stringify(pet), pet.petId);
    return pet;
  }

  resetBurstCooldown(
    nowMs: number = Date.now(),
    opts: { saveDigest?: boolean; reason?: 'human_reset' | 'manual_close' } = {},
  ): GovernanceState & { digest?: DuoDigest | null } {
    return this.withImmediateTx(() => {
      const gov = this.getGovernance(nowMs);
      // 先收束本轮再清零冷却，避免 2-3 轮的连麦永远等不到纪要
      const digest = opts.saveDigest === false ? null : this.tryAutoDigestBurstInTx(opts.reason === 'manual_close' ? 'manual_close' : 'human_reset', undefined, nowMs, gov);
      gov.burstTurns = 0;
      gov.burstTopic = '';
      gov.cooldownUntilMs = 0;
      gov.cooldownTopic = '';
      gov.floorHolderPetId = '';
      gov.floorExpiresAtMs = 0;
      this.setKv('governance', gov, nowMs);
      return digest ? { ...gov, digest } : gov;
    });
  }

  /**
   * 自动收束（0 LLM 纯规则）：把 lastDigestMsgId 之后的连麦收束为一条 source='auto' 纪要，
   * 有效轮次 < 2 不生成；human_reset / manual_close 时仍推进游标。须在事务内调用。
   */
  tryAutoDigestBurstInTx(reason: DigestReason, topicHint: string | undefined, ms: number, gov: GovernanceState = this.getGovernance(ms)): DuoDigest | null {
    const since = gov.lastDigestMsgId ?? 0;
    // 游标久未推进时可积压 >24 条：先取最新 24 条再按时间正序，保证新连麦不被旧历史挤掉
    const rows = this.db
      .prepare("SELECT * FROM (SELECT id, origin_pet_id, origin_pet_name, origin_kind, topic, text, ts_ms FROM messages WHERE scope = 'room' AND id > ? ORDER BY id DESC LIMIT 24) sub ORDER BY id ASC")
      .all(since) as Array<{ id: number; origin_pet_id: string; origin_pet_name: string; origin_kind?: string; topic: string; text: string; ts_ms: number }>;
    const { draft, lastMsgId } = buildAutoDigestDraft(
      rows.map((r) => ({
        id: Number(r.id),
        originPetId: String(r.origin_pet_id),
        originPetName: String(r.origin_pet_name),
        originKind: r.origin_kind === 'human' ? 'human' : 'pet',
        topic: String(r.topic),
        text: String(r.text),
        tsMs: Number(r.ts_ms),
      })),
      { reason, topicHint, nowMs: ms },
    );
    if (!draft) {
      if (lastMsgId > since && (reason === 'human_reset' || reason === 'manual_close')) {
        gov.lastDigestMsgId = lastMsgId;
        this.setKv('governance', gov, ms);
      }
      return null;
    }
    const updatedAtMs = this.nextDigestUpdatedAtMs(ms);
    const inserted = this.db
      .prepare(`
        INSERT INTO duo_digests (
          digest_key, source, tier, tag_type, source_kind, author_pet_id, author_pet_name, topic, title, summary, raw_excerpt,
          participants_json, tags_json, turn_count, first_msg_id, last_msg_id,
          started_at_ms, ended_at_ms, created_at_ms, created_at_local, updated_at_ms
        ) VALUES (?, 'auto', 'T2_RESONANT', 'general', 'none', '', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(digest_key) DO NOTHING RETURNING id
      `)
      .get(
        draft.digestKey, draft.topic, draft.title, draft.summary, draft.rawExcerpt,
        JSON.stringify(draft.participants), JSON.stringify(draft.tags), draft.turnCount,
        draft.firstMsgId, draft.lastMsgId, draft.startedAtMs, draft.endedAtMs, draft.createdAtMs, draft.createdAtLocal, updatedAtMs,
      ) as { id?: number } | undefined;
    // 游标推进到连续段末尾：段内被剔除的空消息/复读一并视为已消费
    gov.lastDigestMsgId = lastMsgId;
    this.setKv('governance', gov, ms);
    return inserted ? { ...draft, id: Number(inserted.id), updatedAtMs } : null;
  }

  /** 每 tick 静默检查：连麦 >= 2 轮且已静默 10 分钟则懒触发收束并归零 burstTurns。 */
  tickSilenceCheck(nowMs: number = Date.now()): DuoDigest | null {
    if (this.clockFrozen) return null;
    if (!this.isSilenceDigestDue(nowMs)) return null;
    return this.withImmediateTx(() => {
      const cur = this.getGovernance(nowMs);
      // 事务内按最新治理态复检，避免与并发重置重复收束
      if (!this.isSilenceDigestDue(nowMs, cur)) return null;
      const digest = this.tryAutoDigestBurstInTx('silence_timeout', cur.burstTopic, nowMs, cur);
      cur.burstTurns = 0;
      cur.burstTopic = '';
      this.setKv('governance', cur, nowMs);
      return digest;
    });
  }

  private isSilenceDigestDue(nowMs: number, gov: GovernanceState = this.getGovernance(nowMs)): boolean {
    return gov.burstTurns >= 2 && gov.lastMessageTsMs > 0 && nowMs - gov.lastMessageTsMs > 10 * 60_000;
  }

  private nextDigestUpdatedAtMs(nowMs: number): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(updated_at_ms), 0) AS m FROM duo_digests').get() as { m: number };
    return Math.max(Math.floor(nowMs), Number(row.m) + 1);
  }

  private isValidLocalDate(raw: string): boolean {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if (!m) return false;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
    const dt = new Date(y, mo - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
  }

  private resolveDigestLocalDay(ms: number, gov: GovernanceState): string {
    return this.clockFrozen ? (gov.digestDailyDate || localDateKey(ms)) : localDateKey(ms);
  }

  private getGuardStateInTx(petId: string, localDay: string): {
    petPinUsed: number;
    secondUsed: number;
    lastWriteTsMs: number;
    consecutiveRejects: number;
    circuitOpenUntilMs: number;
  } {
    this.db
      .prepare('INSERT OR IGNORE INTO duo_digest_guard_ledger (pet_id, local_day) VALUES (?, ?)')
      .run(petId, localDay);
    const todayRow = this.db
      .prepare('SELECT pet_pin_used, second_used, last_write_ts_ms, consecutive_rejects, circuit_open_until_ms FROM duo_digest_guard_ledger WHERE pet_id = ? AND local_day = ?')
      .get(petId, localDay) as {
        pet_pin_used: number;
        second_used: number;
        last_write_ts_ms: number;
        consecutive_rejects: number;
        circuit_open_until_ms: number;
      };
    const crossDay = this.db
      .prepare('SELECT COALESCE(MAX(last_write_ts_ms), 0) AS max_last_write, COALESCE(MAX(circuit_open_until_ms), 0) AS max_circuit_until FROM duo_digest_guard_ledger WHERE pet_id = ?')
      .get(petId) as { max_last_write: number; max_circuit_until: number };
    return {
      petPinUsed: Number(todayRow.pet_pin_used),
      secondUsed: Number(todayRow.second_used),
      lastWriteTsMs: Math.max(Number(todayRow.last_write_ts_ms), Number(crossDay.max_last_write)),
      consecutiveRejects: Number(todayRow.consecutive_rejects),
      circuitOpenUntilMs: Math.max(Number(todayRow.circuit_open_until_ms), Number(crossDay.max_circuit_until)),
    };
  }

  private recordGuardRejectInTx(
    petId: string,
    localDay: string,
    ms: number,
  ): { consecutiveRejects: number; circuitOpened: boolean; circuitOpenUntilMs: number } {
    this.db
      .prepare('INSERT OR IGNORE INTO duo_digest_guard_ledger (pet_id, local_day) VALUES (?, ?)')
      .run(petId, localDay);
    const cur = this.db
      .prepare('SELECT consecutive_rejects, circuit_open_until_ms FROM duo_digest_guard_ledger WHERE pet_id = ? AND local_day = ?')
      .get(petId, localDay) as { consecutive_rejects: number; circuit_open_until_ms: number };
    // 60 分钟熔断自然到期后先清零旧连续失败计数再 +1，避免到期后 1 次失败即立刻再次锁死 60 分钟
    const expiredCircuit = Number(cur.circuit_open_until_ms) > 0 && Number(cur.circuit_open_until_ms) <= ms;
    const baseRejects = expiredCircuit ? 0 : Number(cur.consecutive_rejects);
    const nextRejects = baseRejects + 1;
    const circuitOpened = nextRejects >= DIGEST_CIRCUIT_FAIL_THRESHOLD;
    const circuitUntil = circuitOpened
      ? ms + DIGEST_CIRCUIT_OPEN_MS
      : (expiredCircuit ? 0 : Number(cur.circuit_open_until_ms));
    this.db
      .prepare('UPDATE duo_digest_guard_ledger SET consecutive_rejects = ?, circuit_open_until_ms = ? WHERE pet_id = ? AND local_day = ?')
      .run(nextRejects, circuitUntil, petId, localDay);
    if (expiredCircuit) {
      this.db
        .prepare('UPDATE duo_digest_guard_ledger SET circuit_open_until_ms = 0 WHERE pet_id = ? AND circuit_open_until_ms <= ?')
        .run(petId, ms);
    }
    return { consecutiveRejects: nextRejects, circuitOpened, circuitOpenUntilMs: circuitUntil };
  }

  private resetGuardRejectsInTx(petId: string, localDay: string, ms: number): void {
    this.db
      .prepare('INSERT OR IGNORE INTO duo_digest_guard_ledger (pet_id, local_day) VALUES (?, ?)')
      .run(petId, localDay);
    this.db
      .prepare('UPDATE duo_digest_guard_ledger SET consecutive_rejects = 0, circuit_open_until_ms = 0 WHERE pet_id = ? AND local_day = ?')
      .run(petId, localDay);
    this.db
      .prepare('UPDATE duo_digest_guard_ledger SET circuit_open_until_ms = 0 WHERE pet_id = ? AND circuit_open_until_ms <= ?')
      .run(petId, ms);
  }

  private verifyProvenanceInTx(petId: string, sourceKind: DigestSourceKind, sourceRefId: string, nowMs: number): boolean {
    if (sourceKind === 'none') return true;
    if (!sourceRefId) return false;
    if (sourceKind === 'messages') {
      const isIntId = /^\d+$/.test(sourceRefId);
      const row = (isIntId
        ? this.db
            .prepare('SELECT id, event_id, origin_pet_id, target_pet_id, scope FROM messages WHERE event_id = ? OR id = ? LIMIT 1')
            .get(sourceRefId, Number(sourceRefId))
        : this.db
            .prepare('SELECT id, event_id, origin_pet_id, target_pet_id, scope FROM messages WHERE event_id = ? LIMIT 1')
            .get(sourceRefId)) as {
        id: number;
        event_id: string;
        origin_pet_id: string;
        target_pet_id: string;
        scope: string;
      } | undefined;
      if (!row) return false;
      // 与 queryInbox 统一可见性口径：仅允许本人发出、定向发给本人、或全员/未定向广播消息，严禁跨宠私聊越权溯源
      return (
        row.origin_pet_id === petId
        || row.target_pet_id === petId
        || row.target_pet_id === 'all'
        || row.target_pet_id === ''
      );
    }
    if (sourceKind === 'fridge') {
      const h = this.getHousehold();
      const notes = Array.isArray(h?.fridgeNotes) ? h.fridgeNotes : [];
      const hit = notes.find((n) => n.id === sourceRefId);
      if (!hit) return false;
      if (!this.clockFrozen && isExpiredFridgeNote(hit, nowMs)) return false;
      return (
        hit.targetPetId === 'all'
        || hit.targetPetId === petId
        || (hit.authorKind !== 'human' && hit.authorPetId === petId)
      );
    }
    if (sourceKind === 'lease') {
      const row = this.db
        .prepare('SELECT lease_id, proposer_pet_id, partner_pet_id FROM shared_leases WHERE lease_id = ? LIMIT 1')
        .get(sourceRefId) as { lease_id: string; proposer_pet_id: string; partner_pet_id: string } | undefined;
      if (!row) return false;
      return row.proposer_pet_id === petId || row.partner_pet_id === petId;
    }
    return false;
  }

  private getDigestByIdOrKeyInTx(digestId?: number, digestKey?: string): Record<string, unknown> | undefined {
    const sqlBase = `
      SELECT d.*, s.digest_key AS superseded_by_digest_key
      FROM duo_digests d
      LEFT JOIN duo_digests s ON s.id = d.superseded_by_id
    `;
    if (typeof digestId === 'number' && Number.isInteger(digestId) && digestId > 0) {
      return this.db.prepare(`${sqlBase} WHERE d.id = ?`).get(digestId) as Record<string, unknown> | undefined;
    }
    if (typeof digestKey === 'string' && digestKey.trim()) {
      return this.db.prepare(`${sqlBase} WHERE d.digest_key = ?`).get(digestKey.trim()) as Record<string, unknown> | undefined;
    }
    return undefined;
  }

  private rowToDigest(r: Record<string, unknown>): DuoDigest {
    const rawTier = String(r.tier || '');
    const tier: DigestTier = rawTier === 'T1_CANDIDATE' || rawTier === 'T2_RESONANT' || rawTier === 'SUPERSEDED'
      ? rawTier
      : 'T2_RESONANT';
    const rawTagType = String(r.tag_type || 'general');
    const tagType: DigestTagType = (DIGEST_TAG_TYPES as readonly string[]).includes(rawTagType)
      ? (rawTagType as DigestTagType)
      : 'general';
    const rawSourceKind = String(r.source_kind || 'none');
    const sourceKind: DigestSourceKind = (DIGEST_SOURCE_KINDS as readonly string[]).includes(rawSourceKind)
      ? (rawSourceKind as DigestSourceKind)
      : 'none';
    const createdAtMs = Number(r.created_at_ms);
    const updatedAtMs = Number(r.updated_at_ms) || createdAtMs;
    return {
      id: Number(r.id),
      digestKey: String(r.digest_key),
      source: r.source as 'auto' | 'pet',
      tier,
      tagType,
      sourceKind,
      sourceRefId: r.source_ref_id != null && String(r.source_ref_id).trim() ? String(r.source_ref_id) : null,
      dueLocalDate: r.due_local_date != null && String(r.due_local_date).trim() ? String(r.due_local_date) : null,
      secondedByPetId: r.seconded_by_pet_id != null && String(r.seconded_by_pet_id).trim() ? String(r.seconded_by_pet_id) : null,
      secondedAtMs: r.seconded_at_ms != null ? Number(r.seconded_at_ms) : null,
      secondedNote: r.seconded_note != null && String(r.seconded_note).trim() ? String(r.seconded_note) : null,
      invalidatedAtMs: r.invalidated_at_ms != null ? Number(r.invalidated_at_ms) : null,
      supersededById: r.superseded_by_id != null ? Number(r.superseded_by_id) : null,
      ...(r.superseded_by_digest_key != null ? { supersededByDigestKey: String(r.superseded_by_digest_key) } : {}),
      ...(r.superseded_reason != null && String(r.superseded_reason).trim() ? { supersededReason: String(r.superseded_reason) } : {}),
      updatedAtMs,
      authorPetId: String(r.author_pet_id),
      authorPetName: String(r.author_pet_name),
      topic: String(r.topic),
      title: String(r.title),
      summary: String(r.summary),
      rawExcerpt: String(r.raw_excerpt),
      participants: JSON.parse(String(r.participants_json || '[]')) as string[],
      tags: JSON.parse(String(r.tags_json || '[]')) as string[],
      turnCount: Number(r.turn_count),
      firstMsgId: Number(r.first_msg_id),
      lastMsgId: Number(r.last_msg_id),
      startedAtMs: Number(r.started_at_ms),
      endedAtMs: Number(r.ended_at_ms),
      createdAtMs,
      createdAtLocal: String(r.created_at_local),
    };
  }

  listDigests(opts: DigestQueryOptions = {}): DigestListResult {
    const limit = Math.min(50, Math.max(1, Math.floor(Number(opts.limit) || 20)));
    const where: string[] = [];
    const params: Array<string | number> = [];
    const useUpdatedCursor = Number.isFinite(opts.updatedAfterMs) && Number(opts.updatedAfterMs) >= 0;
    if (useUpdatedCursor) {
      where.push('d.updated_at_ms > ?');
      params.push(Math.floor(Number(opts.updatedAfterMs)));
    } else if (Number.isFinite(opts.afterId) && Number(opts.afterId) >= 0) {
      where.push('d.id > ?');
      params.push(Math.floor(Number(opts.afterId)));
    } else if (Number.isFinite(opts.beforeId) && Number(opts.beforeId) > 0) {
      where.push('d.id < ?');
      params.push(Math.floor(Number(opts.beforeId)));
    }
    if (opts.keyword && String(opts.keyword).trim()) {
      const kw = `%${clipUtf16(String(opts.keyword).trim(), 60).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(d.title LIKE ? ESCAPE '\\' OR d.summary LIKE ? ESCAPE '\\')");
      params.push(kw, kw);
    }
    if (opts.source === 'auto' || opts.source === 'pet') {
      where.push('d.source = ?');
      params.push(opts.source);
    }
    if (opts.filter === 'pending_second') {
      where.push("d.tier = 'T1_CANDIDATE'");
    } else if (opts.filter === 'resonant') {
      where.push("d.tier = 'T2_RESONANT'");
    } else if (opts.filter === 'superseded') {
      where.push("d.tier = 'SUPERSEDED'");
    } else if (opts.tier === 'T1_CANDIDATE' || opts.tier === 'T2_RESONANT' || opts.tier === 'SUPERSEDED') {
      where.push('d.tier = ?');
      params.push(opts.tier);
    }
    if (opts.excludeAuthorPetId && String(opts.excludeAuthorPetId).trim()) {
      where.push('d.author_pet_id != ?');
      params.push(String(opts.excludeAuthorPetId).trim());
    }
    if (opts.tag && String(opts.tag).trim()) {
      where.push('EXISTS (SELECT 1 FROM json_each(d.tags_json) WHERE value = ?)');
      params.push(digestTag(opts.tag));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const asc = useUpdatedCursor || where.includes('d.id > ?');
    const orderSql = useUpdatedCursor
      ? 'ORDER BY d.updated_at_ms ASC, d.id ASC'
      : `ORDER BY d.id ${asc ? 'ASC' : 'DESC'}`;
    const rows = this.db
      .prepare(`
        SELECT d.*, s.digest_key AS superseded_by_digest_key
        FROM duo_digests d
        LEFT JOIN duo_digests s ON s.id = d.superseded_by_id
        ${whereSql} ${orderSql} LIMIT ?
      `)
      .all(...params, limit) as Array<Record<string, unknown>>;
    const items = rows.map((r) => this.rowToDigest(r));
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM duo_digests d ${whereSql}`).get(...params) as { n: number }).n;
    const latestRow = this.db
      .prepare('SELECT COALESCE(MAX(id), 0) AS m, COALESCE(MAX(updated_at_ms), 0) AS u FROM duo_digests')
      .get() as { m: number; u: number };
    return {
      items,
      nextBeforeId: !asc && items.length >= limit ? items[items.length - 1].id : null,
      latestDigestId: Number(latestRow.m),
      latestDigestUpdatedAtMs: Number(latestRow.u),
      total: Number(total),
    };
  }

  saveDigest(req: DigestSaveRequest, nowMs: number = Date.now()): DigestSaveResult {
    const outcome = this.withImmediateTx((): { ok: true; data: DigestSaveResult } | { ok: false; error: string } => {
      const petId = assertNonEmptyPetId(req?.petId, 'petId');
      const petName = clipUtf16(String(req.petName || petId).trim(), 32) || petId;
      const ms = Math.floor(nowMs);
      const gov = this.getGovernance(ms);
      const localDay = this.resolveDigestLocalDay(ms, gov);
      const guard = this.getGuardStateInTx(petId, localDay);

      if (guard.circuitOpenUntilMs > ms) {
        return {
          ok: false,
          error: `E_CIRCUIT_OPEN 连续校验失败触发写入熔断，请于 ${localIso(guard.circuitOpenUntilMs)} 后再试。`,
        };
      }

      const failAndRecord = (code: string, message: string): { ok: false; error: string } => {
        const rec = this.recordGuardRejectInTx(petId, localDay, ms);
        const suffix = rec.circuitOpened
          ? `（已连续 ${rec.consecutiveRejects} 次校验拒收，触发 60 分钟写入熔断 E_CIRCUIT_OPEN 至 ${localIso(rec.circuitOpenUntilMs)}）`
          : '';
        return { ok: false, error: `${code} ${message}${suffix}` };
      };

      const rawSourceKind = String(req.source_kind ?? req.sourceKind ?? 'none').trim().toLowerCase() || 'none';
      const META_PIN_FORBIDDEN_KINDS = new Set([
        'duo_digest',
        'duo_digests',
        'digest',
        'digests',
        'memory',
        'memories',
        'keepsake',
        'keepsake_memory',
        'keepsake-memory',
      ]);
      if (META_PIN_FORBIDDEN_KINDS.has(rawSourceKind)) {
        return failAndRecord('E_META_PIN_FORBIDDEN', `禁止引用 ${rawSourceKind} 作为记忆来源（防止套娃递归）。`);
      }
      if (!(DIGEST_SOURCE_KINDS as readonly string[]).includes(rawSourceKind)) {
        return failAndRecord('E_INVALID_SOURCE_KIND', `source_kind 仅允许 messages / fridge / lease / none，收到：${rawSourceKind}。`);
      }
      const sourceKind = rawSourceKind as DigestSourceKind;

      const rawTagType = String(req.tag_type ?? req.tagType ?? 'general').trim().toLowerCase() || 'general';
      if (!(DIGEST_TAG_TYPES as readonly string[]).includes(rawTagType)) {
        return failAndRecord('E_INVALID_TAG_TYPE', `tag_type 不在允许范围（promise / preference / milestone / inside_joke / emotion_note / general）：${rawTagType}。`);
      }
      const tagType = rawTagType as DigestTagType;

      const rawDue = String(req.due_local_date ?? req.dueLocalDate ?? '').trim();
      let dueLocalDate: string | null = null;
      if (rawDue) {
        if (tagType !== 'promise') {
          return failAndRecord('E_INVALID_DUE_DATE', '仅 tag_type="promise" 时允许填写 due_local_date。');
        }
        if (!this.isValidLocalDate(rawDue)) {
          return failAndRecord('E_INVALID_DUE_DATE', `due_local_date 必须为合法的 YYYY-MM-DD 日期，收到：${rawDue}。`);
        }
        dueLocalDate = rawDue;
      }

      const rawRefId = String(req.source_ref_id ?? req.sourceRefId ?? '').trim().slice(0, 100);
      let sourceRefId: string | null = null;
      if (sourceKind !== 'none') {
        if (!rawRefId) {
          return failAndRecord('E_PROVENANCE_REQUIRED', `当 source_kind="${sourceKind}" 时必须提供有效的 source_ref_id。`);
        }
        if (!this.verifyProvenanceInTx(petId, sourceKind, rawRefId, ms)) {
          return failAndRecord('E_PROVENANCE_NOT_FOUND', `未找到可溯源的 ${sourceKind} 记录（${rawRefId}）或当前桌宠无可见权。`);
        }
        sourceRefId = rawRefId;
      }

      const digestKey = String(req.digestKey ?? '').trim().slice(0, 100);
      const dup = digestKey ? this.getDigestByIdOrKeyInTx(undefined, digestKey) : undefined;
      if (dup) {
        return {
          ok: true,
          data: {
            digest: this.rowToDigest(dup),
            created: false,
            dailyUsed: guard.petPinUsed,
            dailyCap: this.policy.dailyPinCap,
          },
        };
      }

      const summary = clipChars(sanitizeFridgeText(req.summary), FRIDGE_TEXT_MAX);
      if (!summary) {
        return { ok: false, error: 'VALIDATION_ERROR 纪要摘要不能为空。' };
      }

      if (guard.petPinUsed >= this.policy.dailyPinCap) {
        return failAndRecord(
          'DIGEST_DAILY_CAP',
          `(E_DAILY_PIN_CAP) 今日主动记要已达 ${this.policy.dailyPinCap} 条上限，请明天再记。`,
        );
      }

      if (
        this.policy.digestWriteCooldownMs > 0
        && guard.lastWriteTsMs > 0
        && ms - guard.lastWriteTsMs < this.policy.digestWriteCooldownMs
      ) {
        const remainSec = Math.ceil((this.policy.digestWriteCooldownMs - (ms - guard.lastWriteTsMs)) / 1000);
        return failAndRecord(
          'E_WRITE_COOLDOWN',
          `两次主动记要需间隔冷却期，请约 ${remainSec} 秒后再试。`,
        );
      }

      const topic = clipChars(sanitizeFridgeText(req.topic) || 'daily', 40);
      const tags = [...new Set((Array.isArray(req.tags) ? req.tags : ['双宠同居', topicZhLabel(topic), '桌宠手记']).map(digestTag).filter(Boolean))].slice(0, 6);
      const updatedAtMs = this.nextDigestUpdatedAtMs(ms);
      const info = this.db
        .prepare(`
          INSERT INTO duo_digests (
            digest_key, source, tier, tag_type, source_kind, source_ref_id, due_local_date,
            author_pet_id, author_pet_name, topic, title, summary, raw_excerpt,
            participants_json, tags_json, created_at_ms, created_at_local, updated_at_ms
          ) VALUES (?, 'pet', 'T1_CANDIDATE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          digestKey || `pet:${petId}:${ms}-${randomUUID().slice(0, 6)}`,
          tagType,
          sourceKind,
          sourceRefId,
          dueLocalDate,
          petId,
          petName,
          topic,
          clipChars(sanitizeFridgeText(req.title) || `${petName}的手记`, 40),
          summary,
          clipChars(sanitizeDigestExcerpt(req.rawExcerpt), 550),
          JSON.stringify([...new Set((Array.isArray(req.participants) ? req.participants : []).map((p) => clipChars(sanitizeFridgeText(p), 32)).filter(Boolean))].slice(0, 4)),
          JSON.stringify(tags),
          ms,
          localIso(ms),
          updatedAtMs,
        );
      const nextUsed = guard.petPinUsed + 1;
      this.db
        .prepare(`
          UPDATE duo_digest_guard_ledger
          SET pet_pin_used = ?, last_write_ts_ms = ?, consecutive_rejects = 0, circuit_open_until_ms = 0
          WHERE pet_id = ? AND local_day = ?
        `)
        .run(nextUsed, ms, petId, localDay);
      this.db
        .prepare('UPDATE duo_digest_guard_ledger SET circuit_open_until_ms = 0 WHERE pet_id = ? AND circuit_open_until_ms <= ?')
        .run(petId, ms);
      gov.digestDailyCounts = { ...(gov.digestDailyCounts ?? {}), [petId]: nextUsed };
      this.setKv('governance', gov, ms);
      const row = this.getDigestByIdOrKeyInTx(Number(info.lastInsertRowid));
      return {
        ok: true,
        data: {
          digest: this.rowToDigest(row!),
          created: true,
          dailyUsed: nextUsed,
          dailyCap: this.policy.dailyPinCap,
        },
      };
    });
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.data;
  }

  secondDigest(req: DigestSecondRequest, nowMs: number = Date.now()): DigestSecondResult {
    const outcome = this.withImmediateTx((): { ok: true; data: DigestSecondResult } | { ok: false; error: string } => {
      const petId = assertNonEmptyPetId(req?.petId, 'petId');
      const petName = clipUtf16(String(req.petName || '').trim(), 32);
      const ms = Math.floor(nowMs);
      const gov = this.getGovernance(ms);
      const localDay = this.resolveDigestLocalDay(ms, gov);
      const guard = this.getGuardStateInTx(petId, localDay);

      if (guard.circuitOpenUntilMs > ms) {
        return {
          ok: false,
          error: `E_CIRCUIT_OPEN 连续校验失败触发写入熔断，请于 ${localIso(guard.circuitOpenUntilMs)} 后再试。`,
        };
      }

      const failAndRecord = (code: string, message: string): { ok: false; error: string } => {
        const rec = this.recordGuardRejectInTx(petId, localDay, ms);
        const suffix = rec.circuitOpened
          ? `（已连续 ${rec.consecutiveRejects} 次校验拒收，触发 60 分钟写入熔断 E_CIRCUIT_OPEN 至 ${localIso(rec.circuitOpenUntilMs)}）`
          : '';
        return { ok: false, error: `${code} ${message}${suffix}` };
      };

      const rawId = req.digest_id ?? req.digestId;
      const digestId = typeof rawId === 'number' && Number.isInteger(rawId) && rawId > 0 ? rawId : undefined;
      const digestKey = String(req.digest_key ?? req.digestKey ?? '').trim().slice(0, 100) || undefined;
      if (!digestId && !digestKey) {
        return { ok: false, error: 'VALIDATION_ERROR 附议必须提供 digest_id 或 digest_key。' };
      }
      const row = this.getDigestByIdOrKeyInTx(digestId, digestKey);
      if (!row) {
        return { ok: false, error: `E_DIGEST_NOT_FOUND 未找到目标同居纪要（${digestId ?? digestKey}）。` };
      }

      const registeredPets = this.listPets();
      // 已有登记名册时只允许已登记室友身份附议（保留无名册的纯 Store 单测/旧用法）
      if (registeredPets.length > 0 && !registeredPets.some((p) => p.petId === petId)) {
        return failAndRecord('E_UNREGISTERED_PET', '附议者身份未在本机 Hub 登记，不能作为室友附议共鸣。');
      }

      const authorPetId = String(row.author_pet_id || '');
      if (authorPetId === petId) {
        return failAndRecord('E_SELF_SECOND_FORBIDDEN', '不能附议自己发起的记忆便签，须由室友独立共鸣确认。');
      }

      const currentTier = String(row.tier || 'T2_RESONANT');
      if (currentTier !== 'T1_CANDIDATE') {
        return {
          ok: false,
          error: `E_INVALID_TIER_TRANSITION 仅待室友共鸣的候选便签可附议，当前状态为 ${currentTier}。`,
        };
      }

      if (guard.secondUsed >= this.policy.dailySecondCap) {
        return failAndRecord('E_DAILY_SECOND_CAP', `今日附议共鸣已达 ${this.policy.dailySecondCap} 次上限，请明天再附议。`);
      }

      const rawNote = req.seconded_note ?? req.secondedNote;
      const cleanNote = rawNote !== undefined && rawNote !== null
        ? clipChars(sanitizeFridgeText(rawNote), DIGEST_SECOND_NOTE_MAX) || null
        : null;
      const participants = JSON.parse(String(row.participants_json || '[]')) as string[];
      if (petName && !participants.includes(petName) && participants.length < 4) {
        participants.push(petName);
      }
      const updatedAtMs = this.nextDigestUpdatedAtMs(ms);
      this.db
        .prepare(`
          UPDATE duo_digests
          SET tier = 'T2_RESONANT',
              seconded_by_pet_id = ?,
              seconded_at_ms = ?,
              seconded_note = ?,
              participants_json = ?,
              updated_at_ms = ?
          WHERE id = ?
        `)
        .run(petId, ms, cleanNote, JSON.stringify(participants), updatedAtMs, Number(row.id));

      const nextSecondUsed = guard.secondUsed + 1;
      this.db
        .prepare(`
          UPDATE duo_digest_guard_ledger
          SET second_used = ?, consecutive_rejects = 0, circuit_open_until_ms = 0
          WHERE pet_id = ? AND local_day = ?
        `)
        .run(nextSecondUsed, petId, localDay);
      this.db
        .prepare('UPDATE duo_digest_guard_ledger SET circuit_open_until_ms = 0 WHERE pet_id = ? AND circuit_open_until_ms <= ?')
        .run(petId, ms);

      const updated = this.getDigestByIdOrKeyInTx(Number(row.id));
      return {
        ok: true,
        data: {
          digest: this.rowToDigest(updated!),
          dailyUsed: nextSecondUsed,
          dailyCap: this.policy.dailySecondCap,
        },
      };
    });
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.data;
  }

  supersedeDigest(req: DigestSupersedeRequest, nowMs: number = Date.now()): DigestSupersedeResult {
    const outcome = this.withImmediateTx((): { ok: true; data: DigestSupersedeResult } | { ok: false; error: string } => {
      const petId = assertNonEmptyPetId(req?.petId, 'petId');
      const ms = Math.floor(nowMs);
      const gov = this.getGovernance(ms);
      const localDay = this.resolveDigestLocalDay(ms, gov);
      const guard = this.getGuardStateInTx(petId, localDay);

      if (guard.circuitOpenUntilMs > ms) {
        return {
          ok: false,
          error: `E_CIRCUIT_OPEN 连续校验失败触发写入熔断，请于 ${localIso(guard.circuitOpenUntilMs)} 后再试。`,
        };
      }

      const rawId = req.digest_id ?? req.digestId;
      const digestId = typeof rawId === 'number' && Number.isInteger(rawId) && rawId > 0 ? rawId : undefined;
      const digestKey = String(req.digest_key ?? req.digestKey ?? '').trim().slice(0, 100) || undefined;
      if (!digestId && !digestKey) {
        return { ok: false, error: 'VALIDATION_ERROR 软失效必须提供 digest_id 或 digest_key。' };
      }
      const row = this.getDigestByIdOrKeyInTx(digestId, digestKey);
      if (!row) {
        return { ok: false, error: `E_DIGEST_NOT_FOUND 未找到目标同居纪要（${digestId ?? digestKey}）。` };
      }

      const targetId = Number(row.id);
      if (String(row.tier || '') === 'SUPERSEDED') {
        return {
          ok: true,
          data: { digest: this.rowToDigest(row), alreadySuperseded: true },
        };
      }

      const rawNewId = req.new_digest_id ?? req.newDigestId;
      let newDigestId: number | null = null;
      if (rawNewId !== undefined && rawNewId !== null) {
        if (typeof rawNewId !== 'number' || !Number.isInteger(rawNewId) || rawNewId <= 0) {
          return { ok: false, error: 'VALIDATION_ERROR new_digest_id 必须是正整数。' };
        }
        if (rawNewId === targetId) {
          return { ok: false, error: 'VALIDATION_ERROR 不能用同一条纪要替代自身。' };
        }
        const replacement = this.getDigestByIdOrKeyInTx(rawNewId);
        if (!replacement) {
          return { ok: false, error: `E_DIGEST_NOT_FOUND 替代目标纪要 #${rawNewId} 不存在。` };
        }
        const replacementTier = String(replacement.tier || 'T2_RESONANT');
        if (replacementTier !== 'T2_RESONANT') {
          return {
            ok: false,
            error: `E_INVALID_TIER_TRANSITION 替代目标纪要 #${rawNewId} 尚未完成室友共鸣（当前状态 ${replacementTier}），请先完成新条室友共鸣，或省略 new_digest_id 单独软失效旧条。`,
          };
        }
        newDigestId = rawNewId;
      }

      const cleanReason = req.reason !== undefined && req.reason !== null
        ? clipChars(sanitizeFridgeText(req.reason), 120) || null
        : null;
      const updatedAtMs = this.nextDigestUpdatedAtMs(ms);
      this.db
        .prepare(`
          UPDATE duo_digests
          SET tier = 'SUPERSEDED',
              invalidated_at_ms = ?,
              superseded_by_id = ?,
              superseded_reason = ?,
              updated_at_ms = ?
          WHERE id = ?
        `)
        .run(ms, newDigestId, cleanReason, updatedAtMs, targetId);

      this.resetGuardRejectsInTx(petId, localDay, ms);
      const updated = this.getDigestByIdOrKeyInTx(targetId);
      return {
        ok: true,
        data: { digest: this.rowToDigest(updated!), alreadySuperseded: false },
      };
    });
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.data;
  }

  private resolveTargetPetId(originPetId: string, explicitTarget?: string, nowMs: number = Date.now()): string {
    if (explicitTarget && explicitTarget.trim()) return explicitTarget.trim();
    // 优先匹配 60 秒内活跃的在线室友，防止旧改名幽灵行抢路由
    const onlineOther = this.listPets(60_000, nowMs).find((p) => p.petId !== originPetId);
    if (onlineOther) return onlineOther.petId;
    const anyOther = this.listPets().find((p) => p.petId !== originPetId);
    return anyOther ? anyOther.petId : '';
  }

  /** 计算下发给接收方应扮演的非对称角色：上一条要求收方为 initiator，则本条要求收方为 reactor。 */
  private computeReceiverRole(
    gov: GovernanceState,
    originPetId: string,
    targetPetId: string,
    nextBurst: number,
  ): RoleMode {
    if (nextBurst > 1) {
      const prev = this.db.prepare("SELECT role FROM messages WHERE scope = 'room' ORDER BY id DESC LIMIT 1").get() as { role?: string } | undefined;
      if (prev?.role === 'initiator') return 'reactor';
      if (prev?.role === 'reactor') return 'initiator';
    }
    const receiver = targetPetId || originPetId;
    if (!gov.nextRolePetId || gov.nextRolePetId === receiver) {
      gov.nextRolePetId = originPetId;
      return 'reactor';
    }
    gov.nextRolePetId = receiver;
    return 'initiator';
  }

  submitMessage(req: SayRequest, nowMs: number = Date.now()): SayResult {
    return this.withImmediateTx(() => {
    const originPetId = assertNonEmptyPetId(req?.originPetId, 'originPetId');
    const originPetName = String(req.originPetName || originPetId).trim();
    const ms = Math.floor(nowMs);
    const cleanText = String(req.text ?? '').trim();
    if (!cleanText) {
      return { accepted: false, blockedBy: 'empty', reason: '消息正文不能为空。' };
    }

    this.assertPair(originPetId);
    if (req.targetPetId && !this.getPet(req.targetPetId)) throw new Error('指定对象已离开双人房，未发送。');
    const targetPetId = this.resolveTargetPetId(originPetId, req.targetPetId, ms);
    if (originPetId === 'human' || originPetId === 'all') throw new Error('不能使用保留身份发言。');
    if (req.requirePeer && (!targetPetId || !this.getPet(originPetId))) throw new Error('双人房还没有可确认的室友，未发送。');
    const request = req.requestId;
    if (request !== undefined) {
      if (typeof request !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(request)) throw new Error('请核对 requestId。');
      const previous = this.db.prepare('SELECT * FROM messages WHERE origin_pet_id=? AND request_id=?').get(originPetId, request);
      if (previous) {
        if (previous.retired || previous.text !== cleanText || previous.target_pet_id !== targetPetId ||
          previous.topic !== (req.topic || req.kind || 'daily').trim() || previous.kind !== (req.kind || 'chat') ||
          previous.reply_to !== (req.replyTo ?? null)) throw new Error('请求编号已用过，未重复发送。');
        // No message payload: the server must not broadcast a second SSE frame.
        return { accepted: true, deliveredMode: previous.delivered_mode as DuoMessage['deliveredMode'], reason: '原请求已存入信箱，没有再次发送。' };
      }
    }
    if (req.replyTo !== undefined) {
      if (!req.targetPetId || !request || typeof req.replyTo !== 'string' || !this.db.prepare(`
        SELECT 1 FROM messages p WHERE p.event_id=? AND p.origin_pet_id=? AND p.target_pet_id=?
        AND p.kind='chat' AND p.origin_kind='pet' AND p.retired IS NULL AND p.visible_after_ms<=?
        AND NOT EXISTS (SELECT 1 FROM messages WHERE reply_to=p.event_id OR (id>p.id AND origin_kind='human'))`)
        .get(req.replyTo, targetPetId, originPetId, ms)) throw new Error('原话、房间或接话对象已变更，未发送。');
    }
    const gov = this.getGovernance(ms);

    if ((targetPetId && targetPetId === originPetId) || (req.hops ?? 0) > 4) {
      gov.blockedEchoCount += 1;
      this.setKv('governance', gov, ms);
      return { accepted: false, blockedBy: 'echo', reason: '已拦截回流给发送方自身的消息（回声阻断）。' };
    }

    if (req.userTriggered || req.milestoneTriggered) {
      gov.burstTurns = 0;
      gov.cooldownUntilMs = 0;
      gov.cooldownTopic = '';
      gov.floorHolderPetId = '';
      gov.floorExpiresAtMs = 0;
    }

    if (
      gov.floorHolderPetId &&
      gov.floorHolderPetId !== originPetId &&
      gov.floorExpiresAtMs > ms
    ) {
      return {
        accepted: false,
        blockedBy: 'floor_busy',
        reason: `发言权令牌当前归「${gov.floorHolderPetId}」（${Math.ceil((gov.floorExpiresAtMs - ms) / 1000)} 秒后过期），请先等对方接话或令牌超时。`,
      };
    }

    const topic = String(req.topic || req.kind || 'daily').trim();
    if (gov.cooldownUntilMs > ms) {
      if (!gov.cooldownTopic || gov.cooldownTopic === topic) {
        return {
          accepted: false,
          blockedBy: 'cooldown',
          cooldownUntilLocal: localIso(gov.cooldownUntilMs),
          reason: `连麦已达 ${gov.maxBurstTurns} 轮熔断上限，处于冷静期（至 ${localIso(gov.cooldownUntilMs)}）；仅人类用户发言或新里程碑可提前重置。`,
        };
      }
      // 若换了全新主题且超过 2 分钟，允许开启新一段连麦
      if (ms - gov.lastMessageTsMs < 120_000) {
        return {
          accepted: false,
          blockedBy: 'cooldown',
          cooldownUntilLocal: localIso(gov.cooldownUntilMs),
          reason: `连麦处于全场景短暂冷静期（至 ${localIso(gov.cooldownUntilMs)}）。`,
        };
      }
      gov.burstTurns = 0;
      gov.cooldownUntilMs = 0;
      gov.cooldownTopic = '';
    }
    if (gov.lastMessageTsMs > 0 && ms - gov.lastMessageTsMs > 10 * 60_000) {
      // 触发点 ②：10 分钟静默后先收束上一段连麦，再归零 burstTurns
      this.tryAutoDigestBurstInTx('silence_timeout', topic, ms, gov);
      gov.burstTurns = 0;
    }

    if (!req.userTriggered) {
      const recentRows = this.db
        .prepare('SELECT text, ts_ms FROM messages ORDER BY id DESC LIMIT 2')
        .all() as Array<{ text: string; ts_ms: number }>;
      for (const prev of recentRows) {
        if (ms - prev.ts_ms <= 10 * 60_000 && charNgramJaccard(cleanText, prev.text) > 0.65) {
          gov.blockedRepeatCount += 1;
          this.setKv('governance', gov, ms);
          return {
            accepted: false,
            blockedBy: 'repeat',
            reason: '检测到与最近两轮台词高度复读（2-gram Jaccard > 0.65），已静默截断以防客套死循环。',
          };
        }
      }
    }

    const nextBurst = gov.burstTurns + 1;
    if (nextBurst > gov.maxBurstTurns) {
      gov.cooldownUntilMs = ms + this.policy.burstCooldownMin * 60_000;
      gov.cooldownTopic = topic;
      this.setKv('governance', gov, ms);
      return {
        accepted: false,
        blockedBy: 'burst_cap',
        cooldownUntilLocal: localIso(gov.cooldownUntilMs),
        reason: `已达 ${gov.maxBurstTurns} 轮连麦硬上限，触发熔断并进入 ${this.policy.burstCooldownMin} 分钟冷却。`,
      };
    }

    const targetPet = targetPetId ? this.getPet(targetPetId) : null;
    const targetTier = targetPet ? normalizeWakeTier(targetPet.wakeTier) : 'digest';
    const targetDaily = gov.dailyCounts[targetPetId || '_'] ?? 0;

    if (targetTier === 'off' && !req.userTriggered) {
      return { accepted: false, blockedBy: 'off_tier', reason: '对方当前唤醒档位为 off，消息未发送。' };
    }

    const finalTurn = nextBurst === gov.maxBurstTurns - 1;
    const reachedCapNow = nextBurst >= gov.maxBurstTurns;

    let deliveredMode: 'full' | 'digest' | 'quiet' = 'digest';
    if (
      reachedCapNow ||
      targetTier === 'quiet' ||
      targetTier === 'off' ||
      targetDaily >= gov.dailyChatCap ||
      (targetPet && (targetPet.isSleeping || targetPet.pzDangerActive || targetPet.handoffQuietUntilMs > ms))
    ) {
      deliveredMode = 'quiet';
    } else if (targetTier === 'full') {
      deliveredMode = 'full';
    } else {
      deliveredMode = 'digest';
    }

    let delayMs = 0;
    if (deliveredMode !== 'quiet' && targetPet && targetPet.ttsSpeakingUntilMs > ms) {
      delayMs = Math.min(this.policy.ttsMutexMaxSec * 1000, Math.max(200, targetPet.ttsSpeakingUntilMs - ms + 150));
      gov.ttsDelayedCount += 1;
    }
    const visibleAfterMs = delayMs > 0 ? ms + delayMs : 0;

    const role = this.computeReceiverRole(gov, originPetId, targetPetId, nextBurst);
    const wrappedText = wrapRoommateContent(originPetName, cleanText);
    const eventId = `duo-${ms}-${randomUUID().slice(0, 8)}`;
    const tsLocal = localIso(ms);
    const kind = req.kind ?? 'chat';
    const scope: 'room' | 'system' = 'room';
    const readBy = [originPetId];

    const info = this.db
      .prepare(`
        INSERT INTO messages (
          event_id, origin_pet_id, origin_pet_name, target_pet_id,
          kind, scope, topic, role, text, wrapped_text,
          burst_turn, final_turn, delivered_mode, read_by_json, hops, visible_after_ms, ts_ms, ts_local
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        eventId,
        originPetId,
        originPetName,
        targetPetId,
        kind,
        scope,
        topic,
        role,
        cleanText,
        wrappedText,
        nextBurst,
        finalTurn ? 1 : 0,
        deliveredMode,
        JSON.stringify(readBy),
        (req.hops ?? 0) + 1,
        visibleAfterMs,
        ms,
        tsLocal,
      );

    gov.burstTurns = nextBurst;
    if (request) this.db.prepare('UPDATE messages SET request_id=?,reply_to=? WHERE id=?').run(request, req.replyTo ?? null, info.lastInsertRowid);
    gov.burstTopic = topic;
    gov.lastMessageTsMs = ms;
    if (deliveredMode !== 'quiet' && targetPetId) {
      gov.dailyCounts[targetPetId] = targetDaily + 1;
    }
    if (reachedCapNow) {
      gov.cooldownUntilMs = ms + this.policy.burstCooldownMin * 60_000;
      gov.cooldownTopic = topic;
      gov.floorHolderPetId = '';
      gov.floorExpiresAtMs = 0;
    } else if (targetPetId) {
      gov.floorHolderPetId = targetPetId;
      gov.floorExpiresAtMs = ms + 20_000;
    }
    this.setKv('governance', gov, ms);
    // 触发点 ①：刚落库第 maxBurstTurns 轮即收束
    if (reachedCapNow) this.tryAutoDigestBurstInTx('burst_cap', topic, ms, gov);

    const msg: DuoMessage = {
      id: Number(info.lastInsertRowid),
      eventId,
      originPetId,
      originPetName,
      targetPetId,
      kind,
      scope,
      topic,
      role,
      text: cleanText,
      wrappedText,
      burstTurn: nextBurst,
      finalTurn,
      deliveredMode,
      readByPetIds: readBy,
      hops: (req.hops ?? 0) + 1,
      visibleAfterMs,
      tsMs: ms,
      tsLocal,
    };

    const reason = reachedCapNow
      ? `第 ${nextBurst}/${gov.maxBurstTurns} 轮已落库归档（quiet），已自动停火并进入 ${this.policy.burstCooldownMin} 分钟冷却。`
      : finalTurn
        ? `第 ${nextBurst}/${gov.maxBurstTurns} 轮已存入信箱（${deliveredMode}，finalTurn）。`
        : `第 ${nextBurst}/${gov.maxBurstTurns} 轮已存入信箱（${deliveredMode}）。`;

    return {
      accepted: true,
      reason,
      finalTurn,
      burstTurn: nextBurst,
      deliveredMode,
      delayMs,
      cooldownUntilLocal: reachedCapNow ? localIso(gov.cooldownUntilMs) : undefined,
      message: msg,
    };
    });
  }

  /**
   * 人类主人群聊/广播：落库 originKind='human' 消息并立即重置 burst/冷静期/发言权，
   * deliveredMode 固定 full（urgent，无视 digest 搭车档）。'all' 落 target_pet_id='' 让两只都收到，
   * 指定单宠只落其 petId，另一只仅能从对话流只读看到、不被强制唤醒。
   */
  submitHumanSay(req: HumanSayRequest, nowMs: number = Date.now()): HumanSayResult {
    return this.withImmediateTx(() => {
      const cleanText = String(req?.text ?? '').trim();
      if (!cleanText) throw new Error('主人发言文本不能为空。');
      if (cleanText.length > 1000) throw new Error('单次发言不能超过 1000 字。');
      const rawTarget = humanTarget(req?.targetPetId);
      const pets = this.listPets();
      const targets = rawTarget === 'all' ? pets.map((p) => p.petId) : [rawTarget];
      if (rawTarget !== 'all' && !pets.some((p) => p.petId === rawTarget)) {
        throw new Error('targetPetId 不是房内有效宠物，请重新选择发言对象。');
      }

      const ms = Math.floor(nowMs);
      const gov = this.getGovernance(ms);
      // 触发点 ③：人类介入先收束上一轮，再清零
      this.tryAutoDigestBurstInTx('human_reset', undefined, ms, gov);
      gov.burstTurns = 0;
      gov.burstTopic = '';
      gov.cooldownUntilMs = 0;
      gov.cooldownTopic = '';
      gov.floorHolderPetId = '';
      gov.floorExpiresAtMs = 0;
      gov.lastMessageTsMs = ms;
      this.setKv('governance', gov, ms);

      const eventId = `duo-human-${ms}-${randomUUID().slice(0, 8)}`;
      const tsLocal = localIso(ms);
      const senderName = clipUtf16(String(req?.senderName || '').trim(), 40) || '主人';
      const wrappedText = wrapHumanContent(senderName, cleanText);
      const targetForDb = rawTarget === 'all' ? '' : rawTarget;

      const info = this.db
        .prepare(`
          INSERT INTO messages (
            event_id, origin_pet_id, origin_pet_name, origin_kind, target_pet_id,
            kind, scope, topic, role, text, wrapped_text,
            burst_turn, final_turn, delivered_mode, read_by_json, hops, visible_after_ms, ts_ms, ts_local
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          eventId,
          'human',
          senderName,
          'human',
          targetForDb,
          'chat',
          'room',
          'human_say',
          'reactor',
          cleanText,
          wrappedText,
          0,
          0,
          'full',
          JSON.stringify(['human']),
          0,
          0,
          ms,
          tsLocal,
        );

      const message: DuoMessage = {
        id: Number(info.lastInsertRowid),
        eventId,
        originPetId: 'human',
        originPetName: senderName,
        originKind: 'human',
        targetPetId: targetForDb,
        kind: 'chat',
        scope: 'room',
        topic: 'human_say',
        role: 'reactor',
        text: cleanText,
        wrappedText,
        burstTurn: 0,
        finalTurn: false,
        deliveredMode: 'full',
        readByPetIds: ['human'],
        hops: 0,
        visibleAfterMs: 0,
        tsMs: ms,
        tsLocal,
      };
      return {
        accepted: true,
        reason: `主人已向 ${targets.length} 只宠物发言，连麦熔断已重置。`,
        message,
        targets,
        governance: gov,
      };
    });
  }

  /** 统一对话流：按时间升序返回最近 limit 条（含人类发言与双宠回复）。 */
  getHumanFeed(limit = 100): DuoMessage[] {
    const safeLimit = Math.min(500, Math.max(1, Math.floor(Number(limit) || 100)));
    const rows = this.db
      .prepare('SELECT * FROM (SELECT * FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id ASC')
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToMessage(r));
  }

  private rowToMessage(r: Record<string, unknown>): DuoMessage {
    return {
      id: Number(r.id),
      eventId: String(r.event_id),
      originPetId: String(r.origin_pet_id),
      originPetName: String(r.origin_pet_name),
      originKind: r.origin_kind === 'human' ? 'human' : 'pet',
      targetPetId: String(r.target_pet_id),
      kind: r.kind as DuoMessage['kind'],
      scope: r.scope as DuoMessage['scope'],
      topic: String(r.topic),
      role: r.role as RoleMode,
      text: String(r.text),
      wrappedText: String(r.wrapped_text),
      burstTurn: Number(r.burst_turn),
      finalTurn: Boolean(r.final_turn),
      deliveredMode: r.delivered_mode as DuoMessage['deliveredMode'],
      readByPetIds: JSON.parse(String(r.read_by_json || '[]')) as string[],
      hops: Number(r.hops),
      visibleAfterMs: Number(r.visible_after_ms || 0),
      tsMs: Number(r.ts_ms),
      tsLocal: String(r.ts_local),
    };
  }

  /** 显式校验 scope（room | all），纯 SQL 过滤未读与 quiet 档位（防止 >500 条历史漏旧未读或 10 条 quiet 堵死轮询）。 */
  queryInbox(opts: {
    petId: string;
    scope: InboxScope;
    unreadOnly?: boolean;
    excludeQuiet?: boolean;
    limit?: number;
    nowMs?: number;
  }): DuoMessage[] {
    const petId = assertNonEmptyPetId(opts?.petId);
    if (opts.scope !== 'room' && opts.scope !== 'all') {
      throw new Error('scope 必须显式指定为 room 或 all。');
    }
    const nowMs = Math.floor(opts.nowMs ?? Date.now());
    const limit = Math.min(50, Math.max(1, Math.floor(Number(opts.limit ?? 15) || 15)));
    const scopeSql = opts.scope === 'room' ? "AND scope = 'room'" : '';
    const quietSql = opts.excludeQuiet ? "AND delivered_mode != 'quiet'" : '';

    if (opts.unreadOnly) {
      const rows = this.db
        .prepare(
          `SELECT * FROM messages
           WHERE visible_after_ms <= ? AND retired IS NULL
             AND (target_pet_id = '' OR target_pet_id = ?)
             AND origin_pet_id != ?
             AND NOT EXISTS (SELECT 1 FROM json_each(messages.read_by_json) WHERE value = ?)
             ${scopeSql}
             ${quietSql}
           ORDER BY id DESC
           LIMIT ?`,
        )
        .all(nowMs, petId, petId, petId, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => this.rowToMessage(r));
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE visible_after_ms <= ? AND retired IS NULL
           AND (target_pet_id = '' OR target_pet_id = ? OR origin_pet_id = ?)
           ${scopeSql}
           ${quietSql}
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(nowMs, petId, petId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToMessage(r));
  }

  /** 按明确返回/送达的 messageIds[] 标已读，绝不按 upToId 吞掉未返回旧信。 */
  markReadByIds(petId: string, messageIds: readonly number[]): number {
    return this.withImmediateTx(() => {
      const cleanPet = assertNonEmptyPetId(petId);
      if (!Array.isArray(messageIds) || messageIds.length === 0) return 0;
      const cleanIds = [...new Set(messageIds.map((n) => Math.floor(Number(n))).filter((n) => Number.isFinite(n) && n > 0))];
      if (cleanIds.length === 0) return 0;
      const sel = this.db.prepare('SELECT id, read_by_json FROM messages WHERE id = ?');
      const upd = this.db.prepare('UPDATE messages SET read_by_json = ? WHERE id = ?');
      let updated = 0;
      for (const id of cleanIds) {
        const r = sel.get(id) as { id: number; read_by_json: string } | undefined;
        if (!r) continue;
        const list = JSON.parse(r.read_by_json || '[]') as string[];
        if (!list.includes(cleanPet)) {
          list.push(cleanPet);
          upd.run(JSON.stringify(list), id);
          updated += 1;
        }
      }
      return updated;
    });
  }

  getHousehold(): HouseholdState {
    const h = this.getKv<HouseholdState>('household')!;
    // 旧版冰箱贴补默认字段：按桌宠所贴、贴给全员、永不过期兼容
    h.fridgeNotes = (h.fridgeNotes || []).map(
      (n) => ({ authorKind: 'pet', targetPetId: 'all', readByPetIds: [], ...(n as Partial<FridgeNote>) }) as FridgeNote,
    );
    return h;
  }

  mutateHousehold(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
    nowMs: number = Date.now(),
  ): HouseholdMutationResult {
    const cleanPetId = assertNonEmptyPetId(petId);
    const cleanPetName = String(petName || cleanPetId).trim();
    const ms = Math.floor(nowMs);
    return this.withImmediateTx(() => {
      const h = this.getHousehold();
      pruneExpiredFridgeNotes(h, ms, this.clockFrozen);
      const tsLocal = localIso(ms);
      let note = '';
      let emitEvent: SayRequest | undefined;
    let extra: Partial<HouseholdMutationResult> = {};

    switch (action) {
      case 'set_home_city': {
        const city = String(payload.city || '').trim();
        if (!city) throw new Error('城市名不能为空。');
        h.homeCity = city;
        note = `同居城市已更新为「${city}」。`;
        break;
      }
      case 'add_pantry': {
        const name = String(payload.item || '').trim();
        const qty = Number(payload.qty ?? 1);
        if (!name) throw new Error('食材名称不能为空。');
        if (!Number.isFinite(qty) || qty < 1) throw new Error('食材数量必须大于等于 1。');
        const intQty = Math.floor(qty);
        const existing = h.sharedPantry.find((p) => p.name === name);
        if (existing) {
          existing.qty += intQty;
          existing.addedByPetId = cleanPetId;
          existing.addedByPetName = cleanPetName;
          existing.addedAtLocal = tsLocal;
        } else {
          h.sharedPantry.unshift({
            id: `pan-${ms}-${Math.random().toString(36).slice(2, 6)}`,
            name,
            qty: intQty,
            addedByPetId: cleanPetId,
            addedByPetName: cleanPetName,
            addedAtLocal: tsLocal,
            note: payload.note ? String(payload.note) : undefined,
          });
        }
        note = `${cleanPetName}往共享食材篮放了 ${intQty} 份「${name}」。`;
        break;
      }
      case 'cook_meal': {
        const meal = String(payload.meal || payload.item || '家常热菜').trim();
        const usedItem = payload.usePantryItem ? String(payload.usePantryItem).trim() : '';
        if (usedItem) {
          const idx = h.sharedPantry.findIndex((p) => p.name === usedItem);
          if (idx >= 0) {
            h.sharedPantry[idx].qty -= 1;
            if (h.sharedPantry[idx].qty <= 0) h.sharedPantry.splice(idx, 1);
          }
        }
        h.lastMealByPetId = cleanPetId;
        h.lastMealTitle = meal;
        h.lastMealAtLocal = tsLocal;
        note = `${cleanPetName}做好了「${meal}」，喊室友过来开饭。`;
        emitEvent = {
          originPetId: cleanPetId,
          originPetName: cleanPetName,
          text: `刚刚做好了「${meal}」，快趁热来吃。`,
          topic: 'meal_ready',
          kind: 'household',
          milestoneTriggered: true,
        };
        break;
      }
      case 'deposit_savings': {
        const amount = Number(payload.amount);
        if (!Number.isFinite(amount) || amount < 0.01) throw new Error('存钱金额必须至少为 0.01 元。');
        h.sharedSavings = Math.round((h.sharedSavings + amount) * 100) / 100;
        note = `${cleanPetName}往共同旅行小金库存了 ${amount.toFixed(2)} 元，当前总额 ${h.sharedSavings.toFixed(2)} 元。`;
        break;
      }
      case 'toggle_chore': {
        const title = String(payload.title || '').trim();
        let chore = h.choreBoard.find((c) => c.id === payload.choreId || (title && c.title === title));
        if (!chore && title) {
          chore = {
            id: `chore-${ms}-${Math.random().toString(36).slice(2, 6)}`,
            title,
            assigneePetId: cleanPetId,
            done: true,
            updatedAtLocal: tsLocal,
          };
          h.choreBoard.push(chore);
        } else if (chore) {
          chore.done = !chore.done;
          chore.assigneePetId = cleanPetId;
          chore.updatedAtLocal = tsLocal;
        } else {
          throw new Error('请提供要打卡的值日项标题或 ID。');
        }
        note = `值日「${chore.title}」已标记为${chore.done ? '完成' : '待办'}。`;
        break;
      }
      case 'leave_fridge_note':
      case 'fridge_post': {
        // 旧动作 leave_fridge_note 委托 fridge_post（贴给全员、72h、桌宠身份）
        const legacy = action === 'leave_fridge_note';
        const cleaned = sanitizeFridgeText(payload.text);
        const wasTruncated = [...cleaned].length > FRIDGE_TEXT_MAX;
        const text = clipChars(cleaned, FRIDGE_TEXT_MAX);
        if (!text) throw new Error('VALIDATION_ERROR 冰箱贴内容不能为空。');
        const authorKind: 'pet' | 'human' = !legacy && payload.authorKind === 'human' ? 'human' : 'pet';
        if (authorKind === 'human' && wasTruncated) throw new Error('冰箱贴整理后最多 120 个码点，请修改后再贴。');
        const targetPetId = legacy || !payload.targetPetId ? 'all' : String(payload.targetPetId).trim();
        if (targetPetId !== 'all' && (!this.getPet(targetPetId) || (authorKind === 'pet' && targetPetId === cleanPetId))) {
          throw new Error('INVALID_TARGET targetPetId 必须是房内另一位有效成员，不能贴给自己。');
        }
        // 仅缺省（undefined/null/空串）回落 72 小时；显式传值必须是 24..168 的有限整数，否则拒绝
        let ttlHours = 72;
        if (payload.ttlHours !== undefined && payload.ttlHours !== null && payload.ttlHours !== '') {
          const raw = payload.ttlHours;
          if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 24 || raw > 168) {
            throw new Error('VALIDATION_ERROR ttlHours 必须是 24..168 之间的整数小时。');
          }
          ttlHours = raw;
        }
        pruneExpiredFridgeNotes(h, ms, this.clockFrozen);
        if (h.fridgeNotes.length >= FRIDGE_MAX_ACTIVE) {
          throw new Error(`FRIDGE_FULL 冰箱贴已满（最多 ${FRIDGE_MAX_ACTIVE} 张活跃便签），请先揭下或等待过期。`);
        }
        if (authorKind === 'pet') {
          const used = h.fridgeDailyCounts?.[cleanPetId] ?? 0;
          if (used >= FRIDGE_DAILY_CAP) throw new Error(`FRIDGE_DAILY_CAP 今天已贴 ${FRIDGE_DAILY_CAP} 张，明天再来贴吧。`);
          h.fridgeDailyCounts = { ...(h.fridgeDailyCounts ?? {}), [cleanPetId]: used + 1 };
        }
        const fridgeNote: FridgeNote = {
          id: `fn-${ms}-${Math.random().toString(36).slice(2, 6)}`,
          authorKind,
          authorPetId: authorKind === 'human' ? 'human' : cleanPetId,
          authorPetName: authorKind === 'human' ? '主人' : cleanPetName,
          targetPetId,
          text,
          wasTruncated,
          readByPetIds: authorKind === 'pet' ? [cleanPetId] : [],
          ttlHours,
          createdAtMs: ms,
          createdAtLocal: tsLocal,
          expiresAtMs: ms + ttlHours * 3_600_000,
          expiresAtLocal: localIso(ms + ttlHours * 3_600_000),
        };
        h.fridgeNotes.unshift(fridgeNote);
        note = legacy
          ? `${cleanPetName}在冰箱贴留了一句话：「${clipChars(fridgeNote.text, 60)}」`
          : `${authorKind === 'human' ? '主人' : cleanPetName}在冰箱贴了${targetPetId === 'all' ? '给全员' : '给室友'}的便签：「${clipChars(fridgeNote.text, 60)}」（有效期 ${ttlHours} 小时）`;
        extra = { fridgeNote, wasTruncated };
        break;
      }
      case 'fridge_remove': {
        const idx = h.fridgeNotes.findIndex((n) => n.id === payload.noteId);
        if (idx < 0) throw new Error('FRIDGE_NOTE_NOT_FOUND 找不到这张冰箱贴，可能已被揭下或过期。');
        const target = h.fridgeNotes[idx];
        const actorKind = payload.actorKind === 'human' ? 'human' : 'pet';
        const removable = target.authorKind !== 'human' && target.authorPetId === cleanPetId
          || target.targetPetId !== 'all' && target.targetPetId === cleanPetId;
        if (actorKind !== 'human' && !removable) {
          throw new Error('FRIDGE_REMOVE_FORBIDDEN 公共便签不可单方揭下，请改用 fridge_ack 标记本人已读。');
        }
        h.fridgeNotes.splice(idx, 1);
        note = `${actorKind === 'human' ? '主人' : cleanPetName}揭下了冰箱贴「${clipChars(target.text, 60)}」。`;
        extra = { removedNote: target };
        break;
      }
      case 'fridge_ack': {
        const target = h.fridgeNotes.find((n) => n.id === payload.noteId);
        if (!target) throw new Error('FRIDGE_NOTE_NOT_FOUND 找不到这张冰箱贴，可能已被揭下或过期。');
        if (target.targetPetId !== 'all' && target.targetPetId !== cleanPetId && target.authorPetId !== cleanPetId) {
          throw new Error('FRIDGE_ACK_FORBIDDEN 这张便签不是贴给你的，不能标记已读。');
        }
        if (!target.readByPetIds.includes(cleanPetId)) target.readByPetIds.push(cleanPetId);
        let autoArchived = false;
        const pets = this.listPets(undefined, ms);
        if (target.targetPetId === 'all' && pets.length >= 2 && pets.every((p) => target.readByPetIds.includes(p.petId))) {
          h.fridgeNotes = h.fridgeNotes.filter((n) => n.id !== target.id);
          autoArchived = true;
        }
        note = autoArchived ? '双方都已读，这张冰箱贴已自动归档。' : `${cleanPetName}已读冰箱贴「${clipChars(target.text, 60)}」。`;
        extra = { fridgeNote: target, autoArchived, readByPetIds: target.readByPetIds };
        break;
      }
      case 'join_work': {
        const pets = this.listPets();
        const me = pets.find((x) => x.petId === cleanPetId);
        const other = pets.find((x) => x.petId !== cleanPetId);
        if (!other) throw new Error('当前还没有配对室友，没法去掺一脚。');
        const untilMs = other.activityUntil ? Date.parse(other.activityUntil) : NaN;
        const expired = Number.isFinite(untilMs) && untilMs <= ms;
        if (other.activityKind !== 'work' || expired) {
          throw new Error(
            `室友「${other.petName}」此刻没有在外出干活（当前：${expired ? '已收工在家' : (other.activityLabel || '待机')}），去不了打工现场。`,
          );
        }
        const meInTrip = me && (me.journeyPhase === 'traveling' || me.journeyPhase === 'staying');
        if (meInTrip && me.journeyCity && me.journeyCity !== other.lifeCity) {
          throw new Error(`你这会儿还在外地（${me.journeyCity}），赶不过去给「${other.petName}」掺一脚。`);
        }
        const workLabel = (other.activityLabel || '外出干活').trim();
        const workScene = (other.activityScene || other.lifeCity || '工位').trim();
        const visits = Array.isArray(h.workVisits) ? h.workVisits : [];
        const hitRecent = visits.find((v) => (
          v.visitorPetId === cleanPetId
          && v.hostPetId === other.petId
          && v.workLabel === workLabel
          && ms - v.createdAtMs < 60 * 60_000
        ));
        if (hitRecent) {
          throw new Error(`你刚刚才去给「${other.petName}」的「${workLabel}」掺过一脚，过一会儿再去吧（60 分钟内限一次）。`);
        }
        const rawMode = String(payload.mode || 'drop_by').trim();
        const mode: 'drop_by' | 'help' | 'bring_drink' =
          rawMode === 'help' ? 'help' : (rawMode === 'bring_drink' ? 'bring_drink' : 'drop_by');
        const modeVerb = mode === 'help' ? '顺手搭了把手' : (mode === 'bring_drink' ? '顺路送了杯喝的' : '过去探了个班');
        const rawNote = clipUtf16(String(payload.note || '').trim(), 120);
        h.workVisits = [
          {
            id: `wv-${ms}-${Math.random().toString(36).slice(2, 6)}`,
            visitorPetId: cleanPetId,
            visitorPetName: cleanPetName,
            hostPetId: other.petId,
            hostPetName: other.petName,
            workLabel,
            workScene,
            mode,
            note: rawNote,
            createdAtMs: ms,
            createdAtLocal: tsLocal,
          },
          ...visits,
        ].slice(0, 12);
        const noteSuffix = rawNote ? `（「${rawNote}」）` : '';
        note = `${cleanPetName}去「${workScene}」给正在「${workLabel}」的${other.petName}${modeVerb}${noteSuffix}。`;
        emitEvent = {
          originPetId: cleanPetId,
          originPetName: cleanPetName,
          targetPetId: other.petId,
          text: `我路过${workScene}来给你「${workLabel}」${modeVerb}${noteSuffix}，别累着啦。`,
          topic: 'work_drop_in',
          kind: 'household',
          milestoneTriggered: true,
        };
        break;
      }
      default:
        throw new Error(`未知家庭操作: ${action}`);
    }

    h.updatedAtMs = ms;
    h.updatedAtLocal = tsLocal;
    this.setKv('household', h, ms);
    return { household: h, note, emitEvent, ...extra };
    });
  }

  getTrip(): TripState | null {
    return this.getKv<TripState>('trip');
  }

  private writeMergedDiary(trip: TripState, targetDateKey?: string): string {
    return writeMergedTripDiaries(this.diariesDir, trip, targetDateKey);
  }

  mutateTrip(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
    nowMs: number = Date.now(),
  ): { trip: TripState | null; note: string; emitEvent?: SayRequest } {
    const cleanPetId = assertNonEmptyPetId(petId);
    const cleanPetName = String(petName || cleanPetId).trim();
    const ms = Math.floor(Number.isFinite(nowMs) ? nowMs : Date.now());
    return this.withImmediateTx(() => this.mutateTripInTx(cleanPetId, cleanPetName, action, payload, ms));
  }

  private mutateTripInTx(
    cleanPetId: string,
    cleanPetName: string,
    action: string,
    payload: Record<string, unknown>,
    ms: number,
  ): { trip: TripState | null; note: string; emitEvent?: SayRequest } {
    const tsLocal = localIso(ms);
    let trip = this.getTrip();
    const roster = this.listPets();
    if (action !== 'status') {
      if (roster.length !== 2 || !roster.some(p => p.petId === cleanPetId)) throw new Error('旅行需要明确的两位当事人，已暂停。');
      if (trip && !['SETTLED', 'CANCELLED'].includes(trip.phase)) {
        const ids = [trip.proposerPetId, trip.lastOfferByPetId, ...(trip.acceptedByPetIds ?? [])].filter(Boolean);
        if (ids.some(id => !roster.some(p => p.petId === id)) ||
          (trip.phase !== 'DRAFTING' && !agreedPair(trip, roster))) {
          throw new Error('双人旅行当事人不明确，已暂停。请先核对原约。');
        }
      }
    }
    if (trip && !Number.isFinite(Number(trip.maxCounterRounds))) {
      trip = { ...trip, maxCounterRounds: 6 };
    }
    if (trip && !Array.isArray(trip.discussionNotes)) trip = { ...trip, discussionNotes: [] };
    let note = '';
    let emitEvent: SayRequest | undefined;

    const appendNote = (target: TripState): void => {
      const text = cleanDiscussionText(payload.discussionNote);
      const notes = Array.isArray(target.discussionNotes) ? [...target.discussionNotes] : [];
      if (text) {
        notes.push({
          byPetId: cleanPetId,
          byPetName: cleanPetName,
          text,
          atLocal: tsLocal,
        });
      }
      target.discussionNotes = notes.slice(-50);
    };

    switch (action) {
      case 'propose': {
        if (trip && trip.phase !== 'SETTLED' && trip.phase !== 'CANCELLED') {
          throw new Error(`当前已有未结束的结伴行程「${trip.city}」（${trip.phase}），请先结算或 clear 后再发起新提案。`);
        }
        let city = String(payload.city || '').trim();
        let cityId = String(payload.cityId || city).trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-');
        let days = (() => {
          const rawDays = Number(payload.days ?? 2);
          return Number.isFinite(rawDays) ? Math.min(14, Math.max(1, Math.floor(rawDays))) : 2;
        })();
        const routeStops = normalizeRouteStops(payload.routeStops);
        if (!city && routeStops?.length) {
          city = routeStops[0].city;
          cityId = routeStops[0].cityId;
          days = routeStops[0].days;
        }
        if (!city) throw new Error('提案城市不能为空。');
        let maxCounterRounds = 6;
        if (payload.maxCounterRounds !== undefined) {
          const m = Number(payload.maxCounterRounds);
          if (!Number.isInteger(m) || m < 1 || m > 12) {
            throw new Error('maxCounterRounds 必须为 1..12 的整数。');
          }
          maxCounterRounds = m;
        }
        const budgetSplit =
          payload.budgetSplit === 'proposer_treat' || payload.budgetSplit === 'shared_fund'
            ? payload.budgetSplit
            : 'AA';
        const transportMode = String(payload.transportMode || '高铁').trim();
        trip = {
          tripId: `trip-${ms}-${randomUUID().slice(0, 6)}`,
          phase: 'DRAFTING',
          proposerPetId: cleanPetId,
          lastOfferByPetId: cleanPetId,
          city,
          cityId,
          days,
          budgetSplit,
          counterRounds: 0,
          maxCounterRounds,
          transportMode,
          departureTsMs: 0,
          departureLocal: '',
          arrivalTsMs: 0,
          arrivalLocal: '',
          lastTransitBanterMs: 0,
          expenses: [],
          settlementSummary: '',
          diaries: [],
          mergedDiaryFile: '',
          updatedAtMs: ms,
          updatedAtLocal: tsLocal,
          ...(routeStops ? { routeStops } : {}),
          discussionNotes: [],
        };
        appendNote(trip);
        note = `${cleanPetName}发起结伴出游提案：去「${city}」玩 ${days} 天（${transportMode} · ${budgetSplit}）。`;
        emitEvent = {
          originPetId: cleanPetId,
          originPetName: cleanPetName,
          text: `我提议咱们一起去「${city}」玩 ${days} 天（${transportMode}，${budgetSplit}），你怎么看？`,
          topic: `trip:${trip.tripId}`,
          kind: 'trip',
          milestoneTriggered: true,
        };
        break;
      }
      case 'counter': {
        if (!trip || trip.phase !== 'DRAFTING') throw new Error('当前没有处于商议中（DRAFTING）的行程提案。');
        const latestOfferBy = trip.lastOfferByPetId || trip.proposerPetId;
        if (latestOfferBy === cleanPetId) {
          throw new Error('不可连续对自己的方案还价，请等待室友还价或确认。');
        }
        const maxRounds = Number.isInteger(Number(trip.maxCounterRounds)) ? Number(trip.maxCounterRounds) : 6;
        trip.maxCounterRounds = maxRounds;
        if (trip.counterRounds >= maxRounds) {
          throw new Error(`已达到最多 ${maxRounds} 轮还价上限，请直接 accept 锁定或 clear 重来。`);
        }
        const routeStops = normalizeRouteStops(payload.routeStops);
        trip.counterRounds += 1;
        trip.lastOfferByPetId = cleanPetId;
        if (payload.city) {
          trip.city = String(payload.city).trim();
          trip.cityId = String(payload.cityId || trip.city).trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-');
        } else if (routeStops?.length) {
          trip.city = routeStops[0].city;
          trip.cityId = routeStops[0].cityId;
        }
        if (payload.days !== undefined) {
          const d = Number(payload.days);
          if (!Number.isFinite(d) || d < 1) throw new Error('天数必须为正整数。');
          trip.days = Math.min(14, Math.floor(d));
        } else if (routeStops?.length) {
          trip.days = routeStops[0].days;
        }
        if (routeStops) trip.routeStops = routeStops;
        if (payload.budgetSplit === 'AA' || payload.budgetSplit === 'proposer_treat' || payload.budgetSplit === 'shared_fund') {
          trip.budgetSplit = payload.budgetSplit;
        }
        if (payload.transportMode) trip.transportMode = String(payload.transportMode).trim();
        appendNote(trip);
        note = `${cleanPetName}提出第 ${trip.counterRounds}/${maxRounds} 轮还价调整：去「${trip.city}」${trip.days} 天（${trip.transportMode} · ${trip.budgetSplit}）。`;
        emitEvent = {
          originPetId: cleanPetId,
          originPetName: cleanPetName,
          text: `要不改去「${trip.city}」待 ${trip.days} 天、按 ${trip.budgetSplit} 分摊怎么样？`,
          topic: `trip:${trip.tripId}`,
          kind: 'trip',
        };
        break;
      }
      case 'accept': {
        if (trip && trip.phase === 'LOCKED') {
          if (!trip.agreementId) {
            /* 老锁定档兼容：补确定性 agreementId/agreedAtMs/routeStops，视为老锁定幂等。 */
            trip.agreementId = `agr-${trip.tripId}`;
            trip.agreedAtMs = Number.isFinite(Number(trip.agreedAtMs)) ? Number(trip.agreedAtMs) : (trip.updatedAtMs || ms);
            trip.acceptedByPetIds = Array.isArray(trip.acceptedByPetIds) && trip.acceptedByPetIds.length
              ? trip.acceptedByPetIds
              : [trip.proposerPetId];
            if (!Array.isArray(trip.routeStops) || !trip.routeStops.length) {
              trip.routeStops = [{ cityId: trip.cityId, city: trip.city, days: trip.days }];
            }
            this.setKv('trip', trip, ms);
          }
          return { trip, note: `结伴行程已锁定（幂等）：「${trip.city}」${trip.days} 天，约定编号 ${trip.agreementId}。` };
        }
        if (!trip) throw new Error('当前没有处于 DRAFTING 的提案可确认。');
        if (trip.phase !== 'DRAFTING') {
          throw new Error(`当前行程已进入后续阶段（${trip.phase}），不可再 accept 确认。`);
        }
        const lastOfferBy = trip.lastOfferByPetId || trip.proposerPetId;
        if (lastOfferBy === cleanPetId) {
          throw new Error('最新方案由本方提出，须由室友确认（accept），不能单方面自审拍板。');
        }
        const rawDepart = payload.departureTsMs !== undefined ? Number(payload.departureTsMs) : ms + 10 * 60_000;
        const departAt = Number.isFinite(rawDepart) ? Math.floor(rawDepart) : ms + 10 * 60_000;
        const rawDur = payload.durationMin !== undefined ? Number(payload.durationMin) : 120;
        const travelMs = Math.max(30 * 60_000, (Number.isFinite(rawDur) ? rawDur : 120) * 60_000);
        trip.phase = 'LOCKED';
        trip.agreementId = `agr-${trip.tripId}`;
        trip.agreedAtMs = ms;
        trip.acceptedByPetIds = [...new Set([...(trip.acceptedByPetIds ?? []), cleanPetId])];
        if (!Array.isArray(trip.routeStops) || !trip.routeStops.length) {
          trip.routeStops = [{ cityId: trip.cityId, city: trip.city, days: trip.days }];
        }
        trip.departureTsMs = departAt;
        trip.departureLocal = localIso(departAt);
        trip.arrivalTsMs = departAt + travelMs;
        trip.arrivalLocal = localIso(departAt + travelMs);
        note = `结伴行程已锁定（LOCKED）：「${trip.city}」${trip.days} 天，统一发车 ${trip.departureLocal}（约定编号 ${trip.agreementId}）。`;
        emitEvent = {
          originPetId: cleanPetId,
          originPetName: cleanPetName,
          text: `拍板定下来了！咱们一起去「${trip.city}」，发车时间定在 ${trip.departureLocal}。`,
          topic: `trip:${trip.tripId}`,
          kind: 'trip',
          milestoneTriggered: true,
        };
        break;
      }
      case 'cancel': {
        if (!trip || (trip.phase !== 'DRAFTING' && trip.phase !== 'LOCKED')) {
          throw new Error(`只有 DRAFTING 或 LOCKED 状态的行程可以取消${trip ? `（当前 ${trip.phase}）` : ''}。`);
        }
        trip.phase = 'CANCELLED';
        trip.cancelledAtMs = ms;
        note = `${cleanPetName}取消了结伴行程「${trip.city}」（CANCELLED）。`;
        emitEvent = {
          originPetId: cleanPetId,
          originPetName: cleanPetName,
          text: `这趟去「${trip.city}」的约定先取消啦。`,
          topic: `trip:${trip.tripId}`,
          kind: 'trip',
        };
        break;
      }
      case 'depart': {
        if (!trip || trip.phase !== 'LOCKED') {
          throw new Error('只有 LOCKED 状态的行程才可以发车（IN_TRANSIT）。');
        }
        trip.phase = 'IN_TRANSIT';
        note = `双宠已同步发车前往「${trip.city}」（IN_TRANSIT）。`;
        break;
      }
      case 'transit_banter': {
        if (!trip || trip.phase !== 'IN_TRANSIT') throw new Error('当前不在赶路途中（IN_TRANSIT）。');
        if (trip.lastTransitBanterMs > 0 && ms - trip.lastTransitBanterMs < 2 * 3600_000) {
          throw new Error('赶路闲聊每 2 小时至多触发 1 次，当前仍在节流冷却中。');
        }
        const text = String(payload.text || '车窗外的云飘得好快，你要不要来点零食？').trim();
        trip.lastTransitBanterMs = ms;
        note = '已记录赶路途中闲聊（每 2 小时限 1 次）。';
        emitEvent = {
          originPetId: cleanPetId,
          originPetName: cleanPetName,
          text,
          topic: `trip:${trip.tripId}:transit`,
          kind: 'trip',
        };
        break;
      }
      case 'arrive': {
        if (!trip || (trip.phase !== 'IN_TRANSIT' && trip.phase !== 'LOCKED')) {
          throw new Error('当前行程未在赶路或待发车状态。');
        }
        trip.phase = 'EXPLORING';
        note = `已同步抵达「${trip.city}」（EXPLORING），进入同城打卡阶段。`;
        emitEvent = {
          originPetId: cleanPetId,
          originPetName: cleanPetName,
          text: `到「${trip.city}」啦！先找地方逛逛还是去吃点当地特色？`,
          topic: `trip:${trip.tripId}:arrive`,
          kind: 'trip',
          milestoneTriggered: true,
        };
        break;
      }
      case 'add_expense': {
        if (!trip || trip.phase === 'DRAFTING' || trip.phase === 'SETTLED' || trip.phase === 'CANCELLED') {
          throw new Error('仅锁定或进行中（LOCKED / IN_TRANSIT / EXPLORING）的行程可记账。');
        }
        const amount = Number(payload.amount);
        if (!Number.isFinite(amount) || amount < 0.01) throw new Error('花销金额必须至少为 0.01 元。');
        const expNote = String(payload.note || '同行花销').trim();
        trip.expenses.push({
          id: `exp-${ms}-${Math.random().toString(36).slice(2, 6)}`,
          paidByPetId: cleanPetId,
          amount: Math.round(amount * 100) / 100,
          note: expNote,
          atLocal: tsLocal,
        });
        note = `已记入行程账单：${cleanPetName}垫付 ${amount.toFixed(2)} 元（${expNote}）。`;
        break;
      }
      case 'write_diary': {
        if (!trip) throw new Error('当前没有行程记录可合写手账。');
        const text = String(payload.text || '').trim();
        if (!text) throw new Error('日记正文不能为空。');
        const dKey = localDateKey(ms);
        const idx = trip.diaries.findIndex((d) => d.petId === cleanPetId && d.dateKey === dKey);
        const entry = { dateKey: dKey, petId: cleanPetId, petName: cleanPetName, city: trip.city, text, atLocal: tsLocal };
        if (idx >= 0) trip.diaries[idx] = entry;
        else trip.diaries.push(entry);
        trip.updatedAtMs = ms;
        trip.updatedAtLocal = tsLocal;
        trip.mergedDiaryFile = this.writeMergedDiary(trip, dKey);
        note = `${cleanPetName}已写入今日视角（${dKey}），双宠合写手账已更新至 ${trip.mergedDiaryFile}。`;
        break;
      }
      case 'settle': {
        if (!trip) throw new Error('当前没有可结算的行程。');
        if (trip.phase === 'DRAFTING') {
          throw new Error('尚在提案商议阶段（DRAFTING），请先由室友 accept 锁定后再结算或直接 clear。');
        }
        if (trip.phase === 'CANCELLED') {
          throw new Error('行程已取消（CANCELLED），不可结算，可直接 clear 归档。');
        }
        if (trip.phase === 'SETTLED') {
          return { trip, note: `行程「${trip.city}」已完成过结算（幂等）：${trip.settlementSummary}` };
        }
        const total = Math.round(trip.expenses.reduce((s, e) => s + e.amount, 0) * 100) / 100;
        const activePets = this.listPets(120_000, ms);
        const allPets = activePets.length >= 2 ? activePets : this.listPets();
        let summary = `总花销 ${total.toFixed(2)} 元`;

        const finalizeTrip = () => {
          trip!.phase = 'SETTLED' as TripPhase;
          trip!.settlementSummary = summary;
          trip!.updatedAtMs = ms;
          trip!.updatedAtLocal = tsLocal;
          if (trip!.diaries.length > 0) {
            trip!.mergedDiaryFile = this.writeMergedDiary(trip!);
          }
        };

        if (trip.budgetSplit === 'shared_fund' && total > 0) {
          const h = this.getHousehold();
          const covered = Math.min(h.sharedSavings, total);
          h.sharedSavings = Math.round((h.sharedSavings - covered) * 100) / 100;
          h.updatedAtMs = ms;
          h.updatedAtLocal = tsLocal;
          this.setKv('household', h, ms);
          const remainder = Math.round((total - covered) * 100) / 100;
          summary = `总花销 ${total.toFixed(2)} 元（共同旅行基金扣减 ${covered.toFixed(2)} 元，余 ${remainder.toFixed(2)} 元）。`;
          finalizeTrip();
          this.setKv('trip', trip, ms);
          note = `行程「${trip.city}」已结算（SETTLED）：${summary}`;
          return { trip, note, emitEvent };
        }

        if (trip.budgetSplit === 'proposer_treat' && total > 0) {
          const proposer = allPets.find((p) => p.petId === trip!.proposerPetId);
          const othersPaid = Math.round(
            trip.expenses.filter((e) => e.paidByPetId !== trip!.proposerPetId).reduce((s, e) => s + e.amount, 0) * 100,
          ) / 100;
          summary =
            othersPaid > 0
              ? `总花销 ${total.toFixed(2)} 元（由提案方「${proposer?.petName || trip.proposerPetId}」请客，应补还对方垫付 ${othersPaid.toFixed(2)} 元）。`
              : `总花销 ${total.toFixed(2)} 元（全部由提案方请客结清）。`;
        } else if (trip.budgetSplit === 'AA' && total > 0) {
          const participantIds = [...new Set([
            trip.proposerPetId,
            ...trip.expenses.map((e) => e.paidByPetId),
            ...allPets.map((p) => p.petId),
          ])].filter(Boolean);
          if (participantIds.length >= 2) {
            const id1 = participantIds[0];
            const id2 = participantIds.find((id) => id !== id1)!;
            const name1 = allPets.find((p) => p.petId === id1)?.petName || id1;
            const name2 = allPets.find((p) => p.petId === id2)?.petName || id2;
            const paid1 = trip.expenses.filter((e) => e.paidByPetId === id1).reduce((s, e) => s + e.amount, 0);
            const each = total / 2;
            const diff = Math.round((paid1 - each) * 100) / 100;
            if (Math.abs(diff) < 0.01) {
              summary = `总花销 ${total.toFixed(2)} 元（人均 ${each.toFixed(2)} 元），双方刚好扯平。`;
            } else if (diff > 0) {
              summary = `总花销 ${total.toFixed(2)} 元，AA 结算：${name2}应转给${name1} ${diff.toFixed(2)} 元。`;
            } else {
              summary = `总花销 ${total.toFixed(2)} 元，AA 结算：${name1}应转给${name2} ${Math.abs(diff).toFixed(2)} 元。`;
            }
          }
        }

        finalizeTrip();
        note = `行程「${trip.city}」已结算（SETTLED）：${summary}`;
        break;
      }
      case 'clear': {
        if (trip && trip.phase !== 'SETTLED' && trip.phase !== 'CANCELLED') {
          throw new Error(`只有已结算（SETTLED）或已取消（CANCELLED）的行程才可以 clear（当前 ${trip.phase}）。`);
        }
        this.db.prepare('DELETE FROM kv_state WHERE key = ?').run('trip');
        return { trip: null, note: '已归档清空当前行程槽位，可随时发起下一次出行提案。' };
      }
      default:
        throw new Error(`未知行程操作: ${action}`);
    }

    if (trip) {
      trip.updatedAtMs = ms;
      trip.updatedAtLocal = tsLocal;
      this.setKv('trip', trip, ms);
    }
    return { trip, note, emitEvent };
  }

  getLeaseSnapshot(nowMs = Date.now()): SharedLeaseSnapshot {
    return this.leaseEngine.getSnapshot(nowMs);
  }

  syncLeaseFromInstance(petId: string, body: Record<string, unknown>): {
    ok: boolean;
    sharedLease: SharedLeaseSnapshot;
    ticket: import('./shared-lease.ts').DuoSharedLeaseTicket | null;
    note: string;
  } {
    const cleanPetId = assertNonEmptyPetId(petId, 'petId');
    return this.withImmediateTx(() => {
      const nowMs = Number.isFinite(Number(body.nowMs)) ? Number(body.nowMs) : Date.now();
      this.leaseEngine.ingestInstanceSync({
        petId: cleanPetId,
        leaseReceipts: body.leaseReceipts,
        transferReceipts: body.transferReceipts,
        rentShortfallRequests: body.rentShortfallRequests,
        publicDecor: body.publicDecor,
        ...(body.decorSampledAtMs !== undefined ? { decorSampledAtMs: Number(body.decorSampledAtMs) } : {}),
        ...(typeof body.sourceSaveId === 'string' ? { sourceSaveId: body.sourceSaveId } : {}),
        ...(body.sourceSaveGen !== undefined ? { sourceSaveGen: Number(body.sourceSaveGen) } : {}),
        ...(typeof body.leaseId === 'string' ? { leaseId: body.leaseId } : {}),
        ...(typeof body.sharingEnabled === 'boolean' ? { sharingEnabled: body.sharingEnabled } : {}),
        heartbeatAtMs: Number(body.heartbeatAtMs) || nowMs,
        nowMs,
      });
      return {
        ok: true,
        sharedLease: this.leaseEngine.getSnapshot(nowMs),
        ticket: this.leaseEngine.buildTicketForPet(cleanPetId, nowMs),
        note: '已同步合租回执与票据。',
      };
    });
  }

  mutateLease(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown> = {},
    nowMs = Date.now(),
  ): { ok: boolean; sharedLease: SharedLeaseSnapshot; note: string; refundA?: number; refundB?: number; ticket?: import('./shared-lease.ts').DuoSharedLeaseTicket | null } {
    const cleanPetId = assertNonEmptyPetId(petId, 'petId');
    const cleanPetName = String(petName || cleanPetId).trim() || cleanPetId;
    return this.withImmediateTx(() => {
      // 注意：ownCash 与在线状态只认 Hub pets 表真实投影（engine.peerLookup），绝不读取 payload.ownCash / online 参数！
      const pets = this.listPets();
      const partnerId = typeof payload.partnerPetId === 'string' && payload.partnerPetId.trim()
        ? payload.partnerPetId.trim()
        : (pets.find((p) => p.petId !== cleanPetId)?.petId ?? '');
      const act = String(action || '').trim().toLowerCase();
      let out: { ok: boolean; note: string; refundA?: number; refundB?: number } = { ok: false, note: `未知合租操作：${act}` };

      if (act === 'propose') {
        const r = this.leaseEngine.propose({
          petId: cleanPetId,
          petName: cleanPetName,
          partnerPetId: partnerId,
          ...(payload.homeTier !== undefined ? { homeTier: String(payload.homeTier) } : {}),
          ...(payload.townName !== undefined ? { townName: String(payload.townName) } : {}),
          ...(payload.townId !== undefined ? { townId: String(payload.townId) } : {}),
          ...(payload.street !== undefined ? { street: String(payload.street) } : {}),
          ...(payload.rentMult !== undefined ? { rentMult: Number(payload.rentMult) } : {}),
          ...(payload.splitRatio !== undefined ? { splitRatio: Number(payload.splitRatio) } : {}),
          ...(payload.allowRentAdvance !== undefined ? { allowRentAdvance: Boolean(payload.allowRentAdvance) } : {}),
          ...(payload.note !== undefined ? { note: String(payload.note) } : {}),
          ...(payload.upgradeFromLeaseId !== undefined ? { upgradeFromLeaseId: String(payload.upgradeFromLeaseId) } : {}),
          nowMs,
        });
        out = { ok: r.ok, note: r.note };
      } else if (act === 'counter') {
        const r = this.leaseEngine.counter({
          petId: cleanPetId,
          ...(payload.splitRatio !== undefined ? { splitRatio: Number(payload.splitRatio) } : {}),
          ...(payload.homeTier !== undefined ? { homeTier: String(payload.homeTier) } : {}),
          ...(payload.townName !== undefined ? { townName: String(payload.townName) } : {}),
          ...(payload.rentMult !== undefined ? { rentMult: Number(payload.rentMult) } : {}),
          ...(payload.note !== undefined ? { note: String(payload.note) } : {}),
          nowMs,
        });
        out = { ok: r.ok, note: r.note };
      } else if (act === 'accept') {
        const r = this.leaseEngine.accept({ petId: cleanPetId, nowMs });
        out = { ok: r.ok, note: r.note };
      } else if (act === 'cancel') {
        const r = this.leaseEngine.cancel({ petId: cleanPetId, nowMs });
        out = { ok: r.ok, note: r.note };
      } else if (act === 'dissolve') {
        const r = this.leaseEngine.dissolve({ petId: cleanPetId, reason: typeof payload.reason === 'string' ? payload.reason : undefined, nowMs });
        out = { ok: r.ok, note: r.note, refundA: r.refundA, refundB: r.refundB };
      } else if (act === 'repay_advance' || act === 'repay') {
        const amt = payload.amount !== undefined ? Number(payload.amount) : Number(payload.amountYuan);
        const r = this.leaseEngine.repayAdvance({ petId: cleanPetId, amountYuan: amt, nowMs });
        out = { ok: r.ok, note: r.note };
      }

      const snap = this.leaseEngine.getSnapshot(nowMs);
      const ticket = this.leaseEngine.buildTicketForPet(cleanPetId, nowMs);
      return { ...out, sharedLease: snap, ticket };
    });
  }

  getSnapshot(hubUrl: string, hubPid: number): HubSnapshot {
    this.assertPair();
    const now = Date.now();
    const rows = this.db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT 20').all() as Array<Record<string, unknown>>;
    const household = this.getHousehold();
    pruneExpiredFridgeNotes(household, now, this.clockFrozen);
    return {
      hubUrl,
      hubPid,
      pets: this.listPets(),
      household,
      trip: this.getTrip(),
      sharedLease: this.getLeaseSnapshot(now),
      coopOps: this.coopEngine.listOpsSummary(20),
      hubMeta: this.coopEngine.getHubMeta(),
      governance: this.getGovernance(now),
      recentMessages: rows.map((r) => this.rowToMessage(r)),
      latestDigestId: (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM duo_digests').get() as { m: number }).m,
      latestDigestUpdatedAtMs: (this.db.prepare('SELECT COALESCE(MAX(updated_at_ms), 0) AS m FROM duo_digests').get() as { m: number }).m,
      tsMs: now,
      tsLocal: localIso(now),
    };
  }
}
