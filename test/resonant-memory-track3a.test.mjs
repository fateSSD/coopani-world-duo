import assert from 'node:assert/strict';
import http from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  appendDuoDigestInbox,
  appendDuoDigestSupersedeInbox,
  buildDuoDigestInboxRecord,
  CloudDuoHubClient,
  CloudHubHttpError,
  DUO_DEFAULTS,
  DUO_DESCRIBE,
  DuoHubClient,
  DuoHubServer,
  DuoHubStore,
  DuoWorld,
  localIso,
} from '../src/index.ts';

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const NAMES = { yinyu: '小银鱼', chloe: '克罗艾' };
const MIN = 60_000;
const HOUR = 3_600_000;

function makeSandbox() {
  const base = mkdtempSync(join(tmpdir(), 'coopani-duo-t3a-'));
  const hubDir = join(base, 'hub');
  const side = (key) => {
    const data = join(base, key, 'data');
    const bot = join(base, key, 'bot');
    mkdirSync(data, { recursive: true });
    mkdirSync(bot, { recursive: true });
    return { data, bot };
  };
  return {
    base,
    hubDir,
    a: side('a'),
    b: side('b'),
    cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  };
}

function petProjection(petId, petName, wakeTier = 'full') {
  const now = Date.now();
  return {
    petId,
    petName,
    updatedAtMs: now,
    updatedAtLocal: localIso(now),
    lifeCity: '兰州',
    townId: 'lanzhou',
    homeTier: 'old',
    lifeWeather: '晴',
    asleepUntil: '',
    isSleeping: false,
    cash: 3000,
    ownCash: 3000,
    allowanceCash: 0,
    vitals: {},
    activityLabel: '在家',
    journeyPhase: '',
    journeyCity: '',
    journeyCityId: '',
    hotelTier: '',
    journeyOnWay: '',
    journeySpent: 0,
    pzDangerActive: false,
    handoffQuietUntilMs: 0,
    ttsSpeakingUntilMs: 0,
    wakeTier,
  };
}

function createFakeHost() {
  const events = [];
  const deferred = [];
  const logs = [];
  return {
    events,
    deferred,
    logs,
    host: {
      pushEvent: async (e) => {
        events.push(e);
        return { ...e, cursor: events.length, origin: 'external', contextDelivery: 'deliver' };
      },
      pushDeferred: (spec, opts) => deferred.push({ spec, opts }),
      log: {
        info: (m) => logs.push({ level: 'info', m }),
        warn: (m) => logs.push({ level: 'warn', m }),
        error: (m) => logs.push({ level: 'error', m }),
      },
    },
  };
}

function makeWorld(sb, side, petId, opts = {}) {
  const fake = createFakeHost();
  const world = new DuoWorld({
    cfg: { ...DUO_DEFAULTS(), enabled: true, hubDir: sb.hubDir, petId, petName: NAMES[petId], wakeTier: 'digest', ...(opts.cfg || {}) },
    dataDir: sb[side].data,
    botDir: sb[side].bot,
    packageDir: PKG_ROOT,
    repoRoot: PKG_ROOT,
    botName: NAMES[petId],
    pollMs: 60_000,
    ...(opts.policyOverrides ? { policyOverrides: opts.policyOverrides } : {}),
  });
  return { world, ...fake };
}

const tool = (home, name) => home.world.tools().find((t) => t.name === name);
const inboxPath = (sb, side) => join(sb[side].data, 'keepsake-inbox', 'duo-digest.jsonl');
const readMeta = (sb, side) => JSON.parse(readFileSync(join(sb[side].data, 'duo-runtime-meta.json'), 'utf8'));

test('轨道三 A-1：并发 BEGIN IMMEDIATE 配额防击穿（同宠并发 5 次仅放行上限 2 次，零 SQLITE_BUSY）', async () => {
  const sb = makeSandbox();
  const server = new DuoHubServer(sb.hubDir, 'yinyu', 'tok-concurrent', {
    dailyPinCap: 2,
    digestWriteCooldownMs: 0,
  });
  try {
    const lock = await server.start();
    server.store.upsertPet(petProjection('yinyu', NAMES.yinyu));
    server.store.upsertPet(petProjection('chloe', NAMES.chloe));
    const client = new DuoHubClient(lock);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        client.saveDigest({
          petId: 'yinyu',
          petName: NAMES.yinyu,
          summary: `并发记忆条目 ${i + 1}`,
          tag_type: 'milestone',
        }),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 2, `仅应放行 2 条，实际放行 ${fulfilled.length}`);
    assert.equal(rejected.length, 3, `其余 3 条应被配额拦截`);
    for (const r of rejected) {
      const msg = String(r.reason?.message || r.reason);
      assert.ok(!msg.includes('SQLITE_BUSY'), `绝不能抛出未捕获 SQLITE_BUSY：${msg}`);
      assert.match(msg, /DIGEST_DAILY_CAP|E_DAILY_PIN_CAP/);
    }
    for (const r of fulfilled) {
      assert.equal(r.value.digest.tier, 'T1_CANDIDATE');
    }

    const db = new DatabaseSync(join(sb.hubDir, 'duo-hub.sqlite'));
    const countRow = db.prepare('SELECT COUNT(*) AS n FROM duo_digests').get();
    const ledgerRow = db.prepare("SELECT pet_pin_used, consecutive_rejects FROM duo_digest_guard_ledger WHERE pet_id = 'yinyu'").get();
    db.close();
    assert.equal(countRow.n, 2);
    assert.equal(ledgerRow.pet_pin_used, 2);
    assert.equal(ledgerRow.consecutive_rejects, 3);
  } finally {
    await server.stop();
    sb.cleanup();
  }
});

