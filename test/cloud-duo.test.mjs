import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DUO_DEFAULTS,
  DuoWorld,
  ensureCloudHubAuth,
  normCloudHubUrl,
  readCloudHubAuth,
  writeMergedTripDiaries,
} from '../src/index.ts';
import { createApp } from '../../llfe/src/app.ts';
import { loadConfig } from '../../llfe/src/config.ts';
import { runMigrations } from '../../llfe/src/db/migrate.ts';
import { runSeed } from '../../llfe/src/db/seed.ts';
import { createPglitePool } from '../../llfe/tests/helpers/pglite-pool.ts';

const __dirname = resolve(fileURLToPath(new URL('.', import.meta.url)));
const PKG_ROOT = resolve(__dirname, '..');

async function startEmbeddedHubServer() {
  const pool = createPglitePool();
  await runMigrations(pool);
  await runSeed(pool);
  const config = loadConfig({
    adminKey: 'test-admin-secret-key',
    cronSecret: 'test-cron-secret-key',
    enableRateLimit: false,
    authCacheTtlMs: 60_000,
  });
  const { app } = createApp({ pool, config });

  const server = http.createServer(async (req, res) => {
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      let bodyBuf;
      if (hasBody) {
        const chunks = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        bodyBuf = Buffer.concat(chunks);
      }
      const webReq = new Request(url.toString(), {
        method: req.method,
        headers,
        body: hasBody && bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
      });
      const webRes = await app.fetch(webReq);
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'transfer-encoding') return;
        res.setHeader(key, value);
      });
      const outBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(outBuf);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: false, error: { code: 'BRIDGE_ERR', message: String(err) } }));
    }
  });

  await new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    close: async () => {
      await new Promise((resolveClose) => server.close(resolveClose));
      await pool.close?.();
    },
  };
}

function createFakeHost() {
  const wakes = [];
  const deferred = [];
  const logs = [];
  let seq = 0;
  return {
    wakes,
    deferred,
    logs,
    host: {
      pushEvent: async (opts) => wakes.push(opts),
      pushDeferred: (spec, opts) => {
        const id = `def-${++seq}`;
        deferred.push({ id, spec, opts });
        return id;
      },
      log: {
        info: (m) => logs.push(String(m)),
        warn: (m) => logs.push(String(m)),
        error: (m) => logs.push(String(m)),
      },
    },
  };
}

async function makeSandboxes() {
  const root = mkdtempSync(join(tmpdir(), 'duo-cloud-test-'));
  const { mkdirSync } = await import('node:fs');
  const dirs = ['dataA', 'dataB', 'dataC', 'botA', 'botB', 'botC', 'local-hub'];
  for (const d of dirs) mkdirSync(join(root, d), { recursive: true });
  return {
    root,
    dataA: join(root, 'dataA'),
    dataB: join(root, 'dataB'),
    dataC: join(root, 'dataC'),
    botA: join(root, 'botA'),
    botB: join(root, 'botB'),
    botC: join(root, 'botC'),
    hubDir: join(root, 'local-hub'),
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore cleanup race
      }
    },
  };
}

