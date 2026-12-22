import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import DUO_DEF, {
  DUO_DEFAULTS,
  DUO_DESCRIBE,
  DuoHubStore,
  DuoWorld,
} from '../src/index.ts';
import {
  readAgreedTripTicketFile,
  readDuoAgreementReceiptFile,
  syncAgreedTripTicket,
} from '../src/bridge-ticket.ts';

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeBase() {
  const base = mkdtempSync(join(tmpdir(), 'coopani-duo-neg-'));
  const hubDir = join(base, 'hub');
  mkdirSync(hubDir, { recursive: true });
  return {
    base,
    hubDir,
    cleanup: () => {
      try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
    },
  };
}

function proj(petId, petName, now) {
  return {
    petId,
    petName,
    updatedAtMs: now,
    updatedAtLocal: new Date(now).toISOString(),
    lifeCity: '兰州',
    lifeWeather: '晴',
    asleepUntil: '',
    isSleeping: false,
    cash: 1000,
    ownCash: 1000,
    allowanceCash: 0,
    vitals: {},
    activityLabel: '待机',
    journeyPhase: '',
    journeyCity: '',
    journeyCityId: '',
    hotelTier: '',
    journeyOnWay: '',
    journeySpent: 0,
    pzDangerActive: false,
    handoffQuietUntilMs: 0,
    ttsSpeakingUntilMs: 0,
    wakeTier: 'digest',
  };
}

function createFakeHost(worldId = DUO_DEF.id) {
  const events = [];
  const deferred = [];
  const logs = [];
  const host = {
    pushEvent: async (e) => {
      assert.equal(e.source, worldId);
      events.push(e);
      return { ...e, cursor: events.length, origin: e.origin ?? 'external', contextDelivery: 'deliver' };
    },
    pushDeferred: (spec) => { deferred.push(spec); },
    log: {
      info: (m) => logs.push({ level: 'info', m }),
      warn: (m) => logs.push({ level: 'warn', m }),
      error: (m) => logs.push({ level: 'error', m }),
    },
  };
  return { host, events, deferred, logs };
}

test('本机 DuoHubStore：propose(2站)→counter(改天/路线/景点/讨论)→accept LOCKED/agreementId/字段；重放与双连接连续 accept 幂等', () => {
  const b = makeBase();
  const now = Date.now();
  const s1 = new DuoHubStore(b.hubDir);
  const s2 = new DuoHubStore(b.hubDir);
  try {
    s1.upsertPet(proj('a', '小银鱼', now));
    s1.upsertPet(proj('b', '克罗艾', now));

    const p = s1.mutateTrip('a', '小银鱼', 'propose', {
      routeStops: [
        { cityId: 'chongqing', city: '重庆', days: 2, preferredSpots: ['洪崖洞'] },
        { cityId: 'xian', city: '西安', days: 3, preferredSpots: ['兵马俑', '大雁塔'] },
      ],
      transportMode: '高铁',
      budgetSplit: 'AA',
      discussionNote: '先去重庆吃火锅',
      maxCounterRounds: 6,
      clientRequestId: 'req-1',
    }, now + 10);
    assert.equal(p.trip.phase, 'DRAFTING');
    assert.equal(p.trip.maxCounterRounds, 6);
    assert.equal(p.trip.routeStops.length, 2);
    assert.equal(p.trip.cityId, 'chongqing');
    assert.equal(p.trip.discussionNotes.length, 1);

    const c = s1.mutateTrip('b', '克罗艾', 'counter', {
      days: 4,
      transportMode: '动车',
      routeStops: [
        { cityId: 'chongqing', city: '重庆', days: 4, preferredSpots: ['洪崖洞', '解放碑'] },
        { cityId: 'xian', city: '西安', days: 2, preferredSpots: ['兵马俑'] },
      ],
      discussionNote: '多待两天慢慢逛',
    }, now + 20);
    assert.equal(c.trip.counterRounds, 1);
    assert.equal(c.trip.days, 4);
    assert.equal(c.trip.transportMode, '动车');
    assert.deepEqual(c.trip.routeStops[0].preferredSpots, ['洪崖洞', '解放碑']);
    assert.equal(c.trip.discussionNotes.length, 2);
    assert.equal(c.trip.discussionNotes[1].byPetId, 'b');
    assert.equal(c.trip.discussionNotes[1].text, '多待两天慢慢逛');

    const acc = s1.mutateTrip('a', '小银鱼', 'accept', { durationMin: 180 }, now + 30);
    const tripId = p.trip.tripId;
    assert.equal(acc.trip.phase, 'LOCKED');
    assert.equal(acc.trip.agreementId, `agr-${tripId}`);
    assert.equal(acc.trip.agreedAtMs, Math.floor(now + 30));
    assert.deepEqual(acc.trip.acceptedByPetIds, ['a']);
    assert.equal(acc.trip.routeStops.length, 2);
    assert.deepEqual(acc.trip.routeStops[1].preferredSpots, ['兵马俑']);
    assert.ok(acc.emitEvent);

    // 连续/双连接重放：同一 agreementId，幂等 note，不再发事件、不改字段
    const replay1 = s1.mutateTrip('a', '小银鱼', 'accept', {}, now + 40);
    const replay2 = s2.mutateTrip('b', '克罗艾', 'accept', {}, now + 50);
    assert.equal(replay1.trip.agreementId, `agr-${tripId}`);
    assert.ok(replay1.note.includes('已锁定（幂等）'));
    assert.equal(replay1.emitEvent, undefined);
    assert.equal(replay2.trip.agreementId, `agr-${tripId}`);
    assert.ok(replay2.note.includes('已锁定（幂等）'));
    assert.equal(replay2.emitEvent, undefined);
    assert.equal(replay2.trip.agreedAtMs, acc.trip.agreedAtMs);
    assert.equal(replay2.trip.updatedAtMs, acc.trip.updatedAtMs);
  } finally {
    s1.close();
    s2.close();
    b.cleanup();
  }
});