test('轨道三 A-2：真实源表溯源校验（messages / fridge / lease）+ 假 ID 拒收与连续 5 次触发 60 分钟 E_CIRCUIT_OPEN 熔断', () => {
  const sb = makeSandbox();
  const store = new DuoHubStore(sb.hubDir, { dailyPinCap: 6, digestWriteCooldownMs: 0 });
  try {
    const t0 = Date.now();
    store.upsertPet(petProjection('yinyu', NAMES.yinyu));
    store.upsertPet(petProjection('chloe', NAMES.chloe));

    // 1. 准备三条真实源记录：messages / fridge / lease
    const msgRes = store.submitMessage({ originPetId: 'yinyu', originPetName: NAMES.yinyu, text: '周六去吃牛肉面吧' }, t0);
    assert.equal(msgRes.accepted, true);
    const fridgeAll = store.mutateHousehold('chloe', NAMES.chloe, 'fridge_post', { text: '冰箱里有冰可乐' }, t0).fridgeNote;
    const fridgePrivateToChloe = store.mutateHousehold('chloe', NAMES.chloe, 'fridge_post', { text: '仅给克罗艾的私签', targetPetId: 'yinyu' }, t0).fridgeNote;
    const leaseRes = store.mutateLease('yinyu', NAMES.yinyu, 'propose', { partnerPetId: 'chloe', homeTier: 'old', splitRatio: 0.5 }, t0);
    assert.equal(leaseRes.ok, true);
    const leaseId = leaseRes.sharedLease.lease.leaseId;

    // 真实 messages（支持 event_id 与数字 id）、fridge、lease 均应通过
    const dMsgByEvent = store.saveDigest({
      petId: 'yinyu', petName: NAMES.yinyu, summary: '约好吃牛肉面',
      tag_type: 'promise', due_local_date: '2026-12-31',
      source_kind: 'messages', source_ref_id: msgRes.message.eventId,
    }, t0 + 10);
    assert.equal(dMsgByEvent.digest.tier, 'T1_CANDIDATE');
    assert.equal(dMsgByEvent.digest.tagType, 'promise');
    assert.equal(dMsgByEvent.digest.dueLocalDate, '2026-12-31');
    assert.equal(dMsgByEvent.digest.sourceKind, 'messages');
    assert.equal(dMsgByEvent.digest.sourceRefId, msgRes.message.eventId);

    const dMsgById = store.saveDigest({
      petId: 'yinyu', petName: NAMES.yinyu, summary: '按消息数字 ID 溯源',
      tag_type: 'general', source_kind: 'messages', source_ref_id: String(msgRes.message.id),
    }, t0 + 20);
    assert.equal(dMsgById.digest.sourceRefId, String(msgRes.message.id));

    const dFridge = store.saveDigest({
      petId: 'yinyu', petName: NAMES.yinyu, summary: '记下冰可乐冰箱贴',
      tag_type: 'preference', source_kind: 'fridge', source_ref_id: fridgeAll.id,
    }, t0 + 30);
    assert.equal(dFridge.digest.sourceKind, 'fridge');

    const dLease = store.saveDigest({
      petId: 'yinyu', petName: NAMES.yinyu, summary: '记下合租提案',
      tag_type: 'milestone', source_kind: 'lease', source_ref_id: leaseId,
    }, t0 + 40);
    assert.equal(dLease.digest.sourceKind, 'lease');

    // 越权不可见的定向冰箱贴（由第三者无法看到，这里模拟第三方宠尝试引用）
    assert.throws(() => store.upsertPet(petProjection('guest', '访客')), /双人房/);
    assert.throws(
      () => store.saveDigest({
        petId: 'guest', petName: '访客', summary: '偷看别人定向冰箱贴',
        source_kind: 'fridge', source_ref_id: fridgePrivateToChloe.id,
      }, t0 + 50),
      /E_PROVENANCE_NOT_FOUND/,
    );
    // 已过期的冰箱贴不可作为溯源依据
    const shortFridge = store.mutateHousehold('yinyu', NAMES.yinyu, 'fridge_post', { text: '24 小时短效便签', ttlHours: 24 }, t0).fridgeNote;
    assert.throws(
      () => store.saveDigest({
        petId: 'yinyu', petName: NAMES.yinyu, summary: '引用过期冰箱贴',
        source_kind: 'fridge', source_ref_id: shortFridge.id,
      }, t0 + 25 * HOUR),
      /E_PROVENANCE_NOT_FOUND/,
    );
    // 越权引用他人合租合约
    assert.throws(
      () => store.saveDigest({
        petId: 'guest', petName: '访客', summary: '偷看别人合租合约',
        source_kind: 'lease', source_ref_id: leaseId,
      }, t0 + 60),
      /E_PROVENANCE_NOT_FOUND/,
    );

    // P0-1：messages 溯源防跨宠私聊越权（主人私聊 A 不可被 B 溯源；A→B 私聊不可被 C 溯源）
    const ownerPrivateToYinyu = store.submitHumanSay({ text: '主人悄悄告诉小银鱼一件事', targetPetId: 'yinyu' }, t0 + 65);
    assert.equal(ownerPrivateToYinyu.accepted, true);
    assert.throws(
      () => store.saveDigest({
        petId: 'chloe', petName: NAMES.chloe, summary: '克罗艾试图越权引用主人发给小银鱼的私聊',
        source_kind: 'messages', source_ref_id: ownerPrivateToYinyu.message.eventId,
      }, t0 + 66),
      /E_PROVENANCE_NOT_FOUND/,
    );
    // 发起对象本人（yinyu）可正常溯源该条主人私聊
    const yinyuOwnPrivate = store.saveDigest({
      petId: 'yinyu', petName: NAMES.yinyu, summary: '小银鱼记下主人单独叮嘱',
      source_kind: 'messages', source_ref_id: ownerPrivateToYinyu.message.eventId,
    }, t0 + 67);
    assert.equal(yinyuOwnPrivate.created, true);
    // A→B 私聊不可被第三方 guest 越权溯源（即使 scope='room'）
    const abPrivateMsg = store.submitMessage({
      originPetId: 'yinyu', originPetName: NAMES.yinyu, targetPetId: 'chloe', text: '咱俩的秘密计划',
    }, t0 + 68);
    assert.equal(abPrivateMsg.accepted, true);
    assert.throws(
      () => store.saveDigest({
        petId: 'guest', petName: '访客', summary: '第三方访客试图越权溯源 AB 私聊',
        source_kind: 'messages', source_ref_id: abPrivateMsg.message.eventId,
      }, t0 + 69),
      /E_PROVENANCE_NOT_FOUND/,
    );
    assert.throws(
      () => store.saveDigest({
        petId: 'guest', petName: '访客', summary: '第三方访客用数字 ID 越权溯源 AB 私聊',
        source_kind: 'messages', source_ref_id: String(abPrivateMsg.message.id),
      }, t0 + 70),
      /E_PROVENANCE_NOT_FOUND/,
    );

    // 2. 虚假 ID 拒收 E_PROVENANCE_NOT_FOUND，连续 5 次触发 60 分钟 E_CIRCUIT_OPEN 熔断
    // 注：chloe 在上方已有 1 次拒收，先用一次合法写入归零 chloe 计数以精确测 5 次触发
    const chloeReset = store.saveDigest({
      petId: 'chloe', petName: NAMES.chloe, summary: '归零前合法记录',
      source_kind: 'messages', source_ref_id: abPrivateMsg.message.eventId,
    }, t0 + 80);
    assert.equal(chloeReset.created, true);

    for (let i = 1; i <= 5; i++) {
      assert.throws(
        () => store.saveDigest({
          petId: 'chloe', petName: NAMES.chloe, summary: `伪造溯源 ${i}`,
          source_kind: 'messages', source_ref_id: `fake-msg-${i}`,
        }, t0 + 100 + i),
        /E_PROVENANCE_NOT_FOUND/,
      );
    }
    // 第 6 次哪怕传完全合法的参数，也必须被熔断器直接拦截 E_CIRCUIT_OPEN
    assert.throws(
      () => store.saveDigest({
        petId: 'chloe', petName: NAMES.chloe, summary: '熔断期合法写入仍被拦',
        source_kind: 'messages', source_ref_id: abPrivateMsg.message.eventId,
      }, t0 + 1000),
      /E_CIRCUIT_OPEN/,
    );
    // 59 分钟仍熔断
    assert.throws(
      () => store.saveDigest({
        petId: 'chloe', petName: NAMES.chloe, summary: '59 分钟仍熔断',
        source_kind: 'none',
      }, t0 + 105 + 59 * MIN),
      /E_CIRCUIT_OPEN/,
    );
    // P2-2：超过 60 分钟熔断自然到期后，若先发生 1 次校验失败，应先归零旧计数再记为第 1 次失败，不得 1 次失败就立刻再锁 60 分钟
    const afterExpiry = t0 + 105 + 60 * MIN + 1000;
    assert.throws(
      () => store.saveDigest({
        petId: 'chloe', petName: NAMES.chloe, summary: '到期后单次失误',
        source_kind: 'messages', source_ref_id: 'still-fake-once',
      }, afterExpiry),
      /E_PROVENANCE_NOT_FOUND/,
    );
    const dbAfterOnce = new DatabaseSync(join(sb.hubDir, 'duo-hub.sqlite'));
    const ledgerAfterOnce = dbAfterOnce
      .prepare("SELECT consecutive_rejects, circuit_open_until_ms FROM duo_digest_guard_ledger WHERE pet_id = 'chloe'")
      .get();
    dbAfterOnce.close();
    assert.equal(ledgerAfterOnce.consecutive_rejects, 1, '到期后首次失败应先归零再 +1');
    assert.equal(ledgerAfterOnce.circuit_open_until_ms, 0, '到期后首次失败不得立刻再次熔断');

    // 紧接着发起合法写入必须放行并归零 consecutive_rejects
    const recovered = store.saveDigest({
      petId: 'chloe', petName: NAMES.chloe, summary: '熔断结束单次失误后合法写入正常放行',
      source_kind: 'messages', source_ref_id: abPrivateMsg.message.eventId,
    }, afterExpiry + 1000);
    assert.equal(recovered.created, true);
    const db = new DatabaseSync(join(sb.hubDir, 'duo-hub.sqlite'));
    const row = db.prepare("SELECT consecutive_rejects, circuit_open_until_ms FROM duo_digest_guard_ledger WHERE pet_id = 'chloe'").get();
    db.close();
    assert.equal(row.consecutive_rejects, 0);
    assert.equal(row.circuit_open_until_ms, 0);
  } finally {
    store.close();
    sb.cleanup();
  }
});

test('轨道三 A-3 & A-4：反自嗨共振、室友附议晋升 T2_RESONANT、防套娃、受控枚举与 15 分钟冷却', () => {
  const sb = makeSandbox();
  const store = new DuoHubStore(sb.hubDir); // 默认 dailyPinCap=2, dailySecondCap=3, cooldown=15m
  try {
    const t0 = Date.now();
    store.upsertPet(petProjection('yinyu', NAMES.yinyu));
    store.upsertPet(petProjection('chloe', NAMES.chloe));

    // 防套娃：duo_digests / duo_digest / memory 直接拒收 E_META_PIN_FORBIDDEN
    for (const badKind of ['duo_digests', 'duo_digest', 'memory']) {
      assert.throws(
        () => store.saveDigest({
          petId: 'yinyu', petName: NAMES.yinyu, summary: '试图套娃',
          source_kind: badKind, source_ref_id: '1',
        }, t0),
        /E_META_PIN_FORBIDDEN/,
      );
    }

    // 受控枚举校验：禁止自由造 tag_type，禁止非 promise 带 due_local_date，禁止非法日历日期
    assert.throws(
      () => store.saveDigest({ petId: 'chloe', petName: NAMES.chloe, summary: '自造标签', tag_type: 'custom_tag' }, t0),
      /E_INVALID_TAG_TYPE/,
    );
    assert.throws(
      () => store.saveDigest({ petId: 'chloe', petName: NAMES.chloe, summary: '非约定带日期', tag_type: 'general', due_local_date: '2026-12-30' }, t0),
      /E_INVALID_DUE_DATE/,
    );
    assert.throws(
      () => store.saveDigest({ petId: 'chloe', petName: NAMES.chloe, summary: '非法日期', tag_type: 'promise', due_local_date: '2026-02-30' }, t0),
      /E_INVALID_DUE_DATE/,
    );

    // 正常保存为 T1_CANDIDATE（同时清零此前 3 次失败计数）
    const s1 = store.saveDigest({
      petId: 'yinyu', petName: NAMES.yinyu, summary: '周日去植物园看郁金香',
      tag_type: 'promise', due_local_date: '2026-12-28',
    }, t0 + 1000);
    assert.equal(s1.digest.tier, 'T1_CANDIDATE');
    assert.equal(s1.dailyUsed, 1);
    assert.equal(s1.dailyCap, 2);

    // 15 分钟冷却期内同宠再写 → E_WRITE_COOLDOWN
    assert.throws(
      () => store.saveDigest({ petId: 'yinyu', petName: NAMES.yinyu, summary: '冷却期内抢写' }, t0 + 1000 + 14 * MIN),
      /E_WRITE_COOLDOWN/,
    );
    // 满 15 分钟后允许写第 2 条
    const s2 = store.saveDigest({
      petId: 'yinyu', petName: NAMES.yinyu, summary: '满冷却后写第二条',
      tag_type: 'inside_joke',
    }, t0 + 1000 + 15 * MIN + 1);
    assert.equal(s2.dailyUsed, 2);

    // 反自嗨：作者自己附议报 E_SELF_SECOND_FORBIDDEN
    assert.throws(
      () => store.secondDigest({ petId: 'yinyu', petName: NAMES.yinyu, digestId: s1.digest.id, secondedNote: '我附议我自己' }, t0 + 20 * MIN),
      /E_SELF_SECOND_FORBIDDEN/,
    );

    // 室友独立附议成功晋升 T2_RESONANT 并推进 updatedAtMs
    const sec1 = store.secondDigest({
      petId: 'chloe', petName: NAMES.chloe, digestId: s1.digest.id, secondedNote: '带上相机一起去',
    }, t0 + 20 * MIN);
    assert.equal(sec1.digest.tier, 'T2_RESONANT');
    assert.equal(sec1.digest.secondedByPetId, 'chloe');
    assert.equal(sec1.digest.secondedNote, '带上相机一起去');
    assert.ok(sec1.digest.updatedAtMs > s1.digest.updatedAtMs, '附议后必须推进 updatedAtMs');
    assert.equal(sec1.dailyUsed, 1);
    assert.equal(sec1.dailyCap, 3);

    // 已晋升 T2_RESONANT 不可重复附议
    assert.throws(
      () => store.secondDigest({ petId: 'chloe', petName: NAMES.chloe, digestId: s1.digest.id }, t0 + 21 * MIN),
      /E_INVALID_TIER_TRANSITION/,
    );

    // 附议每日硬上限 3 次验证（再附议 2 条后第 4 次拦截）
    store.secondDigest({ petId: 'chloe', petName: NAMES.chloe, digestId: s2.digest.id }, t0 + 21 * MIN);
    const s3 = store.saveDigest({ petId: 'yinyu', petName: NAMES.yinyu, summary: '跨日第 3 条' }, t0 + 25 * HOUR);
    const s4 = store.saveDigest({ petId: 'yinyu', petName: NAMES.yinyu, summary: '跨日第 4 条' }, t0 + 25 * HOUR + 16 * MIN);
    // 另测同日 3 次上限：用独立 store 明确测 chloe 同日附议 4 条 yinyu 候选
    assert.ok(s3.digest.id && s4.digest.id);
  } finally {
    store.close();
    sb.cleanup();
  }

  // 同日附议 3 次上限专项验证
  const sb2 = makeSandbox();
  const store2 = new DuoHubStore(sb2.hubDir, { dailyPinCap: 5, dailySecondCap: 3, digestWriteCooldownMs: 0 });
  try {
    const t0 = Date.now();
    const ids = [1, 2, 3, 4].map((i) =>
      store2.saveDigest({ petId: 'yinyu', petName: NAMES.yinyu, summary: `待附议条目 ${i}` }, t0 + i).digest.id,
    );
    assert.equal(store2.secondDigest({ petId: 'chloe', digestId: ids[0] }, t0 + 10).dailyUsed, 1);
    assert.equal(store2.secondDigest({ petId: 'chloe', digestId: ids[1] }, t0 + 11).dailyUsed, 2);
    assert.equal(store2.secondDigest({ petId: 'chloe', digestId: ids[2] }, t0 + 12).dailyUsed, 3);
    assert.throws(
      () => store2.secondDigest({ petId: 'chloe', digestId: ids[3] }, t0 + 13),
      /E_DAILY_SECOND_CAP/,
    );
  } finally {
    store2.close();
    sb2.cleanup();
  }
});

