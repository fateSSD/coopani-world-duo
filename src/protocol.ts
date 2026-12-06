import { existsSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';

export type WakeTier = 'full' | 'digest' | 'quiet' | 'off';
export type RoleMode = 'initiator' | 'reactor';
export type InboxScope = 'room' | 'all';
export type TripPhase = 'DRAFTING' | 'LOCKED' | 'IN_TRANSIT' | 'EXPLORING' | 'SETTLED';

export interface PetProjection {
  petId: string;
  petName: string;
  updatedAtMs: number;
  updatedAtLocal: string;
  /** 模拟鱼生只读投影 */
  lifeCity: string;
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

export interface HouseholdState {
  homeCity: string;
  sharedSavings: number;
  lastMealByPetId: string;
  lastMealTitle: string;
  lastMealAtLocal: string;
  sharedPantry: PantryItem[];
  choreBoard: ChoreItem[];
  fridgeNotes: FridgeNote[];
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
}

export interface DuoMessage {
  id: number;
  eventId: string;
  originPetId: string;
  originPetName: string;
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
  pets: PetProjection[];
  household: HouseholdState;
  trip: TripState | null;
  governance: GovernanceState;
  recentMessages: DuoMessage[];
  tsMs: number;
  tsLocal: string;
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
