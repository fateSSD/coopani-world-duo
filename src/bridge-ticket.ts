import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  writeFileAtomic,
  type DuoAgreementReceipt,
  type DuoAgreementReceiptFile,
  type DuoAgreementTicket,
  type DuoAgreementTicketFile,
  type DuoAgreementTicketStop,
  type PlannedRouteProjection,
  type TripRouteStop,
  type TripState,
} from './protocol.ts';

/** A proposal can be countered, so the final offerer and the accepting party
 * must be distinct. A room roster by itself is never evidence of acceptance. */
export function agreedPair(trip: TripState, pets?: ReadonlyArray<{ petId: string }>): string[] | null {
  if (trip.counterRounds > 0 && !trip.lastOfferByPetId) return null;
  const offer = trip.lastOfferByPetId || trip.proposerPetId;
  const accepted = trip.acceptedByPetIds;
  if (!offer || !Array.isArray(accepted) || !accepted.length || accepted.some(id => typeof id !== 'string' || !id.trim())) return null;
  const pair = [...new Set([offer, ...accepted])];
  if (pair.length !== 2 || !pair.includes(trip.proposerPetId) || !accepted.some(id => id !== offer)) return null;
  if (pets && (pets.length !== 2 || !pair.every(id => pets.some(p => p.petId === id)))) return null;
  return pair;
}

export type {
  DuoAgreementReceipt,
  DuoAgreementReceiptFile,
  DuoAgreementTicket,
  DuoAgreementTicketFile,
  DuoAgreementTicketStop,
} from './protocol.ts';

/* ------------------------------------------------------------------ */
/* 单 34：跨仓桥接票 / 回执（均位于共享 dataDir；单写者 + 原子写）            */
/* ------------------------------------------------------------------ */

export const AGREED_TRIP_TICKET_FILE = 'duo-agreed-trip.json';
export const AGREED_TRIP_RECEIPTS_FILE = 'duo-agreed-trip-receipts.json';

export interface BridgeLog {
  warn?: (msg: string) => void;
}

