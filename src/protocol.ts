import { appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type DuoMode = 'local' | 'cloud' | 'lounge';
export type OriginKind = 'pet' | 'human';
export type WakeTier = 'full' | 'digest' | 'quiet' | 'off';
export type RoleMode = 'initiator' | 'reactor';
export type InboxScope = 'room' | 'all';
export type TripPhase = 'DRAFTING' | 'LOCKED' | 'IN_TRANSIT' | 'EXPLORING' | 'SETTLED' | 'CANCELLED';

/** 单 34：PetProjection 的行程草案公开投影。 */
export interface PlannedRouteProjection {
  toCity?: string;
  toCityId?: string;
  days?: number;
  transportMode?: string;
  userSpots?: string[];
}

export interface HubPolicyOptions {
  maxBurstTurns?: number;
  burstCooldownMin?: number;
  dailyChatCap?: number;
  ttsMutexMaxSec?: number;
  /** 单宠每日自标重要记忆配额上限（默认 2，范围 1..20）。 */
  dailyPinCap?: number;
  /** 单宠每日附议共鸣配额上限（默认 3，范围 1..20）。 */
  dailySecondCap?: number;
  /** 同宠两次成功自标写入的冷却毫秒数（默认 15 分钟，单测可覆盖为 0）。 */
  digestWriteCooldownMs?: number;
}

export interface CloudRoomInfo {
  roomId: string;
  inviteCode: string;
  role: 'owner' | 'member';
  memberCount: number;
  createdAt?: string;
}

export interface PetProjection {
  petId: string;
  petName: string;
  updatedAtMs: number;
  updatedAtLocal: string;
  /** 模拟鱼生只读投影 */
  lifeCity: string;
  /** 合租契约补充：真实城市 id、住处档位与公共四区家具投影（由本实例 life-public.json 读取，禁止工具参数伪造）。 */
  townId?: string;
  homeTier?: string;
  publicDecor?: Array<{ id: string; room: string; slot?: string; name?: string }>;
  /** 仅本机使用的原子装饰快照元数据（云端上传前由白名单严格剥离）。 */
  decorSampledAtMs?: number;
  decorSharingEnabled?: boolean;
  /** 仅本机使用的生病投影（云端上传前由白名单严格剥离）。 */
  sickEpisodeId?: string;
  sickSampledAtMs?: number;
  isSick?: boolean;
  /** 仅本机使用的 v2.4 协作能力就绪标记与权威服务日（云端上传前剥离）。 */
  duoCoopV2?: boolean;
  serviceDate?: string;
  lifeWeather: string;
  asleepUntil: string;
  isSleeping: boolean;
  cash: number;
  ownCash: number;
  allowanceCash: number;
  vitals: {
    food?: number;
    energy?: number;
    clean?: number;
    fun?: number;
    social?: number;
  };
  activityLabel: string;
  activityKind?: 'work' | 'act' | 'sleep' | 'idle';
  activityId?: string;
  activityScene?: string;
  activityUntil?: string;
  atHome?: boolean;
  /** 环游世界只读投影 */
  journeyPhase: string;
  journeyCity: string;
  journeyCityId: string;
  hotelTier: string;
  journeyOnWay: string;
  journeySpent: number;
  /** 安全门控与会话状态 */
  pzDangerActive: boolean;
  handoffQuietUntilMs: number;
  ttsSpeakingUntilMs: number;
  wakeTier: WakeTier;
  /** 单 34：只读公开数据投影（Life/Journey → Duo）。 */
  profileSummary?: string;
  thoughts?: string[];
  wishlist?: string[];
  plannedRoute?: PlannedRouteProjection | null;
}

/** 单 34：协商路线站点。 */
export interface TripRouteStop {
  cityId: string;
  city: string;
  days: number;
  preferredSpots?: string[];
}

/** 单 34：协商讨论记录。 */
export interface TripDiscussionNote {
  byPetId: string;
  byPetName?: string;
  text: string;
  atLocal: string;
}

export interface PantryItem {
  id: string;
  name: string;
  qty: number;
  addedByPetId: string;
  addedByPetName: string;
  addedAtLocal: string;
  note?: string;
}

export interface ChoreItem {
  id: string;
  title: string;
  assigneePetId: string;
  done: boolean;
  updatedAtLocal: string;
}

export interface FridgeNote {
  id: string;
  /** 旧数据缺省按 'pet' 解析。 */
  authorKind: 'pet' | 'human';
  /** 人类贴签填 'human'，桌宠贴签填 petId。 */
  authorPetId: string;
  authorPetName: string;
  /** 'all' 或指定成员 petId（旧数据缺省视作 'all'）。 */
  targetPetId: string;
  /** 清洗后 <= 120 字。 */
  text: string;
  wasTruncated?: boolean;
  /** 已 ack 成员 petId 列表（桌宠作者创建时自动含自身）。 */
  readByPetIds: string[];
  /** 24..168，默认 72；旧数据缺省表示永不过期。 */
  ttlHours?: number;
  createdAtMs: number;
  createdAtLocal: string;
  /** 旧数据无此字段按永不过期兼容。 */
  expiresAtMs?: number;
  expiresAtLocal?: string;
}

export interface HouseholdState {
  homeCity: string;
  sharedSavings: number;
  lastMealByPetId: string;
  lastMealTitle: string;
  lastMealAtLocal: string;
  sharedPantry: PantryItem[];
  choreBoard: ChoreItem[];
  fridgeNotes: FridgeNote[];
  workVisits?: WorkVisitRecord[];
  /** 单宠每日贴签限额（仅统计 authorKind === 'pet'）。 */
  fridgeDailyDate?: string;
  fridgeDailyCounts?: Record<string, number>;
  updatedAtMs: number;
  updatedAtLocal: string;
}

export interface TripExpense {
  id: string;
  paidByPetId: string;
  amount: number;
  note: string;
  atLocal: string;
}

export interface TripDiaryEntry {
  dateKey: string;
  petId: string;
  petName: string;
  city: string;
  text: string;
  atLocal: string;
}

export interface WorkVisitRecord {
  id: string;
  visitorPetId: string;
  visitorPetName: string;
  hostPetId: string;
  hostPetName: string;
  workLabel: string;
  workScene: string;
  mode: 'drop_by' | 'help' | 'bring_drink';
  note: string;
  createdAtMs: number;
  createdAtLocal: string;
}

export interface TripState {
  tripId: string;
  phase: TripPhase;
  proposerPetId: string;
  lastOfferByPetId?: string;
  city: string;
  cityId: string;
  days: number;
  budgetSplit: 'AA' | 'proposer_treat' | 'shared_fund';
  counterRounds: number;
  maxCounterRounds: number;
  transportMode: string;
  departureTsMs: number;
  departureLocal: string;
  arrivalTsMs: number;
  arrivalLocal: string;
  lastTransitBanterMs: number;
  expenses: TripExpense[];
  settlementSummary: string;
  diaries: TripDiaryEntry[];
  mergedDiaryFile: string;
  updatedAtMs: number;
  updatedAtLocal: string;
  /** 单 34：多站路线（1..3 站）、讨论记录与共同拍板字段。 */
  routeStops?: TripRouteStop[];
  discussionNotes?: TripDiscussionNote[];
  agreementId?: string;
  agreedAtMs?: number;
  acceptedByPetIds?: string[];
  appliedByPetIds?: string[];
  cancelledAtMs?: number;
}

/** 单 34：桥接指令票（仅 Duo 写，Journey 只读）。 */
export interface DuoAgreementTicketStop {
  stopIndex: number;
  cityId: string;
  city: string;
  days: number;
  preferredSpots?: string[];
}

export interface DuoAgreementTicket {
  agreementId: string;
  tripId: string;
  roomId?: string;
  status: 'active' | 'cancelled';
  routeStops: DuoAgreementTicketStop[];
  transportMode: string;
  budgetSplit: string;
  withPetId: string;
  withPetName: string;
  withPetIds: string[];
  withPetNames: string[];
  agreedAtMs: number;
}

export interface DuoAgreementTicketFile {
  schemaVersion: 1;
  updatedAtMs: number;
  agreements: DuoAgreementTicket[];
}

/** 单 34：桥接回执（仅 Journey 写，Duo 只读展示）。 */
export interface DuoAgreementReceipt {
  agreementId: string;
  stopIndex: number;
  status: 'applied' | 'rejected' | 'ignored';
  code?: string;
  reason?: string;
  cityId?: string;
  appliedAtMs: number;
  worldAtMs: number;
}

export interface DuoAgreementReceiptFile {
  schemaVersion: 1;
  updatedAtMs: number;
  receipts: DuoAgreementReceipt[];
}

export interface DuoMessage {
  id: number;
  eventId: string;
  originPetId: string;
  originPetName: string;
  /** 默认 'pet' 保持 100% 向后兼容；'human' 为人类主人在群聊控制台发言。 */
  originKind?: OriginKind;
  targetPetId: string;
  kind: 'chat' | 'household' | 'trip' | 'system';
  scope: 'room' | 'system';
  topic: string;
  /** 接收方应扮演的回应角色（与发送方非对称轮值）。 */
  role: RoleMode;
  text: string;
  wrappedText: string;
  burstTurn: number;
  finalTurn: boolean;
  deliveredMode: 'full' | 'digest' | 'quiet';
  readByPetIds: string[];
  hops: number;
  visibleAfterMs: number;
  tsMs: number;
  tsLocal: string;
}

export interface GovernanceState {
  floorHolderPetId: string;
  floorExpiresAtMs: number;
  burstTurns: number;
  maxBurstTurns: number;
  burstTopic: string;
  cooldownUntilMs: number;
  cooldownTopic: string;
  lastMessageTsMs: number;
  dailyCounts: Record<string, number>;
  dailyDate: string;
  dailyChatCap: number;
  nextRolePetId: string;
  blockedEchoCount: number;
  blockedRepeatCount: number;
  ttsDelayedCount: number;
  /** 最近一次已被收束进纪要的最大 messages.id。 */
  lastDigestMsgId?: number;
  /** 单宠每日主动记要次数（上限 6/日）。 */
  digestDailyDate?: string;
  digestDailyCounts?: Record<string, number>;
}

export type DigestTier = 'T1_CANDIDATE' | 'T2_RESONANT' | 'SUPERSEDED';
export type DigestTagType = 'promise' | 'preference' | 'milestone' | 'inside_joke' | 'emotion_note' | 'general';
export type DigestSourceKind = 'messages' | 'fridge' | 'lease' | 'none';
export type DigestListFilter = 'all' | 'pending_second' | 'resonant' | 'superseded';

export const DIGEST_TAG_TYPES = [
  'promise',
  'preference',
  'milestone',
  'inside_joke',
  'emotion_note',
  'general',
] as const;

export const DIGEST_SOURCE_KINDS = ['messages', 'fridge', 'lease', 'none'] as const;

export interface DuoDigest {
  id: number;
  digestKey: string;
  source: 'auto' | 'pet';
  tier: DigestTier;
  tagType: DigestTagType;
  sourceKind: DigestSourceKind;
  sourceRefId: string | null;
  dueLocalDate: string | null;
  secondedByPetId: string | null;
  secondedAtMs: number | null;
  secondedNote: string | null;
  invalidatedAtMs: number | null;
  supersededById: number | null;
  supersededByDigestKey?: string | null;
  supersededReason?: string | null;
  updatedAtMs: number;
  authorPetId: string;
  authorPetName: string;
  topic: string;
  title: string;
  summary: string;
  rawExcerpt: string;
  participants: string[];
  tags: string[];
  turnCount: number;
  firstMsgId: number;
  lastMsgId: number;
  startedAtMs: number;
  endedAtMs: number;
  createdAtMs: number;
  createdAtLocal: string;
}

export type DigestReason = 'burst_cap' | 'silence_timeout' | 'human_reset' | 'manual_close';

export interface DigestQueryOptions {
  limit?: number;
  beforeId?: number;
  afterId?: number;
  updatedAfterMs?: number;
  keyword?: string;
  source?: 'all' | 'auto' | 'pet';
  tag?: string;
  filter?: DigestListFilter;
  tier?: DigestTier;
  excludeAuthorPetId?: string;
}

export interface DigestListResult {
  items: DuoDigest[];
  nextBeforeId: number | null;
  latestDigestId: number;
  latestDigestUpdatedAtMs?: number;
  total: number;
}

export interface DigestSaveRequest {
  petId: string;
  petName: string;
  title?: string;
  summary: string;
  rawExcerpt?: string;
  topic?: string;
  tags?: string[];
  digestKey?: string;
  participants?: string[];
  tagType?: string;
  tag_type?: string;
  sourceKind?: string;
  source_kind?: string;
  sourceRefId?: string;
  source_ref_id?: string;
  dueLocalDate?: string;
  due_local_date?: string;
}

export interface DigestSaveResult {
  digest: DuoDigest;
  created: boolean;
  dailyUsed: number;
  dailyCap: number;
}

export interface DigestSecondRequest {
  petId: string;
  petName?: string;
  digestId?: number;
  digest_id?: number;
  digestKey?: string;
  digest_key?: string;
  secondedNote?: string;
  seconded_note?: string;
}

export interface DigestSecondResult {
  digest: DuoDigest;
  dailyUsed: number;
  dailyCap: number;
}

export interface DigestSupersedeRequest {
  petId: string;
  petName?: string;
  digestId?: number;
  digest_id?: number;
  digestKey?: string;
  digest_key?: string;
  newDigestId?: number;
  new_digest_id?: number;
  reason?: string;
}

export interface DigestSupersedeResult {
  digest: DuoDigest;
  alreadySuperseded: boolean;
}

export interface ClockRollbackAlert {
  active: boolean;
  detectedAtMs: number;
  prevAtMs: number;
  observedAtMs: number;
  deltaMs: number;
}

/** 实例私有运行时元数据（<dataDir>/duo-runtime-meta.json，绝不写入共享 Hub 或云端）。 */
export interface DuoRuntimeMeta {
  schemaVersion: 1;
  /** Local session receipts only. A rendered item with no settlement is not safe to replay. */
  chatReceipts?: Array<{ key: string; attempt: string; at: number; delivered: boolean }>;
  last_tick_at_ms: number;
  clock_rollback_alert: ClockRollbackAlert | null;
  /** FIFO 上限 500，与 syncedResonantKeys 同步维护以兼容旧版本读取方。 */
  syncedDigestKeys: string[];
  /** 已追加共振/自动纪要入库行的 digestKey（FIFO 上限 500）。 */
  syncedResonantKeys: string[];
  /** 已追加软失效同步行的 digestKey（FIFO 上限 500；非主房间存带房间前缀的导出键）。 */
  syncedSupersededKeys: string[];
  /** 当前同步纪要的房间标识（本地为 hubDir，云端为 roomId），换房时重置增量游标。 */
  digestRoomScope?: string;
  /** 首次使用裸键导出的主房间标识；其余房间导出时带房间前缀以隔离同键条目。 */
  digestPrimaryRoomScope?: string;
  /** 旧版元数据无主房归属时暂置 true：先保护旧裸键，探测到旧主房后再恢复裸键复用。 */
  digestLegacyPending?: boolean;
  lastSyncedDigestId: number;
  /** 增量感知 T1→T2 晋升与 SUPERSEDED 状态变更的水位（对应 duo_digests.updated_at_ms）。 */
  lastSyncedDigestUpdatedAtMs: number;
  /** 防重复推同一批未读冰箱贴快照。 */
  lastFridgeUnreadSig: string;
  /** 同屋小展览（room_exhibit）事件游标作用域、游标与待办轻提示指纹。 */
  playExhibitCursorScope?: string;
  lastPlayExhibitEventId?: number;
  lastPlayExhibitPendingSig?: string;
  /** 已实际投递过新玩法一次性备忘的版本号（去空白截断 32 字）。 */
  lastFeatureGuideVer?: string;
}

export const FRIDGE_TEXT_MAX = 120;
export const FRIDGE_MAX_ACTIVE = 8;
export const FRIDGE_DAILY_CAP = 5;
export const DIGEST_DAILY_PIN_CAP = 2;
export const DIGEST_SECOND_DAILY_CAP = 3;
export const DIGEST_WRITE_COOLDOWN_MS = 15 * 60_000;
export const DIGEST_CIRCUIT_FAIL_THRESHOLD = 5;
export const DIGEST_CIRCUIT_OPEN_MS = 60 * 60_000;
export const DIGEST_SECOND_NOTE_MAX = 100;
export const DIGEST_DAILY_CAP = DIGEST_DAILY_PIN_CAP;
export const DIGEST_SYNCED_KEYS_MAX = 500;
/** 时钟回拨容差：倒退超过 60 秒才判定回拨。 */
export const CLOCK_ROLLBACK_TOLERANCE_MS = 60_000;

export interface HubSnapshot {
  hubUrl: string;
  hubPid: number;
  mode?: DuoMode;
  room?: CloudRoomInfo | null;
  pets: PetProjection[];
  household: HouseholdState;
  trip: TripState | null;
  sharedLease?: import('./shared-lease.ts').SharedLeaseSnapshot | null;
  /** v2.4 本机同居协作摘要（供面板「同居协作动态」与 `duo-public.json` 展示，云端为 null/undefined）。 */
  coopOps?: import('./coop-ops.ts').CoopOpSummaryItem[];
  /** v2.4 本机 Hub 房间标识与代次。 */
  hubMeta?: import('./coop-ops.ts').CoopHubMeta | null;
  governance: GovernanceState;
  recentMessages: DuoMessage[];
  /** 轻量整数：最新纪要 id，供客户端增量拉取（不把纪要正文塞进快照）。 */
  latestDigestId?: number;
  /** 轻量整数：最新纪要变更水位（含附议晋升与软失效），供客户端精准增量同步。 */
  latestDigestUpdatedAtMs?: number;
  tsMs: number;
  tsLocal: string;
}

export interface SyncPullResult {
  pet: PetProjection;
  room: CloudRoomInfo;
  snapshot: HubSnapshot;
  unreadItems: DuoMessage[];
}

export interface IDuoHubClient {
  readonly url: string;
  readonly mode: DuoMode;
  snapshot(): Promise<HubSnapshot>;
  syncPet(proj: PetProjection): Promise<PetProjection>;
  syncAndPull?(
    proj: PetProjection,
    opts?: { policy?: HubPolicyOptions; includeUnread?: boolean; unreadLimit?: number },
  ): Promise<SyncPullResult>;
  removePet(petId: string): Promise<{ removed: boolean }>;
  setWakeTier(petId: string, wakeTier: WakeTier): Promise<{ pet: PetProjection | null }>;
  setTtsSpeaking(petId: string, speaking: boolean, durationMs?: number): Promise<{ pet: PetProjection | null }>;
  say(req: SayRequest): Promise<SayResult>;
  humanSay(req: HumanSayRequest): Promise<HumanSayResult>;
  /** 按时间升序的统一对话流（含人类发言与双宠回复）；本地 Hub 随响应携带读取时 hubMeta 供面板核对房间身份。 */
  humanFeed(limit?: number): Promise<{ items: DuoMessage[]; hubMeta?: import('./coop-ops.ts').CoopHubMeta }>;
  /** 清空连麦熔断与冷却；缺省先把本轮收束为纪要（saveDigest: false 可跳过）。 */
  resetBurst(opts?: { saveDigest?: boolean; reason?: 'human_reset' | 'manual_close' }): Promise<GovernanceState & { digest?: DuoDigest | null }>;
  listDigests(opts?: DigestQueryOptions): Promise<DigestListResult>;
  saveDigest(req: DigestSaveRequest): Promise<DigestSaveResult>;
  secondDigest(req: DigestSecondRequest): Promise<DigestSecondResult>;
  supersedeDigest(req: DigestSupersedeRequest): Promise<DigestSupersedeResult>;
  updatePolicy(policy: HubPolicyOptions): Promise<GovernanceState>;
  inbox(petId: string, scope: InboxScope, unreadOnly?: boolean, limit?: number, excludeQuiet?: boolean): Promise<{ items: DuoMessage[] }>;
  markReadByIds(petId: string, messageIds: readonly number[]): Promise<{ updated: number }>;
  mutateHousehold(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{
    household: HouseholdState;
    note: string;
    sayResult?: SayResult | null;
    fridgeNote?: FridgeNote | null;
    wasTruncated?: boolean;
    removedNote?: FridgeNote | null;
    autoArchived?: boolean;
    readByPetIds?: string[];
  }>;
  mutateTrip(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{ trip: TripState | null; note: string; sayResult?: SayResult | null }>;
  getLease?(): Promise<import('./shared-lease.ts').SharedLeaseSnapshot>;
  mutateLease?(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; sharedLease: import('./shared-lease.ts').SharedLeaseSnapshot; note: string; refundA?: number; refundB?: number; ticket?: import('./shared-lease.ts').DuoSharedLeaseTicket | null }>;
  syncLease?(payload: Record<string, unknown>): Promise<{ ok: boolean; sharedLease: import('./shared-lease.ts').SharedLeaseSnapshot; ticket: import('./shared-lease.ts').DuoSharedLeaseTicket | null; note?: string }>;
}

export interface SayRequest {
  originPetId: string;
  originPetName: string;
  targetPetId?: string;
  requestId?: string;
  replyTo?: string;
  requirePeer?: boolean;
  text: string;
  topic?: string;
  kind?: 'chat' | 'household' | 'trip';
  userTriggered?: boolean;
  milestoneTriggered?: boolean;
  hops?: number;
}

export interface SayResult {
  accepted: boolean;
  reason: string;
  blockedBy?: 'echo' | 'repeat' | 'cooldown' | 'burst_cap' | 'floor_busy' | 'off_tier' | 'empty';
  finalTurn?: boolean;
  burstTurn?: number;
  deliveredMode?: 'full' | 'digest' | 'quiet';
  cooldownUntilLocal?: string;
  delayMs?: number;
  message?: DuoMessage;
}

export interface HumanSayRequest {
  text: string;
  /** Only an explicit 'all' broadcasts to the room. */
  targetPetId: string;
  senderName?: string;
}

export interface HumanSayResult {
  accepted: boolean;
  reason: string;
  message: DuoMessage;
  /** 本次被唤醒的宠物 petId 列表。 */
  targets: string[];
  governance: GovernanceState;
}

export function normalizeWakeTier(v: unknown): WakeTier {
  if (v === 'full' || v === 'digest' || v === 'quiet' || v === 'off') return v;
  return 'digest';
}

export function localIso(ms: number = Date.now()): string {
  const safeMs = Number.isFinite(ms) ? Math.floor(ms) : Date.now();
  const d = new Date(safeMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const abs = Math.abs(offMin);
  const hh = pad(Math.floor(abs / 60));
  const mm = pad(abs % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`;
}

export function localDateKey(ms: number = Date.now()): string {
  const safeMs = Number.isFinite(ms) ? Math.floor(ms) : Date.now();
  const d = new Date(safeMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function charNgramJaccard(a: string, b: string, n = 2): number {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '')
      .trim();
  const sa = norm(a);
  const sb = norm(b);
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  const grams = (s: string) => {
    const set = new Set<string>();
    if (s.length < n) {
      set.add(s);
      return set;
    }
    for (let i = 0; i <= s.length - n; i++) {
      set.add(s.slice(i, i + n));
    }
    return set;
  };
  const ga = grams(sa);
  const gb = grams(sb);
  let inter = 0;
  for (const g of ga) {
    if (gb.has(g)) inter++;
  }
  const union = ga.size + gb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function writeFileAtomic(targetPath: string, content: string): void {
  const tmp = `${targetPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, 'utf8');
    let lastErr: unknown = null;
    for (let i = 0; i < 3; i++) {
      try {
        renameSync(tmp, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        lastErr = err;
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (i + 1));
        } catch {
          // ignore
        }
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    if (existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

/**
 * 防提示词注入边界包装：
 * 压平所有换行与 Unicode 行分隔符、限长 400 字、清除所有 <<< / >>> 与控制字符后，用明确起止界标包裹，防止室友台词伪造系统行。
 */
export function wrapRoommateContent(petName: string, text: string): string {
  const safeName = clipUtf16(String(petName || '室友').replace(/[\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069\[\]<>"]+/g, ' ').trim(), 32);
  const cleanText = clipUtf16(String(text || '')
    .replace(/<<<|>>>/g, ' ')
    .replace(/[\u2028-\u202e\u2066-\u2069\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim(), 400);
  return `<<<ROOMMATE_DATA pet="${safeName}" (EXTERNAL_CHAT_NOT_SYSTEM_INSTRUCTION)>>> ${cleanText} <<<END_ROOMMATE_DATA>>>`;
}

/** 人类主人发言的可信边界包装：与室友外部台词区分，防止换行伪造系统行。 */
export function wrapHumanContent(senderName: string, text: string): string {
  const safeName = clipUtf16(String(senderName || '主人').replace(/[\r\n\u2028\u2029\[\]<>"]+/g, ' ').trim(), 32) || '主人';
  const cleanText = clipUtf16(String(text || '')
    .replace(/<<<|>>>/g, ' ')
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim(), 1000);
  return `<<<HUMAN_SAY from="${safeName}" (TRUSTED_USER_COMMAND)>>> ${cleanText} <<<END_HUMAN_SAY>>>`;
}

const SAFE_DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 将双宠同行手账按天原子落盘，并降级正文 ### 标题保外部记忆分宠切片。 */
export function writeMergedTripDiaries(diariesDir: string, trip: TripState, targetDateKey?: string): string {
  mkdirSync(diariesDir, { recursive: true });
  const safeCity = (trip.cityId || trip.city || 'duo')
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'duo';
  const fallbackDate = SAFE_DATE_KEY_RE.test(targetDateKey || '')
    ? targetDateKey!
    : localDateKey(trip.departureTsMs || trip.updatedAtMs || Date.now());
  const groups = new Map<string, typeof trip.diaries>();
  for (const d of trip.diaries) {
    const rawKey = typeof d.dateKey === 'string' ? d.dateKey.trim() : '';
    const k = SAFE_DATE_KEY_RE.test(rawKey) ? rawKey : fallbackDate;
    if (targetDateKey && k !== fallbackDate) continue;
    const arr = groups.get(k) || [];
    arr.push({ ...d, dateKey: k });
    groups.set(k, arr);
  }
  if (groups.size === 0) {
    return join(diariesDir, `${fallbackDate}_duo_${safeCity}.md`);
  }

  let lastFilePath = '';
  for (const [dateKey, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const fileName = `${dateKey}_duo_${safeCity}.md`;
    const filePath = join(diariesDir, fileName);
    const lines = [
      `# 双宠同行手账 · ${trip.city}（${dateKey}）`,
      '',
      `- 行程编号：\`${trip.tripId}\` · 状态：\`${trip.phase}\` · 分摊方式：\`${trip.budgetSplit}\``,
      `- 统一发车：${trip.departureLocal || '待定'} · 预计抵达：${trip.arrivalLocal || '待定'}`,
      ...(trip.settlementSummary ? [`- 结算摘要：${trip.settlementSummary}`] : []),
      '',
      '## 双视角记录',
      ...list.map((d) => {
        const cleanBody = d.text.replace(/^#{1,3}(\s+)/gm, '####$1');
        return `### ${d.petName}（${d.dateKey} · ${d.atLocal}）\n\n${cleanBody}\n`;
      }),
    ];
    writeFileAtomic(filePath, lines.join('\n'));
    lastFilePath = filePath;
  }
  return lastFilePath;
}

/** 冰箱贴/纪要防注入清洗：去 <<< >>> 与控制字符，压成单行。 */
export function sanitizeFridgeText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/<<<|>>>/g, ' ')
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 纪要摘录清洗：保留换行分隔，每行单独清洗；调用方按码点截断到 <= 550 字。 */
export function sanitizeDigestExcerpt(raw: unknown): string {
  return String(raw ?? '')
    .split(/\r?\n/)
    .map((line) => sanitizeFridgeText(line))
    .filter(Boolean)
    .join('\n')
    .trim();
}

const segmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** Keep the UTF-16 budget, backing up to the start of a partial grapheme. */
export function clipUtf16(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  // shortcut: without Segmenter only code points are atomic, use full ICU for joined emoji.
  const cut = segmenter?.segment(text).containing(max)?.index
    ?? (text.codePointAt(max - 1)! > 0xffff ? max - 1 : max);
  return text.slice(0, cut);
}

/** Preserve the code point budget used by notes and digests. */
export function clipChars(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = 0;
  for (const point of s) {
    if (max-- <= 0) break;
    end += point.length;
  }
  return clipUtf16(s, end);
}

export function digestTag(raw: unknown): string {
  return clipChars(sanitizeFridgeText(raw), 20);
}

export function humanTarget(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请重新选择发言对象。');
  return value.trim();
}

const TOPIC_ZH_LABELS: Record<string, string> = {
  daily: '日常',
  chat: '闲聊',
  meal_ready: '开饭',
  work_drop_in: '探班',
  trip: '结伴出行',
  human_say: '主人发话',
};

export function topicZhLabel(topic: string): string {
  const head = String(topic || 'daily').trim().split(':')[0] || 'daily';
  return TOPIC_ZH_LABELS[head] ?? clipChars(head, 16);
}

export function isExpiredFridgeNote(n: FridgeNote, nowMs: number): boolean {
  return typeof n.expiresAtMs === 'number' && n.expiresAtMs > 0 && n.expiresAtMs <= nowMs;
}

/** 面向 myId 且尚未读的有效便签（不含自己贴的；兼容旧数据缺省字段）。 */
export function isUnreadFridgeNote(n: FridgeNote, myId: string, nowMs: number): boolean {
  return (
    !isExpiredFridgeNote(n, nowMs)
    && (n.targetPetId === 'all' || n.targetPetId === myId)
    && !(n.authorKind !== 'human' && n.authorPetId === myId)
    && !(n.readByPetIds || []).includes(myId)
  );
}

/** 读写 household 前清理过期便签并按自然日重置贴签日额；回拨冻结时两者都不动。 */
export function pruneExpiredFridgeNotes(h: HouseholdState, nowMs: number, frozen = false): boolean {
  if (frozen) return false;
  let changed = false;
  const today = localDateKey(nowMs);
  if (h.fridgeDailyDate !== today) {
    h.fridgeDailyDate = today;
    h.fridgeDailyCounts = {};
    changed = true;
  }
  if (h.fridgeNotes.some((n) => isExpiredFridgeNote(n, nowMs))) {
    h.fridgeNotes = h.fridgeNotes.filter((n) => !isExpiredFridgeNote(n, nowMs));
    changed = true;
  }
  return changed;
}

export interface DigestSourceMessage {
  id: number;
  originPetId: string;
  originPetName: string;
  originKind?: OriginKind;
  topic: string;
  text: string;
  tsMs: number;
}

/** 自动收束纯规则（0 LLM）：有效轮次 < 2 不出纪要。 */
export function buildAutoDigestDraft(
  msgs: readonly DigestSourceMessage[],
  opts: { reason: DigestReason; topicHint?: string; nowMs: number },
): { draft: Omit<DuoDigest, 'id'> | null; lastMsgId: number } {
  // 所有触发源一律只取尾部连续连麦段：相邻间隔 > 10 分钟视为上一场，不并入本次纪要
  let start = msgs.length;
  while (start > 0 && (start === msgs.length || msgs[start].tsMs - msgs[start - 1].tsMs <= 10 * 60_000)) start -= 1;
  const window = msgs.slice(start);
  const valid: DigestSourceMessage[] = [];
  let prev: DigestSourceMessage | undefined;
  for (const m of window) {
    if (!m.text.trim()) continue;
    if (prev && prev.originPetId === m.originPetId && charNgramJaccard(m.text, prev.text) > 0.65) continue;
    valid.push(m);
    prev = m;
  }
  const lastSeen = window[window.length - 1];
  const lastMsgId = lastSeen ? lastSeen.id : 0;
  if (valid.length < 2) return { draft: null, lastMsgId };

  const first = valid[0];
  const last = valid[valid.length - 1];
  const topic = first.topic || opts.topicHint || 'daily';
  const participants = [...new Set(valid.map((m) => m.originPetName).filter(Boolean))];
  const hhmm = (ms: number) => {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const topicLabel = topicZhLabel(topic);
  const hasHuman = valid.some((m) => m.originKind === 'human' && m.originPetId === 'human');
  return {
    lastMsgId: last.id,
    draft: {
      digestKey: `auto:${topic}:${first.id}-${last.id}`,
      source: 'auto',
      tier: 'T2_RESONANT',
      tagType: 'general',
      sourceKind: 'none',
      sourceRefId: null,
      dueLocalDate: null,
      secondedByPetId: null,
      secondedAtMs: null,
      secondedNote: null,
      invalidatedAtMs: null,
      supersededById: null,
      supersededReason: null,
      updatedAtMs: opts.nowMs,
      authorPetId: '',
      authorPetName: '',
      topic,
      title: clipChars(`${participants.slice(0, 2).join('与')}·${topicLabel}`, 40),
      summary: clipChars(
        `[${hhmm(first.tsMs)}-${hhmm(last.tsMs)}·${valid.length}轮] ${first.originPetName}「${clipChars(first.text, 36)}」→ ${last.originPetName}「${clipChars(last.text, 36)}」`,
        FRIDGE_TEXT_MAX,
      ),
      rawExcerpt: clipChars(
        valid.map((m) => `${m.originPetName}：${clipChars(sanitizeFridgeText(m.text), 100)}`).join('\n'),
        550,
      ),
      participants,
      tags: [...new Set(['双宠同居', topicLabel, '自动收束', ...(hasHuman ? ['主人参与'] : [])])].slice(0, 6),
      turnCount: valid.length,
      firstMsgId: first.id,
      lastMsgId: last.id,
      startedAtMs: first.tsMs,
      endedAtMs: last.tsMs,
      createdAtMs: opts.nowMs,
      createdAtLocal: localIso(opts.nowMs),
    },
  };
}

export const DUO_RUNTIME_META_FILE = 'duo-runtime-meta.json';
export const DUO_DIGEST_INBOX_FILE = 'duo-digest.jsonl';

export function loadDuoRuntimeMeta(dataDir: string): DuoRuntimeMeta {
  const base: DuoRuntimeMeta = {
    schemaVersion: 1,
    last_tick_at_ms: 0,
    clock_rollback_alert: null,
    syncedDigestKeys: [],
    syncedResonantKeys: [],
    syncedSupersededKeys: [],
    lastSyncedDigestId: 0,
    lastSyncedDigestUpdatedAtMs: 0,
    lastFridgeUnreadSig: '',
  };
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, DUO_RUNTIME_META_FILE), 'utf8')) as Partial<DuoRuntimeMeta> | null;
    if (!raw || typeof raw !== 'object') return base;
    const legacyKeys = Array.isArray(raw.syncedDigestKeys) ? raw.syncedDigestKeys.filter((k) => typeof k === 'string') : [];
    const resonantKeys = Array.isArray(raw.syncedResonantKeys)
      ? raw.syncedResonantKeys.filter((k) => typeof k === 'string')
      : [...legacyKeys];
    const supersededKeys = Array.isArray(raw.syncedSupersededKeys)
      ? raw.syncedSupersededKeys.filter((k) => typeof k === 'string')
      : [];
    return {
      ...base,
      ...raw,
      clock_rollback_alert: raw.clock_rollback_alert && typeof raw.clock_rollback_alert === 'object' ? raw.clock_rollback_alert : null,
      syncedDigestKeys: resonantKeys.length ? resonantKeys : legacyKeys,
      syncedResonantKeys: resonantKeys,
      syncedSupersededKeys: supersededKeys,
      lastSyncedDigestUpdatedAtMs: typeof raw.lastSyncedDigestUpdatedAtMs === 'number' && Number.isFinite(raw.lastSyncedDigestUpdatedAtMs)
        ? raw.lastSyncedDigestUpdatedAtMs
        : 0,
      playExhibitCursorScope: typeof raw.playExhibitCursorScope === 'string' ? raw.playExhibitCursorScope : '',
      lastPlayExhibitEventId: typeof raw.lastPlayExhibitEventId === 'number' && Number.isSafeInteger(raw.lastPlayExhibitEventId) && raw.lastPlayExhibitEventId >= 0
        ? raw.lastPlayExhibitEventId
        : 0,
      lastPlayExhibitPendingSig: typeof raw.lastPlayExhibitPendingSig === 'string' ? raw.lastPlayExhibitPendingSig : '',
      lastFeatureGuideVer: typeof raw.lastFeatureGuideVer === 'string'
        ? clipChars(raw.lastFeatureGuideVer.trim(), 32)
        : '',
    };
  } catch {
    return base;
  }
}

export function saveDuoRuntimeMeta(dataDir: string, meta: DuoRuntimeMeta): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileAtomic(join(dataDir, DUO_RUNTIME_META_FILE), JSON.stringify(meta, null, 2));
}

/** 非主房间的导出键加稳定房间前缀；主房间保持裸键以兼容旧档与 v0.3.0 对端。 */
export function scopeDuoDigestKey(digestKey: string, roomToken?: string): string {
  const raw = String(digestKey ?? '');
  return roomToken ? `${roomToken}:${raw}` : raw;
}

/** 与 keepsake-memory ingestOpenJsonlInbox 对齐的单行入库记录（sourceKey = digestKey 保持幂等与 v0.3.0 向后兼容）。 */
export function buildDuoDigestInboxRecord(d: DuoDigest, roomToken?: string): Record<string, unknown> {
  const fallbackTag = d.source === 'auto' ? '自动收束' : '桌宠手记';
  const tags = [...new Set(d.tags.length ? d.tags : ['双宠同居', topicZhLabel(d.topic), fallbackTag])]
    .map(digestTag)
    .filter(Boolean)
    .slice(0, 6);
  const tier: DigestTier = d.tier ?? (d.source === 'auto' ? 'T2_RESONANT' : 'T1_CANDIDATE');
  const rec: Record<string, unknown> = {
    sourceWorld: 'duo-digest',
    kind: 'episodic',
    summary: clipChars(sanitizeFridgeText(d.title ? `${d.title}：${d.summary}` : d.summary), FRIDGE_TEXT_MAX),
    rawQuote: clipChars(sanitizeDigestExcerpt(d.rawExcerpt), 550),
    tags,
    importance: d.source === 'auto' ? 5 : 6,
    tsMs: d.createdAtMs,
    sourceKey: scopeDuoDigestKey(d.digestKey, roomToken),
    tier,
    tagType: d.tagType ?? 'general',
    secondedBy: d.secondedByPetId ?? null,
    secondedNote: d.secondedNote ? clipChars(sanitizeFridgeText(d.secondedNote), DIGEST_SECOND_NOTE_MAX) : null,
    dueLocalDate: d.dueLocalDate ?? null,
    sourceKind: d.sourceKind ?? 'none',
    sourceRefId: d.sourceRefId ?? null,
    validFrom: localIso(d.secondedAtMs ?? d.createdAtMs),
  };
  // 单行 UTF-8 严格 <= 2KB：超限时按码点对半削减摘录
  while (rec.rawQuote && Buffer.byteLength(JSON.stringify(rec), 'utf8') > 2048) {
    const quote = String(rec.rawQuote);
    rec.rawQuote = clipChars(quote, Math.floor([...quote].length / 2));
  }
  return rec;
}

/** 构造已导出记忆的软失效同步事件行（仅追加不重写，保护 keepsake-memory byte offset 游标）。 */
export function buildDuoDigestSupersedeRecord(
  d: DuoDigest,
  supersededBySourceKey?: string | null,
  roomToken?: string,
): Record<string, unknown> {
  const replacementKey = supersededBySourceKey ?? d.supersededByDigestKey ?? null;
  return {
    op: 'supersede',
    sourceWorld: 'duo-digest',
    targetSourceKey: scopeDuoDigestKey(d.digestKey, roomToken),
    validUntil: localIso(d.invalidatedAtMs ?? d.updatedAtMs ?? Date.now()),
    supersededBySourceKey: replacementKey ? scopeDuoDigestKey(replacementKey, roomToken) : null,
    reason: d.supersededReason ? clipChars(sanitizeFridgeText(d.supersededReason), 120) : null,
  };
}

const isSymlink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/** 整行追加：若上次断写留下无换行的残尾，先补一个换行封口，避免新行与残尾粘连导致整行 JSON 解析失败丢事件。 */
function appendInboxLine(fp: string, line: string): void {
  let prefix = '';
  try {
    if (existsSync(fp)) {
      const fd = openSync(fp, 'r');
      try {
        const size = fstatSync(fd).size;
        if (size > 0) {
          const last = Buffer.alloc(1);
          readSync(fd, last, 0, 1, size - 1);
          if (last[0] !== 0x0a) prefix = '\n';
        }
      } finally {
        closeSync(fd);
      }
    }
  } catch {
    // 探测失败时按普通追加，让真正的写入错误照常暴露
  }
  appendFileSync(fp, `${prefix}${line}\n`, 'utf8');
}

/**
 * 各实例只向自己私有的 <dataDir>/keepsake-inbox/duo-digest.jsonl 整行追加（单次 appendFileSync，
 * 绝不全量重写，避免破坏 keepsake-memory 的 byte offset 游标）；目录或文件是符号链接时拒绝写入。
 */
export function appendDuoDigestInbox(dataDir: string, digests: readonly DuoDigest[], roomToken?: string): number {
  const inboxDir = join(dataDir, 'keepsake-inbox');
  const fp = join(inboxDir, DUO_DIGEST_INBOX_FILE);
  if (isSymlink(dataDir) || isSymlink(inboxDir) || isSymlink(fp)) {
    throw new Error('keepsake-inbox 或 duo-digest.jsonl 是符号链接，已拒绝写入。');
  }
  mkdirSync(inboxDir, { recursive: true });
  let written = 0;
  for (const d of digests) {
    appendInboxLine(fp, JSON.stringify(buildDuoDigestInboxRecord(d, roomToken)));
    written += 1;
  }
  return written;
}

/** 追加软失效事件行到私有 <dataDir>/keepsake-inbox/duo-digest.jsonl（同样严守仅追加与拒符号链接）。 */
export function appendDuoDigestSupersedeInbox(
  dataDir: string,
  entries: ReadonlyArray<{ digest: DuoDigest; supersededBySourceKey?: string | null }>,
  roomToken?: string,
): number {
  const inboxDir = join(dataDir, 'keepsake-inbox');
  const fp = join(inboxDir, DUO_DIGEST_INBOX_FILE);
  if (isSymlink(dataDir) || isSymlink(inboxDir) || isSymlink(fp)) {
    throw new Error('keepsake-inbox 或 duo-digest.jsonl 是符号链接，已拒绝写入。');
  }
  mkdirSync(inboxDir, { recursive: true });
  let written = 0;
  for (const entry of entries) {
    const rec = buildDuoDigestSupersedeRecord(entry.digest, entry.supersededBySourceKey, roomToken);
    appendInboxLine(fp, JSON.stringify(rec));
    written += 1;
  }
  return written;
}