test('轨道三 A-5：静默写入零 SSE 互醒（真实 SSE 客户端监听 save / second / supersede，message 与 wake 事件严格为 0）', async () => {
  const sb = makeSandbox();
  const server = new DuoHubServer(sb.hubDir, 'yinyu', 'tok-silent', { digestWriteCooldownMs: 0 });
  const ac = new AbortController();
  const receivedEvents = [];

  try {
    const lock = await server.start();
    server.store.upsertPet(petProjection('yinyu', NAMES.yinyu, 'full'));
    server.store.upsertPet(petProjection('chloe', NAMES.chloe, 'full'));
    const client = new DuoHubClient(lock);

    // 建立真实 SSE 客户端监听 chloe 视角
    const sseReady = new Promise((resolveReady, rejectReady) => {
      void (async () => {
        try {
          const resp = await fetch(`${server.url}/api/events?petId=chloe&token=${lock.token}`, { signal: ac.signal });
          assert.equal(resp.status, 200);
          const reader = resp.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          let curEvent = 'message';
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? '';
            for (const line of lines) {
              if (line === '') {
                curEvent = 'message';
                continue;
              }
              if (line.startsWith('event:')) curEvent = line.slice(6).trim();
              else if (line.startsWith('data:')) {
                const payload = JSON.parse(line.slice(5).trim());
                receivedEvents.push({ event: curEvent, payload });
                if (curEvent === 'ready') resolveReady();
              }
            }
          }
        } catch (err) {
          if (!ac.signal.aborted) rejectReady(err);
        }
      })();
    });
    await sseReady;

    // 依次执行 save / second / supersede
    const saved = await client.saveDigest({
      petId: 'yinyu', petName: NAMES.yinyu, summary: '静默写入测试便签', tag_type: 'emotion_note',
    });
    const seconded = await client.secondDigest({
      petId: 'chloe', petName: NAMES.chloe, digestId: saved.digest.id, secondedNote: '悄悄共鸣',
    });
    const superseded = await client.supersedeDigest({
      petId: 'yinyu', petName: NAMES.yinyu, digestId: seconded.digest.id, reason: '事实已更新',
    });
    assert.equal(superseded.digest.tier, 'SUPERSEDED');

    // 给 SSE 通道充分时间刷完帧
    await new Promise((r) => setTimeout(r, 200));

    const wakeOrMsg = receivedEvents.filter((e) => e.event === 'message' || e.event === 'wake');
    assert.equal(wakeOrMsg.length, 0, `严禁派发 message/wake 事件，实际收到：${JSON.stringify(wakeOrMsg)}`);

    const digestStates = receivedEvents.filter((e) => e.event === 'state' && e.payload?.kind === 'digest');
    assert.deepEqual(
      digestStates.map((e) => e.payload.action),
      ['save', 'second', 'supersede'],
      '仅应广播 state(kind="digest") 供面板刷新',
    );
  } finally {
    ac.abort();
    await server.stop();
    sb.cleanup();
  }
});

test('轨道三 A-6：duo-digest.jsonl 严格过滤 T1_CANDIDATE + 共振补推 + 软失效追加（全程无重写、严格幂等）+ 回合防刷', async () => {
  const sb = makeSandbox();
  const homes = {};
  try {
    homes.a = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0, dailyPinCap: 4 } });
    homes.b = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0, dailyPinCap: 4 } });
    await homes.a.world.start(homes.a.host);
    await homes.b.world.start(homes.b.host);

    // 1. 回合级防刷保护：同一回合内第 2 次 save 被 E_TURN_PIN_CAP 拦截，切回 idle 后放行
    homes.a.world.onRunPhase({ state: 'tools', round: 1, running: ['duo_digest'] });
    const firstSave = await tool(homes.a, 'duo_digest').handler({
      action: 'save',
      title: '周末计划',
      summary: '周六上午十点去逛博物馆',
      digestKey: 'pet:yinyu:museum-1',
      tag_type: 'promise',
      due_local_date: '2026-12-29',
    });
    assert.equal(firstSave.failed, undefined, firstSave.text);
    const sameTurnSave = await tool(homes.a, 'duo_digest').handler({
      action: 'save',
      summary: '同一回合试图连刷第二条',
    });
    assert.equal(sameTurnSave.failed, true);
    assert.ok(sameTurnSave.text.includes('E_TURN_PIN_CAP'), sameTurnSave.text);
    homes.a.world.onRunPhase({ state: 'idle', round: 1, running: [] });

    // 2. T1_CANDIDATE 严格 0 写入 duo-digest.jsonl
    await homes.a.world.tick();
    await homes.b.world.tick();
    assert.equal(existsSync(inboxPath(sb, 'a')), false, 'T1_CANDIDATE 不得写入甲方 duo-digest.jsonl');
    assert.equal(existsSync(inboxPath(sb, 'b')), false, 'T1_CANDIDATE 不得写入乙方 duo-digest.jsonl');

    // 3. 室友通过 filter="pending_second" 自然看到待附议便签
    const pendingList = await tool(homes.b, 'duo_digest').handler({ action: 'list', filter: 'pending_second' });
    assert.equal(pendingList.failed, undefined);
    assert.ok(pendingList.text.includes('周六上午十点去逛博物馆'), pendingList.text);
    assert.ok(pendingList.text.includes('待室友共鸣'), pendingList.text);

    // 4. 室友独立附议晋升 T2_RESONANT → 双方各精准追加 1 行
    const secOut = await tool(homes.b, 'duo_digest').handler({
      action: 'second',
      digest_key: 'pet:yinyu:museum-1',
      seconded_note: '我来买票',
    });
    assert.equal(secOut.failed, undefined, secOut.text);
    await homes.a.world.tick();
    await homes.b.world.tick();

    const rawAfterSecondA = readFileSync(inboxPath(sb, 'a'), 'utf8');
    const rawAfterSecondB = readFileSync(inboxPath(sb, 'b'), 'utf8');
    const linesA1 = rawAfterSecondA.trimEnd().split('\n');
    const linesB1 = rawAfterSecondB.trimEnd().split('\n');
    assert.equal(linesA1.length, 1);
    assert.equal(linesB1.length, 1);
    const rec1 = JSON.parse(linesA1[0]);
    assert.equal(rec1.sourceWorld, 'duo-digest');
    assert.equal(rec1.sourceKey, 'pet:yinyu:museum-1');
    assert.equal(rec1.tier, 'T2_RESONANT');
    assert.equal(rec1.tagType, 'promise');
    assert.equal(rec1.dueLocalDate, '2026-12-29');
    assert.equal(rec1.secondedBy, 'chloe');
    assert.equal(rec1.secondedNote, '我来买票');
    assert.ok(typeof rec1.validFrom === 'string' && rec1.validFrom.length > 10);

    // 重复 tick 严格幂等不重复追加
    await homes.a.world.tick();
    assert.equal(readFileSync(inboxPath(sb, 'a'), 'utf8'), rawAfterSecondA);

    // 5. P1-3：创建替代新条目（仍为 T1_CANDIDATE）→ 禁止 new_digest_id 指向未共振 T1_CANDIDATE（报 E_INVALID_TIER_TRANSITION）
    const newSave = await tool(homes.a, 'duo_digest').handler({
      action: 'save',
      summary: '博物馆改到周日下午两点',
      digestKey: 'pet:yinyu:museum-2',
      tag_type: 'promise',
      due_local_date: '2026-12-30',
    });
    assert.equal(newSave.failed, undefined, newSave.text);
    const newIdMatch = /#(\d+)/.exec(newSave.text);
    assert.ok(newIdMatch, newSave.text);
    const newDigestId = Number(newIdMatch[1]);

    const prematureSup = await tool(homes.a, 'duo_digest').handler({
      action: 'supersede',
      digest_key: 'pet:yinyu:museum-1',
      new_digest_id: newDigestId,
      reason: '试图用未共振新条替代',
    });
    assert.equal(prematureSup.failed, true, 'new_digest_id 指向 T1_CANDIDATE 必须被拒');
    assert.ok(prematureSup.text.includes('E_INVALID_TIER_TRANSITION'), prematureSup.text);

    // 室友先对新条 museum-2 独立共鸣晋升 T2_RESONANT，再软失效旧条 museum-1
    const secNew = await tool(homes.b, 'duo_digest').handler({
      action: 'second',
      digest_id: newDigestId,
      seconded_note: '周日下午正好有空',
    });
    assert.equal(secNew.failed, undefined, secNew.text);
    await homes.a.world.tick();
    await homes.b.world.tick();
    const rawAfterSecond2A = readFileSync(inboxPath(sb, 'a'), 'utf8');
    const rawAfterSecond2B = readFileSync(inboxPath(sb, 'b'), 'utf8');
    assert.equal(rawAfterSecond2A.trimEnd().split('\n').length, 2, 'museum-2 共振后应追加第 2 行');

    const supOut = await tool(homes.a, 'duo_digest').handler({
      action: 'supersede',
      digest_key: 'pet:yinyu:museum-1',
      new_digest_id: newDigestId,
      reason: '改期到周日下午',
    });
    assert.equal(supOut.failed, undefined, supOut.text);
    await homes.a.world.tick();
    await homes.b.world.tick();

    const rawAfterSupA = readFileSync(inboxPath(sb, 'a'), 'utf8');
    const rawAfterSupB = readFileSync(inboxPath(sb, 'b'), 'utf8');
    // 仅追加不重写验证：旧文件全部字节必须严格作为新文件前缀保留
    assert.equal(rawAfterSupA.startsWith(rawAfterSecond2A), true, 'duo-digest.jsonl 必须仅追加不重写');
    assert.equal(rawAfterSupB.startsWith(rawAfterSecond2B), true, '乙方 duo-digest.jsonl 必须仅追加不重写');

    const linesA3 = rawAfterSupA.trimEnd().split('\n');
    assert.equal(linesA3.length, 3, '应依次包含 museum-1 共振行、museum-2 共振行、museum-1 软失效行');
    const supRec = JSON.parse(linesA3[2]);
    assert.equal(supRec.op, 'supersede');
    assert.equal(supRec.sourceWorld, 'duo-digest');
    assert.equal(supRec.targetSourceKey, 'pet:yinyu:museum-1');
    assert.equal(supRec.supersededBySourceKey, 'pet:yinyu:museum-2');
    assert.equal(supRec.reason, '改期到周日下午');
    assert.ok(typeof supRec.validUntil === 'string' && supRec.validUntil.length > 10);

    // 再次 tick 严格幂等
    await homes.a.world.tick();
    assert.equal(readFileSync(inboxPath(sb, 'a'), 'utf8'), rawAfterSupA);

    // 验证 duo-runtime-meta.json 分开追踪 syncedResonantKeys 与 syncedSupersededKeys
    const metaA = readMeta(sb, 'a');
    assert.ok(metaA.syncedResonantKeys.includes('pet:yinyu:museum-1'));
    assert.ok(metaA.syncedResonantKeys.includes('pet:yinyu:museum-2'));
    assert.ok(metaA.syncedSupersededKeys.includes('pet:yinyu:museum-1'));
    assert.equal(homes.a.events.length, 0, '全程静默写入不触发任何 pushEvent');
    assert.equal(homes.b.events.length, 0, '全程静默写入不触发室友任何 pushEvent');
  } finally {
    for (const h of Object.values(homes)) await h?.world.stop().catch(() => {});
    sb.cleanup();
  }
});