test('本机 SQLite 事务：抛错不落盘；cancel 只允许 DRAFTING/LOCKED；clear 只允许 SETTLED/CANCELLED；accept 各态 400 等价抛错', () => {
  const b = makeBase();
  const now = Date.now();
  const store = new DuoHubStore(b.hubDir);
  try {
    store.upsertPet(proj('a', '小银鱼', now));
    store.upsertPet(proj('b', '克罗艾', now));

    store.mutateTrip('a', '小银鱼', 'propose', { city: '成都', days: 2 }, now + 10);
    // 自还价抛错：事务回滚，state 不变
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'counter', { days: 3 }, now + 20), /不可连续/);
    assert.equal(store.getTrip().counterRounds, 0);
    assert.equal(store.getTrip().days, 2);

    // DRAFTING cancel
    const c1 = store.mutateTrip('b', '克罗艾', 'cancel', {}, now + 30);
    assert.equal(c1.trip.phase, 'CANCELLED');
    assert.ok(Number.isFinite(c1.trip.cancelledAtMs));
    assert.ok(c1.emitEvent);
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'accept', {}, now + 35), /后续阶段/);
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'settle', {}, now + 36), /已取消/);
    assert.equal(store.mutateTrip('a', '小银鱼', 'clear', {}, now + 37).trip, null);

    // LOCKED -> cancel
    store.mutateTrip('a', '小银鱼', 'propose', { city: '成都', days: 2 }, now + 40);
    store.mutateTrip('b', '克罗艾', 'accept', {}, now + 50);
    assert.equal(store.getTrip().phase, 'LOCKED');
    const c2 = store.mutateTrip('a', '小银鱼', 'cancel', {}, now + 60);
    assert.equal(c2.trip.phase, 'CANCELLED');
    assert.equal(store.mutateTrip('b', '克罗艾', 'clear', {}, now + 70).trip, null);

    // IN_TRANSIT / EXPLORING / SETTLED
    store.mutateTrip('a', '小银鱼', 'propose', { city: '成都', days: 2 }, now + 80);
    store.mutateTrip('b', '克罗艾', 'accept', {}, now + 90);
    store.mutateTrip('a', '小银鱼', 'depart', {}, now + 100);
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'accept', {}, now + 110), /后续阶段/);
    assert.throws(() => store.mutateTrip('b', '克罗艾', 'cancel', {}, now + 110), /只有 DRAFTING 或 LOCKED/);
    store.mutateTrip('a', '小银鱼', 'arrive', {}, now + 120);
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'accept', {}, now + 130), /后续阶段/);
    assert.throws(() => store.mutateTrip('b', '克罗艾', 'cancel', {}, now + 130), /只有 DRAFTING 或 LOCKED/);
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'clear', {}, now + 140), /只有已结算/);
    const st = store.mutateTrip('a', '小银鱼', 'settle', {}, now + 150);
    assert.equal(st.trip.phase, 'SETTLED');
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'accept', {}, now + 160), /后续阶段/);
    assert.throws(() => store.mutateTrip('b', '克罗艾', 'cancel', {}, now + 160), /只有 DRAFTING 或 LOCKED/);
    assert.equal(store.mutateTrip('a', '小银鱼', 'clear', {}, now + 170).trip, null);
  } finally {
    store.close();
    b.cleanup();
  }
});

