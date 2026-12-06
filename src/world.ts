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
  defaultDuoHubDir,
  DUO_DEFAULTS,
  duoConfigGroups,
  type DuoConfigSection,
} from './config.ts';
import { connectOrSpawnHub, type DuoHubClient, type DuoHubServer } from './hub-server.ts';
import {
  localIso,
  normalizeWakeTier,
  type DuoMessage,
  type HubSnapshot,
  type InboxScope,
  type PetProjection,
} from './protocol.ts';
import { DUO_DESCRIBE_SPEC } from './tools.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const PKG_FILE = fileURLToPath(new URL('../package.json', import.meta.url));

const PKG_VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(PKG_FILE, 'utf8')) as { version?: string }).version ?? '0.1.1';
  } catch {
    return '0.1.1';
  }
})();

export interface DuoWorldOptions {
  cfg: DuoConfigSection;
  dataDir: string;
  botDir: string;
  packageDir: string;
  repoRoot: string;
  botName?: string;
  persist?: (patch: Partial<DuoConfigSection>) => void;
  pollMs?: number;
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

export class DuoWorld implements World {
  readonly id = 'duo';
  private readonly cfg: DuoConfigSection;
  private readonly opts: DuoWorldOptions;
  private readonly pollMs: number;
  private host: WorldHost | null = null;
  private log: Logger | null = null;
  private client: DuoHubClient | null = null;
  private ownedServer: DuoHubServer | null = null;
  private connectedHubDir = '';
  private timer: ReturnType<typeof setInterval> | null = null;
  private sseAbort: AbortController | null = null;
  private sseConnected = false;
  private ssePetId = '';
  private runGen = 0;
  private tickInFlight: Promise<void> | null = null;
  private hubInitInFlight: Promise<DuoHubClient> | null = null;
  private lastTickAt = 0;
  private lastHubError = '';
  private handoffQuietUntilMs = 0;
  private lastSnapshot: HubSnapshot | null = null;
  private readonly instanceId = randomUUID();
  private readonly deliveredIds = new Set<string>();
  private readonly pendingDigest = new Map<string, DuoMessage>();
  private readonly inFlightMessageIds = new Map<string, number>(); // msg.eventId -> msg.id
  private readonly inFlightDigestBatches = new Map<string, Array<{ msgId: number; eventId: string }>>();
  private digestGen = 0;
  private digestScheduled = false;
  private digestScheduledAtMs = 0;
  private ttsActiveUntilMs = 0;
  private lastReportedTtsUntilMs = 0;
  private lastSyncedPetId = '';
  private lastPolicySig = '';
  private stopped = false;

  constructor(opts: DuoWorldOptions) {
    this.opts = opts;
    this.cfg = opts.cfg ?? DUO_DEFAULTS();
    this.pollMs = Math.max(1000, opts.pollMs ?? 5000);
  }

  private resolvePetId(): string {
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

    return {
      petId,
      petName,
      updatedAtMs: nowMs,
      updatedAtLocal: localIso(nowMs),
      lifeCity: typeof town.name === 'string' ? town.name : '',
      lifeWeather: typeof town.weather === 'string' ? town.weather : '',
      asleepUntil,
      isSleeping,
      cash: Number(ledger.cash ?? 0),
      ownCash: Number(ledger.ownCash ?? 0),
      allowanceCash: Number(ledger.allowanceCash ?? 0),
      vitals: {
        food: typeof vitalsRaw.food === 'number' ? vitalsRaw.food : undefined,
        energy: typeof vitalsRaw.energy === 'number' ? vitalsRaw.energy : undefined,
        clean: typeof vitalsRaw.clean === 'number' ? vitalsRaw.clean : undefined,
        fun: typeof vitalsRaw.fun === 'number' ? vitalsRaw.fun : undefined,
        social: typeof vitalsRaw.social === 'number' ? vitalsRaw.social : undefined,
      },
      activityLabel,
      journeyPhase: jPhase,
      journeyCity: journeyCityName,
      journeyCityId: typeof jCity.id === 'string' ? jCity.id : '',
      hotelTier: typeof journey?.hotelTier === 'string' ? journey.hotelTier : '',
      journeyOnWay,
      journeySpent: Number(jMoney.spent ?? 0),
      pzDangerActive,
      handoffQuietUntilMs: this.handoffQuietUntilMs,
      ttsSpeakingUntilMs: this.ttsActiveUntilMs > nowMs ? this.ttsActiveUntilMs : 0,
      wakeTier,
    };
  }

  private async disconnectHub(): Promise<void> {
    this.sseAbort?.abort();
    this.sseAbort = null;
    this.sseConnected = false;
    this.ssePetId = '';
    this.client = null;
    const srv = this.ownedServer;
    this.ownedServer = null;
    this.connectedHubDir = '';
    this.lastPolicySig = '';
    this.lastSyncedPetId = '';
    if (srv) {
      await srv.stop();
    }
  }

