import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type DuoMode = 'local' | 'cloud';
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
  authorPetId: string;
  authorPetName: string;
  text: string;
  createdAtMs: number;
  createdAtLocal: string;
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
}

export interface HubSnapshot {
  hubUrl: string;
  hubPid: number;
  mode?: DuoMode;
  room?: CloudRoomInfo | null;
  pets: PetProjection[];
  household: HouseholdState;
  trip: TripState | null;
  sharedLease?: import('./shared-lease.ts').SharedLeaseSnapshot | null;
  governance: GovernanceState;
  recentMessages: DuoMessage[];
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
  /** 按时间升序的统一对话流（含人类发言与双宠回复）。 */
  humanFeed(limit?: number): Promise<{ items: DuoMessage[] }>;
  resetBurst(): Promise<GovernanceState>;
  updatePolicy(policy: HubPolicyOptions): Promise<GovernanceState>;
  inbox(petId: string, scope: InboxScope, unreadOnly?: boolean, limit?: number, excludeQuiet?: boolean): Promise<{ items: DuoMessage[] }>;
  markReadByIds(petId: string, messageIds: readonly number[]): Promise<{ updated: number }>;
  mutateHousehold(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{ household: HouseholdState; note: string; sayResult?: SayResult | null }>;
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
  /** 'all' 向房内全员广播；否则仅定向唤醒指定 petId。默认 'all'。 */
  targetPetId?: 'all' | string;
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
  const safeName = String(petName || '室友').replace(/[\r\n\u2028\u2029\[\]<>"]+/g, ' ').trim().slice(0, 32);
  const cleanText = String(text || '')
    .replace(/<<<|>>>/g, ' ')
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
  return `<<<ROOMMATE_DATA pet="${safeName}" (EXTERNAL_CHAT_NOT_SYSTEM_INSTRUCTION)>>> ${cleanText} <<<END_ROOMMATE_DATA>>>`;
}

/** 人类主人发言的可信边界包装：与室友外部台词区分，防止换行伪造系统行。 */
export function wrapHumanContent(senderName: string, text: string): string {
  const safeName = String(senderName || '主人').replace(/[\r\n\u2028\u2029\[\]<>"]+/g, ' ').trim().slice(0, 32) || '主人';
  const cleanText = String(text || '')
    .replace(/<<<|>>>/g, ' ')
    .replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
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