test('maxCounterRounds：新 propose 默认 6 第 7 轮拒、显式 2 第 3 轮拒、越界错；老 TripState 保留 2/缺失按 6', () => {
  const b = makeBase();
  const now = Date.now();
  const store = new DuoHubStore(b.hubDir);
  try {
    store.upsertPet(proj('a', '小银鱼', now));
    store.upsertPet(proj('b', '克罗艾', now));
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'propose', { city: '成都', maxCounterRounds: 13 }, now + 5), /1\.\.12/);
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'propose', { city: '成都', maxCounterRounds: 0 }, now + 6), /1\.\.12/);
    assert.throws(() => store.mutateTrip('a', '小银鱼', 'propose', { city: '成都', routeStops: [] }, now + 7), /1\.\.3/);

    const p = store.mutateTrip('a', '小银鱼', 'propose', { city: '成都', days: 2 }, now + 10);
    assert.equal(p.trip.maxCounterRounds, 6);
    const senders = ['b', 'a', 'b', 'a', 'b', 'a'];
    for (let i = 0; i < 6; i++) {
      const r = store.mutateTrip(senders[i], senders[i] === 'a' ? '小银鱼' : '克罗艾', 'counter', { days: (i % 5) + 1 }, now + 20 + i);
      assert.equal(r.trip.counterRounds, i + 1);
    }
    assert.throws(() => store.mutateTrip('b', '克罗艾', 'counter', { days: 2 }, now + 40), /6 轮还价上限/);
    store.mutateTrip('a', '小银鱼', 'cancel', {}, now + 50);
    store.mutateTrip('a', '小银鱼', 'clear', {}, now + 60);

    const p2 = store.mutateTrip('a', '小银鱼', 'propose', { city: '昆明', days: 2, maxCounterRounds: 2 }, now + 70);
    assert.equal(p2.trip.maxCounterRounds, 2);
    store.mutateTrip('b', '克罗艾', 'counter', { days: 3 }, now + 80);
    store.mutateTrip('a', '小银鱼', 'counter', { days: 4 }, now + 90);
    assert.throws(() => store.mutateTrip('b', '克罗艾', 'counter', { days: 5 }, now + 100), /2 轮还价上限/);
  } finally {
    store.close();
    b.cleanup();
  }

  // 老 TripState（直接写 kv_state）：保留已存 maxCounterRounds=2；缺该字段按 6
  const b2 = makeBase();
  const now2 = Date.now();
  const store2 = new DuoHubStore(b2.hubDir);
  try {
    store2.upsertPet(proj('a', '小银鱼', now2));
    store2.upsertPet(proj('b', '克罗艾', now2));
    const baseTrip = {
      tripId: 'trip-old-1',
      phase: 'DRAFTING',
      proposerPetId: 'a',
      lastOfferByPetId: 'a',
      city: '成都',
      cityId: 'chengdu',
      days: 2,
      budgetSplit: 'AA',
      counterRounds: 2,
      transportMode: '高铁',
      departureTsMs: 0,
      departureLocal: '',
      arrivalTsMs: 0,
      arrivalLocal: '',
      lastTransitBanterMs: 0,
      expenses: [],
      settlementSummary: '',
      diaries: [],
      mergedDiaryFile: '',
      updatedAtMs: now2,
      updatedAtLocal: new Date(now2).toISOString(),
    };
    const db = new DatabaseSync(join(b2.hubDir, 'duo-hub.sqlite'));
    db.prepare('INSERT INTO kv_state (key, json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json=excluded.json').run(
      'trip',
      JSON.stringify({ ...baseTrip, maxCounterRounds: 2 }),
      now2,
    );
    db.close();
    assert.throws(() => store2.mutateTrip('b', '克罗艾', 'counter', { days: 3 }, now2 + 10), /2 轮还价上限/);

    const db2 = new DatabaseSync(join(b2.hubDir, 'duo-hub.sqlite'));
    const missing = { ...baseTrip };
    delete missing.maxCounterRounds;
    missing.counterRounds = 6;
    db2.prepare('UPDATE kv_state SET json = ? WHERE key = ?').run(JSON.stringify(missing), 'trip');
    db2.close();
    assert.throws(() => store2.mutateTrip('b', '克罗艾', 'counter', { days: 3 }, now2 + 20), /6 轮还价上限/);
  } finally {
    store2.close();
    b2.cleanup();
  }
});

