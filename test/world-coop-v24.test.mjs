import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DUO_DEFAULTS, DuoHubServer, DuoWorld, hashCoopParams, loadPendingIntents } from '../src/index.ts';

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SERVICE_DATE = '2026-12-27';

function createFakeHost() {
  const events = [];
  const deferred = [];
  return {
    events,
    deferred,
    host: {
      pushEvent: async (e) => {
        events.push(e);
        return { ...e, cursor: events.length, origin: 'external', contextDelivery: 'deliver' };
      },
      pushDeferred: (spec, opts) => { deferred.push({ spec, opts }); return deferred.length; },
      log: { info() {}, warn() {}, error() {} },
    },
  };
}

function projection(petId, petName) {
  const now = Date.now();
  return {
    petId, petName, updatedAtMs: now, updatedAtLocal: new Date(now).toISOString(),
    lifeCity: '兰州', townId: 'lanzhou', homeTier: 'old', lifeWeather: '晴', asleepUntil: '', isSleeping: false,
    cash: 9000, ownCash: 9000, allowanceCash: 500, vitals: {}, activityLabel: '在家', atHome: true,
    journeyPhase: 'home', journeyCity: '', journeyCityId: '', hotelTier: 'standard', journeyOnWay: '', journeySpent: 0,
    pzDangerActive: false, handoffQuietUntilMs: 0, ttsSpeakingUntilMs: 0, wakeTier: 'digest',
  };
}

function writeLifeFiles(dataDir, saveInstanceId) {
  const now = Date.now();
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'life-public.json'), JSON.stringify({
    updatedAtMs: now,
    localDateKey: SERVICE_DATE,
    coopCapabilities: { coopProtocolVersion: 2 },
    decorSampledAtMs: now - 500,
    publicDecor: [{ id: 'sofa_1', room: 'living_room', slot: 'furniture', name: '沙发' }],
    outfit: { dateKey: SERVICE_DATE },
  }), 'utf8');
  writeFileSync(join(dataDir, 'duo-coop-guard.json'), JSON.stringify({
    saveInstanceId, saveGeneration: 1, stateSeq: 50,
  }), 'utf8');
  writeFileSync(join(dataDir, 'duo-coop-receipts.json'), JSON.stringify({
    saveInstanceId, saveGeneration: 1, stateSeq: 50, receipts: [],
  }), 'utf8');
}

function makeWorld(hubDir, dataDir, botDir, petId, petName) {
  const fake = createFakeHost();
  const world = new DuoWorld({
    cfg: { ...DUO_DEFAULTS(), enabled: true, mode: 'local', hubDir, petId, petName, wakeTier: 'digest' },
    dataDir, botDir, packageDir: PKG_ROOT, repoRoot: PKG_ROOT, botName: petName, pollMs: 60_000,
  });
  return { world, ...fake };
}

const tool = (world, name) => world.tools().find((t) => t.name === name);
const readActions = (dataDir) => JSON.parse(readFileSync(join(dataDir, 'duo-coop-actions.json'), 'utf8'));
const writeReceipts = (dataDir, saveInstanceId, receipts) => {
  writeFileSync(join(dataDir, 'duo-coop-receipts.json'), JSON.stringify({
    saveInstanceId, saveGeneration: 1, stateSeq: 50, receipts,
  }), 'utf8');
};

function receiptForTicket(ticket, seq, status, extra = {}) {
  return {
    receiptSeq: seq,
    ticketId: ticket.ticketId,
    stage: ticket.stage,
    ...(ticket.opId ? { opId: ticket.opId } : {}),
    ...(ticket.preauthKey ? { preauthKey: ticket.preauthKey } : {}),
    ...(ticket.preauthId ? { preauthId: ticket.preauthId } : {}),
    executorRole: ticket.executor.executorRole,
    executorDuoId: ticket.executor.executorDuoId,
    executorSaveId: ticket.executor.executorSaveId,
    executorSaveGen: ticket.executor.executorSaveGen,
    status,
    ...extra,
  };
}