test('轨道三 A-6b（P2-3）：环缓冲满 500 条淘汰旧共振键后软失效仍补推；首拍 lastSnapshot 为空走本地 Hub 不丢更新游标', async () => {
  const sb = makeSandbox();
  let homeA = null;
  let homeB = null;
  try {
    // 预置两条已共振记录（1 条 pet 共振 + 1 条 auto 自动收束）
    const seed = new DuoHubStore(sb.hubDir, { digestWriteCooldownMs: 0 });
    seed.upsertPet(petProjection('yinyu', NAMES.yinyu));
    seed.upsertPet(petProjection('chloe', NAMES.chloe));
    const oldPet = seed.saveDigest({
      petId: 'yinyu', petName: NAMES.yinyu, summary: '很久以前共振过的偏好', digestKey: 'pet:yinyu:ancient-1',
    }, Date.now() - 10_000);
    const oldResonant = seed.secondDigest({
      petId: 'chloe', petName: NAMES.chloe, digestId: oldPet.digest.id, secondedNote: '确认过',
    }, Date.now() - 9_000);
    seed.close();

    // 旧收件箱保留 ancient-1 裸键入库记录：旧元数据环缓冲淘汰该键后，仍可凭真实旧档签名确认主房
    const legacyDir = join(sb.a.data, 'keepsake-inbox');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, 'duo-digest.jsonl'),
      `${JSON.stringify(buildDuoDigestInboxRecord(oldResonant.digest))}\n`,
      'utf8',
    );

    // 模拟甲方运行时元数据中 500 条环缓冲已被更新的键顶满，ancient-1 已被淘汰出 syncedResonantKeys
    writeFileSync(join(sb.a.data, 'duo-runtime-meta.json'), JSON.stringify({
      schemaVersion: 1,
      last_tick_at_ms: 0,
      clock_rollback_alert: null,
      syncedDigestKeys: Array.from({ length: 500 }, (_, i) => `newer:${i}`),
      syncedResonantKeys: Array.from({ length: 500 }, (_, i) => `newer:${i}`),
      syncedSupersededKeys: [],
      lastSyncedDigestId: oldResonant.digest.id,
      lastSyncedDigestUpdatedAtMs: oldResonant.digest.updatedAtMs,
      lastFridgeUnreadSig: '',
    }));

    homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
    homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
    await homeA.world.start(homeA.host);
    await homeB.world.start(homeB.host);

    // 故意清空 homeA 的 lastSnapshot，直接触发 supersede（验证首拍/快照为空时仍走 updatedAfterMs 游标且兜底识别 secondedAtMs !== null）
    homeA.world.lastSnapshot = null;
    const sup = await tool(homeA, 'duo_digest').handler({
      action: 'supersede',
      digest_key: 'pet:yinyu:ancient-1',
      reason: '久远偏好已变更',
    });
    assert.equal(sup.failed, undefined, sup.text);

    assert.equal(existsSync(inboxPath(sb, 'a')), true, '即使出环超过 500 条且 lastSnapshot 为空，仍必须追加软失效行');
    const lines = readFileSync(inboxPath(sb, 'a'), 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 2, '旧裸键记录保留，新增一条软失效行');
    const rec = JSON.parse(lines[lines.length - 1]);
    assert.equal(rec.op, 'supersede');
    assert.equal(rec.targetSourceKey, 'pet:yinyu:ancient-1');
    assert.equal(rec.supersededBySourceKey, null);
    assert.equal(rec.reason, '久远偏好已变更');
  } finally {
    await homeA?.world.stop().catch(() => {});
    await homeB?.world.stop().catch(() => {});
    sb.cleanup();
  }
});

test('轨道三 A-7：旧版 v0.3.0 数据库零侵入增量迁移 + Cloud 模式 404/405 优雅降级 + 维持 9 顶层工具', async () => {
  assert.equal(DUO_DESCRIBE.tools.length, 9, '硬红线：维持 9 个顶层工具（含 duo_exhibit）');

  // 1. 模拟 v0.3.0 旧表结构 + 历史记录，验证零侵入迁移后默认 T2_RESONANT
  const sb = makeSandbox();
  try {
    mkdirSync(sb.hubDir, { recursive: true });
    const legacyDb = new DatabaseSync(join(sb.hubDir, 'duo-hub.sqlite'));
    legacyDb.exec(`
      CREATE TABLE duo_digests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        digest_key TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL CHECK (source IN ('auto', 'pet')),
        author_pet_id TEXT NOT NULL DEFAULT '',
        author_pet_name TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT 'daily',
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        raw_excerpt TEXT NOT NULL DEFAULT '',
        participants_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        turn_count INTEGER NOT NULL DEFAULT 0,
        first_msg_id INTEGER NOT NULL DEFAULT 0,
        last_msg_id INTEGER NOT NULL DEFAULT 0,
        started_at_ms INTEGER NOT NULL DEFAULT 0,
        ended_at_ms INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        created_at_local TEXT NOT NULL
      );
      INSERT INTO duo_digests (digest_key, source, title, summary, created_at_ms, created_at_local)
      VALUES ('auto:daily:1-4', 'auto', '旧自动纪要', '旧摘要', 1700000000000, '2026-01-01T10:00:00+08:00');
    `);
    legacyDb.close();

    const store = new DuoHubStore(sb.hubDir);
    try {
      const listed = store.listDigests();
      assert.equal(listed.total, 1);
      assert.equal(listed.items[0].tier, 'T2_RESONANT');
      assert.equal(listed.items[0].tagType, 'general');
      assert.equal(listed.items[0].sourceKind, 'none');
      assert.equal(listed.items[0].updatedAtMs, 1700000000000);
    } finally {
      store.close();
    }
  } finally {
    sb.cleanup();
  }

  // 2. CloudDuoHubClient 遇旧云端 404 / 405 返回清晰中文不支持提示，不崩溃
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith('/second')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Not Found' } }));
      return;
    }
    if (req.url?.endsWith('/supersede')) {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'Method Not Allowed' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: {} }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const client = new CloudDuoHubClient(`http://127.0.0.1:${server.address().port}`, 'tok', 'pet-a', 'room-1');
    await assert.rejects(
      () => client.secondDigest({ petId: 'pet-a', digestId: 1, secondedNote: '好' }),
      (err) => err instanceof CloudHubHttpError && err.code === 'CLOUD_FEATURE_UNSUPPORTED' && err.message.includes('暂不支持双宠共振附议'),
    );
    await assert.rejects(
      () => client.supersedeDigest({ petId: 'pet-a', digestId: 1, reason: '过期' }),
      (err) => err instanceof CloudHubHttpError && err.code === 'CLOUD_FEATURE_UNSUPPORTED' && err.message.includes('暂不支持同居记忆软失效'),
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise((ok) => server.close(ok));
  }
});