function clip(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

export function sanitizePlannedRouteProjection(raw: unknown): PlannedRouteProjection | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: PlannedRouteProjection = {};
  const toCity = clip(o.toCity, 40);
  const toCityId = clip(o.toCityId, 64);
  if (toCity) out.toCity = toCity;
  if (toCityId) out.toCityId = toCityId;
  if (typeof o.days === 'number' && Number.isFinite(o.days)) {
    const d = Math.floor(o.days);
    if (d >= 1 && d <= 14) out.days = d;
  }
  const transportMode = clip(o.transportMode, 20);
  if (transportMode) out.transportMode = transportMode;
  if (Array.isArray(o.userSpots)) {
    const spots: string[] = [];
    for (const item of o.userSpots) {
      if (spots.length >= 12) break;
      const s = clip(item, 40);
      if (!s || spots.includes(s)) continue;
      const cand = [...spots, s];
      if (JSON.stringify(cand).length > 400) break;
      spots.push(s);
    }
    if (spots.length) out.userSpots = spots;
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizeRouteStops(raw: unknown): TripRouteStop[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error('routeStops 必须是 1..3 站的数组。');
  if (raw.length < 1 || raw.length > 3) throw new Error('routeStops 必须是 1..3 站的数组。');
  const out: TripRouteStop[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('routeStops 站点格式非法。');
    const o = item as Record<string, unknown>;
    const city = clip(o.city, 40);
    const rawCityId = clip(o.cityId, 64) || city;
    const cityId = rawCityId.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-');
    const cityName = city || cityId;
    if (!cityName || !cityId) throw new Error('routeStops 站点缺少城市名。');
    const rawDays = Number(o.days ?? 2);
    if (!Number.isFinite(rawDays) || !Number.isInteger(rawDays) || rawDays < 1 || rawDays > 14) {
      throw new Error('routeStops 站点天数必须为 1..14 的整数。');
    }
    const stop: TripRouteStop = { cityId, city: cityName, days: rawDays };
    if (Array.isArray(o.preferredSpots)) {
      const spots: string[] = [];
      for (const sRaw of o.preferredSpots) {
        if (spots.length >= 12) break;
        const s = clip(sRaw, 40);
        if (!s || spots.includes(s)) continue;
        spots.push(s);
      }
      if (spots.length) stop.preferredSpots = spots;
    }
    out.push(stop);
  }
  return out;
}

export function ticketStopsOfTrip(trip: TripState): DuoAgreementTicketStop[] {
  const raw = Array.isArray(trip.routeStops) && trip.routeStops.length
    ? trip.routeStops
    : [{ cityId: trip.cityId, city: trip.city, days: trip.days }];
  return raw.slice(0, 3).map((s, idx) => ({
    stopIndex: idx,
    cityId: String(s.cityId || '').trim() || String(s.city || '').trim(),
    city: String(s.city || '').trim() || String(s.cityId || '').trim(),
    days: Number.isFinite(Number(s.days)) ? Math.min(14, Math.max(1, Math.floor(Number(s.days)))) : 1,
    ...(Array.isArray(s.preferredSpots) && s.preferredSpots.length
      ? { preferredSpots: s.preferredSpots.map((x) => clip(x, 40)).filter(Boolean).slice(0, 12) }
      : {}),
  }));
}

export function readAgreedTripTicketFile(dataDir: string, log?: BridgeLog): DuoAgreementTicketFile | null {
  if (!dataDir) return null;
  const file = join(dataDir, AGREED_TRIP_TICKET_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || !Array.isArray(raw.agreements)) {
      log?.warn?.(`指令票 ${AGREED_TRIP_TICKET_FILE} schema 不符，已忽略。`);
      return null;
    }
    const agreements: DuoAgreementTicket[] = [];
    for (const a of raw.agreements) {
      if (!a || typeof a !== 'object') continue;
      const o = a as Record<string, unknown>;
      const agreementId = clip(o.agreementId, 120);
      const tripId = clip(o.tripId, 120);
      if (!agreementId || !tripId) continue;
      const status = o.status === 'cancelled' ? 'cancelled' : 'active';
      const stopsRaw = Array.isArray(o.routeStops) ? o.routeStops : [];
      const routeStops: DuoAgreementTicketStop[] = [];
      for (const sr of stopsRaw.slice(0, 3)) {
        if (!sr || typeof sr !== 'object') continue;
        const s = sr as Record<string, unknown>;
        const cityId = clip(s.cityId, 64);
        const city = clip(s.city, 40);
        if (!cityId || !city) continue;
        routeStops.push({
          stopIndex: Number.isInteger(Number(s.stopIndex)) ? Number(s.stopIndex) : routeStops.length,
          cityId,
          city,
          days: Number.isFinite(Number(s.days)) ? Math.min(14, Math.max(1, Math.floor(Number(s.days)))) : 1,
          ...(Array.isArray(s.preferredSpots)
            ? { preferredSpots: s.preferredSpots.map((x) => clip(x, 40)).filter(Boolean).slice(0, 12) }
            : {}),
        });
      }
      if (!routeStops.length) continue;
      const ids = Array.isArray(o.withPetIds) ? o.withPetIds.map((x) => clip(x, 64)).filter(Boolean).slice(0, 8) : [];
      const names = Array.isArray(o.withPetNames) ? o.withPetNames.map((x) => clip(x, 40)).filter(Boolean).slice(0, 8) : [];
      agreements.push({
        agreementId,
        tripId,
        ...(clip(o.roomId, 120) ? { roomId: clip(o.roomId, 120) } : {}),
        status,
        routeStops,
        transportMode: clip(o.transportMode, 20) || '高铁',
        budgetSplit: clip(o.budgetSplit, 20) || 'AA',
        withPetId: clip(o.withPetId, 64) || ids[0] || '',
        withPetName: clip(o.withPetName, 40) || names[0] || '',
        withPetIds: ids,
        withPetNames: names,
        agreedAtMs: Number.isFinite(Number(o.agreedAtMs)) ? Math.floor(Number(o.agreedAtMs)) : 0,
      });
    }
    return {
      schemaVersion: 1,
      updatedAtMs: Number.isFinite(Number(raw.updatedAtMs)) ? Math.floor(Number(raw.updatedAtMs)) : 0,
      agreements,
    };
  } catch {
    log?.warn?.(`指令票 ${AGREED_TRIP_TICKET_FILE} 读取失败或 JSON 损坏，已忽略。`);
    return null;
  }
}

export function readDuoAgreementReceiptFile(dataDir: string, log?: BridgeLog): DuoAgreementReceiptFile | null {
  if (!dataDir) return null;
  const file = join(dataDir, AGREED_TRIP_RECEIPTS_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || !Array.isArray(raw.receipts)) {
      log?.warn?.(`回执文件 ${AGREED_TRIP_RECEIPTS_FILE} schema 不符，已忽略。`);
      return null;
    }
    const receipts: DuoAgreementReceipt[] = [];
    for (const r of raw.receipts) {
      if (!r || typeof r !== 'object') continue;
      const o = r as Record<string, unknown>;
      const agreementId = clip(o.agreementId, 120);
      if (!agreementId || !Number.isInteger(Number(o.stopIndex)) || Number(o.stopIndex) < 0) continue;
      const status = o.status === 'applied' || o.status === 'rejected' || o.status === 'ignored' ? o.status : null;
      if (!status) continue;
      receipts.push({
        agreementId,
        stopIndex: Number(o.stopIndex),
        status,
        ...(clip(o.code, 60) ? { code: clip(o.code, 60) } : {}),
        ...(clip(o.reason, 300) ? { reason: clip(o.reason, 300) } : {}),
        ...(clip(o.cityId, 64) ? { cityId: clip(o.cityId, 64) } : {}),
        appliedAtMs: Number.isFinite(Number(o.appliedAtMs)) ? Math.floor(Number(o.appliedAtMs)) : 0,
        worldAtMs: Number.isFinite(Number(o.worldAtMs)) ? Math.floor(Number(o.worldAtMs)) : 0,
      });
    }
    return {
      schemaVersion: 1,
      updatedAtMs: Number.isFinite(Number(raw.updatedAtMs)) ? Math.floor(Number(raw.updatedAtMs)) : 0,
      receipts,
    };
  } catch {
    log?.warn?.(`回执文件 ${AGREED_TRIP_RECEIPTS_FILE} 读取失败或 JSON 损坏，已忽略。`);
    return null;
  }
}