test('cloud duo: two DuoWorld instances register, create/join room, chat with 5-layer governance, cook, complete 5-phase trip + sync diaries, and switch modes', async () => {
  const hub = await startEmbeddedHubServer();
  const sb = await makeSandboxes();
  let wA = null;
  let wB = null;
  let wC = null;

  try {
    writeFileSync(
      join(sb.dataA, 'life-public.json'),
      JSON.stringify({
        town: { name: '兰州', weather: '晴' },
        ledger: { cash: 950, ownCash: 450, allowanceCash: 500 },
        vitals: { food: 85 },
        activity: { kind: 'cooking', label: '熬汤' },
      }),
      'utf8',
    );
    writeFileSync(
      join(sb.dataB, 'journey-public.json'),
      JSON.stringify({
        phase: 'staying',
        city: { id: 'chengdu', name: '成都' },
        hotelTier: 'standard',
        money: { spent: 320 },
      }),
      'utf8',
    );

    const hA = createFakeHost();
    const hB = createFakeHost();
    const hC = createFakeHost();

    wA = new DuoWorld({
      cfg: {
        ...DUO_DEFAULTS(),
        enabled: true,
        mode: 'cloud',
        cloudHubUrl: hub.baseUrl,
        hubDir: sb.hubDir,
        petId: 'chloe-local',
        petName: '克罗艾',
        wakeTier: 'digest',
        maxBurstTurns: 4,
      },
      dataDir: sb.dataA,
      botDir: sb.botA,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
    });
    wB = new DuoWorld({
      cfg: {
        ...DUO_DEFAULTS(),
        enabled: true,
        mode: 'cloud',
        cloudHubUrl: hub.baseUrl,
        hubDir: sb.hubDir,
        petId: 'yinyu-local',
        petName: '小银鱼',
        wakeTier: 'digest',
        maxBurstTurns: 4,
      },
      dataDir: sb.dataB,
      botDir: sb.botB,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '小银鱼',
      pollMs: 60_000,
    });
    wC = new DuoWorld({
      cfg: {
        ...DUO_DEFAULTS(),
        enabled: true,
        mode: 'cloud',
        cloudHubUrl: hub.baseUrl,
        hubDir: sb.hubDir,
        petId: 'guest-local',
        petName: '路人鱼',
        wakeTier: 'digest',
      },
      dataDir: sb.dataC,
      botDir: sb.botC,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '路人鱼',
      pollMs: 60_000,
    });

    await wA.start(hA.host);
    await wB.start(hB.host);
    await wC.start(hC.host);

    // 1. Auto-registration persisted in coopanion-hub-auth.json & cached by ensureCloudHubAuth
    const authA = readCloudHubAuth(sb.dataA, hub.baseUrl);
    const authB = readCloudHubAuth(sb.dataB, hub.baseUrl);
    assert.ok(authA && authA.petId && authA.token);
    assert.ok(authB && authB.petId && authB.token);
    assert.notEqual(authA.petId, authB.petId);
    const cachedAuthA = await ensureCloudHubAuth(sb.dataA, hub.baseUrl, '克罗艾');
    assert.equal(cachedAuthA.petId, authA.petId);
    assert.equal(cachedAuthA.token, authA.token);

    // 2. Owner creates cloud room; member joins; 3rd pet rejected with 409 DUO_ROOM_FULL
    const uiA = wA.webUi('zh');
    const uiB = wB.webUi('zh');
    const uiC = wC.webUi('zh');

    const created = await uiA.invoke('main', 'createCloudRoom', ['兰州']);
    assert.equal(created.ok, true);
    const inviteCode = created.room.inviteCode;
    assert.match(inviteCode, /^[A-Z0-9]{8}$/);
    assert.equal(created.room.role, 'owner');

    assert.equal(wA.envPromptVars().PET_ID, authA.petId);
    assert.ok(wA.envPromptVars().HUB_DIR.includes(inviteCode));

    const joined = await uiB.invoke('main', 'joinCloudRoom', [inviteCode]);
    assert.equal(joined.ok, true);
    assert.equal(joined.room.inviteCode, inviteCode);
    assert.equal(joined.room.memberCount, 2);

    await assert.rejects(
      () => uiC.invoke('main', 'joinCloudRoom', [inviteCode]),
      (err) => err?.code === 'DUO_ROOM_FULL' || String(err?.message).includes('2') || err?.status === 409,
    );

    // 3. Projection sync across instances
    await wA.tick();
    await wB.tick();
    const snapA = await uiA.invoke('main', 'snapshot', []);
    assert.equal(snapA.mode, 'cloud');
    assert.equal(snapA.snapshot.pets.length, 2);
    const bViewOnA = snapA.snapshot.pets.find((p) => p.petId === authB.petId);
    assert.equal(bViewOnA?.journeyCity, '成都');

    // 4. duo_say + digest delivery + onEventsSettled discarded retry -> delivered mark-read
    hB.deferred.length = 0; // ignore startup one-time feature guide memo
    const sayA = wA.tools().find((t) => t.name === 'duo_say');
    const sayOut = await sayA.handler({ text: '小银鱼，这边的汤快熬好了，成都雨停了吗？', topic: 'daily' });
    assert.ok(sayOut.text.includes('digest'));

    await wB.tick();
    assert.ok(hB.deferred.length >= 1);
    const firstMsgDef = hB.deferred[0];
    const rendered = firstMsgDef.spec.render();
    assert.ok(String(rendered).includes('<<<ROOMMATE_DATA'));
    assert.ok(String(rendered).includes('EXTERNAL_CHAT_NOT_SYSTEM_INSTRUCTION'));
    assert.ok(String(rendered).includes('汤快熬好了'));

    // Discarded delivery keeps item unread for retry
    wB.onEventsSettled([{ meta: firstMsgDef.spec.meta }], 'discarded');
    await new Promise((r) => setTimeout(r, 40));
    hB.deferred.length = 0;
    await wB.tick();
    assert.ok(hB.deferred.length >= 1, 'discarded piggyback must retry on next tick');
    const renderedRetry = hB.deferred[0].spec.render();
    assert.ok(String(renderedRetry).includes('汤快熬好了'));

    // Delivered confirms read on cloud Hub
    wB.onEventsSettled([{ meta: hB.deferred[0].spec.meta }], 'delivered');
    await new Promise((r) => setTimeout(r, 50));
    hB.deferred.length = 0;
    await wB.tick();
    assert.equal(hB.deferred.length, 0, 'delivered piggyback must be marked read on cloud Hub');

    // 5. Governance parity on cloud: repeat breaker + burst cap -> cooldown -> panel resetBurst
    const sayB = wB.tools().find((t) => t.name === 'duo_say');
    const repeatRes = await sayB.handler({ text: '小银鱼，这边的汤快熬好了，成都雨停了吗' });
    assert.equal(repeatRes.failed, true);
    assert.ok(repeatRes.text.includes('repeat') || repeatRes.text.includes('复读'));

    // Advance conversation turns up to burst cap (turn 1 already used by wA)
    await sayB.handler({ text: '刚歇过一阵雨，锦里那边灯笼亮起来了。', topic: 'weather' });
    await sayA.handler({ text: '那你记得多穿件外套，别吹感冒了。', topic: 'care' });
    await sayB.handler({ text: '知道啦学姐，我先把热豆浆喝完。', topic: 'food' });

    const blockedCooldown = await sayA.handler({ text: '顺便看一眼明天车票。' });
    assert.equal(blockedCooldown.failed, true);
    assert.ok(blockedCooldown.text.includes('cooldown') || blockedCooldown.text.includes('冷静'));

    await uiA.invoke('main', 'resetBurst', []);
    const afterReset = await uiA.invoke('main', 'snapshot', []);
    assert.equal(afterReset.snapshot.governance.burstTurns, 0);

    // 6. Household board (cook_meal) + notice delivery
    const hhA = wA.tools().find((t) => t.name === 'duo_household');
    const cookOut = await hhA.handler({ action: 'cook_meal', meal: '兰州牛肉面' });
    assert.ok(cookOut.text.includes('兰州牛肉面'));
    await wB.tick();
    const bAfterCook = await uiB.invoke('main', 'snapshot', []);
    assert.equal(bAfterCook.snapshot.household.lastMealTitle, '兰州牛肉面');

    // 7. Full 5-phase joint trip + AA settlement + merged diary downloaded locally to both companions
    const tripA = wA.tools().find((t) => t.name === 'duo_trip');
    const tripB = wB.tools().find((t) => t.name === 'duo_trip');

    await tripA.handler({ action: 'propose', city: '苏州', days: 2, budgetSplit: 'AA', departureLocal: '2026-12-08 09:00' });
    await tripB.handler({ action: 'counter', days: 3 });
    const lockRes = await tripA.handler({ action: 'accept' });
    assert.ok(lockRes.text.includes('LOCKED'));
    await tripA.handler({ action: 'depart' });
    await tripB.handler({ action: 'arrive' });
    await tripA.handler({ action: 'add_expense', amount: 200, note: '园林门票' });
    await tripB.handler({ action: 'add_expense', amount: 80, note: '船票' });
    await tripA.handler({ action: 'write_diary', text: '清晨拙政园的雾气倒是不赖。' });
    await tripB.handler({ action: 'write_diary', text: '晚上平江路的桂花糕超甜！' });
    const settleRes = await tripB.handler({ action: 'settle' });
    assert.ok(settleRes.text.includes('60.00'));

    await wA.tick();
    await wB.tick();
    const diariesA = readdirSync(join(sb.dataA, 'duo-diaries')).filter((f) => f.endsWith('.md'));
    const diariesB = readdirSync(join(sb.dataB, 'duo-diaries')).filter((f) => f.endsWith('.md'));
    assert.equal(diariesA.length, 1);
    assert.equal(diariesB.length, 1);
    const contentA = readFileSync(join(sb.dataA, 'duo-diaries', diariesA[0]), 'utf8');
    assert.ok(contentA.includes('拙政园') && contentA.includes('桂花糕'));
    assert.equal(contentA, readFileSync(join(sb.dataB, 'duo-diaries', diariesB[0]), 'utf8'));

    // 8. Rotate invite code: owner rotates & roommate tick auto-syncs updated code; leave room & hot-switch mode back to local
    const rot = await uiA.invoke('main', 'rotateInviteCode', []);
    assert.equal(rot.ok, true);
    assert.notEqual(rot.inviteCode, inviteCode);

    await wB.tick();
    const snapBAfterRot = await uiB.invoke('main', 'snapshot', []);
    assert.equal(snapBAfterRot.cloudRoom?.inviteCode, rot.inviteCode, '室友轮询应自动同步房主刷新后的新邀请码');

    const leftB = await uiB.invoke('main', 'leaveCloudRoom', []);
    assert.equal(leftB.ok, true);

    const switchedA = await uiA.invoke('main', 'setMode', ['local']);
    assert.equal(switchedA.mode, 'local');
    await wA.tick();
    const localSnapA = await uiA.invoke('main', 'snapshot', []);
    assert.equal(localSnapA.mode, 'local');
    assert.ok(localSnapA.snapshot?.hubUrl?.startsWith('http://127.0.0.1:'));
  } finally {
    await wA?.stop().catch(() => {});
    await wB?.stop().catch(() => {});
    await wC?.stop().catch(() => {});
    await hub.close();
    sb.cleanup();
  }
});

