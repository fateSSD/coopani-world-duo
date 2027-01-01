import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normCloudHubUrl } from './config.ts';
import { clipUtf16, humanTarget } from './protocol.ts';
import type {
  CloudRoomInfo,
  DuoMessage,
  DigestQueryOptions,
  DigestListResult,
  DigestSaveRequest,
  DigestSaveResult,
  DigestSecondRequest,
  DigestSecondResult,
  DigestSupersedeRequest,
  DigestSupersedeResult,
  DuoDigest,
  DuoMode,
  GovernanceState,
  HouseholdState,
  HubPolicyOptions,
  HubSnapshot,
  HumanSayRequest,
  HumanSayResult,
  IDuoHubClient,
  InboxScope,
  PetProjection,
  SayRequest,
  SayResult,
  SyncPullResult,
  TripState,
  WakeTier,
} from './protocol.ts';

export const HUB_AUTH_FILENAME = 'coopanion-hub-auth.json';

/**
 * 云端上传序列化前严格白名单脱敏（v2.4 P1-2 / 硬红线 #4）：
 * 仅保留云端房间允许的公开展示字段，严禁外发本机身份/令牌/档代/装饰采样/托管原件/病次/私密摘要/协作票据。
 */
export function sanitizeProjectionForCloud(proj: PetProjection): PetProjection {
  const safeNum = (v: unknown, fb = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
  const safeOptNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const safeStr = (v: unknown, max: number) => (typeof v === 'string' ? clipUtf16(v.trim(), max) : '');
  const cleanStrList = (v: unknown, maxItems: number, maxLen: number) =>
    Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string').map((x) => clipUtf16(x.trim(), maxLen)).filter(Boolean).slice(0, maxItems)
      : undefined;
  const vRaw = proj.vitals && typeof proj.vitals === 'object' ? proj.vitals : {};
  const cleanVitals = {
    ...(safeOptNum(vRaw.food) !== undefined ? { food: safeOptNum(vRaw.food) } : {}),
    ...(safeOptNum(vRaw.energy) !== undefined ? { energy: safeOptNum(vRaw.energy) } : {}),
    ...(safeOptNum(vRaw.clean) !== undefined ? { clean: safeOptNum(vRaw.clean) } : {}),
    ...(safeOptNum(vRaw.fun) !== undefined ? { fun: safeOptNum(vRaw.fun) } : {}),
    ...(safeOptNum(vRaw.social) !== undefined ? { social: safeOptNum(vRaw.social) } : {}),
  };
  const thoughts = cleanStrList(proj.thoughts, 3, 80);
  const wishlist = cleanStrList(proj.wishlist, 20, 40);
  const publicDecor = Array.isArray(proj.publicDecor)
    ? proj.publicDecor
        .filter((x): x is { id: string; room: string; slot?: string; name?: string } => Boolean(x && typeof x === 'object'))
        .slice(0, 24)
        .map((x) => ({
          id: safeStr(x.id, 64),
          room: safeStr(x.room, 32),
          ...(x.slot ? { slot: safeStr(x.slot, 32) } : {}),
          ...(x.name ? { name: safeStr(x.name, 48) } : {}),
        }))
    : undefined;
  const plannedRoute = proj.plannedRoute === null
    ? null
    : (proj.plannedRoute && typeof proj.plannedRoute === 'object'
        ? {
            ...(typeof proj.plannedRoute.toCity === 'string' ? { toCity: clipUtf16(proj.plannedRoute.toCity, 48) } : {}),
            ...(typeof proj.plannedRoute.toCityId === 'string' ? { toCityId: proj.plannedRoute.toCityId.slice(0, 64) } : {}),
            ...(typeof proj.plannedRoute.days === 'number' && Number.isFinite(proj.plannedRoute.days) ? { days: proj.plannedRoute.days } : {}),
            ...(typeof proj.plannedRoute.transportMode === 'string' ? { transportMode: proj.plannedRoute.transportMode.slice(0, 32) } : {}),
            ...(Array.isArray(proj.plannedRoute.userSpots)
              ? { userSpots: proj.plannedRoute.userSpots.filter((s): s is string => typeof s === 'string').slice(0, 12).map((s) => clipUtf16(s, 40)) }
              : {}),
          }
        : undefined);

  return {
    petId: safeStr(proj.petId, 64),
    petName: safeStr(proj.petName, 32) || 'Coopanion',
    updatedAtMs: safeNum(proj.updatedAtMs, Date.now()),
    updatedAtLocal: safeStr(proj.updatedAtLocal, 48),
    lifeCity: safeStr(proj.lifeCity, 32),
    ...(proj.townId ? { townId: safeStr(proj.townId, 64) } : {}),
    ...(proj.homeTier ? { homeTier: safeStr(proj.homeTier, 32) } : {}),
    ...(publicDecor && publicDecor.length ? { publicDecor } : {}),
    lifeWeather: safeStr(proj.lifeWeather, 32),
    asleepUntil: safeStr(proj.asleepUntil, 48),
    isSleeping: Boolean(proj.isSleeping),
    cash: safeNum(proj.cash, 0),
    ownCash: safeNum(proj.ownCash, 0),
    allowanceCash: safeNum(proj.allowanceCash, 0),
    vitals: cleanVitals,
    activityLabel: safeStr(proj.activityLabel, 80) || '日常待机',
    ...(proj.activityKind ? { activityKind: proj.activityKind } : {}),
    ...(proj.activityId ? { activityId: safeStr(proj.activityId, 64) } : {}),
    ...(proj.activityScene ? { activityScene: safeStr(proj.activityScene, 80) } : {}),
    ...(proj.activityUntil ? { activityUntil: safeStr(proj.activityUntil, 48) } : {}),
    ...(typeof proj.atHome === 'boolean' ? { atHome: proj.atHome } : {}),
    journeyPhase: safeStr(proj.journeyPhase, 32),
    journeyCity: safeStr(proj.journeyCity, 48),
    journeyCityId: safeStr(proj.journeyCityId, 64),
    hotelTier: safeStr(proj.hotelTier, 32),
    journeyOnWay: safeStr(proj.journeyOnWay, 80),
    journeySpent: Math.max(0, safeNum(proj.journeySpent, 0)),
    pzDangerActive: Boolean(proj.pzDangerActive),
    handoffQuietUntilMs: safeNum(proj.handoffQuietUntilMs, 0),
    ttsSpeakingUntilMs: safeNum(proj.ttsSpeakingUntilMs, 0),
    wakeTier: proj.wakeTier,
    ...(proj.profileSummary ? { profileSummary: safeStr(proj.profileSummary, 200) } : {}),
    ...(thoughts && thoughts.length ? { thoughts } : {}),
    ...(wishlist && wishlist.length ? { wishlist } : {}),
    ...(plannedRoute !== undefined ? { plannedRoute } : {}),
  };
}

export interface CloudHubAuthRecord {
  schema: 1;
  hubUrl: string;
  petId: string;
  token: string;
  legacyUid?: string | null;
  displayName: string;
  updatedAt: string;
}

function parseHubAuthEntry(raw: unknown): CloudHubAuthRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const hubUrl = typeof r.hubUrl === 'string' ? normCloudHubUrl(r.hubUrl) : '';
  const petId = typeof r.petId === 'string' ? r.petId.trim() : '';
  const token = typeof r.token === 'string' ? r.token.trim() : '';
  if (r.schema !== 1 || !hubUrl || !petId || !token) return null;
  return {
    schema: 1,
    hubUrl,
    petId,
    token,
    legacyUid: typeof r.legacyUid === 'string' && r.legacyUid.trim() ? r.legacyUid.trim() : null,
    displayName: typeof r.displayName === 'string' && r.displayName.trim() ? r.displayName.trim() : '大肥鱼',
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
  };
}

