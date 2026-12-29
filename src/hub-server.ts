import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DuoHubStore, PAIR_PAUSED } from './hub-store.ts';
import {
  CoopError,
  type CoopCreateRequest,
  type CoopHubMeta,
  type CoopHubSession,
  type CoopLifeCapabilities,
  type CoopOpRecord,
  type CoopOpSummaryItem,
  type CoopPreparePreauthRequest,
  type CoopPreparePreauthResult,
  type CoopSealCreateRequest,
  type CoopSealProof,
  type CoopStageTicket,
  type CoopSyncRequest,
  type CoopSyncResult,
} from './coop-ops.ts';
import {
  writeFileAtomic,
  type DigestListFilter,
  type DigestListResult,
  type DigestQueryOptions,
  type DigestSaveRequest,
  type DigestSaveResult,
  type DigestSecondRequest,
  type DigestSecondResult,
  type DigestSupersedeRequest,
  type DigestSupersedeResult,
  type DigestTier,
  type DuoDigest,
  type DuoMessage,
  type DuoMode,
  type GovernanceState,
  type HouseholdState,
  type HubPolicyOptions,
  type HubSnapshot,
  type HumanSayRequest,
  type HumanSayResult,
  type IDuoHubClient,
  type InboxScope,
  type PetProjection,
  type SayRequest,
  type SayResult,
  type TripState,
  type WakeTier,
} from './protocol.ts';

export interface HubLockFile {
  pairGuard?: boolean;
  chatReplies?: boolean;
  pid: number;
  port: number;
  token: string;
  ownerPetId: string;
  startedAtMs: number;
}

interface SseClient {
  petId: string;
  res: ServerResponse;
}

const MAX_BODY_BYTES = 256 * 1024;

class PayloadTooLargeError extends Error {
  constructor(message = 'Request body exceeds 256 KB limit.') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const lenHeader = Number(req.headers['content-length'] || '0');
  if (Number.isFinite(lenHeader) && lenHeader > MAX_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
  });
  res.end(payload);
}

/** 业务错误码 → HTTP 状态；未识别的错误码一律 400。 */
function httpStatusForError(msg: string): number {
  const head = msg.split(/\s/)[0];
  if (
    head === 'FRIDGE_REMOVE_FORBIDDEN'
    ||     head === 'FRIDGE_ACK_FORBIDDEN'
    || head === 'E_SELF_SECOND_FORBIDDEN'
    || head === 'E_UNREGISTERED_PET'
    || head === 'E_META_PIN_FORBIDDEN'
  ) return 403;
  if (
    head === 'FRIDGE_NOTE_NOT_FOUND'
    || head === 'E_PROVENANCE_NOT_FOUND'
    || head === 'E_DIGEST_NOT_FOUND'
  ) return 404;
  if (head === 'E_INVALID_TIER_TRANSITION') return 409;
  if (
    head === 'FRIDGE_DAILY_CAP'
    || head === 'DIGEST_DAILY_CAP'
    || head === 'E_DAILY_PIN_CAP'
    || head === 'E_DAILY_SECOND_CAP'
    || head === 'E_WRITE_COOLDOWN'
    || head === 'E_CIRCUIT_OPEN'
  ) return 429;
  return 400;
}

export class DuoHubServer {
  readonly hubDir: string;
  readonly lockPath: string;
  readonly ownerPetId: string;
  readonly token: string;
  readonly store: DuoHubStore;
  private server: Server | null = null;
  private port = 0;
  private readonly sseClients = new Set<SseClient>();
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(hubDir: string, ownerPetId: string, token?: string, policy: HubPolicyOptions = {}) {
    this.hubDir = hubDir;
    this.lockPath = join(hubDir, 'hub.lock');
    this.ownerPetId = ownerPetId;
    this.token = token || randomBytes(16).toString('hex');
    this.store = new DuoHubStore(hubDir, policy);
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  private broadcast(event: string, data: unknown, targetPetId?: string): void {
    try { this.store.assertPair(); } catch { return; }
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.sseClients) {
      if ((targetPetId && c.petId !== targetPetId) || !this.store.getPet(c.petId)) continue;
      try {
        c.res.write(line);
      } catch {
        this.sseClients.delete(c);
      }
    }
  }

  private scheduleSayBroadcast(res: SayResult): void {
    if (!res.accepted || !res.message || res.deliveredMode === 'quiet') return;
    const msg = res.message;
    const delay = res.delayMs ?? 0;
    if (delay > 0) {
      const t = setTimeout(() => {
        this.pendingTimers.delete(t);
        this.broadcast('message', msg, msg.targetPetId || undefined);
      }, delay);
      t.unref?.();
      this.pendingTimers.add(t);
    } else {
      this.broadcast('message', msg, msg.targetPetId || undefined);
    }
  }