test('DuoWorld 本机协作桥：duo_household 建单→duo-coop-actions 票据/ACK/双端释放→duo-public 白名单→崩溃待决恢复封键', async () => {
  const base = mkdtempSync(join(tmpdir(), 'duo-world-coop-'));
  const hubDir = join(base, 'hub');
  const dataA = join(base, 'a', 'data');
  const botA = join(base, 'a', 'bot');
  const dataB = join(base, 'b', 'data');
  const botB = join(base, 'b', 'bot');
  mkdirSync(hubDir, { recursive: true });
  mkdirSync(botA, { recursive: true });
  mkdirSync(botB, { recursive: true });
  writeLifeFiles(dataA, 'saveA');
  writeLifeFiles(dataB, 'saveB');

  const server = new DuoHubServer(hubDir, 'peta', 'world-test-token');
  const now = Date.now();
  server.store.upsertPet(projection('peta', '小银鱼'));
  server.store.upsertPet(projection('petb', '克罗艾'));
  server.store.mutateLease('peta', 'peta', 'propose', { homeTier: 'old', townName: '兰州', splitRatio: 0.5 }, now);
  server.store.mutateLease('petb', 'petb', 'accept', {}, now + 10);
  const leaseId = server.store.leaseEngine.getActiveOrPendingLease().leaseId;
  const lockReceipt = { kind: 'lock_commit', leaseId, opId: `lock:${leaseId}`, amountCents: 0 };
  server.store.leaseEngine.ingestInstanceSync({ petId: 'peta', leaseReceipts: [lockReceipt], nowMs: now + 20 });
  server.store.leaseEngine.ingestInstanceSync({ petId: 'petb', leaseReceipts: [lockReceipt], nowMs: now + 30 });
  await server.start();

  const a = makeWorld(hubDir, dataA, botA, 'peta', '小银鱼');
  const b = makeWorld(hubDir, dataB, botB, 'petb', '克罗艾');
  try {
    await a.world.start(a.host);
    await b.world.start(b.host);
    await a.world.tick();
    await b.world.tick();
    // 两个 Duo 均登记了带 v2 能力与稳定档代的会话
    const meta = server.store.coopEngine.getHubMeta();
    assert.ok(server.store.coopEngine.getLatestSessionForPet('peta')?.saveInstanceId === 'saveA');
    assert.ok(server.store.coopEngine.getLatestSessionForPet('petb')?.saveInstanceId === 'saveB');

    // 发起 gift_roommate（1..100 整数元 ownCash）
    const res = await tool(a.world, 'duo_household').handler({
      action: 'gift_roommate', giftKind: 'cash', amount: 10, clientRequestId: 'world-gift-1', note: '请喝奶茶',
    });
    assert.equal(res.failed, undefined, res.text);
    assert.match(res.text, /已静默建立同居协作单/);

    const op = server.store.coopEngine.lookupOpByClientRequest('saveA', 1, 'world-gift-1');
    assert.ok(op);
    assert.equal(op.state, 'OUT_PENDING');
    assert.equal(op.trustedAmountCents, 1000);
    assert.equal(op.targetSaveId, 'saveB', '目标档代由 Hub 会话权威解析，绝不使用伪造默认值');
    assert.equal(op.leaseId, leaseId);

    // duo-coop-actions.json：发起方收到 preauth_spend + out 票（按 executor 过滤，不含目标方票）
    const actA1 = readActions(dataA);
    assert.equal(actA1.protocolVersion, 2);
    assert.equal(actA1.selfPetId, 'peta');
    assert.equal(actA1.reconcileHold, false);
    assert.ok(Array.isArray(actA1.ackedTicketIds) && Array.isArray(actA1.ackedSeqs));
    const spendA = actA1.tickets.find((t) => t.stage === 'preauth_spend' && t.executor.executorDuoId === 'peta');
    const outT = actA1.tickets.find((t) => t.stage === 'out' && t.opId === op.opId);
    assert.ok(spendA && outT, `发起方 actions 应包含 preauth_spend 与 out，实际=${JSON.stringify(actA1.tickets.map((t) => [t.stage, t.opId, t.executor.executorDuoId]))}`);
    assert.equal(spendA.executor.executorDuoId, 'peta');
    assert.ok(actA1.tickets.every((t) => t.executor.executorDuoId === 'peta'));

    // 模拟 Life 回执：preauth_spend committed → tick 上传并写 ACK 到 actions 文件
    writeReceipts(dataA, 'saveA', [receiptForTicket(spendA, 1, 'committed', { preauthId: 'world-pa-1' })]);
    await a.world.tick();
    const actA2 = readActions(dataA);
    assert.ok(actA2.ackedTicketIds.includes(spendA.ticketId), 'actions 文件必须回写已 ACK 回执供 Life 裁剪发件箱');
    assert.ok(actA2.ackedSeqs.includes(1));
    const linkA = server.store.coopEngine.listPreauthLinks(op.opId).find((l) => l.role === 'initiator');
    assert.equal(linkA.preauthId, 'world-pa-1');
    assert.equal(linkA.status, 'PREAUTHED');

    // out rejected → VOIDED → 双端各自收到 preauth_release（actions 按角色分投）
    writeReceipts(dataA, 'saveA', [receiptForTicket(outT, 2, 'rejected', { reason: 'funds_denied' })]);
    await a.world.tick();
    const actA3 = readActions(dataA);
    const relA = actA3.tickets.find((t) => t.opId === op.opId && t.stage === 'preauth_release');
    assert.ok(relA, '发起方 actions 应收到 initiator preauth_release');
    assert.equal(relA.executor.executorSaveId, 'saveA');
    assert.equal(relA.noRefundAssets, true);
    assert.ok(!actA3.tickets.some((t) => t.opId === op.opId && t.stage === 'refund'));
    await b.world.tick();
    const actB = readActions(dataB);
    const relB = actB.tickets.find((t) => t.opId === op.opId && t.stage === 'preauth_release');
    assert.ok(relB, '目标方 actions 应独立收到 target preauth_release');
    assert.equal(relB.executor.executorSaveId, 'saveB');
    assert.equal(relB.noRefundAssets, true);

    // duo-public.json 原子白名单：存在且无便签原文/无票据/携带协议版本与协作摘要
    assert.ok(existsSync(join(dataA, 'duo-public.json')));
    const pubA = JSON.parse(readFileSync(join(dataA, 'duo-public.json'), 'utf8'));
    assert.equal(pubA.protocolVersion, 2);
    assert.equal(pubA.schemaVersion, 1);
    assert.equal(pubA.selfPetId, 'peta');
    assert.equal(pubA.hubUuid, meta.hubUuid);
    assert.ok(Array.isArray(pubA.unreadFridgeNotes));
    assert.ok(!JSON.stringify(pubA).includes('请喝奶茶'), '协作 params/票据不得泄露到 duo-public.json');
    assert.ok(!JSON.stringify(pubA).includes('ticketId'));

    // 崩溃待决恢复：写 pending intent（预占后建单前崩溃）→ tick 查无原单 → 原子封键 + 双端释放票
    const clientRequestId = 'world-recover-1';
    const params = { careKind: 'medicine' };
    const paramsHash = hashCoopParams('care_sick', params);
    writeFileSync(join(dataA, 'duo-coop-pending-intents.json'), JSON.stringify({
      protocolVersion: 2, schemaVersion: 1, updatedAtMs: now, intents: [{
        originHubDir: resolve(hubDir), originHubUuid: meta.hubUuid, roomUuid: meta.roomUuid, roomGeneration: meta.roomGeneration,
        sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1, clientRequestId, actionType: 'care_sick', params, paramsHash,
        leaseId, initiatorDuoId: 'peta', initiatorSaveId: 'saveA', initiatorSaveGen: 1, targetDuoId: 'petb',
        trustedAmountCents: 2800, serviceDate: SERVICE_DATE, createdAtMs: now, updatedAtMs: now,
      }],
    }), 'utf8');
    writeReceipts(dataA, 'saveA', []);
    await a.world.tick();
    const sealedOp = server.store.coopEngine.lookupOpByClientRequest('saveA', 1, clientRequestId);
    assert.ok(sealedOp, '崩溃恢复应落封键墓碑');
    assert.equal(sealedOp.state, 'CREATE_SEALED');
    assert.equal(sealedOp.trustedAmountCents, 2800, '恢复封键沿用强制药价 2800 分');
    assert.equal(loadPendingIntents(dataA).length, 0, '封键完成应清理待决意图');
    const actA4 = readActions(dataA);
    const recRel = actA4.tickets.find((t) => t.stage === 'preauth_release' && t.sealProof && !t.opId);
    assert.ok(recRel, '封键后发起方 actions 收到无 opId 的释放票');
    assert.equal(recRel.sealProof.sealType, 'create_rejected_sealed');
    assert.equal(recRel.noRefundAssets, true);
    await b.world.tick();
    const actB2 = readActions(dataB);
    assert.ok(actB2.tickets.some((t) => t.stage === 'preauth_release' && t.sealProof && t.executor.executorSaveId === 'saveB'));

    // 非法参数在 Duo 侧即拒绝且不建单
    const bad = await tool(a.world, 'duo_household').handler({ action: 'care_sick', careKind: 'medicine', dishName: '热汤' });
    assert.equal(bad.failed, true);
    assert.match(bad.text, /互斥|校验失败/);
  } finally {
    await a.world.stop().catch(() => {});
    await b.world.stop().catch(() => {});
    await server.stop().catch(() => {});
    try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }); } catch {}
  }
});