test('duo_trip 新参数/describe 同步；桥接指令票生成/取消/原子写/坏读容错与回执读容错', async () => {
  const b = makeBase();
  const dataA = join(b.base, 'A', 'data');
  const botA = join(b.base, 'A', 'bot');
  const dataB = join(b.base, 'B', 'data');
  const botB = join(b.base, 'B', 'bot');
  for (const d of [dataA, dataB]) mkdirSync(d, { recursive: true });
  mkdirSync(join(botA, 'workspace', 'handoffs'), { recursive: true });
  mkdirSync(join(botB, 'workspace', 'handoffs'), { recursive: true });

  // describe/schema 同步：六态动作 + 新参数 + describe.json 一致
  const desc = JSON.parse(readFileSync(join(PKG_ROOT, 'describe.json'), 'utf8'));
  assert.deepEqual(DUO_DESCRIBE.tools, desc.tools);
  const toolDesc = desc.tools.find((t) => t.name === 'duo_trip');
  assert.ok(toolDesc.description.includes('6 counter rounds'));
  assert.ok(toolDesc.parameters.properties.action.enum.includes('cancel'));
  assert.ok(toolDesc.parameters.properties.routeStops);
  assert.ok(toolDesc.parameters.properties.discussionNote);
  assert.equal(toolDesc.parameters.properties.maxCounterRounds.maximum, 12);
  assert.ok(toolDesc.parameters.properties.clientRequestId);

  const hA = createFakeHost();
  const hB = createFakeHost();
  let wA = null;
  let wB = null;
  try {
    wA = new DuoWorld({
      cfg: { ...DUO_DEFAULTS(), enabled: true, hubDir: b.hubDir, petId: 'yinyu', petName: '小银鱼', wakeTier: 'digest' },
      dataDir: dataA, botDir: botA, packageDir: PKG_ROOT, repoRoot: PKG_ROOT, botName: '小银鱼', pollMs: 60_000,
    });
    wB = new DuoWorld({
      cfg: { ...DUO_DEFAULTS(), enabled: true, hubDir: b.hubDir, petId: 'chloe', petName: '克罗艾', wakeTier: 'digest' },
      dataDir: dataB, botDir: botB, packageDir: PKG_ROOT, repoRoot: PKG_ROOT, botName: '克罗艾', pollMs: 60_000,
    });
    await wA.start(hA.host);
    await wB.start(hB.host);
    await wA.tick();
    await wB.tick();

    const tripA = wA.tools().find((t) => t.name === 'duo_trip');
    const tripB = wB.tools().find((t) => t.name === 'duo_trip');
    const pr = await tripA.handler({
      action: 'propose',
      routeStops: [
        { cityId: 'chongqing', city: '重庆', days: 2, preferredSpots: ['洪崖洞'] },
        { cityId: 'xian', city: '西安', days: 3, preferredSpots: ['兵马俑'] },
      ],
      discussionNote: '先吃火锅',
      maxCounterRounds: 6,
      clientRequestId: 'cli-req-01',
    });
    assert.ok(pr.text.includes('提案'));
    const ct = await tripB.handler({ action: 'counter', days: 3, discussionNote: '多玩一天' });
    assert.ok(ct.text.includes('还价'));
    const acc = await tripA.handler({ action: 'accept', durationMin: 120 });
    assert.ok(acc.text.includes('LOCKED'));
    assert.ok(acc.text.includes('agr-trip-'));

    // A 的 dataDir 在 accept 当拍生成指令票
    const ticketFileA = join(dataA, 'duo-agreed-trip.json');
    assert.ok(existsSync(ticketFileA));
    const parsed = readAgreedTripTicketFile(dataA);
    assert.equal(parsed.schemaVersion, 1);
    const entry = parsed.agreements.find((x) => x.status === 'active');
    assert.ok(entry);
    assert.ok(entry.agreementId.startsWith('agr-trip-'));
    assert.equal(entry.routeStops.length, 2);
    assert.equal(entry.routeStops[0].cityId, 'chongqing');
    assert.deepEqual(entry.routeStops[0].preferredSpots, ['洪崖洞']);
    assert.equal(entry.withPetId, 'chloe');
    assert.equal(entry.withPetName, '克罗艾');
    assert.ok(entry.withPetIds.includes('chloe'));
    assert.ok(entry.withPetNames.includes('克罗艾'));
    assert.equal(entry.roomId, undefined);

    // B tick 同步 snapshot 也生成 active 指令票，再取消后标 cancelled
    await wB.tick();
    await wB.tick();
    assert.ok(readAgreedTripTicketFile(dataB)?.agreements.some((x) => x.agreementId === entry.agreementId && x.status === 'active'));
    const cancelRes = await tripB.handler({ action: 'cancel' });
    assert.ok(cancelRes.text.includes('CANCELLED'));
    const afterCancel = readAgreedTripTicketFile(dataB);
    assert.equal(afterCancel.agreements.find((x) => x.agreementId === entry.agreementId).status, 'cancelled');
    // tmp 文件不残留
    assert.equal(existsSync(`${join(dataA, 'duo-agreed-trip.json')}.tmp-${process.pid}`), false);

    // 写失败保留旧文件并返回 false（不抛）
    const badDir = join(b.base, 'bad-data');
    mkdirSync(join(badDir, 'duo-agreed-trip.json'), { recursive: true });
    const warnLogs = [];
    const ok = syncAgreedTripTicket(badDir, {
      trip: { ...acc.trip, phase: 'LOCKED', agreementId: 'agr-manual' },
      myPetId: 'chloe',
    }, { warn: (m) => warnLogs.push(m) });
    assert.equal(ok, false);
    assert.ok(warnLogs.length >= 1);

    // 读端容错：坏 JSON / schema 不符返回 null 不崩
    const corruptDir = join(b.base, 'corrupt');
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, 'duo-agreed-trip.json'), '{bad json', 'utf8');
    writeFileSync(join(corruptDir, 'duo-agreed-trip-receipts.json'), JSON.stringify({ schemaVersion: 2, receipts: [] }), 'utf8');
    const corruptLogs = [];
    assert.equal(readAgreedTripTicketFile(corruptDir, { warn: (m) => corruptLogs.push(m) }), null);
    assert.ok(corruptLogs.length >= 1);
    writeFileSync(join(corruptDir, 'duo-agreed-trip.json'), JSON.stringify({ schemaVersion: 99, agreements: [] }), 'utf8');
    assert.equal(readAgreedTripTicketFile(corruptDir), null);
    writeFileSync(join(corruptDir, 'duo-agreed-trip-receipts.json'), JSON.stringify({
      schemaVersion: 1,
      updatedAtMs: 1,
      receipts: [
        { agreementId: 'agr-1', stopIndex: 0, status: 'applied', cityId: 'chongqing', appliedAtMs: 123, worldAtMs: 456 },
        { agreementId: 'bad', stopIndex: -1, status: 'applied' },
        { agreementId: 'agr-2', stopIndex: 0, status: 'unknown' },
      ],
    }), 'utf8');
    const receipts = readDuoAgreementReceiptFile(corruptDir);
    assert.equal(receipts.receipts.length, 1);
    assert.equal(receipts.receipts[0].status, 'applied');
  } finally {
    await wA?.stop().catch(() => {});
    await wB?.stop().catch(() => {});
    b.cleanup();
  }
});