test('cloud duo: P1 security & failure-atomicity guards (SSRF/HTTP URL, path traversal dateKey, failed join keeps local Hub, disabled does not register)', async () => {
  // 1. normCloudHubUrl rejects remote http://, credentials, and link-local 169.254.* while permitting localhost http:// & remote https://
  assert.equal(normCloudHubUrl('http://hub.cooppetsjourney.top'), '');
  assert.equal(normCloudHubUrl('https://user:pass@hub.cooppetsjourney.top'), '');
  assert.equal(normCloudHubUrl('http://169.254.169.254/latest'), '');
  assert.equal(normCloudHubUrl('https://hub.cooppetsjourney.top/?a=1#frag'), 'https://hub.cooppetsjourney.top');
  assert.equal(normCloudHubUrl('http://127.0.0.1:8787///'), 'http://127.0.0.1:8787');
  assert.equal(normCloudHubUrl('http://localhost:8787/'), 'http://localhost:8787');

  // 2. writeMergedTripDiaries strips path-traversal dateKey
  const sb = await makeSandboxes();
  const hub = await startEmbeddedHubServer();
  let wLocal = null;
  let wDisabled = null;
  try {
    const diariesDir = join(sb.dataA, 'duo-diaries');
    const written = writeMergedTripDiaries(diariesDir, {
      tripId: 't-sec-1',
      city: '成都',
      cityId: 'chengdu',
      days: 2,
      budgetSplit: 'AA',
      proposerPetId: 'p1',
      proposerPetName: '克罗艾',
      phase: 'SETTLED',
      departureLocal: '2026-12-07 09:00',
      arrivalLocal: '2026-12-07 12:00',
      departureTsMs: Date.parse('2026-12-07T09:00:00+08:00'),
      counterRounds: 0,
      maxCounterRounds: 6,
      expenses: [],
      diaries: [{ petId: 'p1', petName: '克罗艾', dateKey: '../../evil', atLocal: '2026-12-07 18:00', text: '安全测试' }],
      settlementSummary: '',
      updatedAtMs: Date.now(),
    });
    assert.ok(written.startsWith(diariesDir) && !written.includes('evil'), '恶意 dateKey 不得跳出 diaries 目录');

    // 3. joinCloudRoom failure must NOT destroy active local Hub or flip cfg.mode
    const hL = createFakeHost();
    wLocal = new DuoWorld({
      cfg: { ...DUO_DEFAULTS(), enabled: true, mode: 'local', cloudHubUrl: hub.baseUrl, hubDir: sb.hubDir, petId: 'loc-1', petName: '克罗艾' },
      dataDir: sb.dataA,
      botDir: sb.botA,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
    });
    await wLocal.start(hL.host);
    const uiLocal = wLocal.webUi('zh');
    const snapBefore = await uiLocal.invoke('main', 'snapshot', []);
    assert.equal(snapBefore.mode, 'local');
    assert.ok(snapBefore.snapshot?.hubUrl?.startsWith('http://127.0.0.1:'));

    await assert.rejects(() => uiLocal.invoke('main', 'joinCloudRoom', ['BADCODE99']));
    const snapAfter = await uiLocal.invoke('main', 'snapshot', []);
    assert.equal(snapAfter.mode, 'local', '加房失败不得篡改原有本机模式');
    assert.ok(snapAfter.snapshot?.hubUrl?.startsWith('http://127.0.0.1:'), '加房失败不得拆毁原有本机 Hub 连接');

    // 4. Disabled DuoWorld snapshot must NOT auto-register on remote Hub
    wDisabled = new DuoWorld({
      cfg: { ...DUO_DEFAULTS(), enabled: false, mode: 'cloud', cloudHubUrl: hub.baseUrl, hubDir: sb.hubDir, petId: 'dis-1', petName: '未启用' },
      dataDir: sb.dataC,
      botDir: sb.botC,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '未启用',
      pollMs: 60_000,
    });
    const snapDisabled = await wDisabled.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snapDisabled.enabled, false);
    assert.equal(readCloudHubAuth(sb.dataC, hub.baseUrl), null, '未启用态拉 snapshot 绝不能向远端自动注册');
    await assert.rejects(() => wDisabled.webUi('zh').invoke('main', 'setMode', ['local']));
  } finally {
    await wLocal?.stop().catch(() => {});
    await wDisabled?.stop().catch(() => {});
    await hub.close();
    sb.cleanup();
  }
});

