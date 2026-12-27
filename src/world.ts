import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type {
  EventEnvelope,
  Logger,
  RunPhase,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldLamp,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import {
  CloudDuoHubClient,
  CloudHubHttpError,
  ensureCloudHubAuth,
  readCloudHubAuth,
  type CloudHubAuthRecord,
} from './cloud-client.ts';
import {
  DEFAULT_CLOUD_HUB_URL,
  defaultDuoHubDir,
  DUO_DEFAULTS,
  duoConfigGroups,
  normalizeDuoMode,
  normCloudHubUrl,
  type DuoConfigSection,
} from './config.ts';
import { connectOrSpawnHub, type DuoHubClient, type DuoHubServer } from './hub-server.ts';
import {
  advanceSaveFloorDurable,
  batchCoopReceiptsForUpload,
  isCoopActionType,
  loadPendingIntents,
  normalizeCoopActionParams,
  probeAndMergeLegacySaveFloors,
  readLocalCoopGuardFile,
  readLocalCoopReceiptsFile,
  removePendingIntent,
  upsertPendingIntent,
  writeDuoCoopActionsFile,
  writeDuoPublicFile,
  type CoopActionType,
  type CoopHubMeta,
  type CoopLifeCapabilities,
  type CoopOpSummaryItem,
  type CoopPreauthSlot,
  type CoopSealCreateRequest,
  type CoopStageTicket,
} from './coop-ops.ts';
import { writeDuoSharedLeaseTicket, readLocalLeaseReceiptFile } from './shared-lease.ts';
import {
  appendDuoDigestInbox,
  appendDuoDigestSupersedeInbox,
  buildDuoDigestInboxRecord,
  CLOCK_ROLLBACK_TOLERANCE_MS,
  DIGEST_SYNCED_KEYS_MAX,
  DUO_DIGEST_INBOX_FILE,
  isUnreadFridgeNote,
  clipChars,
  type DigestListFilter,
  type DigestQueryOptions,
  type DuoDigest,
  FRIDGE_DAILY_CAP,
  FRIDGE_MAX_ACTIVE,
  loadDuoRuntimeMeta,
  localIso,
  normalizeWakeTier,
  saveDuoRuntimeMeta,
  scopeDuoDigestKey,
  wrapHumanContent,
  wrapRoommateContent,
  writeMergedTripDiaries,
  type CloudRoomInfo,
  type DuoMessage,
  type DuoMode,
  type DuoRuntimeMeta,
  type HubPolicyOptions,
  type HubSnapshot,
  type IDuoHubClient,
  type InboxScope,
  type PetProjection,
  type TripState,
} from './protocol.ts';
import { DUO_DESCRIBE_SPEC } from './tools.ts';
import { sanitizePlannedRouteProjection, syncAgreedTripTicket } from './bridge-ticket.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const PKG_FILE = fileURLToPath(new URL('../package.json', import.meta.url));

const PKG_VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(PKG_FILE, 'utf8')) as { version?: string }).version ?? '0.2.1';
  } catch {
    return '0.2.1';
  }
})();

const HOME_SCENE_RE = /家里|卧室|客厅|厨房|浴室|书房|阳台|自家|小书桌|餐桌|沙发/;

export function formatPeerLiveStatus(pet: PetProjection, nowMs: number = Date.now()): string {
  const untilMs = pet.activityUntil ? Date.parse(pet.activityUntil) : NaN;
  const expired = Number.isFinite(untilMs) && untilMs <= nowMs;
  const untilHM = Number.isFinite(untilMs) && !expired
    ? (() => {
        const d = new Date(untilMs);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      })()
    : '';
  if (!expired && pet.activityKind === 'work') {
    const label = pet.activityLabel || '外出干活';
    const scene = pet.activityScene ? ` @ ${pet.activityScene}` : '';
    const eta = untilHM ? `（预计 ${untilHM} 收工）` : '';
    return `外出干活：${label}${scene}${eta} · 可去掺一脚`;
  }
  if (pet.journeyPhase === 'staying') {
    return `外地旅居（${pet.journeyCity || '外地'}）`;
  }
  if (pet.journeyPhase === 'traveling') {
    return `在途（${pet.journeyOnWay || pet.journeyCity || '路上'}）`;
  }
  if (!expired && pet.atHome === false) {
    const label = pet.activityLabel || '出门逛逛';
    const scene = pet.activityScene ? ` @ ${pet.activityScene}` : '';
    return `外出中：${label}${scene}`;
  }
  if (pet.isSleeping || (!expired && pet.activityKind === 'sleep')) {
    return '在家 · 睡眠中';
  }
  const label = expired ? '日常待机' : (pet.activityLabel || '日常待机');
  const scene = !expired && pet.activityScene ? `（${pet.activityScene}）` : '';
  return `在家 · ${label}${scene}`;
}