test('回执读写 round-trip 保留 worldAtMs（缺失/非法回退 0）', () => {
  const b = makeBase();
  try {
    const dataDir = join(b.base, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'duo-agreed-trip-receipts.json'), JSON.stringify({
      schemaVersion: 1,
      updatedAtMs: 1,
      receipts: [
        { agreementId: 'agr-a', stopIndex: 0, status: 'applied', cityId: 'chengdu', appliedAtMs: 123.9, worldAtMs: 456.9 },
        { agreementId: 'agr-b', stopIndex: 0, status: 'applied', appliedAtMs: 123 },
        { agreementId: 'agr-c', stopIndex: 0, status: 'applied', appliedAtMs: 123, worldAtMs: 'not-a-number' },
      ],
    }), 'utf8');
    const parsed = readDuoAgreementReceiptFile(dataDir);
    assert.equal(parsed.receipts.length, 3);
    assert.equal(parsed.receipts[0].appliedAtMs, 123);
    assert.equal(parsed.receipts[0].worldAtMs, 456);
    assert.equal(parsed.receipts[1].worldAtMs, 0);
    assert.equal(parsed.receipts[2].worldAtMs, 0);
  } finally {
    b.cleanup();
  }
});

test('50 条上限淘汰：多站约定仅在全部站点有回执或出现非 applied 回执时才算 terminal', () => {
  const oldTrip = {
    tripId: 'trip-old',
    phase: 'LOCKED',
    agreementId: 'agr-old',
    proposerPetId: 'me',
    acceptedByPetIds: ['you'],
    city: '成都',
    cityId: 'chengdu',
    days: 2,
    budgetSplit: 'AA',
    counterRounds: 0,
    maxCounterRounds: 6,
    transportMode: '高铁',
    departureTsMs: 0,
    departureLocal: '',
    arrivalTsMs: 0,
    arrivalLocal: '',
    lastTransitBanterMs: 0,
    expenses: [],
    settlementSummary: '',
    diaries: [],
    mergedDiaryFile: '',
    updatedAtMs: 1,
    updatedAtLocal: '',
    routeStops: [
      { cityId: 'chengdu', city: '成都', days: 1 },
      { cityId: 'xian', city: '西安', days: 1 },
    ],
    agreedAtMs: 1,
  };
  const runCase = (receipts) => {
    const b = makeBase();
    try {
      const dataDir = join(b.base, 'data');
      mkdirSync(dataDir, { recursive: true });
      const agreements = Array.from({ length: 50 }, (_, i) => ({
        agreementId: `agr-new-${i}`,
        tripId: `trip-new-${i}`,
        status: 'active',
        routeStops: [{ stopIndex: 0, cityId: 'chongqing', city: '重庆', days: 1 }],
        transportMode: '高铁',
        budgetSplit: 'AA',
        withPetId: 'you',
        withPetName: '你',
        withPetIds: ['you'],
        withPetNames: ['你'],
        agreedAtMs: 1000 + i,
      }));
      writeFileSync(join(dataDir, 'duo-agreed-trip.json'), JSON.stringify({ schemaVersion: 1, updatedAtMs: 1, agreements }), 'utf8');
      const allReceipts = [
        ...Array.from({ length: 50 }, (_, i) => ({ agreementId: `agr-new-${i}`, stopIndex: 0, status: 'applied' })),
        ...receipts,
      ];
      writeFileSync(join(dataDir, 'duo-agreed-trip-receipts.json'), JSON.stringify({
        schemaVersion: 1,
        updatedAtMs: 1,
        receipts: allReceipts,
      }), 'utf8');
      assert.equal(syncAgreedTripTicket(dataDir, { trip: oldTrip, myPetId: 'me', nowMs: 2000 }), true);
      const kept = readAgreedTripTicketFile(dataDir).agreements.map((a) => a.agreementId);
      assert.equal(kept.length, 50);
      return kept;
    } finally {
      b.cleanup();
    }
  };

  // 2 站只回执 stopIndex 0：未终结，优先保留，淘汰最老的已终结条目
  const partial = runCase([{ agreementId: 'agr-old', stopIndex: 0, status: 'applied' }]);
  assert.ok(partial.includes('agr-old'));
  assert.ok(!partial.includes('agr-new-0'));

  // 全部站点均有回执：终结，被淘汰
  const allApplied = runCase([
    { agreementId: 'agr-old', stopIndex: 0, status: 'applied' },
    { agreementId: 'agr-old', stopIndex: 1, status: 'applied' },
  ]);
  assert.ok(!allApplied.includes('agr-old'));

  // 出现非 applied 回执：终结，被淘汰
  const anyRejected = runCase([
    { agreementId: 'agr-old', stopIndex: 0, status: 'applied' },
    { agreementId: 'agr-old', stopIndex: 1, status: 'rejected' },
  ]);
  assert.ok(!anyRejected.includes('agr-old'));
});