/**
 * 单 34：根据 TripState 同步指令票（唯一写入者 Duo）。
 * LOCKED + agreementId → 生成/更新 active；CANCELLED + agreementId → 标记对应条目 cancelled。
 * 原子写失败保留旧文件并 log warn，下一轮重试。
 */
export function syncAgreedTripTicket(
  dataDir: string,
  input: {
    trip: TripState | null;
    myPetId: string;
    roomId?: string;
    pets?: ReadonlyArray<{ petId: string; petName: string }>;
    nowMs?: number;
  },
  log?: BridgeLog,
): boolean {
  if (!dataDir) return false;
  const { trip, myPetId } = input;
  if (!trip || !trip.agreementId) return false;
  if (trip.phase !== 'LOCKED' && trip.phase !== 'CANCELLED') return false;
  const nowMs = Number.isFinite(input.nowMs) ? Math.floor(input.nowMs!) : Date.now();
  try {
    const prev = readAgreedTripTicketFile(dataDir, log);
    const byId = new Map<string, DuoAgreementTicket>();
    for (const a of prev?.agreements ?? []) byId.set(a.agreementId, a);
    const petNameOf = (id: string): string => {
      const p = (input.pets ?? []).find((x) => x.petId === id);
      return clip(p?.petName, 40) || id;
    };
    const existing = byId.get(trip.agreementId);
    if (trip.phase === 'CANCELLED') {
      if (existing) {
        byId.set(trip.agreementId, { ...existing, status: 'cancelled' });
      } else if (trip.tripId && agreedPair(trip, input.pets)?.includes(myPetId)) {
        byId.set(trip.agreementId, {
          agreementId: trip.agreementId,
          tripId: trip.tripId,
          ...(input.roomId ? { roomId: input.roomId } : {}),
          status: 'cancelled',
          routeStops: ticketStopsOfTrip(trip),
          transportMode: clip(trip.transportMode, 20) || '高铁',
          budgetSplit: clip(trip.budgetSplit, 20) || 'AA',
          withPetId: '',
          withPetName: '',
          withPetIds: [],
          withPetNames: [],
          agreedAtMs: Math.floor(trip.agreedAtMs ?? trip.updatedAtMs ?? nowMs),
        });
      } else {
        return false;
      }
    } else {
      const pair = agreedPair(trip, input.pets);
      if (!pair || !pair.includes(myPetId)) {
        log?.warn?.('双人旅行当事人不明确，已暂停签发新旅票。请核对原约。');
        return false;
      }
      const withPetIds = pair.filter(id => id !== myPetId);
      const withPetNames = withPetIds.map((id) => petNameOf(id));
      byId.set(trip.agreementId, {
        agreementId: trip.agreementId,
        tripId: trip.tripId,
        ...(input.roomId ? { roomId: input.roomId } : {}),
        status: 'active',
        routeStops: ticketStopsOfTrip(trip),
        transportMode: clip(trip.transportMode, 20) || '高铁',
        budgetSplit: clip(trip.budgetSplit, 20) || 'AA',
        withPetId: withPetIds[0] ?? '',
        withPetName: withPetNames[0] ?? '',
        withPetIds,
        withPetNames,
        agreedAtMs: Math.floor(trip.agreedAtMs ?? trip.updatedAtMs ?? nowMs),
      });
    }
    const terminal = new Set<string>();
    const receiptsByAgreement = new Map<string, DuoAgreementReceipt[]>();
    const receiptsFile = readDuoAgreementReceiptFile(dataDir, log);
    for (const r of receiptsFile?.receipts ?? []) {
      const list = receiptsByAgreement.get(r.agreementId);
      if (list) list.push(r);
      else receiptsByAgreement.set(r.agreementId, [r]);
    }
    for (const a of byId.values()) {
      const rs = receiptsByAgreement.get(a.agreementId) ?? [];
      const rejected = rs.some((r) => r.status !== 'applied');
      const allStopsCovered = a.routeStops.length > 0
        && a.routeStops.every((s) => rs.some((r) => r.stopIndex === s.stopIndex));
      if (rejected || allStopsCovered) terminal.add(a.agreementId);
    }
    const all = [...byId.values()];
    all.sort((a, b) => {
      const at = terminal.has(a.agreementId) ? 1 : 0;
      const bt = terminal.has(b.agreementId) ? 1 : 0;
      if (at !== bt) return at - bt;
      return b.agreedAtMs - a.agreedAtMs;
    });
    const kept = all.slice(0, 50);
    const payload: DuoAgreementTicketFile = { schemaVersion: 1, updatedAtMs: nowMs, agreements: kept };
    writeFileAtomic(join(dataDir, AGREED_TRIP_TICKET_FILE), `${JSON.stringify(payload, null, 2)}\n`);
    return true;
  } catch (err) {
    log?.warn?.(`指令票写入失败（保留旧文件，下轮重试）：${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