export interface DuoWorldOptions {
  cfg: DuoConfigSection;
  dataDir: string;
  botDir: string;
  packageDir: string;
  repoRoot: string;
  botName?: string;
  persist?: (patch: Partial<DuoConfigSection>) => void;
  pollMs?: number;
  /** 仅测试/高级注入用：覆盖 Hub 治理与共振纪要限流策略。 */
  policyOverrides?: Partial<HubPolicyOptions>;
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readJsonWithMtime(filePath: string): { data: Record<string, unknown>; mtimeMs: number } | null {
  try {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    return { data: JSON.parse(raw) as Record<string, unknown>, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function ticketOwnerTagFromTicketFile(dataDir: string): string {
  try {
    const p = join(dataDir, 'duo-shared-lease.json');
    if (!existsSync(p)) return '';
    const raw = JSON.parse(readFileSync(p, 'utf8')) as { selfPetId?: string };
    return typeof raw?.selfPetId === 'string' ? raw.selfPetId : '';
  } catch {
    return '';
  }
}

export class DuoWorld implements World {
  readonly id = 'duo';
  private readonly cfg: DuoConfigSection;
  private readonly opts: DuoWorldOptions;
  private readonly pollMs: number;
  private readonly explicitPollMs: boolean;
  private host: WorldHost | null = null;
  private log: Logger | null = null;
  private client: IDuoHubClient | null = null;
  private localClient: DuoHubClient | null = null;
  private ownedServer: DuoHubServer | null = null;
  private connectedMode: DuoMode | null = null;
  private connectedHubDir = '';
  private cloudAuth: CloudHubAuthRecord | null = null;
  private cloudRoom: CloudRoomInfo | null = null;
  private connectedCloudKey = '';
  private cloudBackoffUntilMs = 0;
  private archiveBackoffUntilMs = 0;
  private cloudFailStreak = 0;
  private failedJoinCode = '';
  private controlOpTail: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sseAbort: AbortController | null = null;
  private sseConnected = false;
  private ssePetId = '';
  private runGen = 0;
  private tickInFlight: Promise<void> | null = null;
  private hubInitInFlight: Promise<DuoHubClient> | null = null;
  private cloudInitInFlight: Promise<IDuoHubClient | null> | null = null;
  private lastTickAt = 0;
  private lastHubError = '';
  private handoffQuietUntilMs = 0;
  private lastSnapshot: HubSnapshot | null = null;
  private readonly instanceId = randomUUID();
  private readonly deliveredIds = new Set<string>();
  private readonly pendingDigest = new Map<string, DuoMessage>();
  private readonly inFlightMessageIds = new Map<string, number>(); // msg.eventId -> msg.id
  private readonly inFlightCursors = new Map<string, number>(); // msg.eventId -> cursor
  private readonly inFlightDigestBatches = new Map<string, Array<{ msgId: number; eventId: string }>>();
  private digestGen = 0;
  private digestScheduled = false;
  private digestScheduledAtMs = 0;
  private ttsActiveUntilMs = 0;
  private lastReportedTtsUntilMs = 0;
  private lastSyncedPetId = '';
  private lastPolicySig = '';
  private syncedDiarySig = '';
  private stopped = false;
  /** 实例私有运行时元数据：时钟回拨高水位、纪要同步游标、未读冰箱贴指纹。 */
  private readonly runtimeMeta: DuoRuntimeMeta;
  private runtimeMetaSavedAtMs = 0;
  private freezeAnnounced = false;
  private fridgePrimed = false;
  private fridgePushGen = 0;
  private fridgePendingSig = '';
  /** 我所贴便签的已读指纹，用于发现室友已读/揭下。 */
  private readonly myFridgeNotes = new Map<string, { sig: string; expiresAtMs?: number; text: string }>();
  private readonly fridgeSelfActed = new Set<string>();
  /** 轨道三 A：回合级防刷保护（单回合最多成功写入 1 条手记）与待附议搭便车缓存（最多 2 条）。 */
  private digestTurnSeq = 0;
  private digestSavedInTurnSeq = -1;
  private digestSaveInFlightTurnSeq = -1;
  private inActiveRun = false;
  private pendingSecondHints: DuoDigest[] = [];
  /** v2.4 本机协作会话与状态缓存（严禁把构造期 instanceId 用作跨重启建单来源身份）。 */
  private coopSessionToken = '';
  private coopSessionHubUrl = '';
  private coopSessionPetId = '';
  private lastCoopHubMeta: CoopHubMeta | null = null;
  private lastCoopOps: CoopOpSummaryItem[] = [];
  private lastCoopReconcileHold = false;
  private lastCoopReconcileHoldReason = '';

  constructor(opts: DuoWorldOptions) {
    this.opts = opts;
    this.cfg = opts.cfg ?? DUO_DEFAULTS();
    this.explicitPollMs = typeof opts.pollMs === 'number' && Number.isFinite(opts.pollMs);
    this.pollMs = Math.max(1000, opts.pollMs ?? 5000);
    this.runtimeMeta = loadDuoRuntimeMeta(opts.dataDir);
  }

  /**
   * 本机时钟回拨保护（纯实例私有，绝不写共享 Hub 库或云端）：倒退超过 60 秒即激活告警并冻结
   * 自动过期/冷却清零/日额重置，期间绝不下调高水位；时间自然追平或人工确认后解除。
   */
  private checkClockRollback(nowMs: number): void {
    const meta = this.runtimeMeta;
    if (meta.clock_rollback_alert && nowMs >= meta.last_tick_at_ms) meta.clock_rollback_alert = null;
    if (meta.last_tick_at_ms > 0 && nowMs < meta.last_tick_at_ms - CLOCK_ROLLBACK_TOLERANCE_MS) {
      if (!meta.clock_rollback_alert) {
        this.log?.warn(`双宠同居检测到系统时钟回拨约 ${Math.round((meta.last_tick_at_ms - nowMs) / 1000)} 秒，已冻结自动过期、冷却清零与日额重置，直到时间追平或人工确认。`);
      }
      meta.clock_rollback_alert = {
        active: true,
        detectedAtMs: meta.clock_rollback_alert?.detectedAtMs ?? nowMs,
        prevAtMs: meta.last_tick_at_ms,
        observedAtMs: nowMs,
        deltaMs: meta.last_tick_at_ms - nowMs,
      };
      this.saveRuntimeMeta(nowMs, true);
      return;
    }
    if (nowMs > meta.last_tick_at_ms) meta.last_tick_at_ms = nowMs;
    this.saveRuntimeMeta(nowMs);
  }

  private saveRuntimeMeta(nowMs: number, force = false): void {
    // 高水位每分钟才落盘一次，避免每 tick 写盘
    if (!force && nowMs - this.runtimeMetaSavedAtMs < 60_000) return;
    this.runtimeMetaSavedAtMs = nowMs;
    try {
      saveDuoRuntimeMeta(this.opts.dataDir, this.runtimeMeta);
    } catch {
      // ignore transient disk errors
    }
  }

  /** 人工确认时间已校准：对齐高水位并原子落盘解除冻结。 */
  private clearClockRollbackAlert(): void {
    const nowMs = Date.now();
    this.runtimeMeta.last_tick_at_ms = nowMs;
    this.runtimeMeta.clock_rollback_alert = null;
    this.saveRuntimeMeta(nowMs, true);
  }

  /** 把本实例的回拨冻结态告知本机 Hub（仅 Hub 内存，不落共享库）。 */
  private async syncFreezeToHub(client: DuoHubClient): Promise<void> {
    const frozen = Boolean(this.runtimeMeta.clock_rollback_alert);
    if (frozen === this.freezeAnnounced) return;
    await client.setClockRollbackFrozen(this.resolvePetId(), frozen);
    this.freezeAnnounced = frozen;
  }

  private legacyBareDigestKeys(): string[] {
    const meta = this.runtimeMeta;
    return [...new Set([...meta.syncedResonantKeys, ...meta.syncedSupersededKeys])]
      .filter((k) => !/^room:[0-9a-f]{12}:/.test(k));
  }

  private readLegacyBareInboxSignatures(): Map<string, Set<string>> | null {
    try {
      const fp = join(this.opts.dataDir, 'keepsake-inbox', DUO_DIGEST_INBOX_FILE);
      if (!existsSync(fp)) return null;
      const raw = readFileSync(fp, 'utf8');
      const out = new Map<string, Set<string>>();
      for (const line of raw.split(/\r?\n/)) {
        const text = line.trim();
        if (!text) continue;
        try {
          const rec = JSON.parse(text) as Record<string, unknown>;
          if (!rec || typeof rec !== 'object' || rec.op) continue;
          const key = typeof rec.sourceKey === 'string' ? rec.sourceKey : '';
          const summary = typeof rec.summary === 'string' ? rec.summary : '';
          const tsMs = typeof rec.tsMs === 'number' ? rec.tsMs : Number.NaN;
          if (!key || !summary || !Number.isFinite(tsMs)) continue;
          const set = out.get(key) ?? new Set<string>();
          set.add(`${summary}\u0000${tsMs}`);
          out.set(key, set);
        } catch {
          // ignore malformed legacy inbox lines
        }
      }
      return out;
    } catch {
      return null;
    }
  }

  private roomMatchesLegacyBareKeys(
    digests: readonly DuoDigest[],
    bareSig: Map<string, Set<string>> | null = this.readLegacyBareInboxSignatures(),
  ): boolean {
    // 只有旧收件箱真实存在且能通过签名证实时才认领旧裸键主房；缺失签名证据一律保守隔离
    if (bareSig === null || digests.length === 0) return false;
    return digests.some((d) => {
      const sigs = bareSig.get(d.digestKey);
      if (!sigs) return false;
      const rec = buildDuoDigestInboxRecord(d);
      return sigs.has(`${String(rec.summary ?? '')}\u0000${d.createdAtMs}`);
    });
  }

  private async probeLegacyOwnerInDescendingPages(client: IDuoHubClient): Promise<boolean> {
    const bareSig = this.readLegacyBareInboxSignatures();
    let beforeId: number | undefined;
    let scanned = 0;
    const MAX_PROBE_ITEMS = 1000;
    while (scanned < MAX_PROBE_ITEMS) {
      const page = await client.listDigests({
        limit: 50,
        ...(beforeId !== undefined ? { beforeId } : {}),
      });
      if (!page.items.length) return false;
      if (this.roomMatchesLegacyBareKeys(page.items, bareSig)) return true;
      scanned += page.items.length;
      const nextBefore = page.nextBeforeId
        ?? (page.items.length === 50 ? Math.min(...page.items.map((d) => d.id)) : null);
      if (nextBefore === null || !Number.isFinite(nextBefore) || nextBefore <= 0 || nextBefore === beforeId) return false;
      beforeId = nextBefore;
    }
    return false;
  }

  /** 解析当前房间导出键前缀：主房间保持裸键，其余房间加稳定前缀避免跨房同键互相覆盖/误关。 */
  private async resolveDigestRoomScope(client: IDuoHubClient): Promise<string> {
    const meta = this.runtimeMeta;
    const roomId = (client as { roomId?: string }).roomId || this.cloudRoom?.roomId || '';
    const identity = client.mode === 'cloud'
      ? `cloud:${roomId}`
      : `local:${this.connectedHubDir || this.resolveHubDir()}`;
    const scopedToken = `room:${createHash('sha1').update(identity).digest('hex').slice(0, 12)}`;
    if (!meta.digestPrimaryRoomScope && !meta.digestLegacyPending) {
      const bareInbox = this.readLegacyBareInboxSignatures();
      const legacyKeys = this.legacyBareDigestKeys();
      const hasLegacyCursor = meta.lastSyncedDigestId > 0 || meta.lastSyncedDigestUpdatedAtMs > 0;
      const hasLegacyInboxRecord = bareInbox !== null && legacyKeys.some((k) => bareInbox.has(k));
      if (hasLegacyCursor || hasLegacyInboxRecord) {
        meta.digestLegacyPending = true;
      } else {
        meta.digestPrimaryRoomScope = identity;
        meta.digestRoomScope = identity;
        return '';
      }
    }
    if (!meta.digestPrimaryRoomScope && meta.digestLegacyPending) {
      if (meta.digestRoomScope === identity) {
        return scopedToken;
      }
      // 旧裸键归属未知：倒序分页探测当前房间最新共振/历史纪要是否与旧收件箱裸键签名一致；
      // 探测只用于判定归属，不把倒序探测结果混入正常同步游标。
      if (await this.probeLegacyOwnerInDescendingPages(client)) {
        const wasSwitched = meta.digestRoomScope !== undefined && meta.digestRoomScope !== identity;
        meta.digestPrimaryRoomScope = identity;
        delete meta.digestLegacyPending;
        meta.digestRoomScope = identity;
        if (wasSwitched) {
          meta.lastSyncedDigestId = 0;
          meta.lastSyncedDigestUpdatedAtMs = 0;
        }
        this.saveRuntimeMeta(Date.now(), true);
        return '';
      }
      meta.digestRoomScope = identity;
      meta.lastSyncedDigestId = 0;
      meta.lastSyncedDigestUpdatedAtMs = 0;
      this.saveRuntimeMeta(Date.now(), true);
      return scopedToken;
    }
    if (!meta.digestPrimaryRoomScope) {
      meta.digestPrimaryRoomScope = identity;
      meta.digestRoomScope = identity;
      return '';
    }
    if (meta.digestRoomScope !== identity) {
      meta.digestRoomScope = identity;
      meta.lastSyncedDigestId = 0;
      meta.lastSyncedDigestUpdatedAtMs = 0;
      this.saveRuntimeMeta(Date.now(), true);
    }
    if (identity === meta.digestPrimaryRoomScope) return '';
    return scopedToken;
  }

  /** 新云端 Hub 契约会在快照透出纪要更新水位；旧版云端缺失该字段即不支持共鸣分级/溯源。 */
  private async cloudDigestContractSupported(client: IDuoHubClient): Promise<boolean> {
    if (client.mode !== 'cloud') return true;
    if (this.lastSnapshot && typeof this.lastSnapshot.latestDigestUpdatedAtMs === 'number') return true;
    const snap = await client.snapshot();
    this.lastSnapshot = snap;
    return typeof snap.latestDigestUpdatedAtMs === 'number';
  }

  /** 增量拉取变更纪要，严格过滤 T1_CANDIDATE，仅追加共振/自动纪要入库行与软失效事件行到私有 keepsake-inbox/duo-digest.jsonl。 */
  private async syncDigestsToInbox(client: IDuoHubClient, force = false): Promise<void> {
    const meta = this.runtimeMeta;
    const roomToken = await this.resolveDigestRoomScope(client);
    const snapLatestId = this.lastSnapshot?.latestDigestId ?? 0;
    const snapLatestUpdated = this.lastSnapshot?.latestDigestUpdatedAtMs;
    // 本机 Hub、已有 updatedAtMs 水位、或快照带 latestDigestUpdatedAtMs 时一律走变更游标，防止首拍 lastSnapshot 为空时误退回 afterId 丢更新
    const supportsUpdatedCursor =
      snapLatestUpdated !== undefined
      || meta.lastSyncedDigestUpdatedAtMs > 0
      || client.mode === 'local';
    if (!force) {
      if (snapLatestUpdated !== undefined) {
        if (snapLatestUpdated <= meta.lastSyncedDigestUpdatedAtMs && snapLatestId <= meta.lastSyncedDigestId) {
          return;
        }
      } else if (snapLatestId <= meta.lastSyncedDigestId) {
        return;
      }
    }

    const res = supportsUpdatedCursor
      ? await client.listDigests({ updatedAfterMs: meta.lastSyncedDigestUpdatedAtMs, limit: 50 })
      : await client.listDigests({ afterId: meta.lastSyncedDigestId, limit: 50 });

    const resonantSet = new Set(meta.syncedResonantKeys);
    const supersededSet = new Set(meta.syncedSupersededKeys);
    const toAppendResonant: DuoDigest[] = [];
    const toAppendSupersede: Array<{ digest: DuoDigest; supersededBySourceKey?: string | null }> = [];
    const newResonantKeys: string[] = [];
    const newSupersededKeys: string[] = [];

    for (const d of res.items) {
      const tier = d.tier ?? (d.source === 'auto' ? 'T2_RESONANT' : 'T1_CANDIDATE');
      if (tier === 'T1_CANDIDATE') {
        // 严格过滤：未共振的 T1_CANDIDATE 绝不写入 duo-digest.jsonl
        continue;
      }
      const exportKey = scopeDuoDigestKey(d.digestKey, roomToken);
      if (tier === 'SUPERSEDED') {
        // 仅对曾导出的条目追加软失效事件行：除近期 500 条环缓冲外，兜底结合 source='auto' 或 secondedAtMs!==null 防历史共振条出环后漏推
        const wasExported =
          resonantSet.has(exportKey)
          || d.source === 'auto'
          || d.secondedAtMs !== null;
        if (wasExported && !supersededSet.has(exportKey)) {
          toAppendSupersede.push({ digest: d, supersededBySourceKey: d.supersededByDigestKey ?? null });
          supersededSet.add(exportKey);
          newSupersededKeys.push(exportKey);
        }
        continue;
      }
      if (d.source === 'auto' || tier === 'T2_RESONANT') {
        if (!resonantSet.has(exportKey)) {
          toAppendResonant.push(d);
          resonantSet.add(exportKey);
          newResonantKeys.push(exportKey);
        }
      }
    }

    if (toAppendResonant.length > 0) {
      appendDuoDigestInbox(this.opts.dataDir, toAppendResonant, roomToken);
    }
    if (toAppendSupersede.length > 0) {
      appendDuoDigestSupersedeInbox(this.opts.dataDir, toAppendSupersede, roomToken);
    }

    if (newResonantKeys.length > 0) {
      // FIFO 环缓冲：新键在前，最多保留 500 条，同时镜像旧字段 syncedDigestKeys 保持兼容
      meta.syncedResonantKeys = [...new Set([...newResonantKeys.reverse(), ...meta.syncedResonantKeys])].slice(0, DIGEST_SYNCED_KEYS_MAX);
      meta.syncedDigestKeys = [...meta.syncedResonantKeys];
    }
    if (newSupersededKeys.length > 0) {
      meta.syncedSupersededKeys = [...new Set([...newSupersededKeys.reverse(), ...meta.syncedSupersededKeys])].slice(0, DIGEST_SYNCED_KEYS_MAX);
    }

    let maxId = meta.lastSyncedDigestId;
    let maxUpdated = meta.lastSyncedDigestUpdatedAtMs;
    for (const d of res.items) {
      if (d.id > maxId) maxId = d.id;
      const u = d.updatedAtMs || d.createdAtMs || 0;
      if (u > maxUpdated) maxUpdated = u;
    }
    if (res.items.length < 50) {
      if (res.latestDigestId > maxId) maxId = res.latestDigestId;
      if (typeof res.latestDigestUpdatedAtMs === 'number' && res.latestDigestUpdatedAtMs > maxUpdated) {
        maxUpdated = res.latestDigestUpdatedAtMs;
      }
    }
    meta.lastSyncedDigestId = maxId;
    meta.lastSyncedDigestUpdatedAtMs = maxUpdated;
    this.saveRuntimeMeta(Date.now(), true);

    await this.refreshPendingSecondHints(client).catch(() => {});
  }

  /** 刷新本地缓存的最多 2 条室友待附议候选（仅供自然对话搭便车摘要展示，绝不主动唤醒）。 */
  private async refreshPendingSecondHints(client: IDuoHubClient): Promise<void> {
    const myId = this.resolvePetId();
    const pending = await client.listDigests({
      filter: 'pending_second',
      excludeAuthorPetId: myId,
      limit: 2,
    });
    // 旧版云端会忽略 filter/excludeAuthorPetId 且不返回 tier，必须在客户端二次过滤防误报待附议
    this.pendingSecondHints = pending.items
      .filter((d) => d.tier === 'T1_CANDIDATE' && d.authorPetId !== myId)
      .slice(0, 2);
  }

  /** 冰箱贴两条搭车通知：待读便签快照（投递时二次校验）与室友已读/揭下动态。 */
  private pushFridgeSignals(snap: HubSnapshot): void {
    if (!this.host || this.stopped) return;
    const myId = this.resolvePetId();
    const nowMs = Date.now();
    const notes = snap.household?.fridgeNotes ?? [];
    const unread = notes.filter((n) => isUnreadFridgeNote(n, myId, nowMs));
    const sig = unread.map((n) => n.id).sort().join(',');
    const me = snap.pets.find((p) => p.petId === myId);
    // 刚上线首拍 / 睡眠免打扰 / 非 full 档搭车；在线清醒且 full 档有新贴入才即时投递
    const piggyback = !this.fridgePrimed || !me || me.isSleeping || nowMs < me.handoffQuietUntilMs
      || normalizeWakeTier(this.cfg.wakeTier) !== 'full';
    this.fridgePrimed = true;
    if (unread.length > 0 && sig !== this.runtimeMeta.lastFridgeUnreadSig && sig !== this.fridgePendingSig) {
      const token = ++this.fridgePushGen;
      this.fridgePendingSig = sig;
      this.host.pushDeferred(
        {
          type: 'duo.fridge_note',
          senderKey: 'duo:fridge:unread_snapshot',
          meta: { instanceId: this.instanceId, kind: 'fridge_unread' },
          render: () => {
            // 同批更新的快照只投递最新一张
            if (token !== this.fridgePushGen || this.stopped) return null;
            // 二次校验：投递时重算有效未读，归零则不落库不投递
            const list = (this.lastSnapshot?.household?.fridgeNotes ?? [])
              .filter((n) => isUnreadFridgeNote(n, myId, Date.now()));
            if (list.length === 0) {
              this.fridgePendingSig = '';
              return null;
            }
            this.fridgePendingSig = '';
            this.runtimeMeta.lastFridgeUnreadSig = list.map((n) => n.id).sort().join(',');
            this.saveRuntimeMeta(Date.now(), true);
            const lines = list.map((n) => {
              const from = n.authorKind === 'human' ? `主人「${n.authorPetName}」` : `室友「${n.authorPetName}」`;
              const left = n.expiresAtMs ? `（剩约 ${Math.ceil((n.expiresAtMs - Date.now()) / 3_600_000)} 小时）` : '';
              const body = n.authorKind === 'human'
                ? wrapHumanContent(n.authorPetName, n.text)
                : wrapRoommateContent(n.authorPetName, n.text);
              return `- [${n.id}] ${from}贴给${n.targetPetId === 'all' ? '全员' : '你'}：${body}${left}`;
            });
            return [
              `[冰箱贴] 客厅冰箱上有 ${list.length} 张待读便签：`,
              ...lines,
              '提示：贴给全员的公共便签不可单方揭下，请调用 duo_fridge(action="ack") 标记已读；只有本人所贴或单定向给自己的便签才能 remove。',
            ].join('\n');
          },
        },
        { trigger: piggyback ? 'piggyback' : 'debounce' },
      );
    }

    // 室友已读 / 揭下我所贴的便签：单句观察搭车告知
    const seen = new Set<string>();
    let line = '';
    for (const n of notes) {
      if (n.authorKind === 'human' || n.authorPetId !== myId) continue;
      const readSig = (n.readByPetIds || []).join(',');
      const prev = this.myFridgeNotes.get(n.id);
      if (prev && prev.sig !== readSig) {
        const readers = (n.readByPetIds || [])
          .filter((id) => id !== myId)
          .map((id) => snap.pets.find((p) => p.petId === id)?.petName || '室友');
        line = `[冰箱贴动态] 室友${readers.join('、')}已读了你留的便签（${clipChars(n.text, 20)}）。`;
      }
      this.myFridgeNotes.set(n.id, { sig: readSig, expiresAtMs: n.expiresAtMs, text: n.text });
      seen.add(n.id);
      if (line) break;
    }
    if (!line) {
      for (const [id, prev] of this.myFridgeNotes) {
        if (seen.has(id)) continue;
        this.myFridgeNotes.delete(id);
        if (this.fridgeSelfActed.delete(id)) continue;
        if (!(prev.expiresAtMs && prev.expiresAtMs <= nowMs)) {
          line = `[冰箱贴动态] 你留的便签（${clipChars(prev.text, 20)}）已不在冰箱上（双方已读自动归档，或被主人/室友揭下）。`;
          break;
        }
      }
    }
    if (line) {
      this.host.pushDeferred(
        {
          type: 'duo.fridge_note',
          senderKey: 'duo:fridge:ack',
          meta: { instanceId: this.instanceId, kind: 'fridge_ack' },
          render: () => line,
        },
        { trigger: 'piggyback' },
      );
    }
  }

  private resolveMode(): DuoMode {
    return normalizeDuoMode(this.cfg.mode);
  }

  private resolveCloudHubUrl(): string {
    const raw = typeof this.cfg.cloudHubUrl === 'string' ? this.cfg.cloudHubUrl.trim() : '';
    return normCloudHubUrl(raw || DEFAULT_CLOUD_HUB_URL);
  }

  private resolveCloudRoomCode(): string {
    return String(this.cfg.cloudRoomCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  private resolvePetId(): string {
    if (this.resolveMode() === 'cloud' && this.cloudAuth?.petId) {
      return this.cloudAuth.petId;
    }
    const raw = typeof this.cfg.petId === 'string' ? this.cfg.petId.trim() : '';
    const dirHash = createHash('sha1').update(resolve(this.opts.dataDir || '.')).digest('hex').slice(0, 6);
    if (raw) {
      if (/^[a-zA-Z0-9_-]+$/.test(raw)) {
        return raw.toLowerCase();
      }
      const asciiSlug = raw.replace(/[^a-zA-Z0-9_-]+/g, '').toLowerCase();
      const rawHash = createHash('sha1').update(raw).digest('hex').slice(0, 8);
      return asciiSlug ? `${asciiSlug}-${rawHash}` : `pet-${rawHash}`;
    }
    const botLabel = basename(this.opts.botDir || '') || 'coo';
    const cleanBot = botLabel.toLowerCase().replace(/[^a-z0-9]+/g, '');
    return `${cleanBot || 'pet'}-${dirHash}`;
  }

  private pickOtherPet(pets: readonly PetProjection[], myId: string, nowMs: number = Date.now()): PetProjection | null {
    const online = pets.find((p) => p.petId !== myId && nowMs - p.updatedAtMs <= 60_000);
    if (online) return online;
    return pets.find((p) => p.petId !== myId) || null;
  }

  private resolvePetName(): string {
    const raw = typeof this.cfg.petName === 'string' ? this.cfg.petName.trim() : '';
    return raw || this.opts.botName || 'Coopanion';
  }

  private resolveHubDir(): string {
    const raw = typeof this.cfg.hubDir === 'string' ? this.cfg.hubDir.trim() : '';
    return resolve(raw || defaultDuoHubDir());
  }

  private readLocalProjection(nowMs: number = Date.now()): PetProjection {
    const petId = this.resolvePetId();
    const petName = this.resolvePetName();
    const wakeTier = normalizeWakeTier(this.cfg.wakeTier);

    const share = this.cfg.shareLifeAndJourney !== false;
    const life = share ? readJsonSafe(join(this.opts.dataDir, 'life-public.json')) : null;
    const journeyFile = share ? readJsonWithMtime(join(this.opts.dataDir, 'journey-public.json')) : null;
    const journey = journeyFile?.data ?? null;

    const lifeUpdatedMs =
      typeof life?.updatedAtMs === 'number' && Number.isFinite(life.updatedAtMs)
        ? life.updatedAtMs
        : typeof life?.updatedAt === 'string'
          ? Date.parse(life.updatedAt)
          : 0;
    const lifeStale = Number.isFinite(lifeUpdatedMs) && lifeUpdatedMs > 0 && nowMs - lifeUpdatedMs > 30 * 60_000;

    const asleepUntil = typeof life?.asleepUntil === 'string' ? life.asleepUntil : '';
    const asleepMs = asleepUntil ? Date.parse(asleepUntil) : NaN;
    const isSleeping = Number.isFinite(asleepMs) && asleepMs > nowMs;

    const ledger = (life?.ledger as Record<string, unknown> | undefined) || {};
    const town = (life?.town as Record<string, unknown> | undefined) || {};
    const vitalsRaw = (life?.vitals as Record<string, unknown> | undefined) || {};
    const activityObj = life?.activity as Record<string, unknown> | null | undefined;
    const actUntilMs = typeof activityObj?.until === 'string' ? Date.parse(activityObj.until) : NaN;
    const actActive = Boolean(activityObj) && (!Number.isFinite(actUntilMs) || actUntilMs > nowMs);
    const rawActivity = actActive
      ? typeof activityObj?.label === 'string' && activityObj.label.trim()
        ? activityObj.label.trim()
        : typeof activityObj?.title === 'string' && activityObj.title.trim()
          ? activityObj.title.trim()
          : typeof activityObj?.kind === 'string' && activityObj.kind.trim()
            ? activityObj.kind.trim()
            : isSleeping
              ? '睡眠中'
              : '日常待机'
      : isSleeping
        ? '睡眠中'
        : '日常待机';
    const activityLabel = lifeStale ? `${rawActivity}(已久未动)` : rawActivity;

    const jUpdatedMs = journeyFile ? journeyFile.mtimeMs : NaN;
    const jStale = Number.isFinite(jUpdatedMs) && jUpdatedMs > 0 && nowMs - jUpdatedMs > 60 * 60_000;
    const jCity = (journey?.city as Record<string, unknown> | undefined) || {};
    const jOnWay = (journey?.onWay as Record<string, unknown> | null | undefined) || null;
    const jMoney = (journey?.money as Record<string, unknown> | undefined) || {};
    const jPhase = typeof journey?.phase === 'string' ? journey.phase : '';
    const destCity = typeof journey?.destinationCity === 'string' ? journey.destinationCity.trim() : '';
    const rawOnWay = jOnWay && typeof jOnWay.what === 'string' ? jOnWay.what : '';
    const journeyOnWay = rawOnWay || (jPhase === 'traveling' && destCity ? `前往 ${destCity}` : '');
    const journeyCityName = typeof jCity.name === 'string' ? (jStale ? `${jCity.name}(已久未动)` : jCity.name) : '';

    const pzDangerActive = false;

    const safeNum = (v: unknown, fb = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : (Number.isFinite(Number(v)) ? Number(v) : fb));
    const safeStr = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const safeOptNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

    const inTrip = jPhase === 'traveling' || jPhase === 'staying';
    let activityKind: 'work' | 'act' | 'sleep' | 'idle' = 'idle';
    let activityId = '';
    let activityScene = '';
    let activityUntil = '';
    let atHome = !inTrip;

    if (actActive && activityObj) {
      activityKind = activityObj.kind === 'work' ? 'work' : 'act';
      activityId = safeStr(activityObj.id, 64);
      activityScene = safeStr(activityObj.scene, 80);
      activityUntil = safeStr(activityObj.until, 48);
      const isHomeScene = !activityScene || HOME_SCENE_RE.test(activityScene);
      atHome = !inTrip && activityKind !== 'work' && !(activityObj.occupiesPlace === true && !isHomeScene);
    } else if (isSleeping) {
      activityKind = 'sleep';
      activityId = 'sleep';
      activityScene = inTrip ? (journeyCityName ? `${journeyCityName}住处` : '酒店') : '家里卧室';
      activityUntil = safeStr(asleepUntil, 48);
      atHome = !inTrip;
    }

    const decorSampledAtMs = share
      ? (typeof life?.decorSampledAtMs === 'number' && Number.isFinite(life.decorSampledAtMs) && life.decorSampledAtMs > 0
          ? Math.floor(life.decorSampledAtMs)
          : 0)
      : 0;
    const decorSharingEnabled = share && Boolean(life) && decorSampledAtMs > 0;
    const sickUntilMs = typeof life?.sickUntil === 'string' ? Date.parse(life.sickUntil) : NaN;
    const isSick = Boolean(
      share && (
        life?.isSick === true
        || (Number.isFinite(sickUntilMs) && sickUntilMs > nowMs)
        || (typeof life?.sickEpisodeId === 'string' && life.sickEpisodeId.trim())
      ),
    );
    const sickEpisodeId = share && typeof life?.sickEpisodeId === 'string' ? life.sickEpisodeId.trim().slice(0, 80) : '';
    const sickSampledAtMs = share && isSick
      ? (typeof life?.sickSampledAtMs === 'number' && Number.isFinite(life.sickSampledAtMs)
          ? Math.floor(life.sickSampledAtMs)
          : (Number.isFinite(lifeUpdatedMs) && lifeUpdatedMs > 0 ? Math.floor(lifeUpdatedMs) : nowMs))
      : undefined;

    return {
      petId: petId.slice(0, 64),
      petName: petName.trim().slice(0, 32) || 'Coopanion',
      updatedAtMs: nowMs,
      updatedAtLocal: localIso(nowMs),
      lifeCity: safeStr(town.name, 32),
      townId: safeStr(town.id, 64),
      homeTier: safeStr((life?.home as Record<string, unknown> | undefined)?.tier, 32),
      publicDecor: decorSharingEnabled && Array.isArray(life?.publicDecor)
        ? (life.publicDecor as Array<{ id: string; room: string; slot?: string; name?: string }>)
        : [],
      decorSampledAtMs,
      decorSharingEnabled,
      ...(isSick ? { isSick: true } : {}),
      ...(sickEpisodeId ? { sickEpisodeId } : {}),
      ...(sickSampledAtMs !== undefined ? { sickSampledAtMs } : {}),
      lifeWeather: safeStr(town.weather, 32),
      asleepUntil: asleepUntil.slice(0, 48),
      isSleeping,
      cash: safeNum(ledger.cash, 0),
      ownCash: safeNum(ledger.ownCash, 0),
      allowanceCash: safeNum(ledger.allowanceCash, 0),
      vitals: {
        food: safeOptNum(vitalsRaw.food),
        energy: safeOptNum(vitalsRaw.energy),
        clean: safeOptNum(vitalsRaw.clean),
        fun: safeOptNum(vitalsRaw.fun),
        social: safeOptNum(vitalsRaw.social),
      },
      activityLabel: activityLabel.trim().slice(0, 80) || '日常待机',
      activityKind,
      activityId,
      activityScene,
      activityUntil,
      atHome,
      journeyPhase: safeStr(jPhase, 32),
      journeyCity: journeyCityName.trim().slice(0, 48),
      journeyCityId: safeStr(jCity.id, 64),
      hotelTier: safeStr(journey?.hotelTier, 32),
      journeyOnWay: journeyOnWay.trim().slice(0, 80),
      journeySpent: Math.max(0, safeNum(jMoney.spent, 0)),
      pzDangerActive,
      handoffQuietUntilMs: this.handoffQuietUntilMs,
      ttsSpeakingUntilMs: this.ttsActiveUntilMs > nowMs ? this.ttsActiveUntilMs : 0,
      wakeTier,
      ...(() => {
        const cleanList = (v: unknown, maxItems: number, maxLen: number, maxTotal: number): string[] => {
          if (!Array.isArray(v)) return [];
          const out: string[] = [];
          for (const item of v) {
            if (out.length >= maxItems) break;
            if (typeof item !== 'string') continue;
            const s = item.replace(/\s+/g, ' ').trim().slice(0, maxLen);
            if (!s || out.includes(s)) continue;
            if (JSON.stringify([...out, s]).length > maxTotal) break;
            out.push(s);
          }
          return out;
        };
        const lifeProfile = life?.profile && typeof life.profile === 'object' && !Array.isArray(life.profile)
          ? (life.profile as Record<string, unknown>)
          : null;
        let profileSummary: string | undefined;
        if (lifeProfile) {
          const parts: string[] = [];
          const bot = typeof lifeProfile.botName === 'string' ? lifeProfile.botName.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
          const home = typeof lifeProfile.homeCity === 'string' ? lifeProfile.homeCity.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
          if (bot) parts.push(bot);
          if (home) parts.push(`住在${home}`);
          if (Array.isArray(lifeProfile.traits)) {
            const traits = cleanList(lifeProfile.traits, 6, 40, 160);
            if (traits.length) parts.push(traits.join('、'));
          }
          const joined = parts.join(' · ').replace(/\s+/g, ' ').trim().slice(0, 200);
          if (joined) profileSummary = joined;
        }
        const thoughts = cleanList(life?.thoughts, 3, 80, 200);
        const wishlist = cleanList(journey?.wishlist, 20, 40, 300);
        const plannedRoute = sanitizePlannedRouteProjection(journey?.plannedRoute);
        return {
          ...(profileSummary ? { profileSummary } : {}),
          ...(thoughts.length ? { thoughts } : {}),
          ...(wishlist.length ? { wishlist } : {}),
          ...(plannedRoute !== undefined
            ? { plannedRoute }
            : (journey && journey.plannedRoute === null ? { plannedRoute: null } : {})),
        };
      })(),
    };
  }

  /** 单 34：把当前 LOCKED/CANCELLED 的 TripState 同步进共享 dataDir 的指令票（Duo 唯一写入者）。 */
  private syncAgreedTicketFrom(
    trip: TripState | null | undefined,
    opts: { roomId?: string; pets?: Array<{ petId: string; petName: string }> } = {},
  ): void {
    try {
      const t = trip === undefined ? (this.lastSnapshot?.trip ?? null) : trip;
      const pets = opts.pets ?? (this.lastSnapshot?.pets ?? []).map((p) => ({ petId: p.petId, petName: p.petName }));
      const logger = (this.log ?? this.host?.log) as { warn?: (m: string) => void } | undefined;
      syncAgreedTripTicket(
        this.opts.dataDir,
        {
          trip: t,
          myPetId: this.resolvePetId(),
          ...(opts.roomId ? { roomId: opts.roomId } : {}),
          pets,
          nowMs: Date.now(),
        },
        logger,
      );
    } catch (err) {
      const logger = (this.log ?? this.host?.log) as { warn?: (m: string) => void } | undefined;
      logger?.warn?.(`指令票同步异常：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private withdrawInFlightEvents(): void {
    if (typeof this.host?.withdrawPending === 'function') {
      for (const cursor of this.inFlightCursors.values()) {
        void this.host.withdrawPending(cursor).catch(() => {});
      }
    }
    this.inFlightCursors.clear();
  }

  private clearDeliveryQueues(): void {
    this.withdrawInFlightEvents();
    this.digestGen += 1;
    this.digestScheduled = false;
    this.digestScheduledAtMs = 0;
    this.pendingDigest.clear();
    this.inFlightMessageIds.clear();
    this.inFlightDigestBatches.clear();
    this.deliveredIds.clear();
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.controlOpTail.then(fn, fn);
    this.controlOpTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private syncCloudRoomMetadata(room: CloudRoomInfo | null): void {
    if (!room) return;
    const url = this.resolveCloudHubUrl() || DEFAULT_CLOUD_HUB_URL;
    if (this.cloudRoom && this.cloudRoom.roomId === room.roomId && room.inviteCode !== this.cloudRoom.inviteCode) {
      this.cfg.cloudRoomCode = room.inviteCode;
      this.opts.persist?.({ cloudRoomCode: room.inviteCode });
      if (this.client?.mode === 'cloud') {
        this.connectedCloudKey = `${url}|${room.inviteCode}`;
      }
    } else if (!this.cloudRoom && room.inviteCode && !this.resolveCloudRoomCode()) {
      this.cfg.cloudRoomCode = room.inviteCode;
      this.opts.persist?.({ cloudRoomCode: room.inviteCode });
    }
  }

  private async drainPendingAndBumpGen(): Promise<number> {
    const nextGen = ++this.runGen;
    if (this.tickInFlight) {
      try { await this.tickInFlight; } catch { /* ignore */ }
    }
    if (this.hubInitInFlight) {
      try { await this.hubInitInFlight; } catch { /* ignore */ }
    }
    if (this.cloudInitInFlight) {
      try { await this.cloudInitInFlight; } catch { /* ignore */ }
    }
    return nextGen;
  }

  private recordCloudBackoff(err: unknown): void {
    const step = Math.min(this.cloudFailStreak, 5);
    this.cloudFailStreak += 1;
    const baseMs = err instanceof CloudHubHttpError && err.status === 429 ? 30_000 : 4_000;
    this.cloudBackoffUntilMs = Date.now() + Math.min(120_000, baseMs * 2 ** step);
  }

  private resetCloudBackoff(): void {
    this.cloudFailStreak = 0;
    this.cloudBackoffUntilMs = 0;
  }

  private async disconnectHub(): Promise<void> {
    this.sseAbort?.abort();
    this.sseAbort = null;
    this.sseConnected = false;
    this.ssePetId = '';
    this.client = null;
    this.localClient = null;
    const srv = this.ownedServer;
    this.ownedServer = null;
    this.connectedMode = null;
    this.connectedHubDir = '';
    this.cloudRoom = null;
    this.connectedCloudKey = '';
    this.lastPolicySig = '';
    this.lastSyncedPetId = '';
    this.syncedDiarySig = '';
    this.freezeAnnounced = false;
    this.fridgePrimed = false;
    this.fridgePendingSig = '';
    this.myFridgeNotes.clear();
    this.fridgeSelfActed.clear();
    this.inActiveRun = false;
    this.digestSavedInTurnSeq = -1;
    this.pendingSecondHints = [];
    this.coopSessionToken = '';
    this.coopSessionHubUrl = '';
    this.coopSessionPetId = '';
    this.lastCoopHubMeta = null;
    this.clearDeliveryQueues();
    this.resetCloudBackoff();
    this.failedJoinCode = '';
    if (srv) {
      await srv.stop();
    }
  }

  private syncCloudDiaries(trip: TripState | null): void {
    if (this.resolveMode() !== 'cloud' || !trip || !Array.isArray(trip.diaries) || trip.diaries.length === 0) return;
    const sig = JSON.stringify({
      tripId: trip.tripId,
      phase: trip.phase,
      settle: trip.settlementSummary,
      diaries: trip.diaries,
    });
    if (sig === this.syncedDiarySig) return;
    try {
      const targetDir = join(this.opts.dataDir, 'duo-diaries');
      const file = writeMergedTripDiaries(targetDir, trip);
      trip.mergedDiaryFile = file;
      this.syncedDiarySig = sig;
    } catch {
      // ignore transient disk errors
    }
  }

  private async ensureCloudConnection(autoJoinFromConfig = true): Promise<IDuoHubClient | null> {
    if (this.stopped || !this.cfg.enabled) return null;
    if (this.cloudInitInFlight) {
      return this.cloudInitInFlight;
    }
    const p = (async () => {
      if (this.ownedServer || this.connectedMode === 'local') {
        await this.disconnectHub().catch(() => {});
      }
      const url = this.resolveCloudHubUrl();
      if (!url) {
        this.lastHubError = '云端 Hub 地址无效，请检查设置中的 cloudHubUrl（远程需使用 https://，本机测试可用 http://127.0.0.1 或 http://localhost）。';
        this.client = null;
        this.cloudRoom = null;
        return null;
      }
      const code = this.resolveCloudRoomCode();
      const wantKey = `${url}|${code}`;
      if (
        this.client
        && this.client.mode === 'cloud'
        && this.client.url === url
        && this.cloudRoom
        && (!code || this.cloudRoom.inviteCode === code)
      ) {
        this.connectedCloudKey = wantKey;
        return this.client;
      }

      const auth = await ensureCloudHubAuth(this.opts.dataDir, url, this.resolvePetName());
      if (this.stopped) return null;
      this.cloudAuth = auth;

      let room = await CloudDuoHubClient.getMyRoom(url, auth.token);
      if (this.stopped) return null;

      // 房主刷新邀请码后：如果房间还是同一个 roomId，自动跟进新邀请码而不是缓存未命中循环
      if (room && this.cloudRoom && this.cloudRoom.roomId === room.roomId && room.inviteCode !== this.cloudRoom.inviteCode) {
        this.syncCloudRoomMetadata(room);
        this.cloudRoom = room;
        this.client = new CloudDuoHubClient(url, auth.token, auth.petId, room.roomId);
        this.connectedMode = 'cloud';
        this.connectedCloudKey = `${url}|${room.inviteCode}`;
        this.lastHubError = '';
        this.resetCloudBackoff();
        return this.client;
      }

      if (code) {
        if (room && room.inviteCode !== code) {
          this.lastHubError = `本宠当前仍在云端房间 ${room.inviteCode}，如需改加 ${code} 请先在面板退出当前房间。`;
          this.cloudRoom = room;
          this.client = new CloudDuoHubClient(url, auth.token, auth.petId, room.roomId);
          this.connectedMode = 'cloud';
          this.connectedCloudKey = `${url}|${room.inviteCode}`;
          this.resetCloudBackoff();
          return this.client;
        }
        if (!room && autoJoinFromConfig) {
          if (this.failedJoinCode === code) {
            return null;
          }
          try {
            room = await CloudDuoHubClient.joinRoom(url, auth.token, code);
            this.failedJoinCode = '';
          } catch (joinErr) {
            this.lastHubError = joinErr instanceof Error ? joinErr.message : String(joinErr);
            if (
              joinErr instanceof CloudHubHttpError
              && (joinErr.status === 404 || joinErr.status === 403 || joinErr.status === 409 || joinErr.status === 400)
            ) {
              this.failedJoinCode = code;
            } else {
              this.recordCloudBackoff(joinErr);
            }
            return null;
          }
        }
      }

      this.cloudRoom = room;
      if (!room) {
        this.client = null;
        this.lastSnapshot = null;
        this.connectedMode = 'cloud';
        this.connectedCloudKey = wantKey;
        if (autoJoinFromConfig) {
          this.lastHubError = '';
          this.resetCloudBackoff();
        }
        return null;
      }

      this.client = new CloudDuoHubClient(url, auth.token, auth.petId, room.roomId);
      this.connectedMode = 'cloud';
      this.connectedCloudKey = `${url}|${room.inviteCode}`;
      this.lastHubError = '';
      this.resetCloudBackoff();
      return this.client;
    })();

    this.cloudInitInFlight = p;
    try {
      return await p;
    } finally {
      if (this.cloudInitInFlight === p) {
        this.cloudInitInFlight = null;
      }
    }
  }

  private currentPolicy(): HubPolicyOptions {
    return {
      maxBurstTurns: this.cfg.maxBurstTurns,
      burstCooldownMin: this.cfg.burstCooldownMin,
      dailyChatCap: this.cfg.dailyChatCap,
      ttsMutexMaxSec: this.cfg.ttsMutexMaxSec,
      ...(this.opts.policyOverrides ?? {}),
    };
  }

  private async ensureHub(): Promise<DuoHubClient> {
    if (this.hubInitInFlight) {
      return this.hubInitInFlight;
    }
    const p = (async () => {
      const hubDir = this.resolveHubDir();
      if ((this.client || this.ownedServer) && this.connectedHubDir && this.connectedHubDir !== hubDir) {
        await this.disconnectHub();
      }
      mkdirSync(hubDir, { recursive: true });
      const policy = this.currentPolicy();
      const res = await connectOrSpawnHub(hubDir, this.resolvePetId(), policy);
      if (this.stopped) {
        await res.ownedServer?.stop().catch(() => {});
        throw new Error('DuoWorld already stopped');
      }
      this.client = res.client;
      this.localClient = res.client;
      this.connectedMode = 'local';
      this.connectedHubDir = hubDir;
      this.lastPolicySig = JSON.stringify(policy);
      if (res.ownedServer) {
        this.ownedServer = res.ownedServer;
      }
      this.lastHubError = '';
      // 新连接的 Hub 进程不保留回拨冻结态：任何同步/快照之前先重新告知，防止首拍就做过期清理
      this.freezeAnnounced = false;
      await this.syncFreezeToHub(res.client).catch(() => {});
      return res.client;
    })();
    this.hubInitInFlight = p;
    try {
      return await p;
    } finally {
      if (this.hubInitInFlight === p) {
        this.hubInitInFlight = null;
      }
    }
  }

  private startSseListener(): void {
    if (!this.localClient || this.resolveMode() !== 'local' || this.stopped) return;
    this.sseAbort?.abort();
    const ac = new AbortController();
    this.sseAbort = ac;
    this.sseConnected = true;
    const petId = this.resolvePetId();
    this.ssePetId = petId;
    const url = `${this.localClient.url}/api/events?petId=${encodeURIComponent(petId)}&token=${encodeURIComponent(this.localClient.lock.token)}`;

    void (async () => {
      let watchdog: ReturnType<typeof setTimeout> | null = null;
      const bumpWatchdog = () => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          ac.abort();
        }, 60_000);
        watchdog.unref?.();
      };
      bumpWatchdog();
      try {
        const resp = await fetch(url, { signal: ac.signal });
        if (!resp.ok || !resp.body) {
          this.sseConnected = false;
          return;
        }
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let currentEvent = 'message';
        while (!ac.signal.aborted && !this.stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          bumpWatchdog();
          buf += dec.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (line === '') {
              currentEvent = 'message';
              continue;
            }
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              const raw = line.slice(5).trim();
              if (currentEvent === 'message' && raw) {
                try {
                  const msg = JSON.parse(raw) as DuoMessage;
                  await this.handleIncomingMessage(msg, true);
                } catch {
                  // ignore malformed sse frame
                }
              } else if (currentEvent === 'state' && raw) {
                // 冰箱贴变动（贴上/已读/揭下）立即刷新一次快照，让未读与动态及时被感知
                try {
                  if ((JSON.parse(raw) as { kind?: string }).kind === 'fridge') void this.tick().catch(() => {});
                } catch {
                  // ignore malformed sse frame
                }
              }
            }
          }
        }
      } catch {
        // SSE lost
      } finally {
        if (watchdog) clearTimeout(watchdog);
        if (this.sseAbort === ac) {
          this.sseConnected = false;
        }
      }
    })();
  }

  private async handleIncomingMessage(msg: DuoMessage, fromSse = false): Promise<void> {
    if (!this.host || this.stopped) return;
    if (fromSse && Date.now() < this.archiveBackoffUntilMs) return;
    const myId = this.resolvePetId();
    if (msg.originPetId === myId) return;
    if (this.deliveredIds.has(msg.eventId)) return;

    if (msg.deliveredMode === 'quiet') {
      this.deliveredIds.add(msg.eventId);
      return;
    }

    const finalHint = msg.finalTurn
      ? '\n[提示] 这是本轮最后一次收尾机会（finalTurn=true），请简短自然收尾，不要再抛问句。'
      : '';
    const roleDesc = msg.role === 'initiator' ? 'initiator（可开启话题细节）' : 'reactor（按自身性格接梗或吐槽）';
    const roleHint = `[轮值角色: ${roleDesc} | 主题: ${msg.topic} | 轮次: ${msg.burstTurn}]`;
    // 人类主人发言：构造清晰环境事件（群聊 vs 单独），无视 digest 搭车档直接 urgent 唤醒，宠物可直接回复。
    const isHuman = msg.originKind === 'human' || msg.originPetId === 'human';
    const groupSay = isHuman && (!msg.targetPetId || msg.targetPetId === 'all');
    const eventType = isHuman ? 'duo.human_say' : 'duo.message';
    const eventSenderKey = isHuman ? 'duo:human' : `duo:${msg.originPetId}`;
    const eventText = isHuman
      ? `${groupSay ? '主人在双宠同居群对你们俩说' : '主人单独对你说'}：${msg.text}`
      : `${msg.wrappedText}\n${roleHint}${finalHint}`;
    const eventMeta = isHuman
      ? {
          instanceId: this.instanceId,
          eventId: msg.eventId,
          originKind: 'human' as const,
          originPetId: msg.originPetId,
          senderName: msg.originPetName,
          targetPetId: msg.targetPetId,
        }
      : {
          instanceId: this.instanceId,
          eventId: msg.eventId,
          originPetId: msg.originPetId,
          burstTurn: msg.burstTurn,
          finalTurn: msg.finalTurn,
          role: msg.role,
        };

    if (msg.deliveredMode === 'full') {
      this.deliveredIds.add(msg.eventId);
      if (this.deliveredIds.size > 400) {
        const first = this.deliveredIds.values().next().value;
        if (first) this.deliveredIds.delete(first);
      }
      this.inFlightMessageIds.set(msg.eventId, msg.id);
      let env: EventEnvelope;
      try {
        env = await this.host.pushEvent(
          {
            type: eventType,
            source: this.id,
            senderKey: eventSenderKey,
            ts: msg.tsLocal,
            text: eventText,
            meta: eventMeta,
          },
          { trigger: 'debounce' },
        );
      } catch (err) {
        this.inFlightMessageIds.delete(msg.eventId);
        this.deliveredIds.delete(msg.eventId);
        throw err;
      }
      if (env.contextDelivery === 'archive-only') {
        // 隐藏 World 时不吞队列、不预标已读，并触发 60 秒退避减少空轮询
        this.archiveBackoffUntilMs = Date.now() + 60_000;
        this.inFlightMessageIds.delete(msg.eventId);
        this.deliveredIds.delete(msg.eventId);
        return;
      }
      this.archiveBackoffUntilMs = 0;
      if (typeof env.cursor === 'number') {
        this.inFlightCursors.set(msg.eventId, env.cursor);
      }
      return;
    }

    // digest -> piggyback 搭车合并投递，保留角色与 finalTurn 提示；使用 digestGen + digestBatchId 经 onEventsSettled('delivered') 才真标已读
    this.pendingDigest.set(msg.eventId, msg);
    const now = Date.now();
    const shouldReschedule =
      !this.digestScheduled ||
      now - this.digestScheduledAtMs > 60_000;
    if (shouldReschedule) {
      const token = ++this.digestGen;
      const batchId = `dg-${token}-${now}`;
      this.digestScheduled = true;
      this.digestScheduledAtMs = now;
      const supportsSettled = typeof this.host.pushDeferred === 'function' && this.host.pushDeferred.length > 0;
      this.host.pushDeferred(
        {
          type: 'duo.message',
          senderKey: 'duo:digest',
          meta: { instanceId: this.instanceId, digestBatchId: batchId },
          render: () => {
            if (token !== this.digestGen || this.stopped) return null;
            this.digestScheduled = false;
            const list = [...this.pendingDigest.values()];
            this.pendingDigest.clear();
            if (list.length === 0) return null;
            for (const m of list) {
              this.deliveredIds.add(m.eventId);
              if (this.deliveredIds.size > 400) {
                const first = this.deliveredIds.values().next().value;
                if (first) this.deliveredIds.delete(first);
              }
            }
            const batch = list.map((m) => ({ msgId: m.id, eventId: m.eventId }));
            if (supportsSettled) {
              this.inFlightDigestBatches.set(batchId, batch);
            } else {
              void this.client?.markReadByIds(myId, batch.map((b) => b.msgId)).catch(() => {});
            }
            const body = list
              .map(
                (m) =>
                  `- (${m.tsLocal.slice(11, 16)}) [role=${m.role} · 轮=${m.burstTurn}${m.finalTurn ? ' · finalTurn' : ''}] ${m.wrappedText}`,
              )
              .join('\n');
            const pendingHints = this.pendingSecondHints.slice(0, 2);
            const pendingBlock = pendingHints.length > 0
              ? `\n[待室友共鸣便签 · 最多显示 2 条]\n${pendingHints.map((d) => `- [#${d.id} · ${d.digestKey}] ${wrapRoommateContent(d.authorPetName || '室友', d.summary)}（可用 duo_digest(action="second", digest_id=${d.id}) 独立共鸣）`).join('\n')}`
              : '';
            return `[双宠顺口提 · 共 ${list.length} 条]\n${body}${pendingBlock}`;
          },
        },
        { trigger: 'piggyback' },
      );
    }
  }

  onEventsSettled(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
    const deliveredIdsToCommit: number[] = [];
    for (const ev of events) {
      if (ev.meta?.instanceId !== this.instanceId) continue;
      const eventId = typeof ev.meta?.eventId === 'string' ? ev.meta.eventId : '';
      const msgId = eventId ? this.inFlightMessageIds.get(eventId) : undefined;
      if (msgId !== undefined) {
        this.inFlightMessageIds.delete(eventId);
        this.inFlightCursors.delete(eventId);
        if (outcome === 'delivered') {
          deliveredIdsToCommit.push(msgId);
        } else {
          this.deliveredIds.delete(eventId);
        }
      }
      const batchId = typeof ev.meta?.digestBatchId === 'string' ? ev.meta.digestBatchId : '';
      if (batchId) {
        const batch = this.inFlightDigestBatches.get(batchId);
        if (batch) {
          this.inFlightDigestBatches.delete(batchId);
          for (const item of batch) {
            if (outcome === 'delivered') {
              deliveredIdsToCommit.push(item.msgId);
            } else {
              this.deliveredIds.delete(item.eventId);
            }
          }
        }
      }
    }
    if (deliveredIdsToCommit.length > 0 && this.client) {
      void this.client.markReadByIds(this.resolvePetId(), deliveredIdsToCommit).catch(() => {});
    }
  }

  private pushHandoffResumeCard(snap: HubSnapshot): void {
    if (!this.host) return;
    const myId = this.resolvePetId();
    const other = this.pickOtherPet(snap.pets, myId);
    const pendingHints = this.pendingSecondHints.slice(0, 2);
    const lines = [
      `[双宠状态续接] 当前共有 ${snap.pets.length} 只桌宠在线；同居城市：${snap.household.homeCity}，共同旅行基金：${snap.household.sharedSavings} 元。`,
      other ? `室友「${other.petName}」近况：${formatPeerLiveStatus(other, Date.now())}。` : '',
      snap.trip ? `当前结伴行程：「${snap.trip.city}」阶段 ${snap.trip.phase}。` : '',
      ...(pendingHints.length > 0
        ? [
            `待室友共鸣便签（${pendingHints.length} 条）：${pendingHints.map((d) => `#${d.id} ${wrapRoommateContent(d.authorPetName || '室友', d.summary)}`).join('；')}`,
          ]
        : []),
      '提示：如需给室友或用户发声，请记得使用发声/传话工具。',
    ].filter(Boolean);
    this.host.pushDeferred(
      {
        type: 'duo.handoff_resume',
        senderKey: 'duo:handoff',
        tags: ['snapshot'],
        render: () => lines.join('\n'),
      },
      { trigger: 'piggyback' },
    );
  }

  onHandoffEnded(): void {
    if (this.stopped || !this.host) return;
    this.handoffQuietUntilMs = Date.now() + 30_000;
    if (this.client) {
      void this.client.syncPet(this.readLocalProjection()).catch(() => {});
    }
    if (this.lastSnapshot) {
      this.pushHandoffResumeCard(this.lastSnapshot);
    }
  }

  onRunPhase(phase: RunPhase): void {
    const state = typeof phase?.state === 'string' ? phase.state : '';
    if (state === 'idle' || state === 'done' || state === 'ended' || state === 'error') {
      this.inActiveRun = false;
      this.digestTurnSeq += 1;
    } else if (state) {
      if (!this.inActiveRun) {
        this.inActiveRun = true;
        this.digestTurnSeq += 1;
      }
    }
    if (this.stopped || !this.client) return;
    const running = Array.isArray(phase?.running) ? phase.running : [];
    const isSpeakingTool = running.some((name) => name === 'pet_say' || name === 'pet_ask');
    if (isSpeakingTool) {
      const now = Date.now();
      const maxSec = Number.isFinite(Number(this.cfg.ttsMutexMaxSec)) ? Number(this.cfg.ttsMutexMaxSec) : 12;
      const holdMs = Math.min(25_000, Math.max(3000, maxSec * 1000));
      const nextUntil = now + holdMs;
      if (nextUntil > this.ttsActiveUntilMs) {
        this.ttsActiveUntilMs = nextUntil;
      }
      if (this.ttsActiveUntilMs - this.lastReportedTtsUntilMs >= 1500) {
        this.lastReportedTtsUntilMs = this.ttsActiveUntilMs;
        void this.client.setTtsSpeaking(this.resolvePetId(), true, holdMs).catch(() => {});
      }
    }
  }

  async tick(): Promise<void> {
    if (this.tickInFlight) {
      await this.tickInFlight;
      return;
    }
    const gen = this.runGen;
    const p = this.runTick(gen);
    this.tickInFlight = p;
    try {
      await p;
    } finally {
      if (this.tickInFlight === p) {
        this.tickInFlight = null;
      }
    }
  }

  private computePollDelayMs(nowMs: number = Date.now()): number {
    if (this.explicitPollMs) {
      return this.pollMs;
    }
    const baseDelay = (() => {
      if (this.resolveMode() === 'local') {
        return this.pollMs;
      }
      if (!this.client || !this.cloudRoom || normalizeWakeTier(this.cfg.wakeTier) === 'off') {
        return 30_000;
      }
      const myId = this.resolvePetId();
      const other = this.lastSnapshot ? this.pickOtherPet(this.lastSnapshot.pets, myId, nowMs) : null;
      const peerOnline = Boolean(other && nowMs - other.updatedAtMs <= 60_000);
      const gov = this.lastSnapshot?.governance;
      const activeBurst = Boolean(gov && gov.burstTurns > 0 && gov.cooldownUntilMs <= nowMs);
      if (peerOnline && (normalizeWakeTier(this.cfg.wakeTier) === 'full' || activeBurst)) {
        return 4_000;
      }
      return 15_000;
    })();
    if (nowMs < this.archiveBackoffUntilMs) {
      return Math.max(baseDelay, 60_000);
    }
    return baseDelay;
  }

  private scheduleNextTick(gen: number): void {
    if (this.stopped || gen !== this.runGen) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const delayMs = this.computePollDelayMs();
    this.timer = setTimeout(() => {
      if (this.stopped || gen !== this.runGen) return;
      void this.tick()
        .catch((err) => {
          this.log?.warn(`双宠同居轮询异常：${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          if (!this.stopped && gen === this.runGen) {
            this.scheduleNextTick(gen);
          }
        });
    }, delayMs);
    this.timer.unref?.();
  }

  private async runTick(gen: number): Promise<void> {
    if (this.stopped || !this.cfg.enabled || !this.host || gen !== this.runGen) return;
    const nowMs = Date.now();
    this.lastTickAt = nowMs;
    this.checkClockRollback(nowMs);

    if (this.resolveMode() === 'cloud') {
      if (nowMs < this.cloudBackoffUntilMs) return;
      try {
        const cloudClient = await this.ensureCloudConnection(true);
        if (this.stopped || gen !== this.runGen || this.resolveMode() !== 'cloud') return;
        if (!cloudClient || !cloudClient.syncAndPull) {
          return;
        }
        const proj = this.readLocalProjection(nowMs);
        const policy = this.currentPolicy();
        const policySig = JSON.stringify(policy);
        const needPolicy = policySig !== this.lastPolicySig;
        const pull = await cloudClient.syncAndPull(proj, {
          ...(needPolicy ? { policy } : {}),
          includeUnread: true,
          unreadLimit: 15,
        });
        if (this.stopped || gen !== this.runGen || this.resolveMode() !== 'cloud') return;
        this.syncCloudRoomMetadata(pull.room);
        this.cloudRoom = pull.room;
        this.lastSnapshot = pull.snapshot;
        this.lastPolicySig = policySig;
        this.lastSyncedPetId = proj.petId;
        await this.syncDigestsToInbox(cloudClient).catch(() => {});
        this.pushFridgeSignals(pull.snapshot);
        this.writeDuoPublicSnapshot(pull.snapshot);
        const cfgCode = this.resolveCloudRoomCode();
        if (pull.room && cfgCode && pull.room.inviteCode !== cfgCode) {
          this.lastHubError = `本宠当前仍在云端房间 ${pull.room.inviteCode}，如需改加 ${cfgCode} 请先在面板退出当前房间。`;
        } else {
          this.lastHubError = '';
        }
        this.resetCloudBackoff();
        this.syncCloudDiaries(pull.snapshot.trip);
        this.syncAgreedTicketFrom(pull.snapshot.trip, {
          roomId: pull.room?.roomId ?? this.cloudRoom?.roomId,
          pets: (pull.snapshot.pets ?? []).map((p) => ({ petId: p.petId, petName: p.petName })),
        });
        const sorted = [...(pull.unreadItems ?? [])].sort((a, b) => a.id - b.id);
        for (const m of sorted) {
          await this.handleIncomingMessage(m);
        }
      } catch (err) {
        if (err instanceof CloudHubHttpError && (err.status === 404 || err.status === 403 || err.code === 'NOT_ROOM_MEMBER' || err.code === 'ROOM_NOT_FOUND')) {
          const prevCode = this.cloudRoom?.inviteCode || this.resolveCloudRoomCode();
          this.cloudRoom = null;
          this.client = null;
          this.connectedCloudKey = '';
          this.lastSnapshot = null;
          if (prevCode) this.failedJoinCode = prevCode;
          this.lastHubError = '云端同居房间已解散或你已不在房间中。';
          this.cloudBackoffUntilMs = Date.now() + 30_000;
          return;
        }
        if (err instanceof CloudHubHttpError && err.status === 401) {
          this.lastHubError = '云端鉴权令牌失效，请检查本机凭据或重新注册。';
          this.client = null;
          this.recordCloudBackoff(err);
          return;
        }
        this.lastHubError = err instanceof Error ? err.message : String(err);
        this.recordCloudBackoff(err);
      }
      return;
    }

    if (this.connectedMode === 'cloud') {
      await this.disconnectHub().catch(() => {});
    }
    if (this.stopped || gen !== this.runGen || this.resolveMode() !== 'local') return;
    const proj = this.readLocalProjection(nowMs);

    try {
      let client = this.localClient;
      const desiredDir = this.resolveHubDir();
      if (!client || this.connectedHubDir !== desiredDir) {
        client = await this.ensureHub();
        if (this.stopped || gen !== this.runGen) {
          await this.disconnectHub().catch(() => {});
          return;
        }
        this.startSseListener();
      } else if (!this.sseConnected || this.ssePetId !== proj.petId) {
        this.startSseListener();
      }

      const policy = this.currentPolicy();
      const policySig = JSON.stringify(policy);
      if (policySig !== this.lastPolicySig) {
        try {
          await client.updatePolicy(policy);
          this.lastPolicySig = policySig;
        } catch {
          // reconnect handled below
        }
      }

      if (this.lastSyncedPetId && this.lastSyncedPetId !== proj.petId) {
        await client.removePet(this.lastSyncedPetId).catch(() => {});
      }

      // 先把回拨冻结态告知 Hub，再同步/取快照，确保 Hub 本轮不做过期清理与日额重置
      await this.syncFreezeToHub(client).catch(() => {});
      try {
        await client.syncPet(proj);
        this.lastSyncedPetId = proj.petId;
      } catch {
        await this.disconnectHub().catch(() => {});
        client = await this.ensureHub();
        if (this.stopped || gen !== this.runGen) {
          await this.disconnectHub().catch(() => {});
          return;
        }
        this.startSseListener();
        if (this.lastSyncedPetId && this.lastSyncedPetId !== proj.petId) {
          await client.removePet(this.lastSyncedPetId).catch(() => {});
        }
        await client.syncPet(proj);
        this.lastSyncedPetId = proj.petId;
      }

      const snap = await client.snapshot();
      this.lastSnapshot = snap;
      this.lastHubError = '';
      await this.syncDigestsToInbox(client).catch(() => {});
      this.pushFridgeSignals(snap);
      this.syncAgreedTicketFrom(snap.trip, {
        pets: (snap.pets ?? []).map((p) => ({ petId: p.petId, petName: p.petName })),
      });
      await this.pumpLeaseFromHub(client).catch(() => {});
      await this.pumpCoopFromHub(client, snap).catch(() => {});
      this.writeDuoPublicSnapshot(snap);

      const inbox = await client.inbox(proj.petId, 'room', true, 10, true);
      const sorted = [...inbox.items].sort((a, b) => a.id - b.id);
      for (const m of sorted) {
        await this.handleIncomingMessage(m);
      }
    } catch (err) {
      this.lastHubError = err instanceof Error ? err.message : String(err);
      await this.disconnectHub().catch(() => {});
    }
  }

  async start(host: WorldHost): Promise<void> {
    this.stopped = false;
    const gen = ++this.runGen;
    this.host = host;
    this.log = host.log;
    this.lastTickAt = Date.now();

    await this.tick();
    if (this.stopped || gen !== this.runGen) return;

    this.scheduleNextTick(gen);
    host.log.info(`双宠同居已启动 v${PKG_VERSION}（mode=${this.resolveMode()}）`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.runGen += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.sseAbort?.abort();
    this.sseAbort = null;
    this.sseConnected = false;
    this.ssePetId = '';
    if (this.tickInFlight) {
      try {
        await this.tickInFlight;
      } catch {
        // ignore
      }
    }
    if (this.hubInitInFlight) {
      try {
        await this.hubInitInFlight;
      } catch {
        // ignore
      }
    }
    if (this.cloudInitInFlight) {
      try {
        await this.cloudInitInFlight;
      } catch {
        // ignore
      }
    }
    this.clearDeliveryQueues();
    this.resetCloudBackoff();
    this.failedJoinCode = '';
    this.ttsActiveUntilMs = 0;
    this.lastReportedTtsUntilMs = 0;
    this.lastSyncedPetId = '';
    this.lastPolicySig = '';
    this.syncedDiarySig = '';
    this.connectedMode = null;
    this.cloudRoom = null;
    this.connectedCloudKey = '';
    if (this.ownedServer) {
      await this.ownedServer.stop();
      this.ownedServer = null;
    }
    this.client = null;
    this.localClient = null;
    this.host = null;
  }

  envPromptVars(): Record<string, string> {
    const isCloud = this.resolveMode() === 'cloud';
    const url = isCloud ? this.resolveCloudHubUrl() : '';
    const petId = isCloud
      ? (this.cloudAuth?.petId || (url ? readCloudHubAuth(this.opts.dataDir, url)?.petId : '') || this.resolvePetId())
      : this.resolvePetId();
    const hubInfo = isCloud
      ? (this.cloudRoom
          ? `云端房间 ${this.cloudRoom.inviteCode} (${url})`
          : `云端待配对 (${url || DEFAULT_CLOUD_HUB_URL})`)
      : this.resolveHubDir();
    return {
      PET_NAME: this.resolvePetName(),
      PET_ID: petId,
      HUB_DIR: hubInfo,
    };
  }

  configGroups(language?: Language) {
    return duoConfigGroups(language);
  }

  private async ensureClientForTool(): Promise<IDuoHubClient | null> {
    if (!this.host || this.stopped) {
      return null;
    }
    if (this.resolveMode() === 'cloud') {
      try {
        return await this.ensureCloudConnection(true);
      } catch (err) {
        this.lastHubError = err instanceof Error ? err.message : String(err);
        return null;
      }
    }
    if (this.localClient && this.connectedMode === 'local' && this.connectedHubDir === this.resolveHubDir()) {
      return this.localClient;
    }
    try {
      return await this.ensureHub();
    } catch (err) {
      this.lastHubError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  tools(): ToolDef[] {
    const specMap = new Map(DUO_DESCRIBE_SPEC.tools.map((t) => [t.name, t]));
    return [
      {
        ...specMap.get('duo_status')!,
        handler: async (): Promise<ToolOutcome> => {
          const isCloud = this.resolveMode() === 'cloud';
          const client = await this.ensureClientForTool();
          if (!client) {
            if (isCloud && !this.lastHubError) {
              return {
                text: `双宠云端同居待配对（本宠 ID：${this.resolvePetId()}）：请先在「双宠同居」面板点击创建房间或输入 8 位邀请码加入（总服：${this.resolveCloudHubUrl() || DEFAULT_CLOUD_HUB_URL}）。`,
                failed: true,
              };
            }
            return { text: `双宠 Hub 暂未连上：${this.lastHubError || (isCloud ? '云端房间尚未连入。' : '尚未启动或目录不可写。')}`, failed: true };
          }
          try {
            const snap = await client.snapshot();
            this.lastSnapshot = snap;
            const myId = this.resolvePetId();
            const me = snap.pets.find((p) => p.petId === myId);
            const other = this.pickOtherPet(snap.pets, myId);
            const lines = [
              `双宠 Hub 在线（${snap.hubUrl} · ${snap.tsLocal}）：`,
              `- 本宠：${me?.petName || this.resolvePetName()}（${myId} · wakeTier=${me?.wakeTier || 'digest'}）`,
              other
                ? `- 室友：${other.petName}（${other.petId} · ${formatPeerLiveStatus(other, Date.now())} · 鱼生城=${other.lifeCity || '未知'} · 旅行=${other.journeyCity || '在家'}(${other.journeyPhase || '-'}) · 唤醒=${other.wakeTier}）`
                : (isCloud
                    ? '- 室友：暂无另一只桌宠加入当前云端房间（把面板中的 8 位邀请码发给室友加入即可配对）。'
                    : '- 室友：尚未检测到另一只桌宠上线（请确认对方也启用了双宠同居并指向同一 hubDir）。'),
              `- 连麦熔断：当前 ${snap.governance.burstTurns}/${snap.governance.maxBurstTurns} 轮${snap.governance.cooldownUntilMs > Date.now() ? `（冷静中至 ${localIso(snap.governance.cooldownUntilMs)}）` : ''}`,
              `- 同居看板：城市 ${snap.household.homeCity} · 旅行基金 ${snap.household.sharedSavings} 元 · 食材 ${snap.household.sharedPantry.length} 种 · 冰箱贴 ${snap.household.fridgeNotes.length} 条`,
              snap.trip
                ? `- 结伴行程：「${snap.trip.city}」阶段 ${snap.trip.phase}（${snap.trip.days} 天 · ${snap.trip.budgetSplit} · 已花销 ${snap.trip.expenses.reduce((s, e) => s + e.amount, 0).toFixed(2)} 元）`
                : '- 结伴行程：暂无进行中的同行计划。',
              ...(this.pendingSecondHints.length > 0
                ? [`- 待室友共鸣便签：${this.pendingSecondHints.length} 条（可用 duo_digest(action="list", filter="pending_second") 查看并独立附议）。`]
                : []),
            ];
            return { text: lines.join('\n') };
          } catch (err) {
            return { text: `读取双宠状态失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        },
      },
      {
        ...specMap.get('duo_say')!,
        handler: async (args): Promise<ToolOutcome> => {
          const text = typeof args?.text === 'string' ? args.text.trim() : '';
          if (!text) return { text: '发送失败：text 不能为空。', failed: true };
          const client = await this.ensureClientForTool();
          if (!client) {
            return {
              text: this.resolveMode() === 'cloud' && !this.lastHubError
                ? '云端同居尚未加入房间：请先在「双宠同居」面板点击创建房间或输入 8 位邀请码加入。'
                : `双宠 Hub 暂未连上：${this.lastHubError || (this.resolveMode() === 'cloud' ? '请检查云端 Hub 地址或房间状态。' : '请先启用并检查 hubDir。')}`,
              failed: true,
            };
          }
          try {
            // 禁止模型通过参数自填 userTriggered 绕过熔断，userTriggered 仅保留给面板人工触发
            const res = await client.say({
              originPetId: this.resolvePetId(),
              originPetName: this.resolvePetName(),
              targetPetId: typeof args.targetPetId === 'string' ? args.targetPetId.trim() : undefined,
              text,
              topic: typeof args.topic === 'string' ? args.topic.trim() : 'daily',
              kind: args.kind === 'household' || args.kind === 'trip' ? args.kind : 'chat',
              userTriggered: false,
            });
            if (!res.accepted) {
              return { text: `消息未投递（${res.blockedBy}）：${res.reason}`, failed: true };
            }
            return { text: `已发送给室友（${res.reason}）` };
          } catch (err) {
            return { text: `发送失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        },
      },
      {
        ...specMap.get('duo_inbox')!,
        handler: async (args): Promise<ToolOutcome> => {
          const scope = args?.scope as InboxScope;
          if (scope !== 'room' && scope !== 'all') {
            return { text: '查询失败：scope 为必填项，必须显式传入 "room" 或 "all"。', failed: true };
          }
          const client = await this.ensureClientForTool();
          if (!client) {
            return {
              text: this.resolveMode() === 'cloud' && !this.lastHubError
                ? '云端同居尚未加入房间：请先在面板创建或用 8 位邀请码加入房间。'
                : `双宠 Hub 暂未连上：${this.lastHubError || '请检查配置。'}`,
              failed: true,
            };
          }
          try {
            const myId = this.resolvePetId();
            const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 15;
            const safeLimit = Math.max(1, Math.min(50, rawLimit));
            const res = await client.inbox(
              myId,
              scope,
              Boolean(args.unreadOnly),
              safeLimit,
            );
            if (args.markRead && res.items.length > 0) {
              await client.markReadByIds(myId, res.items.map((m) => m.id));
            }
            if (res.items.length === 0) {
              return { text: `双宠信箱（scope=${scope}）目前为空。` };
            }
            const lines = res.items.map(
              (m, i) => `${i + 1}. [${m.tsLocal}] ${m.wrappedText}（主题=${m.topic} · 轮次=${m.burstTurn} · 角色=${m.role}）`,
            );
            return { text: `双宠信箱（scope=${scope}，共 ${res.items.length} 条）：\n${lines.join('\n')}` };
          } catch (err) {
            return { text: `查询信箱失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        },
      },
      {
        ...specMap.get('duo_household')!,
        handler: async (args): Promise<ToolOutcome> => {
          const action = typeof args?.action === 'string' ? args.action.trim() : '';
          if (!action) return { text: '家庭操作失败：必须指定 action。', failed: true };
          // 冰箱贴新动作只走 duo_fridge（那里硬编码桌宠身份），防止经此入口伪造 authorKind=human
          if (/^fridge_/.test(action)) return { text: '冰箱贴请使用 duo_fridge 工具（post / list / remove / ack）。', failed: true };
          if (action === 'coop_status' || isCoopActionType(action)) {
            return await this.handleCoopHouseholdAction(action, (args ?? {}) as Record<string, unknown>);
          }
          const client = await this.ensureClientForTool();
          if (!client) {
            return {
              text: this.resolveMode() === 'cloud' && !this.lastHubError
                ? '云端同居尚未加入房间：请先在面板创建或用 8 位邀请码加入房间。'
                : `双宠 Hub 暂未连上：${this.lastHubError || '请检查配置。'}`,
              failed: true,
            };
          }
          try {
            const res = await client.mutateHousehold(
              this.resolvePetId(),
              this.resolvePetName(),
              action,
              (args ?? {}) as Record<string, unknown>,
            );
            const warn =
              res.sayResult && !res.sayResult.accepted ? `（注：唤醒通知未推送，原因：${res.sayResult.reason}）` : '';
            return { text: `${res.note}${warn}` };
          } catch (err) {
            return { text: `家庭操作失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        },
      },
      {
        ...specMap.get('duo_trip')!,
        handler: async (args): Promise<ToolOutcome> => {
          const action = typeof args?.action === 'string' ? args.action.trim() : '';
          if (!action) return { text: '结伴行程操作失败：必须指定 action。', failed: true };
          const client = await this.ensureClientForTool();
          if (!client) {
            return {
              text: this.resolveMode() === 'cloud' && !this.lastHubError
                ? '云端同居尚未加入房间：请先在面板创建或用 8 位邀请码加入房间。'
                : `双宠 Hub 暂未连上：${this.lastHubError || '请检查配置。'}`,
              failed: true,
            };
          }
          try {
            const res = await client.mutateTrip(
              this.resolvePetId(),
              this.resolvePetName(),
              action,
              (args ?? {}) as Record<string, unknown>,
            );
            this.syncCloudDiaries(res.trip);
            this.syncAgreedTicketFrom(res.trip, this.cloudRoom ? { roomId: this.cloudRoom.roomId } : {});
            const warn =
              res.sayResult && !res.sayResult.accepted ? `（注：室友唤醒未推送，原因：${res.sayResult.reason}）` : '';
            return { text: `${res.note}${warn}` };
          } catch (err) {
            return { text: `结伴行程失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        },
      },
      {
        ...specMap.get('duo_lease')!,
        handler: async (args): Promise<ToolOutcome> => {
          const action = typeof args?.action === 'string' ? args.action.trim() : '';
          if (!action) return { text: '合租操作失败：必须指定 action（status / propose / counter / accept / cancel / dissolve / repay_advance）。', failed: true };
          if (this.resolveMode() === 'cloud') {
            return {
              text: '双宠真·合租（押金锁定、房租平分、互相垫付）当前仅支持本机同机同居 Hub（mode="local"）；云端跨设备房间模式暂未接入合租账本，本次未执行任何扣款。如两台桌宠在同一台电脑上，请把 duo 的模式切回 local 并填写同一个 hubDir。',
              failed: true,
            };
          }
          const client = await this.ensureClientForTool();
          if (!client || typeof client.mutateLease !== 'function') {
            return {
              text: this.lastHubError ? `双宠本机 Hub 暂未连上：${this.lastHubError}` : '当前仅本机 Hub 客户端支持合租协议（请先启用双宠同居并连接同一个 hubDir）。',
              failed: true,
            };
          }
          try {
            if (action === 'status') {
              const snap = await client.getLease();
              await this.pumpLeaseFromHub(client).catch(() => {});
              if (!snap?.lease) return { text: '当前暂无合租合约。可用 duo_lease(action="propose", homeTier="old", splitRatio=0.5) 向室友发起合租提案。' };
              const l = snap.lease;
              const openDebts = (snap.debts || []).filter((d) => d.status === 'OPEN').map((d) => `${d.debtorPetId} 欠 ${d.creditorPetId} ¥${(d.remainingCents / 100).toFixed(2)}`).join('；') || '无未还欠款';
              return {
                text: `合租状态：${l.status} · ${l.townName}（${l.homeTier}，月租全额 ¥${l.fullMonthly}，分摊比例 ${(l.proposerRatio * 100).toFixed(0)}%/${(l.partnerRatio * 100).toFixed(0)}%，押金实收 A ¥${(l.proposerPaidCents / 100).toFixed(0)} / B ¥${(l.partnerPaidCents / 100).toFixed(0)}；欠款：${openDebts}）。${l.status === 'DRAFTING' ? '下一步：对方可用 duo_lease(action="counter", splitRatio=...) 还价（最多3轮）或 duo_lease(action="accept") 同意。' : l.status === 'LOCKING' ? '下一步：双方 life 正自动扣缴 ownCash 押金并回执，双回执齐全自动转 ACTIVE。' : ''}`,
              };
            }
            const res = await client.mutateLease(
              this.resolvePetId(),
              this.resolvePetName(),
              action,
              (args ?? {}) as Record<string, unknown>,
            );
            if (res.ticket) {
              try { writeDuoSharedLeaseTicket(this.opts.dataDir, res.ticket); } catch { /* ignore */ }
            } else {
              await this.pumpLeaseFromHub(client).catch(() => {});
            }
            return { text: res.note, failed: !res.ok };
          } catch (err) {
            return { text: `合租操作失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        },
      },
      {
        ...specMap.get('duo_fridge')!,
        handler: async (args): Promise<ToolOutcome> => {
          const action = typeof args?.action === 'string' ? args.action.trim() : '';
          const client = await this.ensureClientForTool();
          if (!client) {
            return {
              text: this.resolveMode() === 'cloud' && !this.lastHubError
                ? '云端同居尚未加入房间：请先在面板创建房间或用 8 位邀请码加入。'
                : `双宠 Hub 暂未连上：${this.lastHubError || '请检查配置。'}`,
              failed: true,
            };
          }
          const myId = this.resolvePetId();
          try {
            if (action === 'list') {
              const snap = await client.snapshot();
              this.lastSnapshot = snap;
              const nowMs = Date.now();
              const visible = (snap.household?.fridgeNotes ?? []).filter((n) => !(n.expiresAtMs && n.expiresAtMs <= nowMs));
              if (visible.length === 0) return { text: '冰箱上现在没有便签。' };
              const lines = visible.map((n) => {
                const mine = n.authorKind !== 'human' && n.authorPetId === myId;
                const readers = (n.readByPetIds || []).map((id) => snap.pets.find((p) => p.petId === id)?.petName || id);
                return `- [${n.id}] ${n.authorKind === 'human' ? '主人' : `室友「${n.authorPetName}」`}贴给${n.targetPetId === 'all' ? '全员' : (mine ? '室友' : '你')}${mine ? '（你贴的）' : ''}：${n.text}（已读：${readers.length ? readers.join('、') : '暂无'}）`;
              });
              return { text: `冰箱贴（共 ${visible.length} 张）：\n${lines.join('\n')}` };
            }
            const petName = this.resolvePetName();
            if (action === 'post') {
              // authorKind 固定 pet：模型传入的任何 authorKind 都不采信，防伪造主人留言
              const res = await client.mutateHousehold(myId, petName, 'fridge_post', {
                text: args?.text,
                targetPetId: typeof args?.targetPetId === 'string' ? args.targetPetId.trim() : undefined,
                // 显式传值原样交给 Hub 严格校验（非法值由 Hub 拒绝），缺省回落 72 小时
                ttlHours: args?.ttlHours === undefined || args?.ttlHours === null || args?.ttlHours === '' ? undefined : args.ttlHours,
                authorKind: 'pet',
              });
              return { text: `${res.note}${res.wasTruncated ? '（超过 120 字，已截断）' : ''}` };
            }
            const noteId = typeof args?.noteId === 'string' ? args.noteId.trim() : '';
            if (!noteId) return { text: `冰箱贴操作失败：${action} 需要提供 noteId。`, failed: true };
            if (action === 'ack') {
              const res = await client.mutateHousehold(myId, petName, 'fridge_ack', { noteId });
              return { text: `${res.note}${res.autoArchived ? '（双方都已读，已自动归档）' : ''}` };
            }
            if (action === 'remove') {
              // actorKind 固定 pet：仅本人所贴或单定向给自己的便签可揭下
              const res = await client.mutateHousehold(myId, petName, 'fridge_remove', { noteId, actorKind: 'pet' });
              this.fridgeSelfActed.add(noteId);
              return { text: res.note };
            }
            return { text: '冰箱贴操作失败：action 必须是 post / list / remove / ack。', failed: true };
          } catch (err) {
            return { text: `冰箱贴操作失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        },
      },
      {
        ...specMap.get('duo_digest')!,
        handler: async (args): Promise<ToolOutcome> => {
          const action = typeof args?.action === 'string' ? args.action.trim() : '';
          const client = await this.ensureClientForTool();
          if (!client) {
            return {
              text: this.resolveMode() === 'cloud' && !this.lastHubError
                ? '云端同居尚未加入房间：请先在面板创建房间或用 8 位邀请码加入。'
                : `双宠 Hub 暂未连上：${this.lastHubError || '请检查配置。'}`,
              failed: true,
            };
          }
          const myId = this.resolvePetId();
          const myName = this.resolvePetName();
          const tierZh = (tier?: string): string => {
            if (tier === 'T1_CANDIDATE') return '待室友共鸣';
            if (tier === 'SUPERSEDED') return '已更新替代';
            return '双宠共鸣';
          };
          const tagTypeZh = (tt?: string): string => {
            const map: Record<string, string> = {
              promise: '约定',
              preference: '偏好',
              milestone: '里程碑',
              inside_joke: '专属梗',
              emotion_note: '心情手记',
              general: '日常',
            };
            return (tt && map[tt]) || '日常';
          };
          const parseOptInt = (v: unknown): number | undefined => {
            if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v;
            if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
              const n = Number(v.trim());
              return Number.isSafeInteger(n) && n > 0 ? n : undefined;
            }
            return undefined;
          };
          try {
            if (action === 'list') {
              const rawFilter = typeof args?.filter === 'string' ? args.filter.trim() : '';
              const filter: DigestListFilter | undefined =
                rawFilter === 'all' || rawFilter === 'pending_second' || rawFilter === 'resonant' || rawFilter === 'superseded'
                  ? rawFilter
                  : undefined;
              const res = await client.listDigests({
                keyword: typeof args?.keyword === 'string' ? args.keyword.trim() : undefined,
                source: args?.source === 'auto' || args?.source === 'pet' ? args.source : undefined,
                filter,
                limit: typeof args?.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : undefined,
              });
              let items = res.items;
              let total = res.total;
              if (client.mode === 'cloud') {
                // 旧版云端会忽略 filter 并把未分级纪要当普通纪要返回，客户端按 tier 二次过滤
                if (filter === 'pending_second') items = items.filter((d) => d.tier === 'T1_CANDIDATE');
                else if (filter === 'resonant') items = items.filter((d) => d.tier === 'T2_RESONANT');
                else if (filter === 'superseded') items = items.filter((d) => d.tier === 'SUPERSEDED');
                if (filter && items.length !== res.items.length) total = items.length;
              }
              if (items.length === 0) return { text: '暂时没有符合条件的同居纪要。' };
              const lines = items.map((d) => {
                const statusLabel = d.tier ? tierZh(d.tier) : '状态未知（旧版云端不支持共鸣分级）';
                const catLabel = d.tagType ? tagTypeZh(d.tagType) : '未分类';
                const duePart = d.dueLocalDate ? ` · 约定日期 ${d.dueLocalDate}` : '';
                const secondPart = d.secondedNote ? ` · 共鸣附言「${d.secondedNote}」` : '';
                const actionHint = d.tier === 'T1_CANDIDATE'
                  ? (d.authorPetId === myId ? '（你发起，等待室友共鸣）' : `（待你共鸣，可调用 action="second", digest_id=${d.id}）`)
                  : '';
                return `- [#${d.id} · ${d.createdAtLocal.slice(0, 16).replace('T', ' ')}] ${d.source === 'auto' ? '自动收束' : '桌宠手记'} · ${statusLabel} · ${catLabel}${duePart} · ${d.title}：${d.summary}${secondPart}${actionHint}`;
              });
              return { text: `同居纪要（共 ${total} 条，显示 ${items.length} 条）：\n${lines.join('\n')}` };
            }
            if (action === 'save') {
              const turnSeq = this.digestTurnSeq;
              if (this.inActiveRun && (this.digestSavedInTurnSeq === turnSeq || this.digestSaveInFlightTurnSeq === turnSeq)) {
                return {
                  text: '记要失败（E_TURN_PIN_CAP）：单回合最多成功写入 1 条手记，请等待下一回合再记。',
                  failed: true,
                };
              }
              const summary = typeof args?.summary === 'string' ? args.summary.trim() : '';
              if (!summary) return { text: '记要失败：summary 不能为空。', failed: true };
              // 同步预占本回合写入名额，防止同一回合 Promise.all 并发绕过单回合单条上限
              if (this.inActiveRun) this.digestSaveInFlightTurnSeq = turnSeq;
              try {
                if (client.mode === 'cloud' && !(await this.cloudDigestContractSupported(client))) {
                  return {
                    text: '记要失败（CLOUD_DIGEST_UNSUPPORTED）：当前云端 Hub 版本暂不支持同居纪要共鸣分级与来源校验契约，已拒绝保存；请升级云端总服或切回本机模式。',
                    failed: true,
                  };
                }
                const res = await client.saveDigest({
                  petId: myId,
                  petName: myName,
                  summary,
                  title: typeof args?.title === 'string' ? args.title.trim() : undefined,
                  rawExcerpt: typeof args?.rawExcerpt === 'string' ? args.rawExcerpt : undefined,
                  topic: typeof args?.topic === 'string' ? args.topic.trim() : undefined,
                  tags: Array.isArray(args?.tags) ? args.tags.filter((t) => typeof t === 'string') : undefined,
                  digestKey: typeof (args?.digestKey ?? args?.digest_key) === 'string'
                    ? String(args?.digestKey ?? args?.digest_key).trim()
                    : undefined,
                  tag_type: typeof (args?.tag_type ?? args?.tagType) === 'string'
                    ? String(args?.tag_type ?? args?.tagType).trim()
                    : undefined,
                  source_kind: typeof (args?.source_kind ?? args?.sourceKind) === 'string'
                    ? String(args?.source_kind ?? args?.sourceKind).trim()
                    : undefined,
                  source_ref_id: (args?.source_ref_id ?? args?.sourceRefId) !== undefined
                    ? String(args?.source_ref_id ?? args?.sourceRefId).trim()
                    : undefined,
                  due_local_date: typeof (args?.due_local_date ?? args?.dueLocalDate) === 'string'
                    ? String(args?.due_local_date ?? args?.dueLocalDate).trim()
                    : undefined,
                });
                if (res.created) {
                  this.digestSavedInTurnSeq = turnSeq;
                }
                return {
                  text: res.created
                    ? `已静默记下待共鸣手记「${res.digest.title}」（#${res.digest.id} · 状态：待室友共鸣 · 今日主动记要 ${res.dailyUsed}/${res.dailyCap} 条）；待室友独立共鸣确认后再同步至拾光手账收件箱。`
                    : `这条纪要之前已经记过（按 digestKey 去重，未重复保存）：${res.digest.title}`,
                };
              } finally {
                if (this.digestSaveInFlightTurnSeq === turnSeq) this.digestSaveInFlightTurnSeq = -1;
              }
            }
            if (action === 'second') {
              const digestId = parseOptInt(args?.digest_id ?? args?.digestId);
              const digestKey = typeof (args?.digest_key ?? args?.digestKey) === 'string'
                ? String(args?.digest_key ?? args?.digestKey).trim()
                : undefined;
              if (!digestId && !digestKey) {
                return { text: '附议失败：必须提供 digest_id 或 digest_key。', failed: true };
              }
              const secondedNote = typeof (args?.seconded_note ?? args?.secondedNote) === 'string'
                ? String(args?.seconded_note ?? args?.secondedNote)
                : undefined;
              const res = await client.secondDigest({
                petId: myId,
                petName: myName,
                digestId,
                digestKey,
                secondedNote,
              });
              if (this.lastSnapshot) {
                this.lastSnapshot.latestDigestId = Math.max(this.lastSnapshot.latestDigestId ?? 0, res.digest.id);
                this.lastSnapshot.latestDigestUpdatedAtMs = Math.max(this.lastSnapshot.latestDigestUpdatedAtMs ?? 0, res.digest.updatedAtMs);
              }
              await this.syncDigestsToInbox(client, true).catch(() => {});
              return {
                text: `已对「${res.digest.title}」（#${res.digest.id}）完成独立共鸣确认（状态：双宠共鸣 · 今日附议 ${res.dailyUsed}/${res.dailyCap} 次），并静默同步至拾光手账收件箱。`,
              };
            }
            if (action === 'supersede') {
              const digestId = parseOptInt(args?.digest_id ?? args?.digestId);
              const digestKey = typeof (args?.digest_key ?? args?.digestKey) === 'string'
                ? String(args?.digest_key ?? args?.digestKey).trim()
                : undefined;
              if (!digestId && !digestKey) {
                return { text: '软失效失败：必须提供 digest_id 或 digest_key。', failed: true };
              }
              const newDigestId = parseOptInt(args?.new_digest_id ?? args?.newDigestId);
              const reason = typeof args?.reason === 'string' ? args.reason : undefined;
              const res = await client.supersedeDigest({
                petId: myId,
                petName: myName,
                digestId,
                digestKey,
                newDigestId,
                reason,
              });
              if (this.lastSnapshot) {
                this.lastSnapshot.latestDigestId = Math.max(this.lastSnapshot.latestDigestId ?? 0, res.digest.id);
                this.lastSnapshot.latestDigestUpdatedAtMs = Math.max(this.lastSnapshot.latestDigestUpdatedAtMs ?? 0, res.digest.updatedAtMs);
              }
              await this.syncDigestsToInbox(client, true).catch(() => {});
              return {
                text: res.alreadySuperseded
                  ? `纪要「${res.digest.title}」（#${res.digest.id}）此前已标记为已更新替代，未重复写入。`
                  : `已静默将纪要「${res.digest.title}」（#${res.digest.id}）标记为已更新替代${res.digest.supersededById ? `（替代条目 #${res.digest.supersededById}）` : ''}。`,
              };
            }
            return { text: '纪要操作失败：action 必须是 save / list / second / supersede。', failed: true };
          } catch (err) {
            return { text: `纪要操作失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        },
      },
    ];
  }

  /** 在 Life 未显式提供 dateKey 时，按 journey-public 时区/她的世界钟计算当地自然日（绝不回退宿主机日）。 */
  private computeLifeDateKeyFromJourney(nowMs: number): string {
    try {
      const raw = readJsonSafe(join(this.opts.dataDir, 'journey-public.json'));
      if (!raw || typeof raw !== 'object') return '';
      const phase = typeof raw.phase === 'string' ? raw.phase : '';
      const installed = Boolean(phase) && raw.installed !== false;
      if (!installed) return '';
      const clock = (raw.clock && typeof raw.clock === 'object' ? (raw.clock as Record<string, unknown>) : null);
      const worldNow = typeof clock?.worldNow === 'string' ? Date.parse(clock.worldNow) : NaN;
      const updatedAtMs = typeof raw.updatedAt === 'string' ? Date.parse(raw.updatedAt) : (Number(raw.updatedAtMs) || NaN);
      const speed = Number(clock?.speed) || 1;
      const staleSec = Number.isFinite(updatedAtMs) ? Math.max(0, Math.round((nowMs - updatedAtMs) / 1000)) : 0;
      const clockStale = staleSec > 15 * 60;
      if (clockStale || !Number.isFinite(worldNow)) return '';
      const atMs = staleSec > 0 ? worldNow + staleSec * 1000 * speed : worldNow;
      const city = (raw.city && typeof raw.city === 'object' ? (raw.city as Record<string, unknown>) : null);
      const tz = typeof city?.timezone === 'string' && city.timezone.trim()
        ? city.timezone.trim()
        : (typeof city?.tz === 'string' ? city.tz.trim() : '');
      if (!tz) return '';
      const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      const parts = dtf.formatToParts(new Date(atMs));
      const num = (type: string) => Number(parts.find((x) => x.type === type)?.value);
      const y = num('year');
      const m = num('month');
      const d = num('day');
      if (![y, m, d].every(Number.isFinite)) return '';
      return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    } catch {
      return '';
    }
  }

  /** 读取本实例 Life 侧的稳定档代、服务日、能力与公共装饰采样时间戳（只读）。 */
  private readLocalLifeCoopMeta(nowMs = Date.now()): {
    saveInstanceId: string;
    saveGeneration: number;
    stateSeq: number;
    serviceDate: string;
    lifeCapabilities: CoopLifeCapabilities;
    decorSampledAtMs: number;
    sharingEnabled: boolean;
  } {
    const share = this.cfg.shareLifeAndJourney !== false;
    const lifePub = share ? readJsonSafe(join(this.opts.dataDir, 'life-public.json')) : null;
    const guard = readLocalCoopGuardFile(this.opts.dataDir);
    const receipts = readLocalCoopReceiptsFile(this.opts.dataDir);

    const lifeCoop = (lifePub?.coop && typeof lifePub.coop === 'object' ? (lifePub.coop as Record<string, unknown>) : null);
    const herMoment = (lifePub?.herLocalMoment && typeof lifePub.herLocalMoment === 'object'
      ? (lifePub.herLocalMoment as Record<string, unknown>)
      : null);
    const saveInstanceId = String(
      guard?.saveInstanceId
      || receipts?.saveInstanceId
      || lifeCoop?.saveInstanceId
      || lifeCoop?.saveId
      || lifePub?.saveInstanceId
      || lifePub?.saveId
      || '',
    ).trim();
    const rawSaveGen = [
      guard?.saveGeneration, receipts?.saveGeneration,
      lifeCoop?.saveGeneration, lifeCoop?.saveGen,
      lifePub?.saveGeneration, lifePub?.saveGen,
    ].map((x) => Number(x)).find((n) => Number.isInteger(n));
    const saveGeneration = rawSaveGen !== undefined ? rawSaveGen : 0;
    const stateSeq = Math.max(
      guard?.stateSeq ?? 0,
      receipts?.stateSeq ?? 0,
      Number.isFinite(Number(lifePub?.coopStateSeq)) ? Math.floor(Number(lifePub.coopStateSeq)) : 0,
      Number.isFinite(Number(lifeCoop?.stateSeq)) ? Math.floor(Number(lifeCoop.stateSeq)) : 0,
    );
    // 服务日唯一权威：Life 侧 herLocalMoment(now).dateKey（绝不混用宿主机本地日 protocol.localDateKey）
    const rawDate = typeof lifePub?.localDateKey === 'string'
      ? lifePub.localDateKey
      : typeof lifePub?.herLocalDateKey === 'string'
        ? lifePub.herLocalDateKey
        : typeof herMoment?.dateKey === 'string'
          ? herMoment.dateKey
          : typeof lifeCoop?.serviceDate === 'string'
            ? lifeCoop.serviceDate
            : typeof lifePub?.serviceDate === 'string'
              ? lifePub.serviceDate
              : (lifePub?.outfit && typeof (lifePub.outfit as Record<string, unknown>).dateKey === 'string'
                  ? String((lifePub.outfit as Record<string, unknown>).dateKey)
                  : this.computeLifeDateKeyFromJourney(nowMs) || '');
    const serviceDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : '';

    const capsRaw = (() => {
      const candidates = [
        lifePub?.coopCapabilities,
        lifeCoop?.capabilities,
        lifeCoop,
        lifePub?.lifeCapabilities,
        lifePub?.capabilities,
      ];
      for (const c of candidates) {
        if (c && typeof c === 'object' && !Array.isArray(c)) return c as CoopLifeCapabilities;
      }
      return {} as CoopLifeCapabilities;
    })();
    const rawProto = [
      capsRaw.coopProtocolVersion,
      capsRaw.protocolVersion,
      capsRaw.protocol,
      capsRaw.coopProtocol,
      lifePub?.coopProtocolVersion,
      lifeCoop?.protocolVersion,
      lifeCoop?.coopProtocolVersion,
      lifePub?.duoCoopProtocolVersion,
    ].map((x) => Number(x)).find((n) => Number.isFinite(n) && n > 0) || 0;
    const lifeCapabilities: CoopLifeCapabilities = {
      ...capsRaw,
      ...(rawProto > 0 ? { coopProtocolVersion: rawProto } : {}),
      supportsPreauth: capsRaw.supportsPreauth !== undefined ? capsRaw.supportsPreauth : Boolean(rawProto >= 2),
      supportsDualTrackAuth: capsRaw.supportsDualTrackAuth !== undefined ? capsRaw.supportsDualTrackAuth : Boolean(rawProto >= 2),
      supportsSaveFloor: capsRaw.supportsSaveFloor !== undefined ? capsRaw.supportsSaveFloor : Boolean(rawProto >= 2),
    };
    const decorSampledAtMs = share
      ? (typeof lifePub?.decorSampledAtMs === 'number' && Number.isFinite(lifePub.decorSampledAtMs) && lifePub.decorSampledAtMs > 0
          ? Math.floor(lifePub.decorSampledAtMs)
          : 0)
      : 0;
    const decorSharingEnabled = share && Boolean(lifePub) && decorSampledAtMs > 0;
    return {
      saveInstanceId,
      saveGeneration,
      stateSeq,
      serviceDate,
      lifeCapabilities,
      decorSampledAtMs,
      sharingEnabled: decorSharingEnabled,
    };
  }

  /** 注册并缓存本机 Hub 的 `X-Duo-Session` 会话令牌（不信任自报 petId）。 */
  private async ensureCoopSession(client: DuoHubClient): Promise<string> {
    const myPetId = this.resolvePetId();
    if (this.coopSessionToken && this.coopSessionHubUrl === client.url && this.coopSessionPetId === myPetId) {
      return this.coopSessionToken;
    }
    const meta = this.readLocalLifeCoopMeta();
    const dataDirHash = createHash('sha256').update(resolve(this.opts.dataDir || '.')).digest('hex').slice(0, 16);
    const reg = await client.registerCoopSession({
      petId: myPetId,
      runtimeInstanceId: this.instanceId,
      dataDirHash,
      duoProtocolVersion: 2,
      lifeCapabilities: meta.lifeCapabilities,
      saveInstanceId: meta.saveInstanceId,
      saveGeneration: meta.saveGeneration,
    });
    this.coopSessionToken = reg.sessionToken;
    this.coopSessionHubUrl = client.url;
    this.coopSessionPetId = myPetId;
    this.lastCoopHubMeta = reg.hubMeta;
    return reg.sessionToken;
  }

  /** 崩溃/响应丢失恢复：按原请求键查 Hub；已建单则续追，未建单则原子封键并补投双端 preauth_release。 */
  private async recoverCoopPendingIntents(client: DuoHubClient, sessionToken: string, nowMs: number): Promise<void> {
    if (!this.opts.dataDir) return;
    const intents = loadPendingIntents(this.opts.dataDir);
    if (!intents.length) return;
    const currentHubUuid = this.lastCoopHubMeta?.hubUuid || '';
    const currentHubDir = this.connectedHubDir || this.resolveHubDir();
    for (const intent of intents) {
      if (intent.originHubUuid && currentHubUuid && intent.originHubUuid !== currentHubUuid) continue;
      if (intent.originHubDir && currentHubDir && resolve(intent.originHubDir) !== resolve(currentHubDir)) {
        if (intent.originHubDir && !intent.originHubUuid) continue;
      }
      const key = {
        originHubUuid: intent.originHubUuid,
        sourceSaveInstanceId: intent.sourceSaveInstanceId,
        sourceSaveGeneration: intent.sourceSaveGeneration,
        clientRequestId: intent.clientRequestId,
      };
      try {
        const found = await client.coopLookup(sessionToken, {
          sourceSaveInstanceId: intent.sourceSaveInstanceId,
          sourceSaveGeneration: intent.sourceSaveGeneration,
          clientRequestId: intent.clientRequestId,
        });
        if (found?.op) {
          removePendingIntent(this.opts.dataDir, key);
          continue;
        }
      } catch {
        continue;
      }
      if (!intent.targetDuoId || !intent.serviceDate) continue;
      let initiatorSlot: CoopPreauthSlot | null = null;
      let targetSlot: CoopPreauthSlot | null = null;
      let sealFields: CoopSealCreateRequest | null = null;
      if (intent.targetSaveId && intent.leaseId && intent.initiatorDuoId) {
        // 预占后建单前崩溃且已落完整信封：直接按原信封封键，不要求租约仍 ACTIVE（退租/重启后仍能释额）
        sealFields = {
          sourceSaveInstanceId: intent.sourceSaveInstanceId,
          sourceSaveGeneration: intent.sourceSaveGeneration,
          clientRequestId: intent.clientRequestId,
          actionType: intent.actionType,
          paramsHash: intent.paramsHash,
          leaseId: intent.leaseId,
          initiatorDuoId: intent.initiatorDuoId,
          initiatorSaveId: intent.initiatorSaveId || intent.sourceSaveInstanceId,
          initiatorSaveGen: intent.initiatorSaveGen ?? intent.sourceSaveGeneration,
          targetDuoId: intent.targetDuoId,
          targetSaveId: intent.targetSaveId,
          targetSaveGen: intent.targetSaveGen ?? 0,
          trustedAmountCents: intent.trustedAmountCents ?? 0,
          originDateKey: intent.serviceDate,
          initiatorPreauthId: intent.preauthId || '',
          targetPreauthId: intent.targetPreauthId || '',
          reason: 'pending_intent_recovery_seal',
          nowMs,
        };
      } else {
        try {
          const prepared = await client.coopPreparePreauth(sessionToken, {
            clientRequestId: intent.clientRequestId,
            actionType: intent.actionType,
            params: intent.params,
            serviceDate: intent.serviceDate,
            currentServiceDate: this.readLocalLifeCoopMeta(nowMs).serviceDate || intent.serviceDate,
            initiatorSaveId: intent.initiatorSaveId || intent.sourceSaveInstanceId,
            initiatorSaveGen: intent.initiatorSaveGen ?? intent.sourceSaveGeneration,
            targetDuoId: intent.targetDuoId,
            ...(intent.trustedAmountCents !== undefined ? { trustedAmountCents: intent.trustedAmountCents } : {}),
            nowMs,
          });
          if (prepared?.existingOp) {
            removePendingIntent(this.opts.dataDir, key);
            continue;
          }
          initiatorSlot = prepared.initiator;
          targetSlot = prepared.target;
          upsertPendingIntent(this.opts.dataDir, {
            ...intent,
            leaseId: prepared.leaseId,
            initiatorDuoId: prepared.initiator.envelope.initiatorDuoId,
            initiatorSaveId: prepared.initiator.envelope.initiatorSaveId,
            initiatorSaveGen: prepared.initiator.envelope.initiatorSaveGen,
            targetSaveId: prepared.target.envelope.targetSaveId,
            targetSaveGen: prepared.target.envelope.targetSaveGen,
            trustedAmountCents: prepared.trustedAmountCents,
            preauthId: prepared.initiator.preauthId,
            targetPreauthId: prepared.target.preauthId,
            updatedAtMs: nowMs,
          });
          sealFields = {
            sourceSaveInstanceId: intent.sourceSaveInstanceId,
            sourceSaveGeneration: intent.sourceSaveGeneration,
            clientRequestId: intent.clientRequestId,
            actionType: intent.actionType,
            paramsHash: intent.paramsHash,
            leaseId: prepared.leaseId,
            initiatorDuoId: prepared.initiator.envelope.initiatorDuoId,
            initiatorSaveId: prepared.initiator.envelope.initiatorSaveId,
            initiatorSaveGen: prepared.initiator.envelope.initiatorSaveGen,
            targetDuoId: prepared.target.envelope.targetDuoId,
            targetSaveId: prepared.target.envelope.targetSaveId,
            targetSaveGen: prepared.target.envelope.targetSaveGen,
            trustedAmountCents: prepared.trustedAmountCents,
            originDateKey: intent.serviceDate,
            initiatorPreauthId: prepared.initiator.preauthId || intent.preauthId || '',
            targetPreauthId: prepared.target.preauthId || intent.targetPreauthId || '',
            reason: 'pending_intent_recovery_seal',
            nowMs,
          };
        } catch (err) {
          // reconcile_hold / 历史库缺证时禁封票：保留待决意图等待下次同步重试
          if (err instanceof Error && /COOP_RECONCILE_HOLD/.test(err.message)) continue;
          continue;
        }
      }
      if (!sealFields) continue;
      try {
        // 封票同样受动态高水位闸门约束：缺证/回退只报 reconcile_hold，保留待决意图等待核对
        const localMeta = this.readLocalLifeCoopMeta(nowMs);
        sealFields.legacyFloorCheck = probeAndMergeLegacySaveFloors({
          dataDir: this.opts.dataDir,
          currentHubUuid,
          currentHubDir,
          saveInstanceId: intent.sourceSaveInstanceId,
          saveGeneration: intent.sourceSaveGeneration,
          nowMs,
        });
        sealFields.reportedStateSeq = localMeta.stateSeq;
        const sealed = await client.coopSealCreate(sessionToken, sealFields);
        if (sealed?.sealed || sealed?.alreadyCreated) removePendingIntent(this.opts.dataDir, key);
      } catch {
        // 下一轮继续重试封键与释放
      }
    }
  }

  /**
   * 本机协作同步泵：
   * - 实时动态合并所有已知历史库的高水位下界；
   * - 回执按 `<= 180 KiB` 分批上传防 256 KiB 413，并合并多批 ACK/票据；
   * - 迟结先落 `duo-coop-save-floors.json` + 历史库 `duo_coop_save_floors` 再推进 ACK；
   * - 原子写回 `duo-coop-actions.json`（零 SSE / 零间接互醒）。
   */
  private async pumpCoopFromHub(client: DuoHubClient, snap?: HubSnapshot | null): Promise<void> {
    if (!this.opts.dataDir || this.resolveMode() !== 'local') return;
    const nowMs = Date.now();
    const sessionToken = await this.ensureCoopSession(client);
    if (!this.lastCoopHubMeta && snap?.hubMeta) this.lastCoopHubMeta = snap.hubMeta;
    await this.recoverCoopPendingIntents(client, sessionToken, nowMs);
    const lifeMeta = this.readLocalLifeCoopMeta(nowMs);
    const rcFile = readLocalCoopReceiptsFile(this.opts.dataDir);
    const saveInstanceId = lifeMeta.saveInstanceId || rcFile?.saveInstanceId || '';
    const saveGeneration = lifeMeta.saveInstanceId ? lifeMeta.saveGeneration : (rcFile?.saveGeneration ?? 0);
    const reportedStateSeq = Math.max(lifeMeta.stateSeq, rcFile?.stateSeq ?? 0);
    const hubMeta = this.lastCoopHubMeta ?? snap?.hubMeta ?? null;
    const currentHubUuid = hubMeta?.hubUuid || '';
    const currentHubDir = this.connectedHubDir || this.resolveHubDir();

    const legacyFloorCheck = saveInstanceId
      ? probeAndMergeLegacySaveFloors({
          dataDir: this.opts.dataDir,
          currentHubUuid,
          currentHubDir,
          saveInstanceId,
          saveGeneration,
          nowMs,
        })
      : undefined;

    const receipts = rcFile?.receipts ?? [];
    const basePayload = {
      saveInstanceId,
      saveGeneration,
      reportedStateSeq,
      currentServiceDate: lifeMeta.serviceDate || undefined,
      legacyFloorCheck,
    };
    const batches = receipts.length > 0 ? batchCoopReceiptsForUpload(receipts, basePayload) : [[]];

    let lastRes: import('./coop-ops.ts').CoopSyncResult | null = null;
    let hold = false;
    let holdReason = '';
    let effectiveFloor = 0;
    const mergedTickets = new Map<string, CoopStageTicket>();
    const mergedAckedTicketIds: string[] = [];
    const mergedAckedSeqs: number[] = [];
    let mergedOpsSummary: CoopOpSummaryItem[] = [];

    for (const batch of batches) {
      const res = await client.coopSync(sessionToken, {
        ...basePayload,
        receipts: batch,
        nowMs,
      });
      lastRes = res;
      this.lastCoopHubMeta = res.hubMeta;
      this.lastCoopOps = res.opsSummary;
      mergedOpsSummary = res.opsSummary;
      effectiveFloor = Math.max(effectiveFloor, res.effectiveFloor || 0);
      if (res.reconcileHold) {
        hold = true;
        holdReason = res.reconcileHoldReason || '';
        break;
      }
      for (const id of res.ackedTicketIds || []) if (!mergedAckedTicketIds.includes(id)) mergedAckedTicketIds.push(id);
      for (const seq of res.ackedSeqs || []) if (!mergedAckedSeqs.includes(seq)) mergedAckedSeqs.push(seq);
      for (const t of res.tickets || []) mergedTickets.set(t.ticketId, t);
      if (saveInstanceId && res.effectiveFloor > 0 && res.hubMeta.hubUuid) {
        // 严格写序：先原子落 duo-coop-save-floors.json + 历史库水位（当前库已在 sync 事务写入），后写 ACK 给 Life
        advanceSaveFloorDurable({
          dataDir: this.opts.dataDir,
          hubDir: currentHubDir,
          hubUuid: res.hubMeta.hubUuid,
          saveInstanceId,
          saveGeneration,
          newConfirmedSeq: res.effectiveFloor,
          writeHubFloor: () => {
            // 当前库已在同一 sync 事务内写入 duo_coop_save_floors；历史库修复由 probeAndMergeLegacySaveFloors 闭环
          },
          nowMs,
        });
      }
    }
    this.lastCoopReconcileHold = hold;
    this.lastCoopReconcileHoldReason = holdReason;
    if (hold) this.lastCoopOps = mergedOpsSummary;

    if (lastRes) {
      writeDuoCoopActionsFile(this.opts.dataDir, {
        hubMeta: lastRes.hubMeta,
        selfPetId: this.resolvePetId(),
        tickets: hold ? [] : [...mergedTickets.values()],
        effectiveFloor,
        reconcileHold: hold,
        reconcileHoldReason: holdReason || undefined,
        ackedTicketIds: hold ? [] : mergedAckedTicketIds,
        ackedSeqs: hold ? [] : mergedAckedSeqs,
        serviceDate: lifeMeta.serviceDate || undefined,
        updatedAtMs: nowMs,
      });
    }
  }

  /** 原子写出白名单脱敏的 `duo-public.json`（含真实 `expiresAtMs`，严禁便签正文或私密原件）。 */
  private writeDuoPublicSnapshot(snap: HubSnapshot): void {
    if (!this.opts.dataDir) return;
    try {
      const nowMs = Date.now();
      const myId = this.resolvePetId();
      const other = this.pickOtherPet(snap.pets ?? [], myId, nowMs);
      const notes = snap.household?.fridgeNotes ?? [];
      const unreadFridgeNotes = notes
        .filter((n) => isUnreadFridgeNote(n, myId, nowMs))
        .map((n) => ({
          noteId: n.id,
          targetPetId: n.targetPetId || 'all',
          eligible: n.targetPetId === 'all' || n.targetPetId === myId,
          authorKind: n.authorKind === 'human' ? ('human' as const) : ('pet' as const),
          createdAtMs: Number(n.createdAtMs) || 0,
          expiresAtMs: typeof n.expiresAtMs === 'number' && Number.isFinite(n.expiresAtMs) ? n.expiresAtMs : null,
        }));
      const coopList = (snap.coopOps ?? this.lastCoopOps ?? []).filter(
        (o) => !['APPLIED', 'VOIDED', 'REFUNDED', 'CREATE_SEALED'].includes(o.state),
      );
      writeDuoPublicFile(this.opts.dataDir, {
        protocolVersion: 2,
        schemaVersion: 1,
        updatedAtMs: nowMs,
        mode: this.resolveMode(),
        selfPetId: myId,
        partnerPetId: other?.petId || '',
        ...(snap.hubMeta?.hubUuid ? { hubUuid: snap.hubMeta.hubUuid } : {}),
        ...(snap.hubMeta?.roomUuid ? { roomUuid: snap.hubMeta.roomUuid } : {}),
        ...(snap.hubMeta?.roomGeneration !== undefined ? { roomGeneration: snap.hubMeta.roomGeneration } : {}),
        unreadFridgeNotes,
        partnerSick: other
          ? {
              isSick: Boolean(other.isSick),
              ...(other.sickEpisodeId ? { sickEpisodeId: other.sickEpisodeId } : {}),
              ...(other.sickSampledAtMs !== undefined ? { sampledAtMs: other.sickSampledAtMs } : {}),
            }
          : null,
        digests: {
          latestDigestId: Number(snap.latestDigestId) || 0,
          pendingSecondCount: this.pendingSecondHints.length,
          items: this.pendingSecondHints.map((d) => ({
            digestKey: d.digestKey,
            tier: d.tier,
            dueLocalDate: d.dueLocalDate ?? null,
          })),
        },
        pendingCoopOps: coopList.map((o) => ({
          opId: o.opId,
          actionType: o.actionType,
          state: o.state,
          role: o.initiatorDuoId === myId ? 'initiator' : 'target',
          ageMs: Math.max(0, nowMs - o.createdAtMs),
          createdAtMs: o.createdAtMs,
          updatedAtMs: o.updatedAtMs,
        })),
      });
    } catch {
      // ignore transient disk errors
    }
  }

  /** 处理 `duo_household` 新增 6 个本机守恒协作动作（5 写 + `coop_status`）。 */
  private async handleCoopHouseholdAction(action: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    if (this.resolveMode() === 'cloud') {
      return {
        text: '同居守恒协作（拼桌、生病照料、同居互赠、帮浇水、代照宠）仅支持本机同机合租 Hub（mode="local"），云端模式暂不支持，本次未扣款也未发票。',
        failed: true,
      };
    }
    const client = await this.ensureClientForTool();
    if (!client || client.mode !== 'local') {
      return { text: `双宠本机 Hub 暂未连上：${this.lastHubError || '请先启用本机同居并连接同一 hubDir。'}`, failed: true };
    }
    const localClient = client as DuoHubClient;
    const sessionToken = await this.ensureCoopSession(localClient);

    if (action === 'coop_status') {
      try {
        const res = await localClient.coopStatus(sessionToken);
        this.lastCoopHubMeta = res.hubMeta;
        this.lastCoopOps = res.ops;
        if (!res.ops.length) {
          return { text: '当前暂无进行中或近期的同居协作单。' };
        }
        const nowMs = Date.now();
        const actZh: Record<string, string> = {
          share_meal: '拼桌共食',
          care_sick: '生病照料',
          gift_roommate: '同居互赠',
          help_farm: '帮浇菜地',
          help_pet: '代照宠物',
        };
        const stZh: Record<string, string> = {
          OUT_PENDING: '等待发起方确认',
          OUT_CANCEL_PENDING: '撤销核对中',
          IN_PENDING: '等待室友接收',
          IN_CANCEL_PENDING: '超时核对中',
          REFUND_PENDING: '原路退回中',
          REWARD_PENDING: '互助奖励结算中',
          APPLIED: '已完成',
          VOIDED: '已取消',
          REFUNDED: '已原路退回',
          FROZEN_RECONCILE: '暂停待核对',
          CREATE_SEALED: '已封存',
        };
        const lines = res.ops.slice(0, 10).map((o) => {
          const ageMin = Math.max(0, Math.floor((nowMs - o.createdAtMs) / 60_000));
          const ageStr = ageMin < 1 ? '刚刚' : (ageMin < 60 ? `${ageMin} 分钟` : `${Math.floor(ageMin / 60)} 小时`);
          return `- [${o.opId}] ${actZh[o.actionType] || o.actionType} · ${stZh[o.state] || o.state} · 单龄 ${ageStr}（服务日 ${o.serviceDate}）`;
        });
        return { text: `同居协作动态（共 ${res.ops.length} 条）：\n${lines.join('\n')}` };
      } catch (err) {
        return { text: `查询同居协作状态失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
      }
    }

    const coopAction = action as CoopActionType;
    const nowMs = Date.now();
    const myId = this.resolvePetId();
    const lifeMeta = this.readLocalLifeCoopMeta(nowMs);
    if (!lifeMeta.saveInstanceId) {
      return { text: '发起协作失败：未读取到本实例 Life 稳定档代（请确认已启用模拟鱼生并完成同步）。', failed: true };
    }
    if (!lifeMeta.serviceDate) {
      return { text: '发起协作失败：未读取到 Life 服务日（herLocalMoment），不会回退使用宿主机本地日。', failed: true };
    }
    const snap = await localClient.snapshot();
    this.lastSnapshot = snap;
    const lease = snap.sharedLease?.lease;
    if (!lease || lease.status !== 'ACTIVE') {
      return { text: '发起协作失败：需要双方处于生效中的本机合租状态（ACTIVE）。', failed: true };
    }
    const targetDuoId = lease.proposerPetId === myId ? lease.partnerPetId : lease.proposerPetId;
    if (!this.lastCoopHubMeta && snap.hubMeta) this.lastCoopHubMeta = snap.hubMeta;
    if (!this.lastCoopHubMeta) {
      try {
        const st = await localClient.coopStatus(sessionToken);
        this.lastCoopHubMeta = st.hubMeta;
      } catch {
        // ignore transient
      }
    }
    const hubMeta = this.lastCoopHubMeta ?? snap.hubMeta ?? null;
    const currentHubDir = this.connectedHubDir || this.resolveHubDir();

    // 统一参数校验与权威定价（与 Life/Hub 同一套业务守卫与金额规则）
    let params: Record<string, unknown> = {};
    let paramsHash = '';
    let trustedAmountCents = 0;
    try {
      const rawParams: Record<string, unknown> = {};
      if (coopAction === 'share_meal') {
        const dishName = String(args.dishName ?? args.item ?? '').trim();
        const itemId = String(args.itemId ?? '').trim();
        if (dishName) rawParams.dishName = dishName;
        if (itemId) rawParams.itemId = itemId;
      } else if (coopAction === 'care_sick') {
        rawParams.careKind = String(args.careKind ?? '').trim();
        if (rawParams.careKind === 'soup') {
          const dishName = String(args.dishName ?? args.item ?? '').trim();
          const itemId = String(args.itemId ?? '').trim();
          if (dishName) rawParams.dishName = dishName;
          if (itemId) rawParams.itemId = itemId;
        } else if (args.dishName || args.item || args.itemId) {
          rawParams.dishName = String(args.dishName ?? args.item ?? '').trim();
          rawParams.itemId = String(args.itemId ?? '').trim();
        }
      } else if (coopAction === 'gift_roommate') {
        rawParams.giftKind = String(args.giftKind ?? '').trim();
        if (rawParams.giftKind === 'cash') {
          if (args.amount !== undefined) rawParams.amount = Number(args.amount);
          if (args.item || args.dishName || args.itemId) {
            rawParams.item = String(args.item ?? args.dishName ?? '').trim();
            rawParams.itemId = String(args.itemId ?? '').trim();
          }
        } else {
          const itemName = String(args.item ?? args.dishName ?? '').trim();
          const itemId = String(args.itemId ?? '').trim();
          if (itemName) rawParams.item = itemName;
          if (itemId) rawParams.itemId = itemId;
          if (args.amount !== undefined) rawParams.amount = args.amount;
        }
      }
      if (typeof args.note === 'string' && args.note.trim()) rawParams.note = args.note.trim();
      const normalized = normalizeCoopActionParams(coopAction, rawParams);
      params = normalized.params;
      paramsHash = normalized.paramsHash;
      trustedAmountCents = normalized.trustedAmountCents;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { text: `同居协作参数校验失败：${msg}`, failed: true };
    }

    const clientRequestId = typeof args.clientRequestId === 'string' && args.clientRequestId.trim()
      ? args.clientRequestId.trim().slice(0, 80)
      : `req_${randomUUID().slice(0, 12)}`;

    const intentKey = hubMeta
      ? {
          originHubUuid: hubMeta.hubUuid,
          sourceSaveInstanceId: lifeMeta.saveInstanceId,
          sourceSaveGeneration: lifeMeta.saveGeneration,
          clientRequestId,
        }
      : null;
    const baseIntent = hubMeta && intentKey
      ? {
          originHubDir: currentHubDir,
          originHubUuid: hubMeta.hubUuid,
          roomUuid: hubMeta.roomUuid,
          roomGeneration: hubMeta.roomGeneration,
          sourceSaveInstanceId: lifeMeta.saveInstanceId,
          sourceSaveGeneration: lifeMeta.saveGeneration,
          clientRequestId,
          actionType: coopAction,
          params,
          paramsHash,
          leaseId: lease.leaseId,
          initiatorDuoId: myId,
          initiatorSaveId: lifeMeta.saveInstanceId,
          initiatorSaveGen: lifeMeta.saveGeneration,
          targetDuoId,
          trustedAmountCents,
          serviceDate: lifeMeta.serviceDate,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        }
      : null;
    // 建单前持久化待决来源意图（严禁使用构造期重算的 instanceId）
    if (baseIntent) upsertPendingIntent(this.opts.dataDir, baseIntent);

    try {
      const legacyFloorCheck = probeAndMergeLegacySaveFloors({
        dataDir: this.opts.dataDir,
        currentHubUuid: hubMeta?.hubUuid || '',
        currentHubDir,
        saveInstanceId: lifeMeta.saveInstanceId,
        saveGeneration: lifeMeta.saveGeneration,
        nowMs,
      });
      const prepared = await localClient.coopPreparePreauth(sessionToken, {
        clientRequestId,
        actionType: coopAction,
        params,
        serviceDate: lifeMeta.serviceDate,
        currentServiceDate: lifeMeta.serviceDate,
        initiatorSaveId: lifeMeta.saveInstanceId,
        initiatorSaveGen: lifeMeta.saveGeneration,
        targetDuoId,
        trustedAmountCents,
        legacyFloorCheck,
        reportedStateSeq: lifeMeta.stateSeq,
        nowMs,
      });
      if (prepared.existingOp) {
        if (intentKey) removePendingIntent(this.opts.dataDir, intentKey);
        await this.pumpCoopFromHub(localClient, snap).catch(() => {});
        return {
          text: `命中幂等协作单 ${prepared.existingOp.opId}（当前阶段：${prepared.existingOp.state}），未重复建单。`,
        };
      }
      if (baseIntent) {
        upsertPendingIntent(this.opts.dataDir, {
          ...baseIntent,
          leaseId: prepared.leaseId,
          targetSaveId: prepared.target.envelope.targetSaveId,
          targetSaveGen: prepared.target.envelope.targetSaveGen,
          trustedAmountCents: prepared.trustedAmountCents,
          preauthId: prepared.initiator.preauthId,
          targetPreauthId: prepared.target.preauthId,
          updatedAtMs: nowMs,
        });
      }
      const toPreauthInput = (slot: CoopPreauthSlot) => ({
        preauthId: slot.preauthId || '',
        preauthKey: slot.preauthKey,
        role: slot.role,
        envelope: slot.envelope,
      });
      const res = await localClient.coopCreate(sessionToken, {
        clientRequestId,
        actionType: coopAction,
        params,
        serviceDate: lifeMeta.serviceDate,
        currentServiceDate: lifeMeta.serviceDate,
        initiatorSaveId: prepared.initiator.envelope.initiatorSaveId,
        initiatorSaveGen: prepared.initiator.envelope.initiatorSaveGen,
        targetDuoId,
        targetSaveId: prepared.target.envelope.targetSaveId,
        targetSaveGen: prepared.target.envelope.targetSaveGen,
        trustedAmountCents: prepared.trustedAmountCents,
        initiatorPreauth: toPreauthInput(prepared.initiator),
        targetPreauth: toPreauthInput(prepared.target),
        legacyFloorCheck,
        reportedStateSeq: lifeMeta.stateSeq,
        nowMs,
      });
      if (intentKey) removePendingIntent(this.opts.dataDir, intentKey);
      await this.pumpCoopFromHub(localClient, snap).catch(() => {});
      return {
        text: res.created
          ? `已静默建立同居协作单 ${res.op.opId}（阶段：${res.op.state}，服务日：${res.op.serviceDate}），等待双端文件桥两阶段守恒执行。`
          : `命中幂等协作单 ${res.op.opId}（当前阶段：${res.op.state}），未重复建单。`,
      };
    } catch (err) {
      // 建单前任何失败/响应丢失：按原请求核对并原子封键，确保双端预占释放到各自 ACK
      try {
        await this.recoverCoopPendingIntents(localClient, sessionToken, nowMs);
      } catch {
        // ignore recovery errors; next sync retries
      }
      return { text: `同居协作操作失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
    }
  }

  /** 把本实例 life 写入的合租回执上报本机 Hub，并把本机视角最新票据原子写回 dataDir/duo-shared-lease.json。 */
  private async pumpLeaseFromHub(client: unknown): Promise<void> {
    const c = client as { syncLease?: (p: Record<string, unknown>) => Promise<{ ticket?: import('./shared-lease.ts').DuoSharedLeaseTicket | null }> } | null;
    if (!c || typeof c.syncLease !== 'function' || !this.opts.dataDir || this.resolveMode() !== 'local') return;
    const myDuoPetId = this.resolvePetId();
    const rc = readLocalLeaseReceiptFile(this.opts.dataDir);
    // 仅当回执文件归属本实例票据的 selfPetId 时采信其回执数组（防旧残留文件串号），公共家具原子传递共享态与采样时间戳
    const ownPetTag = ticketOwnerTagFromTicketFile(this.opts.dataDir);
    const rcTrusted = Boolean(rc && (rc.petId === myDuoPetId || (ownPetTag && rc.petId === ownPetTag)));
    const nowMs = Date.now();
    const lifeMeta = this.readLocalLifeCoopMeta(nowMs);
    const share = lifeMeta.sharingEnabled;
    const lifePub = share ? readJsonSafe(join(this.opts.dataDir, 'life-public.json')) : null;
    const pubDecor = !share
      ? []
      : ((rcTrusted && Array.isArray(rc?.publicDecor))
          ? rc.publicDecor
          : (Array.isArray(lifePub?.publicDecor) ? lifePub.publicDecor : []));
    const activeLeaseId = this.lastSnapshot?.sharedLease?.lease?.leaseId || '';
    const res = await c.syncLease({
      petId: myDuoPetId,
      leaseReceipts: rcTrusted && Array.isArray(rc?.leaseReceipts) ? rc!.leaseReceipts : [],
      transferReceipts: rcTrusted && Array.isArray(rc?.transferReceipts) ? rc!.transferReceipts : [],
      rentShortfallRequests: rcTrusted && Array.isArray(rc?.rentShortfallRequests) ? rc!.rentShortfallRequests : [],
      publicDecor: pubDecor,
      decorSampledAtMs: share ? lifeMeta.decorSampledAtMs : 0,
      sourceSaveId: lifeMeta.saveInstanceId,
      sourceSaveGen: lifeMeta.saveGeneration,
      leaseId: activeLeaseId,
      sharingEnabled: share,
      heartbeatAtMs: nowMs,
    });
    if (res?.ticket) {
      writeDuoSharedLeaseTicket(this.opts.dataDir, res.ticket);
    }
  }

  private buildLamps(isZh: boolean): WorldLamp[] {
    const snap = this.lastSnapshot;
    const isCloud = this.resolveMode() === 'cloud';
    const myId = this.resolvePetId();
    const other = snap ? this.pickOtherPet(snap.pets, myId) : null;

    const hubLamp: WorldLamp = isCloud
      ? (!this.client || !this.cloudRoom
          ? {
              label: isZh ? '联机中枢' : 'Cloud Hub',
              state: this.lastHubError ? 'error' : 'offline',
              hint: isZh
                ? (this.lastHubError
                    ? `云端同居连接异常（${this.lastHubError}）。`
                    : '云端模式尚未加入房间：去「双宠同居」面板点击创建房间或填入 8 位邀请码加入。')
                : this.lastHubError || 'Cloud room not joined yet.',
            }
          : {
              label: isZh ? '联机中枢' : 'Cloud Hub',
              state: 'online',
              hint: isZh
                ? `云端同居在线（房间码 ${this.cloudRoom.inviteCode} · ${this.cloudRoom.role === 'owner' ? '房主' : '室友'} · ${this.client.url}）。`
                : `Cloud Duo online (${this.cloudRoom.inviteCode}).`,
            })
      : (!this.client
          ? {
              label: isZh ? '联机中枢' : 'Local Hub',
              state: this.lastHubError ? 'error' : 'offline',
              hint: isZh
                ? (this.lastHubError
                    ? `本机 Hub 启动或连接异常（${this.lastHubError}）。请去设置核对 hubDir 是否可写。`
                    : '本机 Hub 尚未启动（启用并稍等一次轮询即可自动拉起，不用管）。')
                : this.lastHubError || 'Hub starting.',
            }
          : {
              label: isZh ? '联机中枢' : 'Local Hub',
              state: 'online',
              hint: isZh
                ? `本机 Hub 在线（${this.ownedServer ? '本实例托管' : '连接室友主 Hub'} · ${this.client.url}）。`
                : `Local Hub online at ${this.client.url}.`,
            });

    const peerOnline = Boolean(other && Date.now() - other.updatedAtMs <= 60_000);
    const peerLamp: WorldLamp = !snap
      ? {
          label: isZh ? '室友投影' : 'Roommate',
          state: 'offline',
          hint: isZh ? '等待 Hub 同步后查看室友投影（先不用管）。' : 'Waiting for Hub sync.',
        }
      : !peerOnline
        ? {
            label: isZh ? '室友投影' : 'Roommate',
            state: 'offline',
            hint: isZh
              ? (isCloud
                  ? '目前室友不在线或尚未加入同一云端房间（把面板里的 8 位邀请码发给另一只桌宠即可配对）。'
                  : '目前室友不在线或未连到同一个 hubDir（单宠待命可不用管；要联机请让另一只也开启本扩展并填同一目录）。')
              : (isCloud
                  ? 'Waiting for roommate in this cloud room.'
                  : 'Waiting for roommate instance on the same hubDir.'),
          }
        : {
            label: isZh ? '室友投影' : 'Roommate',
            state: 'online',
            hint: isZh
              ? `室友「${other!.petName}」投影同步正常（${formatPeerLiveStatus(other!, Date.now())}）。`
              : `Roommate "${other!.petName}" synced.`,
          };

    const gov = snap?.governance;
    const cooling = Boolean(gov && gov.cooldownUntilMs > Date.now());
    const govLamp: WorldLamp = !gov
      ? {
          label: isZh ? '熔断治理' : 'Loop Guard',
          state: 'offline',
          hint: isZh ? '治理计数器尚未初始化（先不用管）。' : 'Guard waiting.',
        }
      : cooling
        ? {
            label: isZh ? '熔断治理' : 'Loop Guard',
            state: 'offline',
            hint: isZh
              ? `已达 ${gov.maxBurstTurns} 轮连麦上限，正在冷静防烧钱（至 ${localIso(gov.cooldownUntilMs).slice(11, 16)}）；平时不用管，想立刻再聊可在面板点「清空冷却」。`
              : `Cooldown active until ${localIso(gov.cooldownUntilMs).slice(11, 16)}.`,
          }
        : {
            label: isZh ? '熔断治理' : 'Loop Guard',
            state: 'online',
            hint: isZh
              ? `防死循环保护开启中（当前连麦 ${gov.burstTurns}/${gov.maxBurstTurns} 轮，已拦回声 ${gov.blockedEchoCount} / 复读 ${gov.blockedRepeatCount}）。`
              : `Loop guard active (${gov.burstTurns}/${gov.maxBurstTurns} burst).`,
          };

    return [hubLamp, peerLamp, govLamp];
  }

  webUi(language?: Language): WorldWebUiDecl {
    const isZh = !language || language.startsWith('zh');
    return {
      label: isZh ? '双宠同居' : 'Duo Companion',
      lamps: this.buildLamps(isZh),
      config: duoConfigGroups(language),
      promptDocs: [
        {
          key: 'worlds.duo.envPrompt',
          title: isZh ? '双宠同居协议' : 'Duo Protocol',
          description: isZh
            ? '定义室友外部对话边界、气泡发言提醒与显式 scope 口径。'
            : 'Defines roommate isolation boundary, bubble reminders, and explicit inbox scope.',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'PET_NAME', description: isZh ? '当前桌宠名称' : 'Current companion name' },
            { name: 'PET_ID', description: isZh ? '当前桌宠标识' : 'Current companion petId' },
            { name: 'HUB_DIR', description: isZh ? '本机共享 Hub 目录（云端模式为房间标识）' : 'Shared localhost Hub directory (or cloud room target)' },
          ],
        },
      ],
      panels: [
        {
          id: 'main',
          title: isZh ? '双宠同居' : 'Duo Companion',
          description: isZh
            ? '双宠实时状态、同聊控制台、客厅冰箱贴、熔断治理与结伴/合租看板。'
            : 'Live companion status, group chat console, fridge notes, loop guard, and household/trip/lease board.',
        },
        {
          id: 'digests',
          title: isZh ? '同居纪要' : 'Duo Digests',
          description: isZh
            ? '按日浏览自动收束与桌宠手记的同居纪要，并查看拾光手账同步说明。'
            : 'Browse auto-summarized and companion-saved duo digests synced to keepsake-inbox.',
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'main' && panel !== 'digests') {
          throw new Error(`未知面板：${panel}`);
        }
        const argList = Array.isArray(args) ? args : args !== undefined ? [args] : [];
        const myName = this.resolvePetName();
        const hubDir = this.resolveHubDir();

        if (method === 'snapshot' || method === '') {
          const isCloud = this.resolveMode() === 'cloud';
          const canOperate = Boolean(this.cfg.enabled && this.host && !this.stopped);
          let client = canOperate
            ? (isCloud
                ? await this.ensureCloudConnection(false).catch((err) => {
                    this.lastHubError = err instanceof Error ? err.message : String(err);
                    return null;
                  })
                : await this.ensureClientForTool())
            : null;
          let snap: HubSnapshot | null = null;
          if (client) {
            try {
              snap = await client.snapshot();
              this.lastHubError = '';
            } catch (err) {
              if (
                isCloud
                && err instanceof CloudHubHttpError
                && (err.status === 404 || err.status === 403 || err.code === 'NOT_ROOM_MEMBER' || err.code === 'ROOM_NOT_FOUND')
              ) {
                this.cloudRoom = null;
                this.client = null;
                this.connectedCloudKey = '';
                this.lastSnapshot = null;
                this.lastHubError = '云端同居房间已解散或你已不在房间中。';
              } else {
                this.lastHubError = err instanceof Error ? err.message : String(err);
              }
              if (!isCloud) {
                await this.disconnectHub().catch(() => {});
                client = await this.ensureClientForTool();
                if (client) {
                  try {
                    snap = await client.snapshot();
                    this.lastHubError = '';
                  } catch (retryErr) {
                    this.lastHubError = retryErr instanceof Error ? retryErr.message : String(retryErr);
                  }
                }
              }
            }
          }
          if (!snap) snap = this.lastSnapshot;
          else {
            this.lastSnapshot = snap;
            if (snap.room) {
              this.syncCloudRoomMetadata(snap.room);
              this.cloudRoom = snap.room;
            }
          }
          return {
            version: PKG_VERSION,
            enabled: this.cfg.enabled,
            mode: this.resolveMode(),
            wakeTier: normalizeWakeTier(this.cfg.wakeTier),
            cloudHubUrl: this.resolveCloudHubUrl() || DEFAULT_CLOUD_HUB_URL,
            cloudRoomCode: this.resolveCloudRoomCode(),
            cloudRoom: this.cloudRoom,
            cloudPetId: this.cloudAuth?.petId || '',
            myPetId: this.resolvePetId(),
            myPetName: myName,
            hubDir,
            ownedByMe: Boolean(this.ownedServer),
            hubError: canOperate ? this.lastHubError : (this.cfg.enabled ? '' : '扩展未启用（请先在设置页打开「启用双宠同居」）。'),
            clockRollbackAlert: this.runtimeMeta.clock_rollback_alert,
            fridgeDailyCap: FRIDGE_DAILY_CAP,
            fridgeMaxActive: FRIDGE_MAX_ACTIVE,
            snapshot: snap,
          };
        }

        if (method === 'clearClockRollbackAlert') {
          this.clearClockRollbackAlert();
          // 本机 Hub 的冻结态只存在 Hub 内存里：立刻解除，不等下一拍
          if (this.localClient && this.connectedMode === 'local' && !this.stopped) {
            await this.syncFreezeToHub(this.localClient).catch(() => {});
          }
          return { ok: true, clockRollbackAlert: null };
        }

        if (!this.cfg.enabled || !this.host || this.stopped) {
          throw new Error('双宠同居尚未启用或未启动，请先在设置中启用后再操作。');
        }

        if (method === 'listDigests') {
          const client = await this.ensureClientForTool();
          if (!client) throw new Error(this.lastHubError || '双宠 Hub 未连接');
          const q = (argList[0] && typeof argList[0] === 'object' ? argList[0] : {}) as DigestQueryOptions;
          // 数值游标必须是有限数，否则整条分页方向会被带偏
          const cursor = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
          const filter = q.filter === 'all' || q.filter === 'pending_second' || q.filter === 'resonant' || q.filter === 'superseded'
            ? q.filter
            : undefined;
          return await client.listDigests({
            limit: cursor(q.limit),
            beforeId: cursor(q.beforeId),
            afterId: cursor(q.afterId),
            updatedAfterMs: cursor(q.updatedAfterMs),
            keyword: typeof q.keyword === 'string' ? q.keyword.trim() || undefined : undefined,
            source: q.source === 'auto' || q.source === 'pet' ? q.source : undefined,
            tag: typeof q.tag === 'string' ? q.tag.trim() || undefined : undefined,
            filter,
          });
        }

        if (method === 'fridgePost' || method === 'fridgeRemove') {
          const client = await this.ensureClientForTool();
          if (!client) throw new Error(this.lastHubError || '双宠 Hub 未连接');
          // 身份字段由后端硬置为主人：前端传入的 authorKind / actorKind 一律不采信
          if (method === 'fridgePost') {
            const body = (argList[0] && typeof argList[0] === 'object' ? argList[0] : {}) as Record<string, unknown>;
            const res = await client.mutateHousehold(this.resolvePetId(), myName, 'fridge_post', {
              text: body.text,
              targetPetId: typeof body.targetPetId === 'string' ? body.targetPetId.trim() || undefined : undefined,
              ttlHours: typeof body.ttlHours === 'number' && Number.isFinite(body.ttlHours) ? body.ttlHours : undefined,
              authorKind: 'human',
            });
            return { ok: true, note: res.note, fridgeNote: res.fridgeNote ?? null, wasTruncated: res.wasTruncated ?? false };
          }
          const noteId = typeof argList[0] === 'string' ? argList[0].trim() : '';
          if (!noteId) throw new Error('缺少要揭下的便签编号。');
          const res = await client.mutateHousehold(this.resolvePetId(), myName, 'fridge_remove', { noteId, actorKind: 'human' });
          return { ok: true, note: res.note };
        }

        if (method === 'closeRoundWithDigest') {
          const client = await this.ensureClientForTool();
          if (!client) throw new Error(this.lastHubError || '双宠 Hub 未连接');
          const gov = await client.resetBurst({ saveDigest: true, reason: 'manual_close' });
          // 立即刷新快照并把新纪要同步到本实例私有的 keepsake-inbox/duo-digest.jsonl
          this.lastSnapshot = await client.snapshot();
          await this.syncDigestsToInbox(client).catch(() => {});
          return { ok: true, governance: gov, digest: gov.digest ?? null };
        }

        if (method === 'setMode') {
          const nextMode = normalizeDuoMode(argList[0]);
          return await this.runExclusive(async () => {
            if (this.stopped || !this.host) return { ok: false, mode: nextMode };
            if (nextMode !== this.resolveMode()) {
              const opGen = await this.drainPendingAndBumpGen();
              if (this.stopped || !this.host) return { ok: false, mode: nextMode };
              this.cfg.mode = nextMode;
              this.opts.persist?.({ mode: nextMode });
              await this.disconnectHub().catch(() => {});
              if (this.stopped || !this.host) return { ok: false, mode: nextMode };
              this.lastSnapshot = null;
              this.lastHubError = '';
              await this.tick().catch(() => {});
              if (!this.stopped && this.host && opGen === this.runGen) {
                this.scheduleNextTick(opGen);
              }
            }
            return { ok: true, mode: nextMode };
          });
        }

        if (method === 'setCloudHubUrl') {
          const rawUrl = typeof argList[0] === 'string' ? argList[0].trim() : '';
          const norm = rawUrl ? normCloudHubUrl(rawUrl) : DEFAULT_CLOUD_HUB_URL;
          if (!norm) {
            throw new Error('云端 Hub 地址无效（远程需使用 https://，本机测试可用 http://127.0.0.1 或 http://localhost）。');
          }
          return await this.runExclusive(async () => {
            if (this.stopped || !this.host) return { ok: false, cloudHubUrl: norm };
            const prevUrl = this.resolveCloudHubUrl();
            const switchedServer = norm !== prevUrl;
            const opGen = await this.drainPendingAndBumpGen();
            if (this.stopped || !this.host) return { ok: false, cloudHubUrl: norm };
            this.cfg.cloudHubUrl = norm;
            if (switchedServer) {
              this.cfg.cloudRoomCode = '';
              this.opts.persist?.({ cloudHubUrl: norm, cloudRoomCode: '' });
            } else {
              this.opts.persist?.({ cloudHubUrl: norm });
            }
            await this.disconnectHub().catch(() => {});
            if (this.stopped || !this.host) return { ok: false, cloudHubUrl: norm };
            this.cloudAuth = null;
            this.lastSnapshot = null;
            this.lastHubError = '';
            if (this.resolveMode() === 'cloud') {
              await this.tick().catch(() => {});
            }
            if (!this.stopped && this.host && opGen === this.runGen) {
              this.scheduleNextTick(opGen);
            }
            return { ok: true, cloudHubUrl: norm };
          });
        }

        if (method === 'createCloudRoom') {
          const homeCity = typeof argList[0] === 'string' ? argList[0].trim() : '';
          return await this.runExclusive(async () => {
            if (this.stopped || !this.host) return { ok: false };
            const url = this.resolveCloudHubUrl() || DEFAULT_CLOUD_HUB_URL;
            const auth = await ensureCloudHubAuth(this.opts.dataDir, url, myName);
            if (this.stopped || !this.host) return { ok: false };
            const lifeCity = homeCity || this.readLocalProjection().lifeCity || '兰州';
            const room = await CloudDuoHubClient.createRoom(url, auth.token, lifeCity, this.currentPolicy());
            if (this.stopped || !this.host) return { ok: false };
            const opGen = await this.drainPendingAndBumpGen();
            if (this.stopped || !this.host) return { ok: false };
            if (this.connectedMode === 'local' || this.ownedServer) {
              await this.disconnectHub().catch(() => {});
              if (this.stopped || !this.host) return { ok: false };
            }
            this.clearDeliveryQueues();
            this.cfg.mode = 'cloud';
            this.cfg.cloudHubUrl = url;
            this.cloudAuth = auth;
            this.cloudRoom = room;
            this.cfg.cloudRoomCode = room.inviteCode;
            this.opts.persist?.({ mode: 'cloud', cloudHubUrl: url, cloudRoomCode: room.inviteCode });
            this.client = new CloudDuoHubClient(url, auth.token, auth.petId, room.roomId);
            this.connectedMode = 'cloud';
            this.connectedCloudKey = `${url}|${room.inviteCode}`;
            this.failedJoinCode = '';
            this.resetCloudBackoff();
            this.lastHubError = '';
            await this.tick().catch(() => {});
            if (!this.stopped && this.host && opGen === this.runGen) {
              this.scheduleNextTick(opGen);
            }
            return { ok: true, room };
          });
        }

        if (method === 'joinCloudRoom') {
          const rawCode = typeof argList[0] === 'string' ? argList[0] : '';
          const cleanCode = rawCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (cleanCode.length < 4) {
            throw new Error('请输入有效的 8 位房间邀请码。');
          }
          return await this.runExclusive(async () => {
            if (this.stopped || !this.host) return { ok: false };
            const url = this.resolveCloudHubUrl() || DEFAULT_CLOUD_HUB_URL;
            const auth = await ensureCloudHubAuth(this.opts.dataDir, url, myName);
            if (this.stopped || !this.host) return { ok: false };
            const room = await CloudDuoHubClient.joinRoom(url, auth.token, cleanCode);
            if (this.stopped || !this.host) return { ok: false };
            const opGen = await this.drainPendingAndBumpGen();
            if (this.stopped || !this.host) return { ok: false };
            if (this.connectedMode === 'local' || this.ownedServer) {
              await this.disconnectHub().catch(() => {});
              if (this.stopped || !this.host) return { ok: false };
            }
            this.clearDeliveryQueues();
            this.cfg.mode = 'cloud';
            this.cfg.cloudHubUrl = url;
            this.cloudAuth = auth;
            this.cloudRoom = room;
            this.cfg.cloudRoomCode = room.inviteCode;
            this.opts.persist?.({ mode: 'cloud', cloudHubUrl: url, cloudRoomCode: room.inviteCode });
            this.client = new CloudDuoHubClient(url, auth.token, auth.petId, room.roomId);
            this.connectedMode = 'cloud';
            this.connectedCloudKey = `${url}|${room.inviteCode}`;
            this.failedJoinCode = '';
            this.resetCloudBackoff();
            this.lastHubError = '';
            await this.tick().catch(() => {});
            if (!this.stopped && this.host && opGen === this.runGen) {
              this.scheduleNextTick(opGen);
            }
            return { ok: true, room };
          });
        }

        if (method === 'leaveCloudRoom') {
          return await this.runExclusive(async () => {
            if (this.stopped || !this.host) return { ok: false };
            const url = this.resolveCloudHubUrl() || DEFAULT_CLOUD_HUB_URL;
            const auth = this.cloudAuth && this.cloudAuth.hubUrl === url
              ? this.cloudAuth
              : await ensureCloudHubAuth(this.opts.dataDir, url, myName);
            if (this.stopped || !this.host) return { ok: false };
            this.cloudAuth = auth;
            const isRoomGoneErr = (err: unknown): boolean =>
              err instanceof CloudHubHttpError
              && (err.status === 404 || err.status === 403 || err.code === 'NOT_ROOM_MEMBER' || err.code === 'ROOM_NOT_FOUND');
            let existing: CloudRoomInfo | null = this.cloudRoom;
            if (!existing) {
              try {
                existing = await CloudDuoHubClient.getMyRoom(url, auth.token);
              } catch (err) {
                if (!isRoomGoneErr(err)) throw err;
                existing = null;
              }
            }
            if (existing) {
              const c = new CloudDuoHubClient(url, auth.token, auth.petId, existing.roomId);
              try {
                await c.leaveRoom();
              } catch (err) {
                if (!isRoomGoneErr(err)) throw err;
              }
            }
            if (this.stopped || !this.host) return { ok: false };
            const opGen = await this.drainPendingAndBumpGen();
            if (this.stopped || !this.host) return { ok: false };
            this.clearDeliveryQueues();
            this.cloudRoom = null;
            this.client = null;
            this.connectedMode = null;
            this.connectedCloudKey = '';
            this.failedJoinCode = '';
            this.resetCloudBackoff();
            this.lastSnapshot = null;
            this.lastHubError = '';
            this.cfg.cloudRoomCode = '';
            this.opts.persist?.({ cloudRoomCode: '' });
            if (!this.stopped && this.host && opGen === this.runGen) {
              this.scheduleNextTick(opGen);
            }
            return { ok: true };
          });
        }

        if (method === 'rotateInviteCode') {
          const url = this.resolveCloudHubUrl() || DEFAULT_CLOUD_HUB_URL;
          if (!this.cloudRoom) {
            throw new Error('当前未连入云端同居房间。');
          }
          const auth = this.cloudAuth && this.cloudAuth.hubUrl === url
            ? this.cloudAuth
            : await ensureCloudHubAuth(this.opts.dataDir, url, myName);
          this.cloudAuth = auth;
          const c = new CloudDuoHubClient(url, auth.token, auth.petId, this.cloudRoom.roomId);
          const rot = await c.rotateCode();
          this.cloudRoom = { ...this.cloudRoom, inviteCode: rot.inviteCode };
          this.connectedCloudKey = `${url}|${rot.inviteCode}`;
          this.cfg.cloudRoomCode = rot.inviteCode;
          this.opts.persist?.({ cloudRoomCode: rot.inviteCode });
          return { ok: true, inviteCode: rot.inviteCode };
        }

        if (method === 'dissolveSharedLease') {
          const client = await this.ensureClientForTool();
          if (!client || typeof client.mutateLease !== 'function') {
            throw new Error(this.lastHubError || '双宠 Hub 未连接或不支持合租操作');
          }
          const reason = typeof argList[0] === 'string' ? argList[0].trim() : '面板二次确认申请退租';
          const res = await client.mutateLease(this.resolvePetId(), this.resolvePetName(), 'dissolve', { reason });
          if ((res as { ticket?: import('./shared-lease.ts').DuoSharedLeaseTicket | null }).ticket) {
            writeDuoSharedLeaseTicket(this.opts.dataDir, (res as { ticket: import('./shared-lease.ts').DuoSharedLeaseTicket }).ticket);
          }
          return res;
        }

        if (method === 'humanSay') {
          const text = typeof argList[0] === 'string' ? argList[0].trim() : '';
          if (!text) throw new Error('请先输入要发送的内容。');
          if (text.length > 1000) throw new Error('单次发言不能超过 1000 字。');
          const targetPetId = typeof argList[1] === 'string' && argList[1].trim() ? argList[1].trim() : 'all';
          const senderName = typeof argList[2] === 'string' && argList[2].trim() ? argList[2].trim() : undefined;
          const client = await this.ensureClientForTool();
          if (!client) throw new Error(this.lastHubError || '双宠 Hub 未连接');
          const res = await client.humanSay({ text, targetPetId, ...(senderName ? { senderName } : {}) });
          // 让面板下一次刷新即可看到主人消息与双宠回复
          await this.tick().catch(() => {});
          return { ok: true, ...res };
        }

        if (method === 'humanFeed') {
          const limit = typeof argList[0] === 'number' && Number.isFinite(argList[0]) ? Math.floor(argList[0]) : 100;
          const client = await this.ensureClientForTool();
          if (!client) throw new Error(this.lastHubError || '双宠 Hub 未连接');
          return await client.humanFeed(limit);
        }

        if (method === 'setWakeTier') {
          const tier = normalizeWakeTier(argList[0]);
          this.cfg.wakeTier = tier;
          this.opts.persist?.({ wakeTier: tier });
          const client = await this.ensureClientForTool();
          if (client) await client.setWakeTier(this.resolvePetId(), tier);
          return { ok: true, wakeTier: tier };
        }

        if (method === 'resetBurst') {
          const client = await this.ensureClientForTool();
          if (!client) throw new Error(this.lastHubError || 'Hub 未连接');
          const gov = await client.resetBurst();
          return { ok: true, governance: gov };
        }

        throw new Error(`没有这个方法：${method}`);
      },
    };
  }
}