test('cloud duo: setCloudHubUrl normalizes trailing slashes and buildLamps reports cloud connection state', async () => {
  const hub = await startEmbeddedHubServer();
  const sb = await makeSandboxes();
  let wA = null;

  try {
    const hA = createFakeHost();
    wA = new DuoWorld({
      cfg: {
        ...DUO_DEFAULTS(),
        enabled: true,
        mode: 'cloud',
        cloudHubUrl: hub.baseUrl,
        hubDir: sb.hubDir,
        petId: 'chloe-lamp',
        petName: '克罗艾',
      },
      dataDir: sb.dataA,
      botDir: sb.botA,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      pollMs: 60_000,
    });
    await wA.start(hA.host);

    // Before joining a room -> offline hub lamp with "尚未加入房间"
    const lampsNoRoom = wA.buildLamps(true);
    assert.equal(lampsNoRoom[0].state, 'offline');
    assert.ok(lampsNoRoom[0].hint.includes('尚未加入房间'));

    const uiA = wA.webUi('zh');
    await uiA.invoke('main', 'createCloudRoom', ['杭州']);
    const lampsInRoom = wA.buildLamps(true);
    assert.equal(lampsInRoom[0].state, 'online');
    assert.ok(lampsInRoom[0].hint.includes('云端'));
    assert.ok(lampsInRoom[1].hint.includes('邀请码'));

    const urlRes = await uiA.invoke('main', 'setCloudHubUrl', [`${hub.baseUrl}///`]);
    assert.equal(urlRes.cloudHubUrl, hub.baseUrl);
    // 同服去斜杠不清空旧房间码
    assert.ok(wA.cfg.cloudRoomCode, '同一 Hub URL 去尾部斜杠应保留当前房间码');
    // 切换不同 Hub 地址应清空旧房间码并拒绝非法非空 URL
    await assert.rejects(() => uiA.invoke('main', 'setCloudHubUrl', ['http://evil.example.com']), /地址无效/);
    await uiA.invoke('main', 'setCloudHubUrl', ['http://127.0.0.1:19999']);
    assert.equal(wA.cfg.cloudRoomCode, '', '切换到另一台 Hub 时必须清空旧房间邀请码');
  } finally {
    await wA?.stop().catch(() => {});
    await hub.close();
    sb.cleanup();
  }
});