  /** 人类消息：'all' 向所有已连宠物同时推送，两只独立接收且按连接顺序轻微错峰；单目标只定向唤醒该宠。 */
  private scheduleHumanBroadcast(msg: DuoMessage, targetPetId: string): void {
    const line = `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
    const clients = [...this.sseClients].filter((c) => targetPetId === 'all' || c.petId === targetPetId);
    clients.forEach((client, idx) => {
      const send = () => {
        try {
          this.store.assertPair(client.petId);
          if (this.store.getPet(client.petId)) client.res.write(line);
        } catch {
          this.sseClients.delete(client);
        }
      };
      if (idx === 0) {
        send();
      } else {
        const t = setTimeout(() => {
          this.pendingTimers.delete(t);
          send();
        }, idx * 180);
        t.unref?.();
        this.pendingTimers.add(t);
      }
    });
  }

  async start(): Promise<HubLockFile> {
    if (this.server) {
      return { pid: process.pid, port: this.port, token: this.token, ownerPetId: this.ownerPetId, startedAtMs: Date.now() };
    }

    this.server = createServer(async (req, res) => {
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (req.method === 'GET' && u.pathname === '/health') {
          sendJson(res, 200, { ok: true, pid: process.pid, ownerPetId: this.ownerPetId, port: this.port });
          return;
        }

        const auth = req.headers.authorization || '';
        const queryToken = u.searchParams.get('token') || '';
        const authorized = auth === `Bearer ${this.token}` || queryToken === this.token;
        if (!authorized) {
          sendJson(res, 401, { error: 'Unauthorized' });
          return;
        }

        if (req.method === 'GET' && u.pathname === '/api/pair-probe') {
          sendJson(res, 200, { ok: true });
          return;
        }
        const caller = String(req.headers['x-duo-actor'] || u.searchParams.get('petId') || '');
        this.store.assertPair(caller);

        if (req.method === 'GET' && u.pathname === '/api/events') {
          const petId = u.searchParams.get('petId') || '';
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          });
          res.write(`event: ready\ndata: ${JSON.stringify({ petId, port: this.port })}\n\n`);
          const client: SseClient = { petId, res };
          this.sseClients.add(client);
          req.on('close', () => {
            this.sseClients.delete(client);
          });
          return;
        }

        if (req.method === 'GET' && u.pathname === '/api/snapshot') {
          sendJson(res, 200, this.store.getSnapshot(this.url, process.pid));
          return;
        }

        if (req.method === 'GET' && u.pathname === '/api/human-feed') {
          const limit = Number(u.searchParams.get('limit') || 100);
          sendJson(res, 200, {
            items: this.store.getHumanFeed(Number.isFinite(limit) ? limit : 100),
            hubMeta: this.store.coopEngine.getHubMeta(),
          });
          return;
        }

        if (req.method === 'GET' && (u.pathname === '/api/lease' || u.pathname === '/v1/lease')) {
          const snap = this.store.getLeaseSnapshot();
          const qPet = u.searchParams.get('petId') || '';
          sendJson(res, 200, { ...snap, ticket: qPet ? this.store.leaseEngine.buildTicketForPet(qPet) : null });
          return;
        }

        if (req.method === 'GET' && u.pathname === '/api/digests') {
          const q = u.searchParams;
          // 空查询串一律视为缺省（?afterId= 不能被当成 0 而翻转分页方向）
          const str = (k: string) => (q.get(k) || '').trim() || undefined;
          const num = (k: string) => (str(k) === undefined ? undefined : Number(str(k)));
          sendJson(res, 200, this.store.listDigests({
            limit: num('limit'),
            beforeId: num('beforeId'),
            afterId: num('afterId'),
            updatedAfterMs: num('updatedAfterMs'),
            keyword: str('keyword'),
            source: str('source') as 'all' | 'auto' | 'pet' | undefined,
            tag: str('tag'),
            filter: str('filter') as DigestListFilter | undefined,
            tier: str('tier') as DigestTier | undefined,
            excludeAuthorPetId: str('excludeAuthorPetId'),
          }));
          return;
        }

        if (req.method === 'GET' && u.pathname === '/api/coop/status') {
          const tok = String(req.headers['x-duo-session'] || '').trim();
          const sess = this.store.coopEngine.resolveSession(tok);
          if (!sess) {
            sendJson(res, 401, { error: 'COOP_SESSION_REQUIRED 缺少或无效的 X-Duo-Session 令牌。' });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            hubMeta: this.store.coopEngine.getHubMeta(),
            ops: this.store.coopEngine.listOpsSummary(30),
          });
          return;
        }

        if (req.method === 'GET' && u.pathname === '/api/coop/lookup') {
          const tok = String(req.headers['x-duo-session'] || '').trim();
          const sess = this.store.coopEngine.resolveSession(tok);
          if (!sess) {
            sendJson(res, 401, { error: 'COOP_SESSION_REQUIRED 缺少或无效的 X-Duo-Session 令牌。' });
            return;
          }
          const saveId = (u.searchParams.get('sourceSaveInstanceId') || '').trim();
          const saveGen = Number(u.searchParams.get('sourceSaveGeneration') || 0);
          const reqId = (u.searchParams.get('clientRequestId') || '').trim();
          if (!sess.saveInstanceId || sess.saveInstanceId !== saveId || Number(sess.saveGeneration) !== saveGen) {
            sendJson(res, 403, { error: 'COOP_SAVE_GEN_MISMATCH lookup 指定档代与会话登记档代不一致。' });
            return;
          }
          const op = saveId && reqId
            ? this.store.coopEngine.lookupOpByClientRequest(saveId, saveGen, reqId)
            : null;
          const links = saveId && reqId
            ? this.store.coopEngine.lookupPreauthLinksByRequest(saveId, saveGen, reqId)
            : [];
          sendJson(res, 200, { ok: true, op, links });
          return;
        }

        if (req.method !== 'POST') {
          sendJson(res, 404, { error: 'Not found' });
          return;
        }

        const body = await readJsonBody(req);
        this.store.assertPair(caller);

        // ===== Duo ↔ Life v2.4 协作路由（全走 X-Duo-Session 验权，严禁触发任何 SSE message / 间接互醒） =====
        if (u.pathname === '/api/coop/session/register') {
          const registered = this.store.coopEngine.registerSession({
            petId: String(body.petId || ''),
            runtimeInstanceId: String(body.runtimeInstanceId || ''),
            dataDirHash: String(body.dataDirHash || ''),
            duoProtocolVersion: body.duoProtocolVersion !== undefined ? Number(body.duoProtocolVersion) : 2,
            lifeCapabilities: (body.lifeCapabilities && typeof body.lifeCapabilities === 'object'
              ? (body.lifeCapabilities as CoopLifeCapabilities)
              : {}),
            saveInstanceId: typeof body.saveInstanceId === 'string' ? body.saveInstanceId : '',
            saveGeneration: body.saveGeneration !== undefined ? Number(body.saveGeneration) : 0,
            ...(body.nowMs !== undefined ? { nowMs: Number(body.nowMs) } : {}),
          });
          sendJson(res, 200, { ok: true, ...registered });
          return;
        }

        if (u.pathname.startsWith('/api/coop/')) {
          const tok = String(req.headers['x-duo-session'] || '').trim();
          const sess = this.store.coopEngine.resolveSession(tok);
          if (!sess) {
            sendJson(res, 401, { error: 'COOP_SESSION_REQUIRED 缺少或无效的 X-Duo-Session 令牌。' });
            return;
          }
          if (u.pathname === '/api/coop/preauth') {
            const out = this.store.coopEngine.preparePreauth(sess, body as unknown as CoopPreparePreauthRequest);
            sendJson(res, 200, { ok: true, ...out });
            return;
          }
          if (u.pathname === '/api/coop/create') {
            const out = this.store.coopEngine.createOp(sess, body as unknown as CoopCreateRequest);
            sendJson(res, 200, { ok: true, ...out });
            return;
          }
          if (u.pathname === '/api/coop/seal-create') {
            const out = this.store.coopEngine.sealCreateKey(sess, body as unknown as CoopSealCreateRequest);
            sendJson(res, 200, { ok: true, ...out });
            return;
          }
          if (u.pathname === '/api/coop/cancel-out') {
            const op = this.store.coopEngine.requestCancelOut(
              sess,
              String(body.opId || ''),
              body.nowMs !== undefined ? Number(body.nowMs) : undefined,
            );
            sendJson(res, 200, { ok: true, op });
            return;
          }
          if (u.pathname === '/api/coop/sync') {
            if (body.pendingAckId && String(body.pendingAckId).trim()) {
              const out = this.store.coopEngine.confirmPendingSync(sess, String(body.pendingAckId).trim(), body as unknown as import('./coop-ops.ts').CoopSyncRequest);
              sendJson(res, 200, out);
              return;
            }
            if (Array.isArray(body.receipts) && body.receipts.length > 0) {
              const out = this.store.coopEngine.previewSync(sess, body as unknown as import('./coop-ops.ts').CoopSyncRequest);
              sendJson(res, 200, out);
              return;
            }
            const out = this.store.coopEngine.syncReceipts(sess, body as unknown as import('./coop-ops.ts').CoopSyncRequest);
            sendJson(res, 200, out);
            return;
          }
          if (u.pathname === '/api/coop/floor-sync') {
            const saveId = String(body.saveInstanceId || sess.saveInstanceId || '').trim();
            const saveGen = body.saveGeneration !== undefined ? Number(body.saveGeneration) : Number(sess.saveGeneration) || 0;
            if (!sess.saveInstanceId || saveId !== sess.saveInstanceId || saveGen !== Number(sess.saveGeneration)) {
              sendJson(res, 403, { error: 'COOP_SAVE_GEN_MISMATCH floor-sync 指定档代与会话登记档代不一致。' });
              return;
            }
            const floor = this.store.coopEngine.upsertHubSaveFloor(
              saveId,
              saveGen,
              Number(body.minReceiptSeq) || 0,
              typeof body.originHubUuid === 'string' ? body.originHubUuid : undefined,
              body.nowMs !== undefined ? Number(body.nowMs) : undefined,
            );
            sendJson(res, 200, { ok: true, effectiveFloor: floor, hubMeta: this.store.coopEngine.getHubMeta() });
            return;
          }
          sendJson(res, 404, { error: 'Not found' });
          return;
        }

        if (u.pathname === '/api/digests') {
          const saved = this.store.saveDigest(body as unknown as DigestSaveRequest);
          // 静默写入零 SSE 互醒铁律：仅广播 state(kind='digest') 供面板刷新，绝不发 message/wake
          this.broadcast('state', { kind: 'digest', action: 'save', digestId: saved.digest.id, tier: saved.digest.tier });
          sendJson(res, 200, saved);
          return;
        }

        const digestSubMatch = /^\/api\/digests\/(\d+)\/(second|supersede)$/.exec(u.pathname);
        if (digestSubMatch || u.pathname === '/api/digests/second' || u.pathname === '/api/digests/supersede') {
          const urlDigestId = digestSubMatch ? Number(digestSubMatch[1]) : undefined;
          const subAction = digestSubMatch ? digestSubMatch[2] : (u.pathname.endsWith('/second') ? 'second' : 'supersede');
          if (subAction === 'second') {
            const seconded = this.store.secondDigest({
              ...(body as unknown as DigestSecondRequest),
              ...(urlDigestId !== undefined ? { digestId: urlDigestId } : {}),
            });
            this.broadcast('state', { kind: 'digest', action: 'second', digestId: seconded.digest.id, tier: seconded.digest.tier });
            sendJson(res, 200, seconded);
            return;
          }
          const superseded = this.store.supersedeDigest({
            ...(body as unknown as DigestSupersedeRequest),
            ...(urlDigestId !== undefined ? { digestId: urlDigestId } : {}),
          });
          this.broadcast('state', { kind: 'digest', action: 'supersede', digestId: superseded.digest.id, tier: superseded.digest.tier });
          sendJson(res, 200, superseded);
          return;
        }

        if (u.pathname === '/api/clock-freeze') {
          this.store.setClockRollbackFrozen(String(body.petId || ''), Boolean(body.frozen));
          sendJson(res, 200, { ok: true });
          return;
        }

        if (u.pathname === '/api/pets/sync') {
          const pet = this.store.upsertPet(body as unknown as PetProjection);
          const digest = this.store.tickSilenceCheck();
          if (digest) this.broadcast('state', { kind: 'digest', digestId: digest.id });
          this.broadcast('state', { kind: 'pet_sync', petId: pet.petId });
          sendJson(res, 200, pet);
          return;
        }

        if (u.pathname === '/api/pets/remove') {
          const petId = String(body.petId || '').trim();
          const removed = this.store.removePet(petId);
          if (removed) this.broadcast('state', { kind: 'pet_remove', petId });
          sendJson(res, 200, { removed });
          return;
        }

        if (u.pathname === '/api/pets/wake-tier') {
          const pet = this.store.setPetWakeTier(String(body.petId || ''), body.wakeTier);
          this.broadcast('state', { kind: 'wake_tier', petId: String(body.petId || '') });
          sendJson(res, 200, { pet });
          return;
        }

        if (u.pathname === '/api/pets/tts') {
          const pet = this.store.setTtsSpeaking(
            String(body.petId || ''),
            Boolean(body.speaking),
            body.durationMs ? Number(body.durationMs) : 10_000,
          );
          sendJson(res, 200, { pet });
          return;
        }

        if (u.pathname === '/api/say') {
          if (caller && caller !== body.originPetId) throw new Error('发件身份已变更，请刷新。');
          const result = this.store.submitMessage(body as unknown as SayRequest);
          this.scheduleSayBroadcast(result);
          this.broadcast('state', { kind: 'say', accepted: result.accepted });
          sendJson(res, 200, result);
          return;
        }

        if (u.pathname === '/api/human-say') {
          const text = typeof body.text === 'string' ? body.text : '';
          const clean = text.trim();
          if (!clean) {
            sendJson(res, 400, { error: 'text 不能为空。' });
            return;
          }
          if (text.length > 1000) {
            sendJson(res, 400, { error: 'text 不能超过 1000 字。' });
            return;
          }
          const targetPetId = body.targetPetId === undefined ? 'all' : String(body.targetPetId).trim();
          if (!targetPetId) {
            sendJson(res, 400, { error: 'targetPetId 非法。' });
            return;
          }
          const result = this.store.submitHumanSay({
            text: clean,
            targetPetId,
            senderName: typeof body.senderName === 'string' ? body.senderName : undefined,
          });
          this.scheduleHumanBroadcast(result.message, targetPetId);
          this.broadcast('state', { kind: 'human_say', targets: result.targets });
          sendJson(res, 200, result);
          return;
        }

        if (u.pathname === '/api/governance/reset') {
          const gov = this.store.resetBurstCooldown(Date.now(), {
            ...(typeof body.saveDigest === 'boolean' ? { saveDigest: body.saveDigest } : {}),
            ...(body.reason === 'human_reset' || body.reason === 'manual_close' ? { reason: body.reason } : {}),
          });
          if (gov.digest) this.broadcast('state', { kind: 'digest', digestId: gov.digest.id });
          this.broadcast('state', { kind: 'governance_reset' });
          sendJson(res, 200, gov);
          return;
        }

        if (u.pathname === '/api/governance/policy') {
          const gov = this.store.updatePolicy(body as HubPolicyOptions);
          this.broadcast('state', { kind: 'governance_policy' });
          sendJson(res, 200, gov);
          return;
        }

        if (u.pathname === '/api/inbox') {
          const items = this.store.queryInbox({
            petId: String(body.petId || ''),
            scope: body.scope as InboxScope,
            unreadOnly: Boolean(body.unreadOnly),
            excludeQuiet: Boolean(body.excludeQuiet),
            limit: body.limit ? Number(body.limit) : 15,
          });
          sendJson(res, 200, { items });
          return;
        }

        if (u.pathname === '/api/inbox/mark-read') {
          const ids = Array.isArray(body.messageIds) ? body.messageIds.map(Number) : [];
          const updated = this.store.markReadByIds(String(body.petId || ''), ids);
          sendJson(res, 200, { updated });
          return;
        }

        if (u.pathname === '/api/household') {
          const action = String(body.action || '');
          const resH = this.store.mutateHousehold(
            String(body.petId || ''),
            String(body.petName || '桌宠'),
            action,
            (body.payload as Record<string, unknown>) || {},
          );
          let sayResult: SayResult | null = null;
          if (resH.emitEvent) {
            sayResult = this.store.submitMessage(resH.emitEvent);
            this.scheduleSayBroadcast(sayResult);
          }
          this.broadcast('state', /^fridge_|^leave_fridge_note$/.test(action)
            ? { kind: 'fridge', action }
            : { kind: 'household' });
          sendJson(res, 200, { ...resH, sayResult });
          return;
        }

        if (u.pathname === '/api/trip') {
          const resT = this.store.mutateTrip(
            String(body.petId || ''),
            String(body.petName || '桌宠'),
            String(body.action || ''),
            (body.payload as Record<string, unknown>) || {},
          );
          let sayResult: SayResult | null = null;
          if (resT.emitEvent) {
            sayResult = this.store.submitMessage(resT.emitEvent);
            this.scheduleSayBroadcast(sayResult);
          }
          this.broadcast('state', { kind: 'trip' });
          sendJson(res, 200, { ...resT, sayResult });
          return;
        }

        if (u.pathname === '/api/lease/sync' || u.pathname === '/v1/lease/sync') {
          const resL = this.store.syncLeaseFromInstance(String(body.petId || ''), body);
          this.broadcast('lease_updated', resL.sharedLease);
          sendJson(res, 200, resL);
          return;
        }

        const leaseActionMap: Record<string, string> = {
          '/api/lease': String(body.action || ''),
          '/v1/lease/propose': 'propose',
          '/v1/lease/counter': 'counter',
          '/v1/lease/accept': 'accept',
          '/v1/lease/cancel': 'cancel',
          '/v1/lease/dissolve': 'dissolve',
          '/v1/lease/repay': 'repay_advance',
          '/v1/lease/repay_advance': 'repay_advance',
        };
        if (u.pathname in leaseActionMap) {
          const act = leaseActionMap[u.pathname];
          const payload = (body.payload && typeof body.payload === 'object'
            ? (body.payload as Record<string, unknown>)
            : body) as Record<string, unknown>;
          const resL = this.store.mutateLease(
            String(body.petId || ''),
            String(body.petName || '桌宠'),
            act,
            payload,
          );
          this.broadcast('lease_updated', resL.sharedLease);
          this.broadcast('state', { kind: 'lease' });
          sendJson(res, resL.ok ? 200 : 400, resL);
          return;
        }

        sendJson(res, 404, { error: 'Not found' });
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          if (!res.writableEnded && !res.headersSent) {
            const payload = JSON.stringify({ error: err.message });
            res.writeHead(413, {
              'content-type': 'application/json; charset=utf-8',
              'content-length': Buffer.byteLength(payload, 'utf8'),
              connection: 'close',
            });
            res.end(payload, () => {
              // Half-close (FIN) so Windows loopback clients can read the 413 body before socket teardown; fallback destroy if peer stalls
              res.socket?.end();
              const timer = setTimeout(() => req.destroy(), 250);
              timer.unref?.();
            });
          } else {
            req.destroy();
          }
          return;
        }
        if (err instanceof CoopError) {
          sendJson(res, err.status, { error: err.message, code: err.code });
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, httpStatusForError(msg), { error: msg });
      }
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      this.server!.once('error', rejectListen);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        this.port = typeof addr === 'object' && addr ? addr.port : 0;
        resolveListen();
      });
    });

    // 每 25 秒发送 SSE 心跳注释帧，防止 Node fetch/undici 300s 无数据断开
    this.pingTimer = setInterval(() => {
      for (const c of this.sseClients) {
        try {
          c.res.write(': ping\n\n');
        } catch {
          this.sseClients.delete(c);
        }
      }
    }, 25_000);
    this.pingTimer.unref?.();

    const lock: HubLockFile = {
      pairGuard: true,
      chatReplies: true,
      pid: process.pid,
      port: this.port,
      token: this.token,
      ownerPetId: this.ownerPetId,
      startedAtMs: Date.now(),
    };
    writeFileAtomic(this.lockPath, JSON.stringify(lock, null, 2));
    return lock;
  }

  async stop(): Promise<void> {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const t of this.pendingTimers) clearTimeout(t);
    this.pendingTimers.clear();
    for (const c of this.sseClients) {
      try {
        c.res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      const closePromise = new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
      srv.closeAllConnections?.();
      await closePromise;
    }

    try {
      if (existsSync(this.lockPath)) {
        const cur = JSON.parse(readFileSync(this.lockPath, 'utf8')) as HubLockFile;
        if (cur.pid === process.pid && cur.token === this.token) {
          unlinkSync(this.lockPath);
        }
      }
    } catch {
      // ignore
    }

    this.store.close();
  }
}

export class DuoHubClient implements IDuoHubClient {
  readonly mode: DuoMode = 'local';
  readonly lock: HubLockFile;

  private actor: string;

  constructor(lock: HubLockFile, actor = '') {
    this.lock = lock;
    this.actor = actor;
  }

  get url(): string {
    return `http://127.0.0.1:${this.lock.port}`;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
    if (!this.lock.pairGuard && this.actor && path !== '/api/snapshot') {
      // Old hubs have no admission check. Verify their roster before any operation.
      await this.snapshot();
    }
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.lock.token}`,
        ...(this.actor ? { 'x-duo-actor': this.actor } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(extraHeaders ?? {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(4000),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    }
    return data as T;
  }

  async snapshot(): Promise<HubSnapshot> {
    const snap = await this.request<HubSnapshot>('GET', '/api/snapshot');
    if (!Array.isArray(snap.pets) || snap.pets.length > 2 ||
      (this.actor && snap.pets.length === 2 && !snap.pets.some(p => p.petId === this.actor))) throw new Error(PAIR_PAUSED);
    return snap;
  }

  async syncPet(proj: PetProjection): Promise<PetProjection> {
    const result = await this.request<PetProjection>('POST', '/api/pets/sync', proj);
    this.actor = proj.petId;
    return result;
  }

  removePet(petId: string): Promise<{ removed: boolean }> {
    return this.request('POST', '/api/pets/remove', { petId });
  }

  setWakeTier(petId: string, wakeTier: WakeTier): Promise<{ pet: PetProjection | null }> {
    return this.request('POST', '/api/pets/wake-tier', { petId, wakeTier });
  }

  setTtsSpeaking(petId: string, speaking: boolean, durationMs?: number): Promise<{ pet: PetProjection | null }> {
    return this.request('POST', '/api/pets/tts', { petId, speaking, durationMs });
  }

  say(req: SayRequest): Promise<SayResult> {
    return this.request<SayResult>('POST', '/api/say', req);
  }

  humanSay(req: HumanSayRequest): Promise<HumanSayResult> {
    return this.request<HumanSayResult>('POST', '/api/human-say', req);
  }

  humanFeed(limit = 100): Promise<{ items: DuoMessage[]; hubMeta?: import('./coop-ops.ts').CoopHubMeta }> {
    return this.request<{ items: DuoMessage[]; hubMeta?: import('./coop-ops.ts').CoopHubMeta }>('GET', `/api/human-feed?limit=${encodeURIComponent(String(limit))}`);
  }

  resetBurst(opts: { saveDigest?: boolean; reason?: 'human_reset' | 'manual_close' } = {}): Promise<GovernanceState & { digest?: DuoDigest | null }> {
    return this.request('POST', '/api/governance/reset', opts);
  }

  listDigests(opts: DigestQueryOptions = {}): Promise<DigestListResult> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) {
      if (v !== undefined) q.set(k, String(v));
    }
    return this.request('GET', `/api/digests?${q.toString()}`);
  }

  saveDigest(req: DigestSaveRequest): Promise<DigestSaveResult> {
    return this.request('POST', '/api/digests', req);
  }

  secondDigest(req: DigestSecondRequest): Promise<DigestSecondResult> {
    const id = req.digest_id ?? req.digestId;
    const path = typeof id === 'number' && Number.isInteger(id) && id > 0
      ? `/api/digests/${id}/second`
      : '/api/digests/second';
    return this.request('POST', path, req);
  }

  supersedeDigest(req: DigestSupersedeRequest): Promise<DigestSupersedeResult> {
    const id = req.digest_id ?? req.digestId;
    const path = typeof id === 'number' && Number.isInteger(id) && id > 0
      ? `/api/digests/${id}/supersede`
      : '/api/digests/supersede';
    return this.request('POST', path, req);
  }

  setClockRollbackFrozen(petId: string, frozen: boolean): Promise<{ ok: boolean }> {
    return this.request('POST', '/api/clock-freeze', { petId, frozen });
  }

  updatePolicy(policy: HubPolicyOptions): Promise<GovernanceState> {
    return this.request<GovernanceState>('POST', '/api/governance/policy', policy);
  }

  inbox(petId: string, scope: InboxScope, unreadOnly = false, limit = 15, excludeQuiet = false): Promise<{ items: DuoMessage[] }> {
    return this.request('POST', '/api/inbox', { petId, scope, unreadOnly, limit, excludeQuiet });
  }

  markReadByIds(petId: string, messageIds: readonly number[]): Promise<{ updated: number }> {
    return this.request('POST', '/api/inbox/mark-read', { petId, messageIds });
  }

  mutateHousehold(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<import('./hub-store.ts').HouseholdMutationResult> {
    return this.request('POST', '/api/household', { petId, petName, action, payload });
  }

  mutateTrip(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{ trip: TripState | null; note: string; sayResult?: SayResult | null }> {
    return this.request('POST', '/api/trip', { petId, petName, action, payload });
  }

  getLease(): Promise<import('./shared-lease.ts').SharedLeaseSnapshot> {
    return this.request('GET', '/api/lease');
  }

  mutateLease(
    petId: string,
    petName: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; sharedLease: import('./shared-lease.ts').SharedLeaseSnapshot; note: string; refundA?: number; refundB?: number; ticket?: import('./shared-lease.ts').DuoSharedLeaseTicket | null }> {
    return this.request('POST', '/api/lease', { petId, petName, action, payload });
  }

  syncLease(payload: Record<string, unknown>): Promise<{ ok: boolean; sharedLease: import('./shared-lease.ts').SharedLeaseSnapshot; ticket: import('./shared-lease.ts').DuoSharedLeaseTicket | null; note?: string }> {
    return this.request('POST', '/api/lease/sync', payload);
  }

  registerCoopSession(payload: {
    petId: string;
    runtimeInstanceId: string;
    dataDirHash: string;
    duoProtocolVersion?: number;
    lifeCapabilities?: CoopLifeCapabilities;
    saveInstanceId?: string;
    saveGeneration?: number;
    nowMs?: number;
  }): Promise<{ ok: true } & CoopHubSession & { hubMeta: CoopHubMeta }> {
    return this.request('POST', '/api/coop/session/register', payload);
  }

  coopStatus(sessionToken: string): Promise<{ ok: true; hubMeta: CoopHubMeta; ops: CoopOpSummaryItem[] }> {
    return this.request('GET', '/api/coop/status', undefined, { 'x-duo-session': sessionToken });
  }

  coopLookup(
    sessionToken: string,
    params: { sourceSaveInstanceId: string; sourceSaveGeneration: number; clientRequestId: string },
  ): Promise<{
    ok: true;
    op: CoopOpRecord | null;
    links?: Array<{ role: string; preauthKey: string; preauthId: string; status: string; opId: string | null; envelope: import('./coop-ops.ts').CoopPreauthEnvelope }>;
  }> {
    const q = new URLSearchParams({
      sourceSaveInstanceId: params.sourceSaveInstanceId,
      sourceSaveGeneration: String(params.sourceSaveGeneration),
      clientRequestId: params.clientRequestId,
    });
    return this.request('GET', `/api/coop/lookup?${q.toString()}`, undefined, { 'x-duo-session': sessionToken });
  }

  coopPreparePreauth(
    sessionToken: string,
    req: CoopPreparePreauthRequest,
  ): Promise<{ ok: true } & CoopPreparePreauthResult> {
    return this.request('POST', '/api/coop/preauth', req, { 'x-duo-session': sessionToken });
  }

  coopCreate(
    sessionToken: string,
    req: CoopCreateRequest,
  ): Promise<{ ok: true; op: CoopOpRecord; created: boolean; tickets: CoopStageTicket[] }> {
    return this.request('POST', '/api/coop/create', req, { 'x-duo-session': sessionToken });
  }

  coopSealCreate(
    sessionToken: string,
    req: CoopSealCreateRequest,
  ): Promise<{ ok: true; sealed: boolean; alreadyCreated: boolean; op?: CoopOpRecord; sealProof?: CoopSealProof; releaseTickets: CoopStageTicket[] }> {
    return this.request('POST', '/api/coop/seal-create', req, { 'x-duo-session': sessionToken });
  }

  coopCancelOut(sessionToken: string, opId: string, nowMs?: number): Promise<{ ok: true; op: CoopOpRecord }> {
    return this.request('POST', '/api/coop/cancel-out', { opId, ...(nowMs !== undefined ? { nowMs } : {}) }, { 'x-duo-session': sessionToken });
  }

  coopSync(sessionToken: string, req: CoopSyncRequest): Promise<CoopSyncResult> {
    return this.request('POST', '/api/coop/sync', req, { 'x-duo-session': sessionToken });
  }

  coopFloorSync(
    sessionToken: string,
    req: { saveInstanceId: string; saveGeneration: number; minReceiptSeq: number; originHubUuid?: string; nowMs?: number },
  ): Promise<{ ok: true; effectiveFloor: number; hubMeta: CoopHubMeta }> {
    return this.request('POST', '/api/coop/floor-sync', req, { 'x-duo-session': sessionToken });
  }
}

async function probeLock(lockPath: string): Promise<HubLockFile | null> {
  if (!existsSync(lockPath)) return null;
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as HubLockFile;
    if (!lock.port || !lock.token) return null;
    const hr = await fetch(`http://127.0.0.1:${lock.port}/health`, { signal: AbortSignal.timeout(1000) });
    if (!hr.ok) return null;
    const sr = await fetch(`http://127.0.0.1:${lock.port}/api/${lock.pairGuard ? 'pair-probe' : 'snapshot'}`, {
      headers: { authorization: `Bearer ${lock.token}` },
      signal: AbortSignal.timeout(1000),
    });
    if (!sr.ok) return null;
    return lock;
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * 端口发现与自动接管：使用原子 wx 锁 + stale rename 消除 TOCTOU 脑裂，并在异常时完整关服释放资源。
 */
export async function connectOrSpawnHub(
  hubDir: string,
  petId: string,
  policy: HubPolicyOptions = {},
): Promise<{ client: DuoHubClient; ownedServer: DuoHubServer | null }> {
  mkdirSync(hubDir, { recursive: true });
  const lockPath = join(hubDir, 'hub.lock');
  const existing = await probeLock(lockPath);
  if (existing) {
    return { client: new DuoHubClient(existing, petId), ownedServer: null };
  }

  const electPath = join(hubDir, 'hub.starting.lock');
  for (let attempt = 0; attempt < 25; attempt++) {
    let fd: number | null = null;
    const electToken = randomBytes(8).toString('hex');
    try {
      fd = openSync(electPath, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, token: electToken, createdAtMs: Date.now() }), undefined, 'utf8');
      closeSync(fd);
      fd = null;

      const recheck = await probeLock(lockPath);
      if (recheck) {
        return { client: new DuoHubClient(recheck, petId), ownedServer: null };
      }
      const srv = new DuoHubServer(hubDir, petId, undefined, policy);
      try {
        const lock = await srv.start();
        return { client: new DuoHubClient(lock, petId), ownedServer: srv };
      } catch (startErr) {
        await srv.stop().catch(() => {});
        throw startErr;
      }
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
        fd = null;
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        // 仅当 stale 锁确实过期时通过原子 rename 抢占清理，绝不裸 unlink 误删他人新锁
        try {
          const st = statSync(electPath);
          const age = Date.now() - st.mtimeMs;
          let ownerDead = false;
          try {
            const raw = JSON.parse(readFileSync(electPath, 'utf8')) as { pid?: number };
            if (typeof raw.pid === 'number' && !isPidAlive(raw.pid) && age > 2000) {
              ownerDead = true;
            }
          } catch {
            // ignore
          }
          if (age > 15_000 || ownerDead) {
            const staleName = `${electPath}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
            try {
              renameSync(electPath, staleName);
              try { unlinkSync(staleName); } catch { /* ignore */ }
            } catch {
              // 已被并发者移走，直接跳过
            }
          }
        } catch {
          // ignore
        }
        await new Promise((r) => setTimeout(r, 200));
        const afterWait = await probeLock(lockPath);
        if (afterWait) {
          return { client: new DuoHubClient(afterWait, petId), ownedServer: null };
        }
        continue;
      }
      throw err;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (existsSync(electPath)) {
          const cur = JSON.parse(readFileSync(electPath, 'utf8')) as { token?: string };
          if (cur.token === electToken) {
            unlinkSync(electPath);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  const finalProbe = await probeLock(lockPath);
  if (finalProbe) {
    return { client: new DuoHubClient(finalProbe, petId), ownedServer: null };
  }
  throw new Error('双宠 Hub 选举锁等待超时，暂未能连接或拉起单一 Hub，请稍后重试。');
}