export function readCloudHubAuth(dataDir: string, targetHubUrl?: string): CloudHubAuthRecord | null {
  if (!dataDir) return null;
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, HUB_AUTH_FILENAME), 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    const top = parseHubAuthEntry(raw);
    const want = targetHubUrl ? normCloudHubUrl(targetHubUrl) : '';
    if (!want) return top;
    if (top && top.hubUrl === want) return top;
    const byHub = raw.byHub;
    if (byHub && typeof byHub === 'object') {
      const hit = parseHubAuthEntry((byHub as Record<string, unknown>)[want]);
      if (hit && hit.hubUrl === want) return hit;
    }
  } catch {
    // ignore missing or corrupt auth file
  }
  return null;
}

export function writeCloudHubAuthAtomic(dataDir: string, rec: CloudHubAuthRecord): void {
  if (!dataDir) return;
  mkdirSync(dataDir, { recursive: true });
  const fp = join(dataDir, HUB_AUTH_FILENAME);
  const byHub: Record<string, CloudHubAuthRecord> = {};
  try {
    const prevRaw = JSON.parse(readFileSync(fp, 'utf8')) as Record<string, unknown>;
    const prevTop = parseHubAuthEntry(prevRaw);
    if (prevTop) byHub[prevTop.hubUrl] = prevTop;
    if (prevRaw && typeof prevRaw === 'object' && prevRaw.byHub && typeof prevRaw.byHub === 'object') {
      for (const [k, v] of Object.entries(prevRaw.byHub as Record<string, unknown>)) {
        const entry = parseHubAuthEntry(v);
        if (entry) byHub[normCloudHubUrl(k) || entry.hubUrl] = entry;
      }
    }
  } catch {
    // ignore
  }
  const normRec: CloudHubAuthRecord = { ...rec, hubUrl: normCloudHubUrl(rec.hubUrl) };
  byHub[normRec.hubUrl] = normRec;
  const payload = { ...normRec, byHub };
  const tmp = `${fp}.tmp.${process.pid}.${Date.now().toString(36)}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    let lastErr: unknown;
    for (let i = 0; i < 4; i++) {
      try {
        renameSync(tmp, fp);
        lastErr = null;
        break;
      } catch (err: any) {
        lastErr = err;
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1));
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function probeLegacyUid(dataDir: string): string | undefined {
  if (!dataDir) return undefined;
  for (const name of ['meet-uid.txt', 'life-town-uid.txt']) {
    try {
      const raw = readFileSync(join(dataDir, name), 'utf8').trim();
      if (/^[a-f0-9]{16,64}$/i.test(raw)) return raw;
    } catch {
      // continue
    }
  }
  return undefined;
}

export class CloudHubHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CloudHubHttpError';
    this.status = status;
    this.code = code;
  }
}

async function cloudFetch<T>(
  hubUrl: string,
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<T> {
  const base = normCloudHubUrl(hubUrl);
  if (!base) {
    throw new CloudHubHttpError(0, 'INVALID_HUB_URL', '云端 Hub 地址无效，需以 http:// 或 https:// 开头。');
  }
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) {
    headers.authorization = `Bearer ${opts.token}`;
  }
  let rawBody: string | undefined;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    rawBody = JSON.stringify(opts.body);
  }
  const resp = await fetch(`${base}${path}`, {
    method,
    headers,
    body: rawBody,
    redirect: 'error',
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  const maxBytes = 1_048_576;
  const contentLen = Number(resp.headers.get('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    try { await resp.body?.cancel(); } catch { /* ignore */ }
    throw new CloudHubHttpError(resp.status || 413, 'RESPONSE_TOO_LARGE', '云端 Hub 响应体超过 1MB 上限。');
  }
  let text = '';
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new CloudHubHttpError(resp.status || 413, 'RESPONSE_TOO_LARGE', '云端 Hub 响应体超过 1MB 上限。');
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    text = Buffer.concat(chunks, totalBytes).toString('utf8');
  } else {
    text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new CloudHubHttpError(resp.status || 413, 'RESPONSE_TOO_LARGE', '云端 Hub 响应体超过 1MB 上限。');
    }
  }
  let parsed: { ok?: boolean; data?: T; error?: { code?: string; message?: string } } | null = null;
  try {
    parsed = text ? (JSON.parse(text) as { ok?: boolean; data?: T; error?: { code?: string; message?: string } }) : null;
  } catch {
    parsed = null;
  }
  if (!resp.ok || parsed?.ok === false) {
    const code = parsed?.error?.code || `HTTP_${resp.status}`;
    const message = parsed?.error?.message || `云端 Hub 请求失败（HTTP ${resp.status}）`;
    throw new CloudHubHttpError(resp.status, code, message);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new CloudHubHttpError(resp.status, 'INVALID_JSON', '云端 Hub 返回了非 JSON 响应。');
  }
  return (parsed.data !== undefined ? parsed.data : parsed) as T;
}

const registerInFlight = new Map<string, Promise<CloudHubAuthRecord>>();

/** 读取或幂等注册共享 Hub 身份（与 life/journey 共用 coopanion-hub-auth.json）。 */
export async function ensureCloudHubAuth(
  dataDir: string,
  hubUrl: string,
  displayName: string,
): Promise<CloudHubAuthRecord> {
  const base = normCloudHubUrl(hubUrl);
  if (!base) {
    throw new CloudHubHttpError(0, 'INVALID_HUB_URL', '未填写有效的云端 Hub 地址。');
  }
  const existing = readCloudHubAuth(dataDir, base);
  if (existing) return existing;

  const flightKey = `${dataDir}|${base}`;
  const inFlight = registerInFlight.get(flightKey);
  if (inFlight) return inFlight;

  const p = (async () => {
    const claimSecretPath = join(dataDir, '.coopanion-hub-claim.json');
    let claimSecret = '';
    try {
      const prev = JSON.parse(readFileSync(claimSecretPath, 'utf8')) as { hubUrl?: string; claimSecret?: string };
      if (prev?.hubUrl === base && typeof prev.claimSecret === 'string' && prev.claimSecret.length >= 16) {
        claimSecret = prev.claimSecret;
      }
    } catch {
      // ignore
    }
    if (!claimSecret) {
      claimSecret = randomBytes(24).toString('hex');
      try {
        mkdirSync(dataDir, { recursive: true });
        writeFileSync(claimSecretPath, JSON.stringify({ hubUrl: base, claimSecret }), { encoding: 'utf8', mode: 0o600 });
      } catch {
        // ignore claim helper cache errors
      }
    }

    const legacyUid = probeLegacyUid(dataDir);
    const data = await cloudFetch<{ petId: string; token: string; displayName?: string }>(
      base,
      'POST',
      '/v1/core/pets/register',
      {
        headers: { 'Idempotency-Key': claimSecret },
        body: {
          displayName: clipUtf16((displayName || '大肥鱼').trim(), 32) || '大肥鱼',
          ...(legacyUid ? { legacyUid } : {}),
          claimSecret,
        },
      },
    );
    const rec: CloudHubAuthRecord = {
      schema: 1,
      hubUrl: base,
      petId: data.petId,
      token: data.token,
      legacyUid: legacyUid ?? null,
      displayName: data.displayName || displayName || '大肥鱼',
      updatedAt: new Date().toISOString(),
    };
    writeCloudHubAuthAtomic(dataDir, rec);
    try {
      if (existsSync(claimSecretPath)) unlinkSync(claimSecretPath);
    } catch {
      // ignore
    }
    return rec;
  })();

  registerInFlight.set(flightKey, p);
  try {
    return await p;
  } finally {
    if (registerInFlight.get(flightKey) === p) {
      registerInFlight.delete(flightKey);
    }
  }
}

export class CloudDuoHubClient implements IDuoHubClient {
  readonly url: string;
  readonly mode: DuoMode = 'cloud';
  readonly token: string;
  readonly petId: string;
  readonly roomId: string;

  constructor(url: string, token: string, petId: string, roomId: string) {
    this.url = normCloudHubUrl(url);
    this.token = token;
    this.petId = petId;
    this.roomId = roomId;
  }

  static async getMyRoom(hubUrl: string, token: string): Promise<CloudRoomInfo | null> {
    const data = await cloudFetch<{ room: CloudRoomInfo | null }>(hubUrl, 'GET', '/v1/duo/rooms/me', { token });
    return data.room ?? null;
  }

  static async createRoom(
    hubUrl: string,
    token: string,
    homeCity?: string,
    policy?: HubPolicyOptions,
  ): Promise<CloudRoomInfo> {
    const data = await cloudFetch<{ room: CloudRoomInfo }>(hubUrl, 'POST', '/v1/duo/rooms', {
      token,
      body: { ...(homeCity ? { homeCity } : {}), ...(policy ? { policy } : {}) },
    });
    return data.room;
  }

  static async joinRoom(hubUrl: string, token: string, inviteCode: string): Promise<CloudRoomInfo> {
    const data = await cloudFetch<{ room: CloudRoomInfo }>(hubUrl, 'POST', '/v1/duo/rooms/join', {
      token,
      body: { inviteCode },
    });
    return data.room;
  }

  leaveRoom(): Promise<{ left: boolean; dissolved: boolean; newOwnerPetId: string | null }> {
    return cloudFetch(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/leave`, {
      token: this.token,
      body: {},
    });
  }

  rotateCode(): Promise<{ roomId: string; inviteCode: string }> {
    return cloudFetch(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/rotate-code`, {
      token: this.token,
      body: {},
    });
  }

  snapshot(): Promise<HubSnapshot> {
    return cloudFetch<HubSnapshot>(this.url, 'GET', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/snapshot`, {
      token: this.token,
    });
  }

  async syncPet(proj: PetProjection): Promise<PetProjection> {
    const out = await this.syncAndPull(proj, { includeUnread: false });
    return out.pet;
  }

  syncAndPull(
    proj: PetProjection,
    opts: { policy?: HubPolicyOptions; includeUnread?: boolean; unreadLimit?: number } = {},
  ): Promise<SyncPullResult> {
    const cleanProj = sanitizeProjectionForCloud(proj);
    return cloudFetch<SyncPullResult>(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/sync`, {
      token: this.token,
      body: {
        projection: cleanProj,
        ...(opts.policy ? { policy: opts.policy } : {}),
        includeUnread: opts.includeUnread ?? true,
        unreadLimit: opts.unreadLimit ?? 15,
      },
    });
  }

  async removePet(_petId: string): Promise<{ removed: boolean }> {
    return { removed: false };
  }

  setWakeTier(_petId: string, wakeTier: WakeTier): Promise<{ pet: PetProjection | null }> {
    return cloudFetch(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/wake-tier`, {
      token: this.token,
      body: { wakeTier },
    });
  }

  setTtsSpeaking(_petId: string, speaking: boolean, durationMs?: number): Promise<{ pet: PetProjection | null }> {
    return cloudFetch(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/tts`, {
      token: this.token,
      body: { speaking, ...(durationMs !== undefined ? { durationMs } : {}) },
    });
  }

  say(req: SayRequest): Promise<SayResult> {
    return cloudFetch<SayResult>(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/say`, {
      token: this.token,
      body: req,
    });
  }

  humanSay(req: HumanSayRequest): Promise<HumanSayResult> {
    return cloudFetch<HumanSayResult>(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/human-say`, {
      token: this.token,
      body: { ...req, targetPetId: humanTarget(req.targetPetId) },
    });
  }

  /** 云端无独立 feed 接口，复用房间信箱并反转成时间升序。 */
  async humanFeed(limit = 100): Promise<{ items: DuoMessage[] }> {
    const res = await this.inbox('', 'room', false, Math.min(50, Math.max(1, limit)));
    return { items: [...res.items].reverse() };
  }

  resetBurst(opts: { saveDigest?: boolean; reason?: 'human_reset' | 'manual_close' } = {}): Promise<GovernanceState & { digest?: DuoDigest | null }> {
    return cloudFetch<GovernanceState & { digest?: DuoDigest | null }>(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/governance/reset`, {
      token: this.token,
      body: opts,
    });
  }

  listDigests(opts: DigestQueryOptions = {}): Promise<DigestListResult> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) {
      if (v !== undefined) q.set(k, String(v));
    }
    return cloudFetch<DigestListResult>(this.url, 'GET', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/digests?${q.toString()}`, {
      token: this.token,
    });
  }

  /** 云端按 Bearer 识别宠物身份，仅转发纪要正文字段。 */
  saveDigest(req: DigestSaveRequest): Promise<DigestSaveResult> {
    const { title, summary, rawExcerpt, topic, tags, digestKey, participants } = req;
    const tagType = req.tag_type ?? req.tagType;
    const sourceKind = req.source_kind ?? req.sourceKind;
    const sourceRefId = req.source_ref_id ?? req.sourceRefId;
    const dueLocalDate = req.due_local_date ?? req.dueLocalDate;
    return cloudFetch<DigestSaveResult>(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/digests`, {
      token: this.token,
      body: {
        title,
        summary,
        ...(rawExcerpt !== undefined ? { rawExcerpt } : {}),
        ...(topic !== undefined ? { topic } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(digestKey !== undefined ? { digestKey } : {}),
        ...(participants !== undefined ? { participants } : {}),
        ...(tagType !== undefined ? { tag_type: tagType } : {}),
        ...(sourceKind !== undefined ? { source_kind: sourceKind } : {}),
        ...(sourceRefId !== undefined ? { source_ref_id: sourceRefId } : {}),
        ...(dueLocalDate !== undefined ? { due_local_date: dueLocalDate } : {}),
      },
    });
  }

  /** 云端附议共振接口：旧云端返回 404/405 时降级为清晰中文不支持提示，不崩溃。 */
  async secondDigest(req: DigestSecondRequest): Promise<DigestSecondResult> {
    const id = req.digest_id ?? req.digestId;
    const digestKey = req.digest_key ?? req.digestKey;
    const secondedNote = req.seconded_note ?? req.secondedNote;
    const path = typeof id === 'number' && Number.isInteger(id) && id > 0
      ? `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/digests/${id}/second`
      : `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/digests/second`;
    try {
      return await cloudFetch<DigestSecondResult>(this.url, 'POST', path, {
        token: this.token,
        body: {
          ...(digestKey !== undefined ? { digest_key: digestKey } : {}),
          ...(secondedNote !== undefined ? { seconded_note: secondedNote } : {}),
        },
      });
    } catch (err) {
      if (err instanceof CloudHubHttpError && (err.status === 404 || err.status === 405)) {
        throw new CloudHubHttpError(
          err.status,
          'CLOUD_FEATURE_UNSUPPORTED',
          '当前云端 Hub 版本暂不支持双宠共振附议（second）功能，请升级云端总服或切回本机模式。',
        );
      }
      throw err;
    }
  }

  /** 云端双时态软失效接口：旧云端返回 404/405 时降级为清晰中文不支持提示，不崩溃。 */
  async supersedeDigest(req: DigestSupersedeRequest): Promise<DigestSupersedeResult> {
    const id = req.digest_id ?? req.digestId;
    const digestKey = req.digest_key ?? req.digestKey;
    const newDigestId = req.new_digest_id ?? req.newDigestId;
    const path = typeof id === 'number' && Number.isInteger(id) && id > 0
      ? `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/digests/${id}/supersede`
      : `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/digests/supersede`;
    try {
      return await cloudFetch<DigestSupersedeResult>(this.url, 'POST', path, {
        token: this.token,
        body: {
          ...(digestKey !== undefined ? { digest_key: digestKey } : {}),
          ...(newDigestId !== undefined ? { new_digest_id: newDigestId } : {}),
          ...(req.reason !== undefined ? { reason: req.reason } : {}),
        },
      });
    } catch (err) {
      if (err instanceof CloudHubHttpError && (err.status === 404 || err.status === 405)) {
        throw new CloudHubHttpError(
          err.status,
          'CLOUD_FEATURE_UNSUPPORTED',
          '当前云端 Hub 版本暂不支持同居记忆软失效（supersede）功能，请升级云端总服或切回本机模式。',
        );
      }
      throw err;
    }
  }

  updatePolicy(policy: HubPolicyOptions): Promise<GovernanceState> {
    return cloudFetch<GovernanceState>(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/governance/policy`, {
      token: this.token,
      body: policy,
    });
  }

  inbox(_petId: string, scope: InboxScope, unreadOnly = false, limit = 15, excludeQuiet = false): Promise<{ items: DuoMessage[] }> {
    return cloudFetch(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/inbox`, {
      token: this.token,
      body: { scope, unreadOnly, limit, excludeQuiet },
    });
  }

  markReadByIds(_petId: string, messageIds: readonly number[]): Promise<{ updated: number }> {
    return cloudFetch(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/inbox/mark-read`, {
      token: this.token,
      body: { messageIds },
    });
  }

  mutateHousehold(
    _petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<import('./hub-store.ts').HouseholdMutationResult> {
    return cloudFetch(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/household`, {
      token: this.token,
      body: { petName, action, payload },
    });
  }

  mutateTrip(
    _petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{ trip: TripState | null; note: string; sayResult?: SayResult | null }> {
    return cloudFetch(this.url, 'POST', `/v1/duo/rooms/${encodeURIComponent(this.roomId)}/trip`, {
      token: this.token,
      body: { petName, action, payload },
    });
  }
}