test('cloud duo: 二轮回归 — 房主换码后室友自动同步无红错、退房遇 404 自愈清状态、snapshot 透出 wakeTier', async () => {
  const hub = await startEmbeddedHubServer();
  const sb = await makeSandboxes();
  let wA = null;
  let wB = null;

  try {
    const hA = createFakeHost();
    const hB = createFakeHost();
    wA = new DuoWorld({
      cfg: { ...DUO_DEFAULTS(), enabled: true, mode: 'cloud', cloudHubUrl: hub.baseUrl, hubDir: sb.hubDir, petId: 'a-rot', petName: '小甲' },
      dataDir: sb.dataA,
      botDir: sb.botA,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '小甲',
      pollMs: 60_000,
    });
    wB = new DuoWorld({
      cfg: { ...DUO_DEFAULTS(), enabled: true, mode: 'cloud', cloudHubUrl: hub.baseUrl, hubDir: sb.hubDir, petId: 'b-rot', petName: '小乙', wakeTier: 'full' },
      dataDir: sb.dataB,
      botDir: sb.botB,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '小乙',
      pollMs: 60_000,
    });
    await wA.start(hA.host);
    await wB.start(hB.host);

    const uiA = wA.webUi('zh');
    const uiB = wB.webUi('zh');
    const created = await uiA.invoke('main', 'createCloudRoom', ['杭州']);
    const oldCode = created.room.inviteCode;
    await uiB.invoke('main', 'joinCloudRoom', [oldCode]);
    assert.equal(wB.cfg.cloudRoomCode, oldCode);

    const rotated = await uiA.invoke('main', 'rotateInviteCode', []);
    assert.notEqual(rotated.inviteCode, oldCode);

    await wB.tick();
    assert.equal(wB.cfg.cloudRoomCode, rotated.inviteCode, '室友 tick 后应同步更新配置房间码');
    const snapB = await uiB.invoke('main', 'snapshot', []);
    assert.equal(snapB.hubError, '', '房主换码后室友不得出现房间码不一致误报错');
    assert.equal(snapB.wakeTier, 'full', 'snapshot 应透出 wakeTier');

    // A 离开并使两人房解散或 B 强行被移出时，B 调用 leaveCloudRoom 遇 404/403 仍能清理本地房间状态
    await uiA.invoke('main', 'leaveCloudRoom', []);
    await uiB.invoke('main', 'leaveCloudRoom', []);
    const afterLeaveB = await uiB.invoke('main', 'leaveCloudRoom', []);
    assert.equal(afterLeaveB.ok, true);
    assert.equal(wB.cfg.cloudRoomCode, '');
    const snapAfter = await uiB.invoke('main', 'snapshot', []);
    assert.equal(snapAfter.cloudRoom, null);
  } finally {
    await wA?.stop().catch(() => {});
    await wB?.stop().catch(() => {});
    await hub.close();
    sb.cleanup();
  }
});