test('本机 Duo 读取共享 dataDir 的 life/journey public 映射 PetProjection 新字段；缺失/坏 JSON 不影响其余投影', async () => {
  const b = makeBase();
  const dataA = join(b.base, 'A', 'data');
  const botA = join(b.base, 'A', 'bot');
  mkdirSync(dataA, { recursive: true });
  mkdirSync(join(botA, 'workspace', 'handoffs'), { recursive: true });
  writeFileSync(join(dataA, 'life-public.json'), JSON.stringify({
    schema: 2,
    updatedAtMs: Date.now(),
    town: { id: 'lanzhou', name: '兰州', weather: '晴' },
    ledger: { cash: 900, ownCash: 300, allowanceCash: 600 },
    vitals: { food: 80 },
    profile: { botName: '小银鱼', homeCity: '兰州', traits: ['爱喝茶', '慢热'] },
    thoughts: ['目标：攒钱换个新小区', '在留意：巷口新开的店'],
  }), 'utf8');
  writeFileSync(join(dataA, 'journey-public.json'), JSON.stringify({
    phase: 'staying',
    city: { id: 'xian', name: '西安' },
    hotelTier: 'comfort',
    money: { spent: 500 },
    wishlist: ['西安', '成都', '想去海边'],
    plannedRoute: { toCity: '成都', toCityId: 'chengdu', days: 3, transportMode: '高铁', userSpots: ['锦里', '宽窄巷子'] },
  }), 'utf8');

  const hA = createFakeHost();
  let wA = null;
  try {
    wA = new DuoWorld({
      cfg: { ...DUO_DEFAULTS(), enabled: true, hubDir: b.hubDir, petId: 'yinyu', petName: '小银鱼', wakeTier: 'digest' },
      dataDir: dataA, botDir: botA, packageDir: PKG_ROOT, repoRoot: PKG_ROOT, botName: '小银鱼', pollMs: 60_000,
    });
    await wA.start(hA.host);
    const me = (wA.lastSnapshot?.pets ?? []).find((p) => p.petId === 'yinyu');
    assert.ok(me);
    assert.ok(me.profileSummary.includes('小银鱼') && me.profileSummary.includes('兰州') && me.profileSummary.includes('爱喝茶'));
    assert.ok(me.profileSummary.length <= 200);
    assert.deepEqual(me.thoughts, ['目标：攒钱换个新小区', '在留意：巷口新开的店']);
    assert.deepEqual(me.wishlist, ['西安', '成都', '想去海边']);
    assert.deepEqual(me.plannedRoute, { toCity: '成都', toCityId: 'chengdu', days: 3, transportMode: '高铁', userSpots: ['锦里', '宽窄巷子'] });
  } finally {
    await wA?.stop().catch(() => {});
  }
  b.cleanup();

  // 坏 JSON 文件：不崩、对应字段缺省、其余投影仍正常
  const b2 = makeBase();
  const dataC = join(b2.base, 'C', 'data');
  const botC = join(b2.base, 'C', 'bot');
  mkdirSync(dataC, { recursive: true });
  mkdirSync(join(botC, 'workspace', 'handoffs'), { recursive: true });
  writeFileSync(join(dataC, 'life-public.json'), '{broken life json', 'utf8');
  writeFileSync(join(dataC, 'journey-public.json'), JSON.stringify({
    phase: 'staying',
    city: { id: 'xian', name: '西安' },
    wishlist: ['西安'],
    journeyCityId: 'xian',
  }), 'utf8');
  const hC = createFakeHost();
  let wC = null;
  try {
    wC = new DuoWorld({
      cfg: { ...DUO_DEFAULTS(), enabled: true, hubDir: b2.hubDir, petId: 'yinyu', petName: '小银鱼', wakeTier: 'digest' },
      dataDir: dataC, botDir: botC, packageDir: PKG_ROOT, repoRoot: PKG_ROOT, botName: '小银鱼', pollMs: 60_000,
    });
    await wC.start(hC.host);
    const me = (wC.lastSnapshot?.pets ?? []).find((p) => p.petId === 'yinyu');
    assert.ok(me);
    assert.equal(me.profileSummary, undefined);
    assert.equal(me.thoughts, undefined);
    assert.deepEqual(me.wishlist, ['西安']);
    assert.equal(me.journeyCity, '西安');
    assert.equal(me.plannedRoute, undefined);
  } finally {
    await wC?.stop().catch(() => {});
    b2.cleanup();
  }
});