  private currentPolicy() {
    return {
      maxBurstTurns: this.cfg.maxBurstTurns,
      burstCooldownMin: this.cfg.burstCooldownMin,
      dailyChatCap: this.cfg.dailyChatCap,
      ttsMutexMaxSec: this.cfg.ttsMutexMaxSec,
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
      this.connectedHubDir = hubDir;
      this.lastPolicySig = JSON.stringify(policy);
      if (res.ownedServer) {
        this.ownedServer = res.ownedServer;
      }
      this.lastHubError = '';
      return this.client;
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
    if (!this.client || this.stopped) return;
    this.sseAbort?.abort();
    const ac = new AbortController();
    this.sseAbort = ac;
    this.sseConnected = true;
    const petId = this.resolvePetId();
    this.ssePetId = petId;
    const url = `${this.client.url}/api/events?petId=${encodeURIComponent(petId)}&token=${encodeURIComponent(this.client.lock.token)}`;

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
                  await this.handleIncomingMessage(msg);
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

  private async handleIncomingMessage(msg: DuoMessage): Promise<void> {
    if (!this.host || this.stopped) return;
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
            type: 'duo.message',
            source: this.id,
            senderKey: `duo:${msg.originPetId}`,
            ts: msg.tsLocal,
            text: `${msg.wrappedText}\n${roleHint}${finalHint}`,
            meta: {
              instanceId: this.instanceId,
              eventId: msg.eventId,
              originPetId: msg.originPetId,
              burstTurn: msg.burstTurn,
              finalTurn: msg.finalTurn,
              role: msg.role,
            },
          },
          { trigger: 'debounce' },
        );
      } catch (err) {
        this.inFlightMessageIds.delete(msg.eventId);
        this.deliveredIds.delete(msg.eventId);
        throw err;
      }
      if (env.contextDelivery === 'archive-only') {
        // 隐藏 World 时不吞队列、不预标已读
        this.inFlightMessageIds.delete(msg.eventId);
        this.deliveredIds.delete(msg.eventId);
        return;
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
            return `[双宠顺口提 · 共 ${list.length} 条]\n${body}`;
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
    const lines = [
      `[双宠状态续接] 当前共有 ${snap.pets.length} 只桌宠在线；同居城市：${snap.household.homeCity}，共同旅行基金：${snap.household.sharedSavings} 元。`,
      other ? `室友「${other.petName}」近况：${other.activityLabel || '正常待机'}${other.journeyCity ? ` · 旅居 ${other.journeyCity}` : ''}。` : '',
      snap.trip ? `当前结伴行程：「${snap.trip.city}」阶段 ${snap.trip.phase}。` : '',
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

  private async runTick(gen: number): Promise<void> {
    if (this.stopped || gen !== this.runGen) return;
    const nowMs = Date.now();
    this.lastTickAt = nowMs;
    const proj = this.readLocalProjection(nowMs);

    try {
      let client = this.client;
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

    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        this.log?.warn(`双宠同居轮询异常：${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.pollMs);
    this.timer.unref?.();
    host.log.info(`双宠同居已启动 v${PKG_VERSION}`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.runGen += 1;
    if (this.timer) {
      clearInterval(this.timer);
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
    this.digestGen += 1;
    this.digestScheduled = false;
    this.digestScheduledAtMs = 0;
    this.pendingDigest.clear();
    this.inFlightMessageIds.clear();
    this.inFlightDigestBatches.clear();
    this.deliveredIds.clear();
    this.ttsActiveUntilMs = 0;
    this.lastReportedTtsUntilMs = 0;
    this.lastSyncedPetId = '';
    this.lastPolicySig = '';
    if (this.ownedServer) {
      await this.ownedServer.stop();
      this.ownedServer = null;
    }
    this.client = null;
    this.host = null;
  }

  envPromptVars(): Record<string, string> {
    return {
      PET_NAME: this.resolvePetName(),
      PET_ID: this.resolvePetId(),
      HUB_DIR: this.resolveHubDir(),
    };
  }

  configGroups(language?: Language) {
    return duoConfigGroups(language);
  }

  private async ensureClientForTool(): Promise<DuoHubClient | null> {
    if (this.client && this.connectedHubDir === this.resolveHubDir()) return this.client;
    if (!this.host || this.stopped) {
      return null;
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
          const client = await this.ensureClientForTool();
          if (!client) {
            return { text: `双宠 Hub 暂未连上：${this.lastHubError || '尚未启动或目录不可写。'}`, failed: true };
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
                ? `- 室友：${other.petName}（${other.petId} · 状态=${other.activityLabel} · 鱼生城=${other.lifeCity || '未知'} · 旅行=${other.journeyCity || '在家'}(${other.journeyPhase || '-'}) · 唤醒=${other.wakeTier}${other.isSleeping ? ' · 睡眠中' : ''}）`
                : '- 室友：尚未检测到另一只桌宠上线（请确认对方也启用了双宠同居并指向同一 hubDir）。',
              `- 连麦熔断：当前 ${snap.governance.burstTurns}/${snap.governance.maxBurstTurns} 轮${snap.governance.cooldownUntilMs > Date.now() ? `（冷静中至 ${localIso(snap.governance.cooldownUntilMs)}）` : ''}`,
              `- 同居看板：城市 ${snap.household.homeCity} · 旅行基金 ${snap.household.sharedSavings} 元 · 食材 ${snap.household.sharedPantry.length} 种 · 冰箱贴 ${snap.household.fridgeNotes.length} 条`,
              snap.trip
                ? `- 结伴行程：「${snap.trip.city}」阶段 ${snap.trip.phase}（${snap.trip.days} 天 · ${snap.trip.budgetSplit} · 已花销 ${snap.trip.expenses.reduce((s, e) => s + e.amount, 0).toFixed(2)} 元）`
                : '- 结伴行程：暂无进行中的同行计划。',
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
          if (!client) return { text: `双宠 Hub 暂未连上：${this.lastHubError || '请先启用并检查 hubDir。'}`, failed: true };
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
          if (!client) return { text: `双宠 Hub 暂未连上：${this.lastHubError || '请检查 hubDir。'}`, failed: true };
          try {
            const myId = this.resolvePetId();
            const res = await client.inbox(
              myId,
              scope,
              Boolean(args.unreadOnly),
              typeof args.limit === 'number' ? args.limit : 15,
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
          const client = await this.ensureClientForTool();
          if (!client) return { text: `双宠 Hub 暂未连上：${this.lastHubError || '请检查 hubDir。'}`, failed: true };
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
          if (!client) return { text: `双宠 Hub 暂未连上：${this.lastHubError || '请检查 hubDir。'}`, failed: true };
          try {
            const res = await client.mutateTrip(
              this.resolvePetId(),
              this.resolvePetName(),
              action,
              (args ?? {}) as Record<string, unknown>,
            );
            const warn =
              res.sayResult && !res.sayResult.accepted ? `（注：室友唤醒未推送，原因：${res.sayResult.reason}）` : '';
            return { text: `${res.note}${warn}` };
          } catch (err) {
            return { text: `结伴行程失败：${err instanceof Error ? err.message : String(err)}`, failed: true };
          }
        },
      },
    ];
  }

  private buildLamps(isZh: boolean): WorldLamp[] {
    const snap = this.lastSnapshot;
    const myId = this.resolvePetId();
    const other = snap ? this.pickOtherPet(snap.pets, myId) : null;

    const hubLamp: WorldLamp = !this.client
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
        };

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
              ? '目前室友不在线或未连到同一个 hubDir（单宠待命可不用管；要联机请让另一只也开启本扩展并填同一目录）。'
              : 'Waiting for roommate instance on the same hubDir.',
          }
        : {
            label: isZh ? '室友投影' : 'Roommate',
            state: 'online',
            hint: isZh
              ? `室友「${other!.petName}」投影同步正常（${other!.activityLabel}${other!.journeyCity ? ` · ${other!.journeyCity}` : ''}）。`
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
              ? `已达 ${gov.maxBurstTurns} 轮连麦上限，正在冷静防烧钱（至 ${localIso(gov.cooldownUntilMs).slice(11, 16)}）；平时不用管，想立刻再聊可在面板点「人类抛梗重置」。`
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
            { name: 'HUB_DIR', description: isZh ? '本机共享 Hub 目录' : 'Shared localhost Hub directory' },
          ],
        },
      ],
      panels: [
        {
          id: 'main',
          title: isZh ? '双宠同居' : 'Duo Companion',
          description: isZh
            ? '查看双宠实时投影、五重防死循环熔断仪表板、同居看板与五态结伴行程。'
            : 'Roommate projections, five-layer loop guard controls, household board, and joint trip status.',
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'main') {
          throw new Error(`未知面板：${panel}`);
        }
        const myId = this.resolvePetId();
        const myName = this.resolvePetName();
        const hubDir = this.resolveHubDir();

        if (method === 'snapshot' || method === '') {
          let client = await this.ensureClientForTool();
          let snap: HubSnapshot | null = null;
          if (client) {
            try {
              snap = await client.snapshot();
              this.lastHubError = '';
            } catch (err) {
              this.lastHubError = err instanceof Error ? err.message : String(err);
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
          if (!snap) snap = this.lastSnapshot;
          else this.lastSnapshot = snap;
          return {
            version: PKG_VERSION,
            myPetId: myId,
            myPetName: myName,
            hubDir,
            ownedByMe: Boolean(this.ownedServer),
            hubError: this.lastHubError,
            snapshot: snap,
          };
        }

        if (method === 'setWakeTier') {
          const tier = normalizeWakeTier(args?.[0]);
          this.cfg.wakeTier = tier;
          this.opts.persist?.({ wakeTier: tier });
          const client = await this.ensureClientForTool();
          if (client) await client.setWakeTier(myId, tier);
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