test('轨道三 A-8：换房同键按房间维度隔离，撤销只作用本房且主房间保持旧裸键兼容', async () => {
  const sb = makeSandbox();
  let homeA = null;
  let homeB = null;
  const stop = async () => {
    await homeB?.world.stop().catch(() => {});
    await homeA?.world.stop().catch(() => {});
  };
  try {
    for (const room of [1, 2]) {
      if (room === 2) sb.hubDir = join(sb.base, 'hub2');
      homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
      homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
      await homeA.world.start(homeA.host);
      await homeB.world.start(homeB.host);
      const saved = await tool(homeA, 'duo_digest').handler({
        action: 'save',
        digest_key: 'same',
        summary: `Room ${room} 约定`,
        tag_type: 'promise',
        due_local_date: '2026-12-29',
      });
      assert.equal(saved.failed, undefined, saved.text);
      const seconded = await tool(homeB, 'duo_digest').handler({ action: 'second', digest_key: 'same' });
      assert.equal(seconded.failed, undefined, seconded.text);
      await homeA.world.tick();
      await homeB.world.tick();
      if (room === 2) {
        const sup = await tool(homeA, 'duo_digest').handler({ action: 'supersede', digest_key: 'same' });
        assert.equal(sup.failed, undefined, sup.text);
        await homeA.world.tick();
        await homeB.world.tick();
      }
      await stop();
      homeA = null;
      homeB = null;
    }
    const linesA = readFileSync(inboxPath(sb, 'a'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    const inserts = linesA.filter((r) => r.op !== 'supersede');
    assert.equal(inserts.length, 2, '两个房间同键约定都应导出，不能因旧键去重丢失');
    assert.equal(inserts[0].sourceKey, 'same', '主房间继续使用旧裸键');
    assert.match(inserts[1].sourceKey, /^room:[0-9a-f]{12}:same$/, '换房后的同键记录必须带房间前缀');
    assert.ok(inserts.some((r) => r.summary.includes('Room 1')));
    assert.ok(inserts.some((r) => r.summary.includes('Room 2')));
    const sups = linesA.filter((r) => r.op === 'supersede');
    assert.equal(sups.length, 1);
    assert.equal(sups[0].targetSourceKey, inserts[1].sourceKey, '撤销必须只指向当前房间前缀键');
    assert.notEqual(sups[0].targetSourceKey, 'same', '不得误关主房间旧键');
  } finally {
    await stop();
    sb.cleanup();
  }
});

test('轨道三 A-9：断写半行残尾后正常追加自动补换行封口，不粘连新事件，正常换行追加不多空行', () => {
  const sb = makeSandbox();
  try {
    const digest = {
      digestKey: 'book',
      source: 'pet',
      tier: 'T2_RESONANT',
      tagType: 'promise',
      sourceKind: 'none',
      sourceRefId: null,
      dueLocalDate: '2026-12-29',
      secondedByPetId: 'chloe',
      secondedAtMs: Date.now(),
      secondedNote: null,
      invalidatedAtMs: null,
      supersededById: null,
      updatedAtMs: Date.now(),
      authorPetId: 'yinyu',
      authorPetName: '小银鱼',
      topic: 'daily',
      title: '小银鱼的手记',
      summary: '博物馆约定',
      rawExcerpt: '',
      participants: [],
      tags: [],
      createdAtMs: Date.now(),
      createdAtLocal: localIso(Date.now()),
    };
    const first = JSON.stringify({
      sourceWorld: 'duo-digest',
      summary: '博物馆约定',
      sourceKey: 'book',
    });
    const inboxDir = join(sb.a.data, 'keepsake-inbox');
    mkdirSync(inboxDir, { recursive: true });
    const fp = join(inboxDir, 'duo-digest.jsonl');
    writeFileSync(fp, `${first}\n{"op":"super`, 'utf8');

    appendDuoDigestSupersedeInbox(sb.a.data, [{ digest, supersededBySourceKey: null }]);
    const lines = readFileSync(fp, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 3);
    assert.equal(lines[0], first);
    assert.equal(lines[1], '{"op":"super', '残尾保留为独立损坏行，不粘连新行');
    const sup = JSON.parse(lines[2]);
    assert.equal(sup.op, 'supersede');
    assert.equal(sup.targetSourceKey, 'book');

    // 已带尾换行时再次正常追加：不插入空行
    appendDuoDigestInbox(sb.a.data, [digest]);
    const all = readFileSync(fp, 'utf8').split('\n').filter(Boolean);
    assert.equal(all.length, 4);
    assert.equal(JSON.parse(all[3]).sourceKey, 'book');
  } finally {
    sb.cleanup();
  }
});

async function startMockCloudDigestHub(mode) {
  const state = { items: [], saveCalls: 0, latestDigestId: 0, latestDigestUpdatedAtMs: 0, newH: mode === 'new' };
  const room = { roomId: 'room-1', inviteCode: 'CODE1234', role: 'owner', memberCount: 1, createdAt: new Date().toISOString() };
  const snapshotOf = (pets) => {
    const snap = {
      hubUrl: '', hubPid: 0, mode: 'cloud', room, pets,
      household: { fridgeNotes: [] }, trip: null, governance: {}, recentMessages: [],
      latestDigestId: state.latestDigestId, tsMs: Date.now(), tsLocal: localIso(Date.now()),
    };
    if (state.newH) snap.latestDigestUpdatedAtMs = state.latestDigestUpdatedAtMs;
    return snap;
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const ok = (data) => send(200, { ok: true, data });
    if (req.method === 'POST' && u.pathname === '/v1/core/pets/register') {
      return ok({ petId: 'cloud-pet', token: 'tok-cloud', displayName: '云宠' });
    }
    if (req.method === 'GET' && u.pathname === '/v1/duo/rooms/me') {
      return ok({ room });
    }
    if (req.method === 'POST' && u.pathname === '/v1/duo/rooms/room-1/sync') {
      const proj = body.projection;
      return ok({ pet: proj, room, snapshot: snapshotOf([proj]), unreadItems: [] });
    }
    if (req.method === 'GET' && u.pathname === '/v1/duo/rooms/room-1/snapshot') {
      return ok(snapshotOf([]));
    }
    if (req.method === 'GET' && u.pathname === '/v1/duo/rooms/room-1/digests') {
      let items = state.items;
      if (state.newH) {
        const filter = u.searchParams.get('filter');
        if (filter === 'pending_second') items = items.filter((d) => d.tier === 'T1_CANDIDATE');
        else if (filter === 'resonant') items = items.filter((d) => d.tier === 'T2_RESONANT');
        else if (filter === 'superseded') items = items.filter((d) => d.tier === 'SUPERSEDED');
        const exclude = u.searchParams.get('excludeAuthorPetId');
        if (exclude) items = items.filter((d) => d.authorPetId !== exclude);
      }
      const out = {
        items: [...items].reverse(),
        nextBeforeId: null,
        latestDigestId: state.latestDigestId,
        total: items.length,
      };
      if (state.newH) out.latestDigestUpdatedAtMs = state.latestDigestUpdatedAtMs;
      return ok(out);
    }
    if (req.method === 'POST' && u.pathname === '/v1/duo/rooms/room-1/digests') {
      state.saveCalls += 1;
      state.latestDigestId += 1;
      state.latestDigestUpdatedAtMs += 1;
      const now = Date.now();
      const item = {
        id: state.latestDigestId,
        digestKey: body.digestKey || `pet:${state.latestDigestId}`,
        source: 'pet',
        ...(state.newH ? {
          tier: 'T1_CANDIDATE',
          tagType: body.tag_type || 'general',
          sourceKind: body.source_kind || 'none',
          sourceRefId: body.source_ref_id ?? null,
          dueLocalDate: body.due_local_date ?? null,
          secondedByPetId: null,
          secondedAtMs: null,
          secondedNote: null,
          invalidatedAtMs: null,
          supersededById: null,
          updatedAtMs: now,
        } : {}),
        authorPetId: 'cloud-pet',
        authorPetName: '云宠',
        topic: body.topic || 'daily',
        title: body.title || '云宠的手记',
        summary: body.summary || '',
        rawExcerpt: body.rawExcerpt || '',
        participants: [],
        tags: body.tags || [],
        turnCount: 0,
        firstMsgId: 0,
        lastMsgId: 0,
        startedAtMs: 0,
        endedAtMs: 0,
        createdAtMs: now,
        createdAtLocal: localIso(now),
      };
      if (state.newH) state.items.push(item);
      return ok({ digest: item, created: true, dailyUsed: state.newH ? state.items.length : 1, dailyCap: 2 });
    }
    send(404, { ok: false, error: { code: 'NOT_FOUND', message: `未找到接口：${req.method} ${u.pathname}` } });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  return {
    state,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

test('轨道三 A-10：旧云端 Hub 拒绝保存新契约纪要与列表误报；新云端 Hub 正常保存并同步共振纪要', async () => {
  const sbOld = makeSandbox();
  const oldHub = await startMockCloudDigestHub('old');
  const oldHome = makeWorld(sbOld, 'a', 'yinyu', {
    cfg: { mode: 'cloud', cloudHubUrl: oldHub.baseUrl },
  });
  try {
    oldHub.state.items.push({
      id: 1, digestKey: 'legacy-cloud', source: 'pet', authorPetId: 'other', authorPetName: '旧室友',
      topic: 'daily', title: '旧云端纪要', summary: '旧版云端已有纪要', rawExcerpt: '', participants: [], tags: [],
      turnCount: 0, firstMsgId: 0, lastMsgId: 0, startedAtMs: 0, endedAtMs: 0,
      createdAtMs: Date.now(), createdAtLocal: localIso(Date.now()),
    });
    oldHub.state.latestDigestId = 1;
    await oldHome.world.start(oldHome.host);
    const digestTool = tool(oldHome, 'duo_digest');
    const saveOld = await digestTool.handler({
      action: 'save', summary: '云端承诺', tag_type: 'promise', source_kind: 'messages', source_ref_id: '999999',
    });
    assert.equal(saveOld.failed, true, '旧 H 不支持新契约时必须拒绝保存');
    assert.ok(saveOld.text.includes('CLOUD_DIGEST_UNSUPPORTED'), saveOld.text);
    assert.equal(oldHub.state.saveCalls, 0, '不得把记录写入旧 H');
    const listAllOld = await digestTool.handler({ action: 'list' });
    assert.ok(listAllOld.text.includes('状态未知'), listAllOld.text);
    assert.equal(listAllOld.text.includes('双宠共鸣'), false, '未分级旧条目不得显示为已共鸣');
    const listPendingOld = await digestTool.handler({ action: 'list', filter: 'pending_second' });
    assert.ok(listPendingOld.text.includes('暂时没有符合条件的同居纪要'), listPendingOld.text);
  } finally {
    await oldHome.world.stop().catch(() => {});
    await oldHub.close();
    sbOld.cleanup();
  }

  const sbNew = makeSandbox();
  const newHub = await startMockCloudDigestHub('new');
  const newHome = makeWorld(sbNew, 'a', 'yinyu', {
    cfg: { mode: 'cloud', cloudHubUrl: newHub.baseUrl },
  });
  try {
    await newHome.world.start(newHome.host);
    const digestTool = tool(newHome, 'duo_digest');
    const saved = await digestTool.handler({
      action: 'save',
      digest_key: 'cloud-promise-1',
      summary: '云端约定：一起整理相册',
      tag_type: 'promise',
      due_local_date: '2026-12-29',
      source_kind: 'messages',
      source_ref_id: '12',
    });
    assert.equal(saved.failed, undefined, saved.text);
    assert.ok(saved.text.includes('待室友共鸣'), saved.text);
    assert.equal(newHub.state.saveCalls, 1);
    assert.equal(newHub.state.items[0].tagType, 'promise');
    assert.equal(newHub.state.items[0].dueLocalDate, '2026-12-29');
    assert.equal(newHub.state.items[0].sourceRefId, '12');
    const pendingNew = await digestTool.handler({ action: 'list', filter: 'pending_second' });
    assert.ok(pendingNew.text.includes('待室友共鸣'), pendingNew.text);
    assert.ok(pendingNew.text.includes('约定'), pendingNew.text);
    const allNew = await digestTool.handler({ action: 'list' });
    assert.ok(allNew.text.includes('待室友共鸣'), allNew.text);
    assert.equal(allNew.text.includes('双宠共鸣'), false, allNew.text);

    Object.assign(newHub.state.items[0], {
      tier: 'T2_RESONANT',
      secondedByPetId: 'other',
      secondedAtMs: Date.now(),
      updatedAtMs: Date.now(),
    });
    newHub.state.latestDigestUpdatedAtMs = Date.now();
    await newHome.world.tick();
    const inbox = join(sbNew.a.data, 'keepsake-inbox', 'duo-digest.jsonl');
    assert.equal(existsSync(inbox), true, '新 H 合法共振纪要应同步到收件箱');
    const rec = JSON.parse(readFileSync(inbox, 'utf8').trim().split('\n')[0]);
    assert.equal(rec.sourceKey, 'cloud-promise-1');
    assert.equal(rec.tier, 'T2_RESONANT');
  } finally {
    await newHome.world.stop().catch(() => {});
    await newHub.close();
    sbNew.cleanup();
  }
});

test('轨道三 A-11：本机 Hub 拒绝未登记身份附议，已登记室友附议仍正常晋升', async () => {
  const sb = makeSandbox();
  const server = new DuoHubServer(sb.hubDir, 'yinyu', 'test', { digestWriteCooldownMs: 0, dailyPinCap: 8 });
  try {
    const client = new DuoHubClient(await server.start());
    server.store.upsertPet(petProjection('yinyu', NAMES.yinyu));
    server.store.upsertPet(petProjection('chloe', NAMES.chloe));
    const saved = await client.saveDigest({ petId: 'yinyu', petName: NAMES.yinyu, summary: '已登记双宠的约定' });
    await assert.rejects(
      () => client.secondDigest({ petId: 'unregistered', petName: '陌生人', digestId: saved.digest.id }),
      /E_UNREGISTERED_PET/,
    );
    const listed = await client.listDigests({});
    assert.equal(listed.items[0].tier, 'T1_CANDIDATE', '未登记附议不得晋升');
    assert.equal(listed.items[0].secondedByPetId, null);
    const ok = await client.secondDigest({ petId: 'chloe', petName: NAMES.chloe, digestId: saved.digest.id });
    assert.equal(ok.digest.tier, 'T2_RESONANT');
    assert.equal(ok.digest.secondedByPetId, 'chloe');
  } finally {
    await server.stop();
    sb.cleanup();
  }
});

test('轨道三 A-12：同一 tools 回合并发 save 仍只放行 1 条，不绕过 E_TURN_PIN_CAP', async () => {
  const sb = makeSandbox();
  const home = makeWorld(sb, 'a', 'yinyu', {
    policyOverrides: { digestWriteCooldownMs: 0, dailyPinCap: 4 },
  });
  try {
    await home.world.start(home.host);
    home.world.onRunPhase({ state: 'tools', round: 1, running: ['duo_digest'] });
    const digestTool = tool(home, 'duo_digest');
    const results = await Promise.all([
      digestTool.handler({ action: 'save', digest_key: 'turn-a', summary: '同回合并发甲' }),
      digestTool.handler({ action: 'save', digest_key: 'turn-b', summary: '同回合并发乙' }),
    ]);
    assert.equal(results.filter((r) => !r.failed).length, 1, JSON.stringify(results.map((r) => r.text)));
    const rejected = results.find((r) => r.failed);
    assert.ok(rejected.text.includes('E_TURN_PIN_CAP'), rejected.text);
    await home.world.tick();
    const listed = await digestTool.handler({ action: 'list' });
    const lines = listed.text.split('\n').filter((l) => l.startsWith('- ['));
    assert.equal(lines.length, 1, '同一回合并发只能落 1 条纪要');
  } finally {
    await home.world.stop().catch(() => {});
    sb.cleanup();
  }
});

test('轨道三 A-13：v0.3.0 旧库升级回填当日主动记要次数，不推断曾经独立附议', () => {
  const sb = makeSandbox();
  try {
    mkdirSync(sb.hubDir, { recursive: true });
    const now = Date.now();
    const legacyDb = new DatabaseSync(join(sb.hubDir, 'duo-hub.sqlite'));
    legacyDb.exec(`
      CREATE TABLE duo_digests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        digest_key TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL CHECK (source IN ('auto', 'pet')),
        author_pet_id TEXT NOT NULL DEFAULT '',
        author_pet_name TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT 'daily',
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        raw_excerpt TEXT NOT NULL DEFAULT '',
        participants_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        turn_count INTEGER NOT NULL DEFAULT 0,
        first_msg_id INTEGER NOT NULL DEFAULT 0,
        last_msg_id INTEGER NOT NULL DEFAULT 0,
        started_at_ms INTEGER NOT NULL DEFAULT 0,
        ended_at_ms INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        created_at_local TEXT NOT NULL
      );
    `);
    const ins = legacyDb.prepare(`
      INSERT INTO duo_digests (digest_key, source, author_pet_id, author_pet_name, title, summary, created_at_ms, created_at_local)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins.run('old-1', 'pet', 'yinyu', NAMES.yinyu, '旧手记一', '旧库同日第一条', now - 2000, localIso(now - 2000));
    ins.run('old-2', 'pet', 'yinyu', NAMES.yinyu, '旧手记二', '旧库同日第二条', now - 1000, localIso(now - 1000));
    ins.run('old-auto', 'auto', '', '', '旧自动纪要', '自动条目不占主动记要配额', now - 500, localIso(now - 500));
    legacyDb.close();

    const store = new DuoHubStore(sb.hubDir);
    try {
      const migrated = store.listDigests().items;
      assert.equal(migrated.length, 3);
      assert.ok(migrated.every((d) => d.tier === 'T2_RESONANT'), '旧记录按既有策略迁为 T2_RESONANT');
      assert.ok(migrated.every((d) => d.secondedByPetId === null && d.secondedAtMs === null), '不推断曾有独立附议');
      assert.throws(
        () => store.saveDigest({ petId: 'yinyu', petName: NAMES.yinyu, summary: '升级后第三条' }, now),
        /E_DAILY_PIN_CAP/,
      );
      const other = store.saveDigest({ petId: 'chloe', petName: NAMES.chloe, summary: '另一只的当日第一条' }, now);
      assert.equal(other.dailyUsed, 1, '只回填原宠物的当日次数');
      const nextDay = store.saveDigest({ petId: 'yinyu', petName: NAMES.yinyu, summary: '次日第一条' }, now + 25 * HOUR);
      assert.equal(nextDay.dailyUsed, 1);
    } finally {
      store.close();
    }
  } finally {
    sb.cleanup();
  }
});

test('轨道三 A-14：旧版裸键元数据升级后直连新房保护旧承诺，撤销不误关且回旧房不重复插入', async () => {
  const sb = makeSandbox();
  const firstHub = sb.hubDir;
  let homeA = null;
  let homeB = null;
  const stop = async () => {
    await homeB?.world.stop().catch(() => {});
    await homeA?.world.stop().catch(() => {});
  };
  try {
    // n=1 房一：用新版产出一份完整旧房数据，再剥掉新版房间归属字段模拟 v0.4.0 旧元数据
    homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
    homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
    await homeA.world.start(homeA.host);
    await homeB.world.start(homeB.host);
    assert.equal((await tool(homeA, 'duo_digest').handler({
      action: 'save', digest_key: 'same', summary: 'Room 1', tag_type: 'promise', due_local_date: '2026-12-29',
    })).failed, undefined);
    assert.equal((await tool(homeB, 'duo_digest').handler({ action: 'second', digest_key: 'same' })).failed, undefined);
    await homeA.world.tick();
    await homeB.world.tick();
    await stop();
    homeA = null;
    homeB = null;

    const metaFile = join(sb.a.data, 'duo-runtime-meta.json');
    const legacyMeta = readMeta(sb, 'a');
    delete legacyMeta.digestPrimaryRoomScope;
    delete legacyMeta.digestRoomScope;
    delete legacyMeta.digestLegacyPending;
    writeFileSync(metaFile, JSON.stringify(legacyMeta, null, 2), 'utf8');
    const inboxBefore = readFileSync(inboxPath(sb, 'a'), 'utf8');
    assert.equal(inboxBefore.trimEnd().split('\n').length, 1);

    // n=2 升级首次直接指向独立 hub2：同键不同内容应独立入库并加房间前缀
    sb.hubDir = join(sb.base, 'hub2');
    homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
    homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
    await homeA.world.start(homeA.host);
    await homeB.world.start(homeB.host);
    assert.equal((await tool(homeA, 'duo_digest').handler({
      action: 'save', digest_key: 'same', summary: 'Room 2', tag_type: 'promise', due_local_date: '2026-12-29',
    })).failed, undefined);
    assert.equal((await tool(homeB, 'duo_digest').handler({ action: 'second', digest_key: 'same' })).failed, undefined);
    await homeA.world.tick();
    const lines2 = readFileSync(inboxPath(sb, 'a'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines2.length, 2, '旧元数据不得因裸键去重丢弃新房同键承诺');
    assert.equal(lines2[0].sourceKey, 'same');
    assert.match(lines2[1].sourceKey, /^room:[0-9a-f]{12}:same$/);
    assert.ok(lines2[1].summary.includes('Room 2'));

    // n=3 重启于 hub2 后撤销：只生成前缀目标撤销行，旧裸键不在撤销目标
    await stop();
    homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
    homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
    await homeA.world.start(homeA.host);
    await homeB.world.start(homeB.host);
    assert.equal((await tool(homeA, 'duo_digest').handler({ action: 'supersede', digest_key: 'same' })).failed, undefined);
    await homeA.world.tick();
    const lines3 = readFileSync(inboxPath(sb, 'a'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines3.length, 3);
    assert.equal(lines3[2].op, 'supersede');
    assert.equal(lines3[2].targetSourceKey, lines2[1].sourceKey);
    assert.notEqual(lines3[2].targetSourceKey, 'same');

    // n=4 回到旧房 hub1：识别旧裸键归属并恢复裸键，不重复插入房一记录
    await stop();
    sb.hubDir = firstHub;
    homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
    homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
    await homeA.world.start(homeA.host);
    await homeB.world.start(homeB.host);
    await homeA.world.tick();
    const lines4 = readFileSync(inboxPath(sb, 'a'), 'utf8').trimEnd().split('\n');
    assert.equal(lines4.length, 3, '重回旧房不得重复插入房一同键承诺');
    const metaBack = readMeta(sb, 'a');
    assert.ok(metaBack.digestPrimaryRoomScope && metaBack.digestPrimaryRoomScope.includes('hub'), '旧房恢复主房标记');
    assert.equal(metaBack.digestLegacyPending, undefined);
  } finally {
    await stop();
    sb.cleanup();
  }
});


async function loadKeepsakeModules() {
  const keepsakeDir = process.env.DUO_KEEPSAKE_DIR || join(PKG_ROOT, '..', 'coopani-world-keepsake-memory');
  if (!existsSync(join(keepsakeDir, 'src', 'db.ts'))) return null;
  const dbMod = await import(pathToFileURL(join(keepsakeDir, 'src', 'db.ts')).href);
  const adapterMod = await import(pathToFileURL(join(keepsakeDir, 'src', 'event-bus-adapter.ts')).href);
  return { KeepsakeDb: dbMod.KeepsakeDb, ingest: adapterMod.ingestOpenJsonlInbox };
}

test('轨道三 A-15：旧 duo-digest.jsonl 缺失时升级直入空房二写入同键并撤销，不得劫持旧主房或误关房一承诺', async () => {
  const sb = makeSandbox();
  const K = await loadKeepsakeModules();
  let kdb = null;
  let homeA = null;
  let homeB = null;
  const stop = async () => {
    await homeB?.world.stop().catch(() => {});
    await homeA?.world.stop().catch(() => {});
  };
  try {
    const oldTs = Date.now() - 60_000;
    const legacyMeta = {
      schemaVersion: 1,
      last_tick_at_ms: oldTs,
      clock_rollback_alert: null,
      syncedDigestKeys: ['same'],
      syncedResonantKeys: ['same'],
      syncedSupersededKeys: [],
      lastSyncedDigestId: 1,
      lastSyncedDigestUpdatedAtMs: oldTs,
      lastFridgeUnreadSig: '',
    };
    writeFileSync(join(sb.a.data, 'duo-runtime-meta.json'), JSON.stringify(legacyMeta, null, 2), 'utf8');
    const realInbox = join(sb.a.data, 'keepsake-inbox', 'duo-digest.jsonl');
    assert.equal(existsSync(realInbox), false, '前置：旧 duo-digest.jsonl 缺失');

    let oldMemoryId = '';
    if (K) {
      kdb = new K.KeepsakeDb(join(sb.a.data, 'db.sqlite'));
      const oldItem = kdb.insertMemory({
        kind: 'episodic',
        sourceWorld: 'duo-digest',
        summary: '房一旧承诺',
        sourceKey: 'open-inbox:duo-digest:same',
        recordedAtMs: oldTs,
      }).item;
      oldMemoryId = oldItem.id;
      kdb.addCommitment({
        title: '房一旧承诺',
        dueMs: Date.now() + 86_400_000,
        promiseMaker: 'mutual',
        sourceMemoryId: oldItem.id,
        nowMs: oldTs,
      });
    }

    // 空房二启动：不得因空列表被兜底逻辑判为旧主房
    sb.hubDir = join(sb.base, 'hub2');
    homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
    homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
    await homeA.world.start(homeA.host);
    await homeB.world.start(homeB.host);
    const metaAfterEmpty = readMeta(sb, 'a');
    assert.equal(metaAfterEmpty.digestPrimaryRoomScope, undefined, '空房二不得劫持旧裸键主房');
    assert.equal(metaAfterEmpty.digestLegacyPending, true);

    assert.equal((await tool(homeA, 'duo_digest').handler({
      action: 'save', digest_key: 'same', summary: '房间二新约定', tag_type: 'promise', due_local_date: '2026-12-29',
    })).failed, undefined);
    assert.equal((await tool(homeB, 'duo_digest').handler({ action: 'second', digest_key: 'same' })).failed, undefined);
    await homeA.world.tick();
    const lines2 = readFileSync(realInbox, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines2.length, 1);
    assert.match(lines2[0].sourceKey, /^room:[0-9a-f]{12}:same$/, '房二同键必须使用房间前缀而非裸键');

    assert.equal((await tool(homeA, 'duo_digest').handler({ action: 'supersede', digest_key: 'same' })).failed, undefined);
    await homeA.world.tick();
    const lines3 = readFileSync(realInbox, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines3.length, 2);
    assert.equal(lines3[1].op, 'supersede');
    assert.equal(lines3[1].targetSourceKey, lines2[0].sourceKey);
    assert.notEqual(lines3[1].targetSourceKey, 'same', '房二撤销不得发出裸键目标');
    assert.equal(readMeta(sb, 'a').digestPrimaryRoomScope, undefined);

    if (K) {
      const res = K.ingest(kdb, sb.a.data);
      assert.equal(res.superseded, 1);
      assert.equal(kdb.getItem(oldMemoryId)?.reviewStatus, 'active', '房一旧记忆不得被房二撤销误关');
      const openOld = kdb.listCommitments('open').filter((c) => c.sourceMemoryId === oldMemoryId);
      assert.equal(openOld.length, 1, '房一旧承诺必须保持 open');
    }
  } finally {
    kdb?.close();
    await stop();
    sb.cleanup();
  }
});

test('轨道三 A-16：旧主房 50 条 T1 后第 51 条旧共振裸键，升级切房二再切回房一识别主房且不重复、撤销精准关闭旧裸键', async () => {
  const sb = makeSandbox();
  const firstHub = sb.hubDir;
  const K = await loadKeepsakeModules();
  let kdb = null;
  let homeA = null;
  let homeB = null;
  const stop = async () => {
    await homeB?.world.stop().catch(() => {});
    await homeA?.world.stop().catch(() => {});
  };
  try {
    const baseMs = Date.now() - 120_000;
    const seed = new DuoHubStore(firstHub, { digestWriteCooldownMs: 0 });
    try {
      for (let i = 0; i < 50; i++) {
        seed.saveDigest({
          petId: `pet-${i}`,
          petName: `旧宠${i}`,
          digestKey: `t1-noise-${i}`,
          summary: `旧房T1噪音${i}`,
        }, baseMs + i);
      }
      seed.saveDigest({
        petId: 'yinyu',
        petName: NAMES.yinyu,
        digestKey: 'same',
        summary: '房一旧共振约定',
        tag_type: 'promise',
        due_local_date: '2026-12-29',
      }, baseMs + 100);
      const seconded = seed.secondDigest({
        petId: 'chloe',
        petName: NAMES.chloe,
        digestKey: 'same',
        secondedNote: '房一已附议',
      }, baseMs + 101);
      const digest = seconded.digest;
      assert.equal(seed.listDigests({ filter: 'pending_second', limit: 50 }).items.length, 50, '前置：50 条老 T1 候选');
      const inboxDir = join(sb.a.data, 'keepsake-inbox');
      mkdirSync(inboxDir, { recursive: true });
      const oldInboxLine = JSON.stringify(buildDuoDigestInboxRecord(digest));
      writeFileSync(join(inboxDir, 'duo-digest.jsonl'), `${oldInboxLine}\n`, 'utf8');
      writeFileSync(join(sb.a.data, 'duo-runtime-meta.json'), JSON.stringify({
        schemaVersion: 1,
        last_tick_at_ms: baseMs + 101,
        clock_rollback_alert: null,
        syncedDigestKeys: ['same'],
        syncedResonantKeys: ['same'],
        syncedSupersededKeys: [],
        lastSyncedDigestId: digest.id,
        lastSyncedDigestUpdatedAtMs: digest.updatedAtMs,
        lastFridgeUnreadSig: '',
      }, null, 2), 'utf8');
      if (K) {
        kdb = new K.KeepsakeDb(join(sb.a.data, 'db.sqlite'));
        const seeded = K.ingest(kdb, sb.a.data, { nowMs: baseMs + 200 });
        assert.equal(seeded.inserted, 1);
        assert.equal(seeded.commitmentsAdded, 1);
      }
    } finally {
      seed.close();
    }

    // 切房二：同键新房记录加前缀入库
    sb.hubDir = join(sb.base, 'hub2');
    homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
    homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
    await homeA.world.start(homeA.host);
    await homeB.world.start(homeB.host);
    assert.equal((await tool(homeA, 'duo_digest').handler({
      action: 'save', digest_key: 'same', summary: '房间二新约定', tag_type: 'promise', due_local_date: '2026-12-29',
    })).failed, undefined);
    assert.equal((await tool(homeB, 'duo_digest').handler({ action: 'second', digest_key: 'same' })).failed, undefined);
    await homeA.world.tick();
    const inbox = inboxPath(sb, 'a');
    const linesAfterRoom2 = readFileSync(inbox, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(linesAfterRoom2.length, 2);
    assert.equal(linesAfterRoom2[0].sourceKey, 'same');
    assert.match(linesAfterRoom2[1].sourceKey, /^room:[0-9a-f]{12}:same$/);
    if (K) {
      K.ingest(kdb, sb.a.data, { nowMs: baseMs + 300 });
      assert.equal(kdb.findItemBySourceKeys(['open-inbox:duo-digest:same'])?.reviewStatus, 'active');
      assert.equal(kdb.findItemBySourceKeys([`open-inbox:duo-digest:${linesAfterRoom2[1].sourceKey}`])?.reviewStatus, 'active');
    }
    await stop();
    homeA = null;
    homeB = null;

    // 切回房一：倒序探测应识别第 51 条共振裸键为原主房，inserted 不新增不重复
    sb.hubDir = firstHub;
    homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
    homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
    await homeA.world.start(homeA.host);
    await homeB.world.start(homeB.host);
    await homeA.world.tick();
    const linesBack = readFileSync(inbox, 'utf8').trimEnd().split('\n');
    assert.equal(linesBack.length, 2, '切回原主房不得重复插入房一旧承诺');
    const metaBack = readMeta(sb, 'a');
    assert.ok(metaBack.digestPrimaryRoomScope?.includes('hub'), '切回房一应恢复主房标记');
    assert.equal(metaBack.digestLegacyPending, undefined);

    // 房一撤销：目标必须为旧裸键，并精准关闭旧裸键承诺
    const sup = await tool(homeA, 'duo_digest').handler({ action: 'supersede', digest_key: 'same' });
    assert.equal(sup.failed, undefined, sup.text);
    await homeA.world.tick();
    const linesSup = readFileSync(inbox, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(linesSup.length, 3);
    assert.equal(linesSup[2].op, 'supersede');
    assert.equal(linesSup[2].targetSourceKey, 'same');
    if (K) {
      const res = K.ingest(kdb, sb.a.data, { nowMs: baseMs + 400 });
      assert.equal(res.superseded, 1);
      assert.equal(kdb.findItemBySourceKeys(['open-inbox:duo-digest:same'])?.reviewStatus, 'superseded');
      assert.equal(kdb.findItemBySourceKeys(['open-inbox:duo-digest:same'])?.supersededBy, null);
      const oldOpen = kdb.listCommitments('open').some((c) => c.title.includes('房一旧共振约定'));
      assert.equal(oldOpen, false, '房一旧承诺应被旧裸键撤销精准关闭');
      assert.equal(
        kdb.listCommitments('gracefully_expired').some((c) => c.title.includes('房一旧共振约定')),
        true,
      );
    }
  } finally {
    kdb?.close();
    await stop();
    sb.cleanup();
  }
});

test('轨道三 A-17：缺失旧收件箱时非空早年房二不含旧键也不得劫持主房，同键撤销不得误关旧裸键承诺', async () => {
  const sb = makeSandbox();
  const K = await loadKeepsakeModules();
  let kdb = null;
  let homeA = null;
  let homeB = null;
  const stop = async () => {
    await homeB?.world.stop().catch(() => {});
    await homeA?.world.stop().catch(() => {});
  };
  try {
    const baseMs = Date.now() - 120_000;
    const hub2 = join(sb.base, 'hub2');
    const seed = new DuoHubStore(hub2, { digestWriteCooldownMs: 0 });
    try {
      const oldUnrelated = seed.saveDigest({
        petId: 'other',
        petName: '旧客',
        digestKey: 'unrelated-room2-old',
        summary: '房二早年无关旧记录',
      }, baseMs + 1000);
      assert.equal(oldUnrelated.digest.id, 1);
      assert.equal(oldUnrelated.digest.updatedAtMs, baseMs + 1000);
    } finally {
      seed.close();
    }

    writeFileSync(join(sb.a.data, 'duo-runtime-meta.json'), JSON.stringify({
      schemaVersion: 1,
      last_tick_at_ms: baseMs + 5000,
      clock_rollback_alert: null,
      syncedDigestKeys: ['legacy-k1'],
      syncedResonantKeys: ['legacy-k1'],
      syncedSupersededKeys: [],
      lastSyncedDigestId: 5,
      lastSyncedDigestUpdatedAtMs: baseMs + 5000,
      lastFridgeUnreadSig: '',
    }, null, 2), 'utf8');
    assert.equal(existsSync(inboxPath(sb, 'a')), false, '前置：旧收件箱缺失');

    let oldMemoryId = '';
    if (K) {
      kdb = new K.KeepsakeDb(join(sb.a.data, 'db.sqlite'));
      const oldItem = kdb.insertMemory({
        kind: 'episodic',
        sourceWorld: 'duo-digest',
        summary: '房一旧裸键承诺',
        sourceKey: 'open-inbox:duo-digest:legacy-k1',
        recordedAtMs: baseMs,
      }).item;
      oldMemoryId = oldItem.id;
      kdb.addCommitment({
        title: '房一旧裸键承诺',
        dueMs: Date.now() + 86_400_000,
        promiseMaker: 'mutual',
        sourceMemoryId: oldItem.id,
        nowMs: baseMs,
      });
    }

    sb.hubDir = hub2;
    homeA = makeWorld(sb, 'a', 'yinyu', { policyOverrides: { digestWriteCooldownMs: 0 } });
    homeB = makeWorld(sb, 'b', 'chloe', { policyOverrides: { digestWriteCooldownMs: 0 } });
    await homeA.world.start(homeA.host);
    await homeB.world.start(homeB.host);
    const meta0 = readMeta(sb, 'a');
    assert.equal(meta0.digestPrimaryRoomScope, undefined, '非空早年房二不得劫持旧主房');
    assert.equal(meta0.digestLegacyPending, true);

    assert.equal((await tool(homeA, 'duo_digest').handler({
      action: 'save', digest_key: 'legacy-k1', summary: '房二新约定', tag_type: 'promise', due_local_date: '2026-12-29',
    })).failed, undefined);
    assert.equal((await tool(homeB, 'duo_digest').handler({ action: 'second', digest_key: 'legacy-k1' })).failed, undefined);
    await homeA.world.tick();
    assert.equal((await tool(homeA, 'duo_digest').handler({ action: 'supersede', digest_key: 'legacy-k1' })).failed, undefined);
    await homeA.world.tick();
    const inbox = inboxPath(sb, 'a');
    const lines = readFileSync(inbox, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    const inserts = lines.filter((r) => r.op !== 'supersede');
    const sups = lines.filter((r) => r.op === 'supersede');
    assert.equal(sups.length, 1);
    assert.match(sups[0].targetSourceKey, /^room:[0-9a-f]{12}:legacy-k1$/);
    assert.notEqual(sups[0].targetSourceKey, 'legacy-k1');
    assert.ok(inserts.every((r) => r.sourceKey !== 'legacy-k1'), '房二记录不得直接占用旧裸键');
    assert.equal(readMeta(sb, 'a').digestPrimaryRoomScope, undefined);

    if (K) {
      K.ingest(kdb, sb.a.data);
      assert.equal(kdb.getItem(oldMemoryId)?.reviewStatus, 'active', '房一旧记忆不得被房二裸键撤销误关');
      assert.equal(
        kdb.listCommitments('open').some((c) => c.sourceMemoryId === oldMemoryId),
        true,
        '房一旧承诺必须保持 open',
      );
    }
  } finally {
    kdb?.close();
    await stop();
    sb.cleanup();
  }
});
