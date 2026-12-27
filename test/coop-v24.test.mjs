import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DuoHubStore } from '../src/hub-store.ts';
import {
  advanceSaveFloorDurable,
  batchCoopReceiptsForUpload,
  buildPreauthKey,
  CoopError,
  COOP_FROZEN_TIMEOUT_MS,
  COOP_OUT_TTL_MS,
  COOP_SAVE_FLOORS_FILE,
  commitSaveFloorConfirmed,
  findOversizedCoopReceipts,
  hashCoopParams,
  loadSaveFloorsFile,
  probeAndMergeLegacySaveFloors,
  stageSaveFloorPending,
  upsertPendingIntent,
  loadPendingIntents,
  withSqliteBusyRetry,
  writeDuoCoopActionsFile,
  writeDuoPublicFile,
} from '../src/coop-ops.ts';
import { sanitizeProjectionForCloud } from '../src/cloud-client.ts';

const SERVICE_DATE = '2026-12-27';
const OK_CAPS = { coopProtocolVersion: 2, supportsPreauth: true, supportsDualTrackAuth: true, supportsSaveFloor: true };
const FLOOR_OK = { mergedLegacyFloor: 0, legacyProofComplete: true, missingLegacyHubUuids: [] };

function agentProjection(petId, ownCash = 9000, over = {}) {
  return {
    petId,
    petName: petId,
    updatedAtMs: 1_800_000_000_000,
    updatedAtLocal: new Date(1_800_000_000_000).toISOString(),
    lifeCity: '兰州',
    townId: 'lanzhou',
    homeTier: 'old',
    lifeWeather: '晴',
    asleepUntil: '',
    isSleeping: false,
    cash: ownCash,
    ownCash,
    allowanceCash: 500,
    vitals: {},
    activityLabel: '在家',
    journeyPhase: 'home',
    journeyCity: '',
    journeyCityId: '',
    hotelTier: 'standard',
    journeyOnWay: '',
    journeySpent: 0,
    pzDangerActive: false,
    handoffQuietUntilMs: 0,
    ttsSpeakingUntilMs: 0,
    wakeTier: 'digest',
    duoCoopV2: true,
    serviceDate: SERVICE_DATE,
    atHome: true,
    ...over,
  };
}

function makeEnv(opts = {}) {
  const dir = opts.dir || mkdtempSync(join(tmpdir(), 'duo-coop-v24-'));
  const now = opts.now ?? 1_800_000_000_000;
  const store = new DuoHubStore(dir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
  const seedPet = (petId, nowMs = now, over = {}) => store.upsertPet(agentProjection(petId, 9000, { updatedAtMs: nowMs, updatedAtLocal: new Date(nowMs).toISOString(), ...over }));
  if (!opts.skipPets) {
    seedPet('pa', now);
    seedPet('pb', now);
  }
  if (!opts.skipLease) {
    store.mutateLease('pa', 'pa', 'propose', { homeTier: 'old', townName: '兰州', splitRatio: 0.5 }, now);
    store.mutateLease('pb', 'pb', 'accept', {}, now + 10);
    const leaseId = store.leaseEngine.getActiveOrPendingLease().leaseId;
    const receipt = { kind: 'lock_commit', leaseId, opId: `lock:${leaseId}`, amountCents: 0 };
    store.leaseEngine.ingestInstanceSync({ petId: 'pa', leaseReceipts: [receipt], nowMs: now + 20 });
    store.leaseEngine.ingestInstanceSync({ petId: 'pb', leaseReceipts: [receipt], nowMs: now + 30 });
  }
  const engine = store.coopEngine;
  const sessionA = opts.noSessions ? null : engine.registerSession({
    petId: 'pa', runtimeInstanceId: 'ra', dataDirHash: 'da', duoProtocolVersion: 2,
    lifeCapabilities: OK_CAPS, saveInstanceId: 'saveA', saveGeneration: 1, nowMs: now + 40,
  });
  const sessionB = opts.noSessions ? null : engine.registerSession({
    petId: 'pb', runtimeInstanceId: 'rb', dataDirHash: 'db', duoProtocolVersion: 2,
    lifeCapabilities: OK_CAPS, saveInstanceId: 'saveB', saveGeneration: 1, nowMs: now + 50,
  });
  const leaseId = store.leaseEngine.getActiveOrPendingLease()?.leaseId || '';
  return {
    dir, now, store, engine, sessionA, sessionB, leaseId, seedPet, _seq: {},
    close(keepDir = false) {
      try { store.close(); } catch {}
      if (!keepDir) {
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
      }
    },
  };
}

function allocSeq(env, saveId) {
  env._seq[saveId] = (env._seq[saveId] || 0) + 1;
  return env._seq[saveId];
}

function prepReq(now, over = {}) {
  return {
    clientRequestId: 'req-1',
    actionType: 'gift_roommate',
    params: { giftKind: 'cash', amount: 10 },
    serviceDate: SERVICE_DATE,
    currentServiceDate: SERVICE_DATE,
    initiatorSaveId: 'saveA',
    initiatorSaveGen: 1,
    targetDuoId: 'pb',
    trustedAmountCents: 1000,
    legacyFloorCheck: FLOOR_OK,
    reportedStateSeq: 10_000,
    nowMs: now,
    ...over,
  };
}

function preauthInput(slot) {
  return { preauthId: slot.preauthId || '', preauthKey: slot.preauthKey, role: slot.role, envelope: slot.envelope };
}

function createReq(now, prepared, over = {}) {
  return {
    clientRequestId: over.clientRequestId || 'req-1',
    actionType: prepared.initiator.envelope.actionType,
    params: over.params || { giftKind: 'cash', amount: 10 },
    serviceDate: prepared.serviceDate,
    currentServiceDate: prepared.serviceDate,
    initiatorSaveId: prepared.initiator.envelope.initiatorSaveId,
    initiatorSaveGen: prepared.initiator.envelope.initiatorSaveGen,
    targetDuoId: prepared.target.envelope.targetDuoId,
    targetSaveId: prepared.target.envelope.targetSaveId,
    targetSaveGen: prepared.target.envelope.targetSaveGen,
    trustedAmountCents: prepared.trustedAmountCents,
    initiatorPreauth: preauthInput(prepared.initiator),
    targetPreauth: preauthInput(prepared.target),
    legacyFloorCheck: FLOOR_OK,
    reportedStateSeq: 10_000,
    nowMs: now,
    ...over,
  };
}

function sync(env, session, saveId, saveGen, receipts = [], extra = {}) {
  const keepSeq = extra.keepSeq === true;
  const { keepSeq: _ks, ...rest } = extra;
  const normalized = keepSeq ? receipts : receipts.map((r) => ({ ...r, receiptSeq: allocSeq(env, saveId) }));
  return env.engine.syncReceipts(session, {
    saveInstanceId: saveId,
    saveGeneration: saveGen,
    reportedStateSeq: rest.reportedStateSeq ?? 10_000,
    currentServiceDate: SERVICE_DATE,
    receipts: normalized,
    legacyFloorCheck: Object.prototype.hasOwnProperty.call(rest, 'legacyFloorCheck') ? rest.legacyFloorCheck : FLOOR_OK,
    nowMs: rest.nowMs ?? env.now,
    ...rest,
  });
}

function receiptFor(ticket, session, saveId, saveGen, seq = 1, status = 'committed', extra = {}) {
  return {
    receiptSeq: seq,
    ticketId: ticket.ticketId,
    stage: ticket.stage,
    ...(ticket.opId ? { opId: ticket.opId } : {}),
    ...(ticket.preauthKey ? { preauthKey: ticket.preauthKey } : {}),
    ...(ticket.preauthId ? { preauthId: ticket.preauthId } : {}),
    executorRole: ticket.executor.executorRole,
    executorDuoId: ticket.executor.executorDuoId,
    executorSaveId: saveId,
    executorSaveGen: saveGen,
    status,
    ...extra,
  };
}

function findSpend(res, prep, role) {
  const slot = prep[role];
  return res.tickets.find((t) => t.stage === 'preauth_spend' && t.preauthKey === slot.preauthKey);
}

/** 两阶段第一步：prepare 后双端回传原档肯定预占，再重读 links 得到非空 preauthId。 */
function prepareBoth(env, over = {}, _seq = 1, extra = {}) {
  const nowMs = over.nowMs ?? env.now + 1000;
  const requestId = over.clientRequestId ?? `req-${Math.random().toString(36).slice(2, 10)}`;
  const req = prepReq(nowMs, { ...over, clientRequestId: requestId });
  const prep = env.engine.preparePreauth(env.sessionA, req);
  const sa = sync(env, env.sessionA, 'saveA', 1, [], { nowMs });
  const sb = sync(env, env.sessionB, 'saveB', 1, [], { nowMs });
  const ta = findSpend(sa, prep, 'initiator');
  const tb = findSpend(sb, prep, 'target');
  assert.ok(ta && tb, 'prepare 必须给双端各发 preauth_spend 票');
  const paId = extra.initiatorPreauthId || `pa-${requestId}`;
  const pbId = extra.targetPreauthId || `pb-${requestId}`;
  const aRes = sync(env, env.sessionA, 'saveA', 1, [
    receiptFor(ta, env.sessionA, 'saveA', 1, 1, 'committed', { preauthId: paId }),
  ], { nowMs });
  const bRes = sync(env, env.sessionB, 'saveB', 1, [
    receiptFor(tb, env.sessionB, 'saveB', 1, 1, 'committed', { preauthId: pbId }),
  ], { nowMs });
  assert.ok(aRes.ackedTicketIds.includes(ta.ticketId));
  assert.ok(bRes.ackedTicketIds.includes(tb.ticketId));
  const prepReady = env.engine.preparePreauth(env.sessionA, req);
  assert.equal(prepReady.initiator.preauthId, paId);
  assert.equal(prepReady.target.preauthId, pbId);
  return { req, prep: prepReady, first: prep, ta, tb, paId, pbId };
}

function createBoth(env, over = {}, seq = 1, extra = {}) {
  const p = prepareBoth(env, over, seq, extra);
  const res = env.engine.createOp(env.sessionA, createReq(p.req.nowMs, p.prep, {
    clientRequestId: p.req.clientRequestId,
    params: p.req.params,
    actionType: p.req.actionType,
    trustedAmountCents: p.req.trustedAmountCents,
    nowMs: p.req.nowMs + 5,
    ...(extra.createOver || {}),
  }));
  return { ...p, res, opId: res.op.opId, nowMs: p.req.nowMs + 5 };
}

function createWithPreauth(env, over = {}) {
  const nowMs = over.nowMs ?? env.now + 1000;
  const clientRequestId = over.clientRequestId ?? `req-${Math.random().toString(36).slice(2, 10)}`;
  const actionType = over.actionType || 'gift_roommate';
  const params = over.params || { giftKind: 'cash', amount: 10 };
  const trustedAmountCents = over.trustedAmountCents ?? (actionType === 'gift_roommate' && params.giftKind === 'cash' ? params.amount * 100 : 0);
  const serviceDate = over.serviceDate || SERVICE_DATE;
  const prepNow = {
    ...over, nowMs, clientRequestId, actionType, params, trustedAmountCents, serviceDate,
    currentServiceDate: over.currentServiceDate || serviceDate,
  };
  const p = prepareBoth(env, prepNow, over.seq ?? 1, over);
  const res = env.engine.createOp(env.sessionA, createReq(nowMs, p.prep, {
    clientRequestId, actionType, params, trustedAmountCents, serviceDate,
    currentServiceDate: over.currentServiceDate || serviceDate,
    legacyFloorCheck: over.createFloorCheck ?? FLOOR_OK,
    reportedStateSeq: over.createReportedStateSeq ?? 10_000,
    ...(over.externalDailyUsage ? { externalDailyUsage: over.externalDailyUsage } : {}),
    nowMs: nowMs + 5,
  }));
  return { ...p, res, op: res.op, opId: res.op.opId, nowMs: nowMs + 5 };
}

function assertReleaseTicketShape(ticket, role, expectedSaveId, expectedGen) {
  assert.ok(ticket, `应有 ${role} preauth_release 票`);
  assert.equal(ticket.stage, 'preauth_release');
  assert.equal(ticket.executor.executorRole, role);
  assert.equal(ticket.executor.executorSaveId, expectedSaveId);
  assert.equal(ticket.executor.executorSaveGen, expectedGen);
  assert.equal(ticket.noRefundAssets, true, '释放票绝不再退钱物');
}

test('两阶段建单：prepare 不建单不发执行票；双端真实 preauthId 齐备才在同一事务建单并发首张执行票', () => {
  const env = makeEnv();
  try {
    const prep = env.engine.preparePreauth(env.sessionA, prepReq(env.now));
    assert.equal(prep.initiator.role, 'initiator');
    assert.equal(prep.target.role, 'target');
    assert.equal(prep.initiator.envelope.trustedAmountCents, 1000);
    assert.equal(prep.initiator.envelope.targetSaveId, 'saveB');
    assert.equal(env.engine.lookupOpByClientRequest('saveA', 1, 'req-1'), null, 'prepare 后不得提前建单');
    const syncA = sync(env, env.sessionA, 'saveA', 1);
    assert.deepEqual(syncA.tickets.map((t) => t.stage), ['preauth_spend'], '未双确认前不得发 out');
    assert.deepEqual(syncA.tickets[0].params, { giftKind: 'cash', amount: 10 }, '预占票必须携带真实参数供重核');
    const spendA = findSpend(syncA, prep, 'initiator');
    const spendB = findSpend(sync(env, env.sessionB, 'saveB', 1), prep, 'target');

    const emptyCreate = createReq(env.now + 5, prep);
    assert.throws(() => env.engine.createOp(env.sessionA, emptyCreate), (e) => e instanceof CoopError && e.code === 'COOP_PREAUTH_NOT_CONFIRMED');
    assert.throws(() => env.engine.createOp(env.sessionA, { ...emptyCreate, initiatorPreauth: undefined }), (e) => e instanceof CoopError && e.code === 'COOP_PREAUTH_REQUIRED');

    sync(env, env.sessionA, 'saveA', 1, [receiptFor(spendA, env.sessionA, 'saveA', 1, 1, 'committed', { preauthId: 'pa-1' })]);
    assert.throws(() => env.engine.createOp(env.sessionA, emptyCreate), (e) => e instanceof CoopError && e.code === 'COOP_PREAUTH_NOT_CONFIRMED');
    sync(env, env.sessionB, 'saveB', 1, [receiptFor(spendB, env.sessionB, 'saveB', 1, 1, 'committed', { preauthId: 'pb-1' })]);
    const prepReady = env.engine.preparePreauth(env.sessionA, prepReq(env.now + 10));
    const created = env.engine.createOp(env.sessionA, createReq(env.now + 10, prepReady));
    assert.equal(created.created, true);
    assert.equal(created.op.state, 'OUT_PENDING');
    assert.equal(created.op.trustedAmountCents, 1000);
    const aTickets = sync(env, env.sessionA, 'saveA', 1).tickets.filter((t) => t.opId === created.op.opId);
    assert.ok(aTickets.some((t) => t.stage === 'out'), '双预占确认并建单后签发 out');
    assert.equal(env.engine.listPreauthLinks(created.op.opId).length, 2);

    const forgedReplay = env.engine.createOp(env.sessionA, createReq(env.now + 15, prepReady, {
      initiatorPreauth: { ...preauthInput(prepReady.initiator), preauthId: 'forged' },
    }));
    assert.equal(forgedReplay.created, false, '同请求已建单优先回放，不改写原 preauthId');
    const replay = env.engine.createOp(env.sessionA, createReq(env.now + 20, prepReady));
    assert.equal(replay.created, false);
    assert.equal(replay.op.opId, created.op.opId);
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now + 21, { params: { giftKind: 'cash', amount: 20 }, trustedAmountCents: 2000 })),
      /PREAUTH_CONFLICT|COOP_REQUEST_CONFLICT|LEASE_PREAUTH/,
    );
    const crossReplay = env.engine.createOp(env.sessionA, createReq(env.now + 22, prepReady, { currentServiceDate: '2026-12-28' }));
    assert.equal(crossReplay.created, false);
    assert.equal(crossReplay.op.opId, created.op.opId);
    // 同 ID 异代会话绝不能代撤/代封原档在途单
    const gen2A = env.engine.registerSession({
      petId: 'pa', runtimeInstanceId: 'ra-g2', dataDirHash: 'da', duoProtocolVersion: 2,
      lifeCapabilities: OK_CAPS, saveInstanceId: 'saveA', saveGeneration: 2, nowMs: env.now + 30,
    });
    assert.throws(() => env.engine.requestCancelOut(gen2A, created.op.opId), (e) => e instanceof CoopError && e.code === 'COOP_SAVE_GEN_MISMATCH');
    assert.throws(
      () => env.engine.sealCreateKey(gen2A, {
        sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1, clientRequestId: 'other-gen',
        actionType: 'gift_roommate', paramsHash: prepReady.initiator.envelope.paramsHash, leaseId: env.leaseId,
        initiatorDuoId: 'pa', initiatorSaveId: 'saveA', initiatorSaveGen: 1,
        targetDuoId: 'pb', targetSaveId: 'saveB', targetSaveGen: 1, trustedAmountCents: 1000,
        originDateKey: SERVICE_DATE, legacyFloorCheck: FLOOR_OK, reportedStateSeq: 10_000, nowMs: env.now + 31,
      }),
      (e) => e instanceof CoopError && e.code === 'COOP_SAVE_GEN_MISMATCH',
    );
  } finally {
    env.close();
  }
});

test('迟到预占拒绝不吞补偿：未执行→VOIDED+释放；已发 out 未扣→撤销核对；已扣→原托管退款；互助已实工→保留实工', () => {
  const env = makeEnv();
  try {
    const a = createWithPreauth(env, { clientRequestId: 'late-a', nowMs: env.now + 100 });
    const outA = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === a.opId);
    assert.ok(outA, '已签发 out');
    const denied = sync(env, env.sessionA, 'saveA', 1, [{
      ticketId: a.ta.ticketId, receiptSeq: 1, stage: 'preauth_spend', preauthKey: a.prep.initiator.preauthKey,
      executorRole: 'initiator', executorDuoId: 'pa', executorSaveId: 'saveA', executorSaveGen: 1,
      status: 'rejected', reason: 'late_denial',
    }]);
    assert.ok(denied.ackedTicketIds.includes(a.ta.ticketId));
    assert.equal(env.engine.getOpById(a.opId).state, 'OUT_CANCEL_PENDING');
    const cancelOut = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'cancel_out' && t.opId === a.opId);
    assert.ok(cancelOut);
    const outRes = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(outA, env.sessionA, 'saveA', 1, 1, 'committed', {
        escrowPayload: { kind: 'cash', yuan: 10, bucket: 'own' }, escrowDigest: 'd10',
      }),
    ]);
    assert.ok(outRes.ackedTicketIds.includes(outA.ticketId));
    assert.equal(env.engine.getOpById(a.opId).state, 'REFUND_PENDING');
    const refund = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'refund' && t.opId === a.opId);
    assert.ok(refund);
    assert.deepEqual(refund.escrowPayload, { kind: 'cash', yuan: 10, bucket: 'own' });
    assert.equal(refund.escrowDigest, 'd10');

    const b = createWithPreauth(env, {
      clientRequestId: 'late-b', nowMs: env.now + 200, actionType: 'share_meal', params: { itemId: 'dish-b' }, trustedAmountCents: 0,
    });
    const outB = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === b.opId);
    sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(outB, env.sessionA, 'saveA', 1, 1, 'committed', {
        escrowPayload: { kind: 'cash', yuan: 10, bucket: 'own' }, escrowDigest: 'd10-b',
      }),
    ]);
    const inB = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'in' && t.opId === b.opId);
    assert.ok(inB);
    sync(env, env.sessionB, 'saveB', 1, [receiptFor(inB, env.sessionB, 'saveB', 1, 1, 'rejected', { reason: 'daily_limit', code: 'COOP_DAILY_LIMIT' })]);
    assert.equal(env.engine.getOpById(b.opId).state, 'REFUND_PENDING');
    const refundB = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'refund' && t.opId === b.opId);
    assert.equal(refundB.escrowDigest, 'd10-b');

    const h = createWithPreauth(env, {
      clientRequestId: 'help-late', nowMs: env.now + 300, actionType: 'help_farm', params: {}, trustedAmountCents: 0,
    });
    const inH = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'in' && t.opId === h.opId);
    assert.ok(inH);
    sync(env, env.sessionB, 'saveB', 1, [receiptFor(inH, env.sessionB, 'saveB', 1, 1, 'committed', { workDoneCount: 1 })]);
    assert.equal(env.engine.getOpById(h.opId).state, 'REWARD_PENDING');
    sync(env, env.sessionA, 'saveA', 1, [{
      ticketId: h.ta.ticketId, receiptSeq: 1, stage: 'preauth_spend', preauthKey: h.prep.initiator.preauthKey,
      executorRole: 'initiator', executorDuoId: 'pa', executorSaveId: 'saveA', executorSaveGen: 1,
      status: 'rejected', reason: 'late_source_denial',
    }]);
    const opH = env.engine.getOpById(h.opId);
    assert.equal(opH.state, 'REWARD_PENDING');
    assert.equal(opH.workDoneCount, 1, '已完成的 1 次实工不得被迟到拒绝抹掉');

    const c = createWithPreauth(env, {
      clientRequestId: 'late-c', nowMs: env.now + 400, actionType: 'share_meal', params: { itemId: 'dish-c' }, trustedAmountCents: 0,
    });
    const outC = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === c.opId);
    sync(env, env.sessionA, 'saveA', 1, [{
      ticketId: c.ta.ticketId, receiptSeq: 1, stage: 'preauth_spend', preauthKey: c.prep.initiator.preauthKey,
      executorRole: 'initiator', executorDuoId: 'pa', executorSaveId: 'saveA', executorSaveGen: 1,
      status: 'rejected', reason: 'late_denial',
    }]);
    const cancelC = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'cancel_out' && t.opId === c.opId);
    sync(env, env.sessionA, 'saveA', 1, [receiptFor(cancelC, env.sessionA, 'saveA', 1, 1, 'cancelled_sealed')]);
    assert.equal(env.engine.getOpById(c.opId).state, 'VOIDED');
    assert.equal(outC.stage, 'out');
    const relA = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'preauth_release' && t.opId === c.opId);
    const relB = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'preauth_release' && t.opId === c.opId);
    assertReleaseTicketShape(relA, 'initiator', 'saveA', 1);
    assertReleaseTicketShape(relB, 'target', 'saveB', 1);
  } finally {
    env.close();
  }
});

test('托管原件与票根权威：错载荷/错摘要/空托管/错票/错上下文/释放 rejected 均不清票不终态', () => {
  const env = makeEnv();
  try {
    const a = createWithPreauth(env, { clientRequestId: 'esc', nowMs: env.now + 100 });
    const out = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === a.opId);
    const noEscrow = sync(env, env.sessionA, 'saveA', 1, [receiptFor(out, env.sessionA, 'saveA', 1, 1, 'committed')]);
    assert.equal(noEscrow.ackedTicketIds.includes(out.ticketId), false);
    assert.equal(env.engine.getOpById(a.opId).state, 'OUT_PENDING');
    for (const bad of [
      { originHubUuid: 'other-hub' }, { roomUuid: 'other-room' }, { roomGeneration: 99 }, { leaseId: 'other-lease' }, { serviceDate: '2025-01-01' },
    ]) {
      const r = sync(env, env.sessionA, 'saveA', 1, [receiptFor(out, env.sessionA, 'saveA', 1, 1, 'committed', {
        escrowPayload: { kind: 'cash', yuan: 10, bucket: 'own' }, escrowDigest: 'd10', ...bad,
      })]);
      assert.equal(r.ackedTicketIds.includes(out.ticketId), false);
      assert.equal(env.engine.getOpById(a.opId).state, 'OUT_PENDING');
    }
    sync(env, env.sessionA, 'saveA', 1, [receiptFor(out, env.sessionA, 'saveA', 1, 1, 'committed', {
      escrowPayload: { kind: 'cash', yuan: 10, bucket: 'own' }, escrowDigest: 'd10',
    })]);
    assert.equal(env.engine.getOpById(a.opId).state, 'IN_PENDING');
    const inT = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'in' && t.opId === a.opId);
    sync(env, env.sessionB, 'saveB', 1, [receiptFor(inT, env.sessionB, 'saveB', 1, 1, 'rejected', {
      escrowPayload: { kind: 'cash', yuan: 99, bucket: 'own' }, escrowDigest: 'd99', reason: 'target_reject',
    })]);
    assert.equal(env.engine.getOpById(a.opId).state, 'REFUND_PENDING');
    const refund = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'refund' && t.opId === a.opId);
    assert.deepEqual(refund.escrowPayload, { kind: 'cash', yuan: 10, bucket: 'own' });
    assert.equal(refund.escrowDigest, 'd10');
    assert.equal(refund.trustedAmountCents, 1000);
    const badRef = sync(env, env.sessionA, 'saveA', 1, [receiptFor(refund, env.sessionA, 'saveA', 1, 1, 'committed', { escrowDigest: 'third-digest' })]);
    assert.equal(badRef.ackedTicketIds.includes(refund.ticketId), false);
    assert.equal(env.engine.getOpById(a.opId).state, 'REFUND_PENDING');
    const okRef = sync(env, env.sessionA, 'saveA', 1, [receiptFor(refund, env.sessionA, 'saveA', 1, 1, 'committed', { escrowDigest: 'd10' })]);
    assert.ok(okRef.ackedTicketIds.includes(refund.ticketId));
    assert.equal(env.engine.getOpById(a.opId).state, 'REFUNDED');
    const relA = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'preauth_release' && t.opId === a.opId);
    const relB = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'preauth_release' && t.opId === a.opId);
    assertReleaseTicketShape(relA, 'initiator', 'saveA', 1);
    assertReleaseTicketShape(relB, 'target', 'saveB', 1);
    const rejRel = sync(env, env.sessionA, 'saveA', 1, [receiptFor(relA, env.sessionA, 'saveA', 1, 1, 'rejected', { reason: 'not yet' })]);
    assert.equal(rejRel.ackedTicketIds.includes(relA.ticketId), false);
    assert.ok(sync(env, env.sessionA, 'saveA', 1).tickets.some((t) => t.ticketId === relA.ticketId), '释放票必须重投至真正 ACK');
    sync(env, env.sessionA, 'saveA', 1, [receiptFor(relA, env.sessionA, 'saveA', 1, 1, 'acked')]);
    assert.ok(!sync(env, env.sessionA, 'saveA', 1).tickets.some((t) => t.ticketId === relA.ticketId));
    const conflict = sync(env, env.sessionA, 'saveA', 1, [receiptFor(refund, env.sessionA, 'saveA', 1, 1, 'rejected')]);
    assert.equal(conflict.ackedTicketIds.includes(refund.ticketId), false);
    assert.equal(env.engine.getOpById(a.opId).state, 'REFUNDED');
  } finally {
    env.close();
  }
});

test('预占映射/回执绑定：错票同 seq、同 seq 异票、refund 同批去重、escrow_release rejected 不清票', () => {
  const env = makeEnv();
  try {
    const a = createWithPreauth(env, { clientRequestId: 'bind', nowMs: env.now + 100 });
    const out = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === a.opId);
    const wrongTicket = sync(env, env.sessionA, 'saveA', 1, [{
      ticketId: out.ticketId, receiptSeq: 50, stage: 'preauth_spend', preauthKey: a.prep.initiator.preauthKey,
      executorRole: 'initiator', executorDuoId: 'pa', executorSaveId: 'saveA', executorSaveGen: 1,
      status: 'committed', preauthId: 'forged-preauth',
    }]);
    assert.equal(wrongTicket.ackedTicketIds.length, 0);
    assert.equal(env.engine.getOpById(a.opId).state, 'OUT_PENDING');
    const escrow = { kind: 'cash', yuan: 10, bucket: 'own' };
    const sameSeq = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(out, env.sessionA, 'saveA', 1, 60, 'committed', { escrowPayload: escrow, escrowDigest: 'd10' }),
      { ...receiptFor(out, env.sessionA, 'saveA', 1, 60, 'committed', { escrowPayload: escrow, escrowDigest: 'd10' }), ticketId: 'other-ticket' },
    ], { keepSeq: true });
    assert.deepEqual(sameSeq.ackedReceipts, [{ ticketId: out.ticketId, receiptSeq: 60 }]);
    assert.equal(sameSeq.rejectedReceipts.length, 1);
    assert.equal(sameSeq.rejectedReceipts[0].code, 'COOP_RECEIPT_SEQ_CONFLICT');
    const inT = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'in' && t.opId === a.opId);
    sync(env, env.sessionB, 'saveB', 1, [receiptFor(inT, env.sessionB, 'saveB', 1, 1, 'rejected', { reason: 'no' })]);
    const refund = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'refund' && t.opId === a.opId);
    const dup = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(refund, env.sessionA, 'saveA', 1, 1, 'committed', { escrowDigest: 'd10' }),
      receiptFor(out, env.sessionA, 'saveA', 1, 1, 'committed', { escrowPayload: escrow, escrowDigest: 'd10' }),
    ]);
    assert.equal(dup.ackedReceipts.length, 2);
    assert.equal(env.engine.getOpById(a.opId).state, 'REFUNDED');

    const g = createWithPreauth(env, { clientRequestId: 'esc-rel', nowMs: env.now + 200 });
    const outG = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === g.opId);
    sync(env, env.sessionA, 'saveA', 1, [receiptFor(outG, env.sessionA, 'saveA', 1, 1, 'committed', {
      escrowPayload: { kind: 'cash', yuan: 10, bucket: 'own' }, escrowDigest: 'dg',
    })]);
    const inG = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'in' && t.opId === g.opId);
    sync(env, env.sessionB, 'saveB', 1, [receiptFor(inG, env.sessionB, 'saveB', 1, 1, 'committed', { escrowDigest: 'dg' })]);
    assert.equal(env.engine.getOpById(g.opId).state, 'APPLIED');
    const erel = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'escrow_release' && t.opId === g.opId);
    assert.ok(erel);
    const rejEr = sync(env, env.sessionA, 'saveA', 1, [receiptFor(erel, env.sessionA, 'saveA', 1, 1, 'rejected')]);
    assert.equal(rejEr.ackedTicketIds.includes(erel.ticketId), false);
    assert.ok(sync(env, env.sessionA, 'saveA', 1).tickets.some((t) => t.ticketId === erel.ticketId));
    sync(env, env.sessionA, 'saveA', 1, [receiptFor(erel, env.sessionA, 'saveA', 1, 1, 'committed')]);
    assert.ok(!sync(env, env.sessionA, 'saveA', 1).tickets.some((t) => t.ticketId === erel.ticketId));
  } finally {
    env.close();
  }
});

test('主档/水位：缺证隔离、回执越序号冻结且异端/旧回执不能解冻、损坏登记表拒放行、历史库只读不直写', () => {
  const env = makeEnv();
  try {
    const noProof = sync(env, env.sessionA, 'saveA', 1, [], { legacyFloorCheck: undefined });
    assert.equal(noProof.reconcileHold, true);
    assert.equal(noProof.ackedTicketIds.length, 0);
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now, { legacyFloorCheck: undefined })),
      (e) => e instanceof CoopError && e.code === 'COOP_RECONCILE_HOLD',
    );
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now, { reportedStateSeq: -1 })),
      (e) => e instanceof CoopError && e.code === 'COOP_RECONCILE_HOLD',
    );
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now, { legacyFloorCheck: { ...FLOOR_OK, legacyProofComplete: false, missingLegacyHubUuids: ['old'] } })),
      (e) => e instanceof CoopError && e.code === 'COOP_RECONCILE_HOLD',
    );
    // 干净同步解除此前缺证同步登记的隔离，再继续后续回退冻结用例
    assert.equal(sync(env, env.sessionA, 'saveA', 1, []).reconcileHold, false);

    const a = createWithPreauth(env, { clientRequestId: 'floor-hold', nowMs: env.now + 100 });
    const out = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === a.opId);
    const held = sync(env, env.sessionA, 'saveA', 1, [receiptFor(out, env.sessionA, 'saveA', 1, 9, 'rejected')], { reportedStateSeq: 8, keepSeq: true });
    assert.equal(held.reconcileHold, true);
    assert.equal(held.ackedTicketIds.length, 0);
    assert.equal(held.tickets.length, 0);
    assert.equal(env.engine.getOpById(a.opId).state, 'FROZEN_RECONCILE');
    const bEmpty = sync(env, env.sessionB, 'saveB', 1, []);
    assert.equal(bEmpty.ackedTicketIds.length, 0);
    assert.equal(env.engine.getOpById(a.opId).state, 'FROZEN_RECONCILE');
    const bReject = sync(env, env.sessionB, 'saveB', 1, [{
      ticketId: 'whatever', receiptSeq: 1, stage: 'preauth_spend', preauthKey: buildPreauthKey({
        originHubUuid: env.engine.getHubMeta().hubUuid, sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1,
        clientRequestId: 'floor-hold', role: 'target',
      }),
      executorRole: 'target', executorDuoId: 'pb', executorSaveId: 'saveB', executorSaveGen: 1,
      status: 'rejected', reason: 'peer tries',
    }]);
    assert.equal(bReject.ackedTicketIds.length, 0);
    assert.equal(env.engine.getOpById(a.opId).state, 'FROZEN_RECONCILE');
    assert.ok(!sync(env, env.sessionB, 'saveB', 1).tickets.some((t) => t.opId === a.opId), '冻结单不再投递票');
    const stillHeld = sync(env, env.sessionA, 'saveA', 1, [], { reportedStateSeq: 8 });
    assert.equal(stillHeld.reconcileHold, true);
    assert.equal(env.engine.getOpById(a.opId).state, 'FROZEN_RECONCILE');
    const recovered = sync(env, env.sessionA, 'saveA', 1, [], { reportedStateSeq: 9 });
    assert.equal(recovered.reconcileHold, false);
    assert.equal(env.engine.getOpById(a.opId).state, 'OUT_PENDING');

    const dir2 = mkdtempSync(join(tmpdir(), 'duo-coop-floor-'));
    writeFileSync(join(dir2, COOP_SAVE_FLOORS_FILE), '{');
    assert.equal(loadSaveFloorsFile(dir2).corrupt, true);
    const probe = probeAndMergeLegacySaveFloors({
      dataDir: dir2, currentHubUuid: 'hub-x', currentHubDir: dir2, saveInstanceId: 's', saveGeneration: 1, nowMs: env.now,
    });
    assert.equal(probe.legacyProofComplete, false);
    assert.equal(probe.registryCorrupt, true);
    assert.throws(() => stageSaveFloorPending({ dataDir: dir2, hubDir: dir2, hubUuid: 'hub-x', saveInstanceId: 's', saveGeneration: 1, seq: 3 }));
    assert.throws(() => commitSaveFloorConfirmed({ dataDir: dir2, hubDir: dir2, hubUuid: 'hub-x', saveInstanceId: 's', saveGeneration: 1, seq: 3 }));
    rmSync(dir2, { recursive: true, force: true });

    const dir3 = mkdtempSync(join(tmpdir(), 'duo-coop-floor2-'));
    const oldDir = join(dir3, 'oldhub');
    const newDir = join(dir3, 'newhub');
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(newDir, { recursive: true });
    const oldStore = new DuoHubStore(oldDir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
    const oldMeta = oldStore.coopEngine.getHubMeta();
    oldStore.close();
    const db = new DatabaseSync(join(oldDir, 'duo-hub.sqlite'));
    db.prepare('INSERT OR REPLACE INTO duo_coop_save_floors (save_instance_id, save_generation, origin_hub_uuid, min_receipt_seq, pending_floor_seq, updated_at_ms) VALUES (?,?,?,?,?,?)')
      .run('saveX', 1, oldMeta.hubUuid, 8, 0, env.now);
    db.close();
    stageSaveFloorPending({ dataDir: dir3, hubDir: newDir, hubUuid: 'hub-new', saveInstanceId: 'saveX', saveGeneration: 1, seq: 9 });
    commitSaveFloorConfirmed({ dataDir: dir3, hubDir: newDir, hubUuid: 'hub-new', saveInstanceId: 'saveX', saveGeneration: 1, seq: 9 });
    const f = loadSaveFloorsFile(dir3);
    const rec = f.saves['saveX:1'];
    rec.hubs[oldMeta.hubUuid] = { hubUuid: oldMeta.hubUuid, hubDir: oldDir, confirmedFloor: 9, pendingFloor: 0, lastVerifiedAtMs: env.now };
    writeFileSync(join(dir3, COOP_SAVE_FLOORS_FILE), JSON.stringify(f));
    const probe3 = probeAndMergeLegacySaveFloors({
      dataDir: dir3, currentHubUuid: 'hub-new', currentHubDir: newDir, saveInstanceId: 'saveX', saveGeneration: 1, nowMs: env.now,
    });
    assert.equal(probe3.legacyProofComplete, false);
    assert.ok(probe3.needsRepairLegacyHubUuids.includes(oldMeta.hubUuid));
    const dbCheck = new DatabaseSync(join(oldDir, 'duo-hub.sqlite'), { readOnly: true });
    const row = dbCheck.prepare('SELECT min_receipt_seq m FROM duo_coop_save_floors WHERE save_instance_id=?').get('saveX');
    dbCheck.close();
    assert.equal(row.m, 8, 'Duo 绝不直接写历史 SQLite');
    rmSync(dir3, { recursive: true, force: true });

    const dir4 = mkdtempSync(join(tmpdir(), 'duo-coop-floor3-'));
    let hooks = 0;
    advanceSaveFloorDurable({
      dataDir: dir4, hubDir: dir4, hubUuid: 'h', saveInstanceId: 's', saveGeneration: 1, newConfirmedSeq: 5,
      writeHubFloor: () => { hooks += 1; }, hooks: { onAfterFileWrite: () => { hooks += 10; }, onBeforeAck: () => { hooks += 100; } },
    });
    assert.equal(hooks, 111);
    rmSync(dir4, { recursive: true, force: true });
  } finally {
    env.close();
  }
});

test('能力/档代/同城居家/服务日：缺子能力硬拒、降级拒建、第三餐不被 Hub 拒、跨日拒首次建单、跨库外部日额', () => {
  const env = makeEnv();
  try {
    const badSession = env.engine.registerSession({
      petId: 'pa', runtimeInstanceId: 'ra2', dataDirHash: 'da', duoProtocolVersion: 2,
      lifeCapabilities: { coopProtocolVersion: 2, supportsPreauth: false, supportsDualTrackAuth: false, supportsSaveFloor: false },
      saveInstanceId: 'saveA', saveGeneration: 1, nowMs: env.now + 60,
    });
    assert.throws(
      () => env.engine.preparePreauth(badSession, prepReq(env.now + 61)),
      (e) => e instanceof CoopError && /CAP_MISSING/.test(e.code),
    );
    const okA = env.engine.registerSession({
      petId: 'pa', runtimeInstanceId: 'ra', dataDirHash: 'da', duoProtocolVersion: 2,
      lifeCapabilities: OK_CAPS, saveInstanceId: 'saveA', saveGeneration: 1, nowMs: env.now + 70,
    });
    env.engine.registerSession({
      petId: 'pb', runtimeInstanceId: 'rb2', dataDirHash: 'db', duoProtocolVersion: 2,
      lifeCapabilities: { coopProtocolVersion: 2, supportsPreauth: true, supportsDualTrackAuth: true, supportsSaveFloor: false },
      saveInstanceId: 'saveB', saveGeneration: 1, nowMs: env.now + 71,
    });
    assert.throws(
      () => env.engine.preparePreauth(okA, prepReq(env.now + 72)),
      (e) => e instanceof CoopError && /CAP_MISSING/.test(e.code),
    );
    env.engine.registerSession({
      petId: 'pb', runtimeInstanceId: 'rb', dataDirHash: 'db', duoProtocolVersion: 2,
      lifeCapabilities: OK_CAPS, saveInstanceId: 'saveB', saveGeneration: 1, nowMs: env.now + 74,
    });

    env.seedPet('pb', env.now + 75, { townId: 'chengdu', lifeCity: '成都' });
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now + 76, { actionType: 'help_farm', params: {}, trustedAmountCents: 0 })),
      (e) => e instanceof CoopError && /COOP_CITY_MISMATCH/.test(e.code),
    );
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now + 77, { actionType: 'share_meal', params: { itemId: 'd1' }, trustedAmountCents: 0 })),
      (e) => e instanceof CoopError && /COOP_CITY_MISMATCH/.test(e.code),
    );
    env.seedPet('pb', env.now + 78, { townId: 'lanzhou', lifeCity: '兰州', atHome: false, journeyPhase: 'traveling' });
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now + 79, { actionType: 'help_pet', params: {}, trustedAmountCents: 0 })),
      (e) => e instanceof CoopError && /COOP_TARGET_NOT_AT_HOME/.test(e.code),
    );
    env.seedPet('pb', env.now + 80, { townId: 'lanzhou', lifeCity: '兰州', atHome: true, journeyPhase: 'home' });

    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now + 81, { clientRequestId: 'cross', serviceDate: '2026-12-26', currentServiceDate: SERVICE_DATE })),
      (e) => e instanceof CoopError && e.code === 'COOP_CROSS_DAY_EXPIRED',
    );

    createWithPreauth(env, { clientRequestId: 'g1', nowMs: env.now + 900, seq: 1 });
    for (let i = 1; i <= 3; i += 1) {
      const r = createWithPreauth(env, {
        clientRequestId: `plate${i}`, nowMs: env.now + 1000 + i * 50,
        actionType: 'share_meal', params: { itemId: `dish${i}` }, trustedAmountCents: 0,
      });
      assert.equal(r.op.actionType, 'share_meal');
    }
    assert.throws(
      () => createWithPreauth(env, { clientRequestId: 'g2', nowMs: env.now + 2100 }),
      (e) => e instanceof CoopError && e.code === 'COOP_DAILY_LIMIT',
    );

    const env2 = makeEnv({ dir: mkdtempSync(join(tmpdir(), 'duo-coop-newhub-')) });
    try {
      const ext = [{ originHubUuid: 'other-hub', saveInstanceId: 'saveB', saveGeneration: 1, serviceDate: SERVICE_DATE, bucket: 'gift_roommate_in', opId: 'old-op' }];
      assert.throws(
        () => createWithPreauth(env2, { clientRequestId: 'g-ext', nowMs: env2.now + 50, externalDailyUsage: ext }),
        (e) => e instanceof CoopError && e.code === 'COOP_DAILY_LIMIT',
      );
      const extSame = [{ originHubUuid: env2.engine.getHubMeta().hubUuid, saveInstanceId: 'saveB', saveGeneration: 1, serviceDate: SERVICE_DATE, bucket: 'gift_roommate_in', opId: 'old-op' }];
      const ok = createWithPreauth(env2, { clientRequestId: 'g-same', nowMs: env2.now + 100, externalDailyUsage: extSame });
      assert.equal(ok.op.actionType, 'gift_roommate');
    } finally {
      env2.close();
    }

    const h1 = hashCoopParams('care_sick', { careKind: 'medicine', expectedSickEpisodeId: 'ILL-1' });
    const h2 = hashCoopParams('care_sick', { careKind: 'medicine', expectedSickEpisodeId: 'ILL-2' });
    assert.notEqual(h1, h2);
  } finally {
    env.close();
  }
});

test('ACK 成对映射/分批/超大回执可感知、封键与释放、SQLITE_BUSY 重试、云端白名单脱敏与公开文件白名单', async () => {
  const env = makeEnv();
  try {
    const a = createWithPreauth(env, { clientRequestId: 'ack', nowMs: env.now + 100 });
    const out = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === a.opId);
    const escrow = { kind: 'cash', yuan: 10, bucket: 'own' };
    const res = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(out, env.sessionA, 'saveA', 1, 70, 'committed', { escrowPayload: escrow, escrowDigest: 'd10' }),
      { ...receiptFor(out, env.sessionA, 'saveA', 1, 71, 'committed', { escrowPayload: escrow, escrowDigest: 'd10' }), ticketId: 'dup-ticket' },
    ], { keepSeq: true });
    assert.deepEqual(res.ackedReceipts, [{ ticketId: out.ticketId, receiptSeq: 70 }]);
    const dirA = mkdtempSync(join(tmpdir(), 'duo-act-'));
    writeDuoCoopActionsFile(dirA, {
      hubMeta: env.engine.getHubMeta(), selfPetId: 'pa', tickets: [], effectiveFloor: 70, reconcileHold: false,
      ackedReceipts: res.ackedReceipts,
    });
    const act = JSON.parse(readFileSync(join(dirA, 'duo-coop-actions.json'), 'utf8'));
    assert.deepEqual(act.ackedReceipts, [{ ticketId: out.ticketId, receiptSeq: 70 }]);
    assert.deepEqual(act.ackedTicketIds, [out.ticketId]);
    assert.deepEqual(act.ackedSeqs, [70]);
    rmSync(dirA, { recursive: true, force: true });

    const bigBase = { saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 10_000 };
    const rows = Array.from({ length: 200 }, (_, i) => ({
      ticketId: `t-${i}`, receiptSeq: i + 1, stage: 'preauth_spend', status: 'acked', reason: '模拟'.repeat(390),
    }));
    const batches = batchCoopReceiptsForUpload(rows, bigBase);
    assert.ok(batches.length >= 2);
    for (const b of batches) {
      const bytes = Buffer.byteLength(JSON.stringify({ ...bigBase, receipts: b }));
      assert.ok(bytes <= 180 * 1024, `batch ${bytes} must <= 180KiB`);
    }
    const huge = [{ ticketId: 'huge', receiptSeq: 1, stage: 'preauth_spend', status: 'acked', reason: 'x'.repeat(270000) }];
    assert.equal(findOversizedCoopReceipts(huge, bigBase).length, 1);

    const dir = mkdtempSync(join(tmpdir(), 'duo-coop-seal-'));
    const env2 = makeEnv({ dir });
    try {
      const prep = env2.engine.preparePreauth(env2.sessionA, prepReq(env2.now, { clientRequestId: 'sealme' }));
      const sealReq = {
        sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1, clientRequestId: 'sealme',
        actionType: 'gift_roommate', paramsHash: prep.initiator.envelope.paramsHash, leaseId: env2.leaseId,
        initiatorDuoId: 'pa', initiatorSaveId: 'saveA', initiatorSaveGen: 1,
        targetDuoId: 'pb', targetSaveId: 'saveB', targetSaveGen: 1,
        trustedAmountCents: 1000, originDateKey: SERVICE_DATE, reason: 'test_seal',
        legacyFloorCheck: FLOOR_OK, reportedStateSeq: 10_000, nowMs: env2.now + 5,
      };
      const sealed = env2.engine.sealCreateKey(env2.sessionA, sealReq);
      assert.equal(sealed.sealed, true);
      assert.equal(sealed.releaseTickets.length, 2);
      assert.ok(sealed.releaseTickets.every((t) => !t.opId && t.stage === 'preauth_release' && t.noRefundAssets === true));
      env2.engine.registerSession({
        petId: 'pb', runtimeInstanceId: 'rb', dataDirHash: 'db', duoProtocolVersion: 2,
        lifeCapabilities: OK_CAPS, saveInstanceId: 'saveB', saveGeneration: 2, nowMs: env2.now + 10,
      });
      assert.throws(
        () => env2.engine.sealCreateKey(env2.sessionB, { ...sealReq, clientRequestId: 'other', targetDuoId: 'pb', targetSaveId: 'saveB', targetSaveGen: 2 }),
        (e) => e instanceof CoopError && /COOP_FORBIDDEN|COOP_SAVE_GEN_MISMATCH|COOP_PREAUTH/.test(e.code),
      );
      const prepped = prepareBoth(env2, { clientRequestId: 'seal-conflict', nowMs: env2.now + 20 });
      env2.engine.createOp(env2.sessionA, createReq(env2.now + 25, prepped.prep, { clientRequestId: 'seal-conflict' }));
      const sealConflict = env2.engine.sealCreateKey(env2.sessionA, {
        ...sealReq, clientRequestId: 'seal-conflict', paramsHash: prepped.prep.initiator.envelope.paramsHash,
      });
      assert.equal(sealConflict.sealed, false, '封键与建单原子互斥：已建单只能回放原单不得封键');
      assert.equal(sealConflict.alreadyCreated, true);
      assert.equal(sealConflict.op?.opId, env2.engine.lookupOpByClientRequest('saveA', 1, 'seal-conflict')?.opId);
    } finally {
      env2.close();
    }

    let tries = 0;
    assert.equal(withSqliteBusyRetry(() => { tries += 1; if (tries < 3) throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' }); return 42; }, 5), 42);
    assert.equal(tries, 3);

    const proj = agentProjection('pa', 500);
    const clean = sanitizeProjectionForCloud(proj);
    assert.equal(clean.petId, 'pa');
    assert.equal(clean.townId, 'lanzhou');
    assert.equal(clean.duoCoopV2, undefined, '内部协议能力位不向云端外泄');
    assert.equal(clean.serviceDate, undefined);

    const pubDir = mkdtempSync(join(tmpdir(), 'duo-pub-'));
    writeDuoPublicFile(pubDir, {
      protocolVersion: 2, schemaVersion: 1, updatedAtMs: env.now, mode: 'local', selfPetId: 'pa', partnerPetId: 'pb',
      unreadFridgeNotes: [{ noteId: 'n1', targetPetId: 'pa', eligible: true, authorKind: 'human', createdAtMs: env.now, expiresAtMs: env.now + 3600_000 }],
      partnerSick: null,
      digests: { latestDigestId: 1, pendingSecondCount: 0, items: [] },
      pendingCoopOps: [],
    });
    const rawPub = readFileSync(join(pubDir, 'duo-public.json'), 'utf8');
    assert.ok(!rawPub.includes('PRIVATE'));
    assert.match(rawPub, /expiresAtMs/);
    rmSync(pubDir, { recursive: true, force: true });
  } finally {
    env.close();
  }
});

test('超时与 7 天冻结：OUT 超时必先置 in_never_published，7 天后冻结且异端不能解冻', () => {
  const env = makeEnv();
  try {
    const a = createWithPreauth(env, { clientRequestId: 'frz', nowMs: env.now + 100 });
    const out = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === a.opId);
    assert.ok(out);
    const afterTtl = env.now + 100 + COOP_OUT_TTL_MS + 1000;
    const r1 = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: afterTtl });
    assert.equal(env.engine.getOpById(a.opId).state, 'OUT_CANCEL_PENDING');
    assert.equal(env.engine.getOpById(a.opId).inNeverPublished, true);
    const cOut = r1.tickets.find((t) => t.stage === 'cancel_out' && t.opId === a.opId);
    assert.ok(cOut);
    sync(env, env.sessionA, 'saveA', 1, [], { nowMs: afterTtl + COOP_FROZEN_TIMEOUT_MS + 1000 });
    const frozen = env.engine.getOpById(a.opId);
    assert.equal(frozen.state, 'FROZEN_RECONCILE');
    assert.equal(frozen.frozenFromState, 'OUT_CANCEL_PENDING');
    sync(env, env.sessionB, 'saveB', 1, []);
    assert.equal(env.engine.getOpById(a.opId).state, 'FROZEN_RECONCILE');
  } finally {
    env.close();
  }
});

test('第三轮回归：双端隔离暂停、同序号相反回执显式冲突、缺实工数不当零工、冻结坏核对保留原因', () => {
  const env = makeEnv();
  try {
    // 1) 目标方隔离时：双端预占已批准也不得建单/封键；恢复后按逐方闭合放行
    const prepHold = prepareBoth(env, { clientRequestId: 'hold-partner', nowMs: env.now + 50 });
    const heldB = sync(env, env.sessionB, 'saveB', 1, [], { localHoldReason: 'Life 侧隔离' });
    assert.equal(heldB.reconcileHold, true);
    assert.throws(
      () => env.engine.createOp(env.sessionA, createReq(prepHold.req.nowMs, prepHold.prep, { clientRequestId: 'hold-partner' })),
      (e) => e instanceof CoopError && e.code === 'COOP_RECONCILE_HOLD',
    );
    assert.throws(
      () => env.engine.sealCreateKey(env.sessionA, {
        sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1, clientRequestId: 'hold-partner',
        actionType: 'gift_roommate', paramsHash: prepHold.prep.initiator.envelope.paramsHash, leaseId: env.leaseId,
        initiatorDuoId: 'pa', initiatorSaveId: 'saveA', initiatorSaveGen: 1,
        targetDuoId: 'pb', targetSaveId: 'saveB', targetSaveGen: 1, trustedAmountCents: 1000,
        originDateKey: SERVICE_DATE, legacyFloorCheck: FLOOR_OK, reportedStateSeq: 10_000, nowMs: env.now + 60,
      }),
      (e) => e instanceof CoopError && e.code === 'COOP_RECONCILE_HOLD',
    );
    // 目标恢复干净同步后允许建单
    const unheldB = sync(env, env.sessionB, 'saveB', 1, []);
    assert.equal(unheldB.reconcileHold, false);
    const createdHold = env.engine.createOp(env.sessionA, createReq(prepHold.req.nowMs, prepHold.prep, { clientRequestId: 'hold-partner' }));
    assert.equal(createdHold.created, true);
    const outHold = sync(env, env.sessionA, 'saveA', 1).tickets.find((t) => t.stage === 'out' && t.opId === createdHold.op.opId);
    assert.ok(outHold);

    // 2) 同票同序号已确认 committed 后改为 rejected：不得幂等 ACK，保留终态并显式记录冲突
    const paid = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(outHold, env.sessionA, 'saveA', 1, 50, 'committed', {
        escrowPayload: { kind: 'cash', yuan: 10, bucket: 'own' }, escrowDigest: 'd50',
      }),
    ], { keepSeq: true });
    assert.ok(paid.ackedReceipts.some((p) => p.receiptSeq === 50));
    const inT = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'in' && t.opId === createdHold.op.opId);
    sync(env, env.sessionB, 'saveB', 1, [receiptFor(inT, env.sessionB, 'saveB', 1, 50, 'committed', { escrowDigest: 'd50' })], { keepSeq: true });
    assert.equal(env.engine.getOpById(createdHold.op.opId).state, 'APPLIED');
    const conflicting = sync(env, env.sessionA, 'saveA', 1, [receiptFor(outHold, env.sessionA, 'saveA', 1, 50, 'rejected')], { keepSeq: true });
    assert.equal(conflicting.ackedTicketIds.length, 0);
    assert.equal(conflicting.rejectedReceipts[0]?.code, 'COOP_RECEIPT_CONFLICT');
    assert.equal(env.engine.getOpById(createdHold.op.opId).state, 'APPLIED');
    assert.match(String(env.engine.getOpById(createdHold.op.opId).frozenEvidence?.conflict || ''), /terminal_APPLIED/);

    // 3) 互助已确认 committed 但缺 workDoneCount：不得当零工 VOIDED，保持 IN_PENDING 并拒收回执
    const h = createWithPreauth(env, {
      clientRequestId: 'work-missing', nowMs: env.now + 500, actionType: 'help_farm', params: {}, trustedAmountCents: 0,
    });
    const helpIn = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'in' && t.opId === h.opId);
    const noWork = sync(env, env.sessionB, 'saveB', 1, [receiptFor(helpIn, env.sessionB, 'saveB', 1, 1, 'committed')]);
    assert.equal(noWork.ackedTicketIds.length, 0);
    assert.equal(noWork.rejectedReceipts[0]?.code, 'COOP_WORK_COUNT_MISSING');
    assert.equal(env.engine.getOpById(h.opId).state, 'IN_PENDING');
    // 补齐实工数后可正常入账发奖
    const withWork = sync(env, env.sessionB, 'saveB', 1, [receiptFor(helpIn, env.sessionB, 'saveB', 1, 2, 'committed', { workDoneCount: 1 })]);
    assert.equal(withWork.ackedTicketIds.length, 1);
    assert.equal(env.engine.getOpById(h.opId).state, 'REWARD_PENDING');

    // 4) 冻结态收到摘要不一致的迟到 in 结果：不确认、不退出冻结、原冻结原因/原阶段保留
    const t = createWithPreauth(env, { clientRequestId: 'frozen-bad-in', nowMs: env.now + 800, actionType: 'share_meal', params: { itemId: 'dish-x' }, trustedAmountCents: 0 });
    const tout = sync(env, env.sessionA, 'saveA', 1).tickets.find((x) => x.stage === 'out' && x.opId === t.opId);
    sync(env, env.sessionA, 'saveA', 1, [receiptFor(tout, env.sessionA, 'saveA', 1, 1, 'committed', {
      escrowPayload: { kind: 'cash', yuan: 10, bucket: 'own' }, escrowDigest: 'df',
    })]);
    const tin = sync(env, env.sessionB, 'saveB', 1).tickets.find((x) => x.stage === 'in' && x.opId === t.opId);
    const afterExpire = env.now + 800 + COOP_OUT_TTL_MS + 3000;
    sync(env, env.sessionB, 'saveB', 1, [], { nowMs: afterExpire });
    assert.equal(env.engine.getOpById(t.opId).state, 'IN_CANCEL_PENDING');
    const frozenAt = afterExpire + COOP_FROZEN_TIMEOUT_MS + 1000;
    sync(env, env.sessionB, 'saveB', 1, [], { nowMs: frozenAt });
    const frozenBefore = env.engine.getOpById(t.opId);
    assert.equal(frozenBefore.state, 'FROZEN_RECONCILE');
    assert.equal(frozenBefore.frozenFromState, 'IN_CANCEL_PENDING');
    const badLate = sync(env, env.sessionB, 'saveB', 1, [
      receiptFor(tin, env.sessionB, 'saveB', 1, 1, 'already_applied', { escrowDigest: 'different' }),
    ], { nowMs: frozenAt + 10 });
    assert.equal(badLate.ackedTicketIds.length, 0);
    const frozenAfter = env.engine.getOpById(t.opId);
    assert.equal(frozenAfter.state, 'FROZEN_RECONCILE');
    assert.equal(frozenAfter.frozenFromState, 'IN_CANCEL_PENDING');
    assert.equal(frozenAfter.frozenEvidence?.kind, 'stale_timeout');
  } finally {
    env.close();
  }
});

test('第三轮回归：历史库 pending_sync 未确认先隔离、登记表结构残缺按损坏、跨库外部奖励上限与病次必填', () => {
  const env = makeEnv();
  try {
    // 历史库存在未确认落盘（pending_sync）→ 任何新库不得复用该序号
    const dir = mkdtempSync(join(tmpdir(), 'duo-pending-sync-'));
    const oldDir = join(dir, 'oldhub');
    const newDir = join(dir, 'newhub');
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(newDir, { recursive: true });
    const oldStore = new DuoHubStore(oldDir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
    const oldMeta = oldStore.coopEngine.getHubMeta();
    oldStore.close();
    const db = new DatabaseSync(join(oldDir, 'duo-hub.sqlite'));
    db.prepare('INSERT INTO duo_coop_pending_sync (pending_id, session_token, pet_id, save_instance_id, save_generation, reported_state_seq, receipts_json, now_ms, created_at_ms, expires_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('ps_test', 'tok', 'pa', 'saveX', 1, 9, JSON.stringify([{ receiptSeq: 9 }]), env.now, env.now, env.now + 120_000);
    db.close();
    writeFileSync(join(dir, COOP_SAVE_FLOORS_FILE), JSON.stringify({
      protocolVersion: 2, schemaVersion: 1, updatedAtMs: env.now,
      saves: {
        'saveX:1': {
          saveInstanceId: 'saveX', saveGeneration: 1, globalConfirmedFloor: 8, pendingFloor: 0, updatedAtMs: env.now,
          hubs: { [oldMeta.hubUuid]: { hubUuid: oldMeta.hubUuid, hubDir: oldDir, confirmedFloor: 8, pendingFloor: 0, lastVerifiedAtMs: env.now } },
        },
      },
    }));
    const probe = probeAndMergeLegacySaveFloors({
      dataDir: dir, currentHubUuid: 'hub-new', currentHubDir: newDir, saveInstanceId: 'saveX', saveGeneration: 1, nowMs: env.now,
    });
    assert.equal(probe.legacyProofComplete, false);
    assert.ok((probe.unconfirmedLegacyHubUuids || []).includes(oldMeta.hubUuid));
    assert.equal(probe.needsRepairLegacyHubUuids?.length || 0, 0, 'pending_sync 不得被 HTTP floor-sync 越权清掉');
    rmSync(dir, { recursive: true, force: true });

    // 登记表结构残缺（空 saves / 缺 hubs / 嵌套异常）一律 corrupt，不当无历史初装
    for (const bad of [
      JSON.stringify({ protocolVersion: 2, schemaVersion: 1, saves: {} }),
      JSON.stringify({ protocolVersion: 2, schemaVersion: 1, saves: { 'a:1': { saveInstanceId: 'a', saveGeneration: 1, globalConfirmedFloor: 0, pendingFloor: 0 } } }),
      JSON.stringify({ protocolVersion: 2, schemaVersion: 1, saves: { 'a:1': { saveInstanceId: 'a', saveGeneration: 1, globalConfirmedFloor: 0, pendingFloor: 0, hubs: { h: { confirmedFloor: 0 } } } } }),
    ]) {
      const d = mkdtempSync(join(tmpdir(), 'duo-reg-bad-'));
      writeFileSync(join(d, COOP_SAVE_FLOORS_FILE), bad);
      assert.equal(loadSaveFloorsFile(d).corrupt, true);
      rmSync(d, { recursive: true, force: true });
    }

    // care_sick 无期望病次不得建票
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now + 100, {
        clientRequestId: 'care-no-ep', actionType: 'care_sick', params: { careKind: 'medicine' }, trustedAmountCents: 2800,
      })),
      (e) => e instanceof CoopError && e.code === 'COOP_SICK_EPISODE_MISSING',
    );

    // 跨库外部奖励占用：已 3 奖时第 4 次合法实工免发第四奖（APPLIED + reward_capped，无 reward 票）
    const ext = [1, 2, 3].map((i) => ({
      originHubUuid: 'old-hub', saveInstanceId: 'saveA', saveGeneration: 1, serviceDate: SERVICE_DATE,
      bucket: 'helper_reward', opId: `old-rew-${i}`,
    }));
    const fourth = createWithPreauth(env, {
      clientRequestId: 'fourth-cap', nowMs: env.now + 200, actionType: 'help_farm', params: {}, trustedAmountCents: 0, externalDailyUsage: ext,
    });
    const in4 = sync(env, env.sessionB, 'saveB', 1).tickets.find((t) => t.stage === 'in' && t.opId === fourth.opId);
    sync(env, env.sessionB, 'saveB', 1, [receiptFor(in4, env.sessionB, 'saveB', 1, 1, 'committed', { workDoneCount: 1 })]);
    const op4 = env.engine.getOpById(fourth.opId);
    assert.equal(op4.state, 'APPLIED');
    assert.equal(op4.rewardCapped, true);
    assert.ok(!sync(env, env.sessionA, 'saveA', 1).tickets.some((t) => t.stage === 'reward' && t.opId === fourth.opId));
  } finally {
    env.close();
  }
});

test('第三轮回归：对端同步上报的外部日额占用入库并对另一发起方生效（换室友/换库）', () => {
  const env = makeEnv();
  try {
    // B 通过 sync 上报旧库同日已收赠礼 1 次（不依赖 A 本地 usage 文件）
    const bReport = sync(env, env.sessionB, 'saveB', 1, [], {
      externalDailyUsage: [{
        originHubUuid: 'other-old-hub', saveInstanceId: 'saveB', saveGeneration: 1, serviceDate: SERVICE_DATE,
        bucket: 'gift_roommate_in', opId: 'old-gift-op',
      }],
    });
    assert.equal(bReport.reconcileHold, false);
    assert.throws(
      () => createWithPreauth(env, { clientRequestId: 'new-sender-gift', nowMs: env.now + 50 }),
      (e) => e instanceof CoopError && e.code === 'COOP_DAILY_LIMIT',
    );
    // 目标换日（投影目标服务日变化）后可接受新请求；由另一 New env 模拟不同 target projection date
    const env2 = makeEnv({ dir: mkdtempSync(join(tmpdir(), 'duo-ext-nextday-')) });
    try {
      sync(env2, env2.sessionB, 'saveB', 1, [], {
        externalDailyUsage: [{
          originHubUuid: 'other-old-hub', saveInstanceId: 'saveB', saveGeneration: 1, serviceDate: SERVICE_DATE,
          bucket: 'gift_roommate_in', opId: 'old-gift-op',
        }],
      });
      env2.seedPet('pb', env2.now + 60, { serviceDate: '2026-12-28' });
      const ok = createWithPreauth(env2, { clientRequestId: 'next-day-gift', nowMs: env2.now + 100 });
      assert.equal(ok.op.actionType, 'gift_roommate');
    } finally {
      env2.close();
    }
  } finally {
    env.close();
  }
});

test('第四轮回归：意图首记锁定不可改写字段；originCreatedAtMs 仅用于首建票据/映射/单时间且非法值夹紧', () => {
  const env = makeEnv();
  const dir = mkdtempSync(join(tmpdir(), 'duo-intent-lock-'));
  try {
    const hash = hashCoopParams('gift_roommate', { giftKind: 'cash', amount: 10 });
    const base = {
      originHubUuid: 'hub-1', originHubDir: dir, roomUuid: 'room-1', roomGeneration: 3,
      sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1, clientRequestId: 'req-lock',
      actionType: 'gift_roommate', params: { giftKind: 'cash', amount: 10 },
      paramsHash: hash, leaseId: 'lease-orig', initiatorDuoId: 'pa', initiatorSaveId: 'saveA', initiatorSaveGen: 1,
      targetDuoId: 'pb', trustedAmountCents: 1000, serviceDate: SERVICE_DATE,
      createdAtMs: 1_700_000_000_000, updatedAtMs: 1_700_000_000_000,
      attempts: 1, lastAttemptAtMs: 1_700_000_000_000,
    };
    upsertPendingIntent(dir, base);
    upsertPendingIntent(dir, {
      ...base,
      actionType: 'share_meal', params: { giftKind: 'cash', amount: 99 }, paramsHash: 'forged', trustedAmountCents: 9900,
      leaseId: 'lease-new', initiatorDuoId: 'px', targetDuoId: 'px', targetSaveId: 'saveX', targetSaveGen: 9,
      serviceDate: '2026-12-28', createdAtMs: 1_800_000_000_000, updatedAtMs: 1_800_000_000_000,
      attempts: 2, lastAttemptAtMs: 1_800_000_000_000, lastError: 'retry',
    });
    let list = loadPendingIntents(dir);
    assert.equal(list.length, 1);
    assert.equal(list[0].createdAtMs, 1_700_000_000_000, '首次发起时点锁定');
    assert.deepEqual(list[0].params, { giftKind: 'cash', amount: 10 });
    assert.equal(list[0].paramsHash, hash);
    assert.equal(list[0].trustedAmountCents, 1000);
    assert.equal(list[0].leaseId, 'lease-orig');
    assert.equal(list[0].initiatorDuoId, 'pa');
    assert.equal(list[0].targetDuoId, 'pb');
    assert.equal(list[0].serviceDate, SERVICE_DATE);
    assert.equal(list[0].actionType, 'gift_roommate');
    assert.equal(list[0].attempts, 2, '投递元数据可更新');
    assert.equal(list[0].lastAttemptAtMs, 1_800_000_000_000);
    // 空字段允许补齐（targetSaveId 原先未落库），已落库字段不允许改写
    assert.equal(list[0].targetSaveId, 'saveX', '空字段首次补齐允许');
    upsertPendingIntent(dir, { ...base, targetSaveId: 'saveB', targetSaveGen: 1, preauthId: 'pa-1', createdAtMs: 1_900_000_000_000 });
    list = loadPendingIntents(dir);
    assert.equal(list[0].targetSaveId, 'saveX', '已补齐字段同样锁定');
    assert.equal(list[0].targetSaveGen, 9);
    assert.equal(list[0].preauthId, 'pa-1', '空 preauthId 允许补齐');
    assert.equal(list[0].createdAtMs, 1_700_000_000_000);
    upsertPendingIntent(dir, { ...base, targetSaveId: 'saveY', preauthId: 'pa-2', leaseId: 'lease-x' });
    list = loadPendingIntents(dir);
    assert.equal(list[0].preauthId, 'pa-1', '已补齐 preauthId 不允许改写');
    assert.equal(list[0].leaseId, 'lease-orig');

    const origin = env.now + 100;
    const lateNow = origin + 6000;
    const req = prepReq(lateNow, { clientRequestId: 'req-origin', originCreatedAtMs: origin });
    const prep = env.engine.preparePreauth(env.sessionA, req);
    const tA = findSpend(prep, prep, 'initiator');
    const tB = findSpend(prep, prep, 'target');
    assert.ok(tA && tB);
    assert.equal(tA.createdAtMs, origin);
    assert.equal(tB.createdAtMs, origin);
    for (const key of [prep.initiator.preauthKey, prep.target.preauthKey]) {
      const row = env.store.db.prepare('SELECT created_at_ms FROM duo_coop_preauth_links WHERE preauth_key=?').get(key);
      assert.equal(row.created_at_ms, origin, '预占映射落首次发起时点');
    }
    const outboxBefore = env.store.db.prepare("SELECT created_at_ms, payload_json FROM duo_coop_stage_outbox WHERE stage='preauth_spend' ORDER BY rowid").all();
    assert.equal(outboxBefore.length, 2);
    for (const r of outboxBefore) {
      assert.equal(r.created_at_ms, origin);
      assert.equal(JSON.parse(r.payload_json).createdAtMs, origin);
    }
    // 同键重试（已有票未确认）：票据内容/时间不变
    const retryNow = origin + 9000;
    const prepRetry = env.engine.preparePreauth(env.sessionA, prepReq(retryNow, { clientRequestId: 'req-origin', originCreatedAtMs: retryNow }));
    const outboxRetry = env.store.db.prepare("SELECT created_at_ms, payload_json FROM duo_coop_stage_outbox WHERE stage='preauth_spend' ORDER BY rowid").all();
    assert.deepEqual(outboxRetry, outboxBefore, '同键重试不改已有预占票');
    assert.equal(prepRetry.tickets.find((t) => t.stage === 'preauth_spend').createdAtMs, origin);

    // 非法/未来 originCreatedAtMs 夹紧到 nowMs，绝不写入未来时间
    const clampNow = origin + 20000;
    const prepClamp = env.engine.preparePreauth(env.sessionA, prepReq(clampNow, { clientRequestId: 'req-clamp', originCreatedAtMs: origin + 999_999_999 }));
    const clampTicket = prepClamp.tickets.find((t) => t.stage === 'preauth_spend');
    assert.equal(clampTicket.createdAtMs, clampNow);
    const prepZero = env.engine.preparePreauth(env.sessionA, prepReq(clampNow + 500, { clientRequestId: 'req-zero', originCreatedAtMs: -5 }));
    assert.equal(prepZero.tickets.find((t) => t.stage === 'preauth_spend').createdAtMs, clampNow + 500);

    // 双端确认后按原发起时点建单
    const syncA = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: origin + 10_000 });
    const syncB = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: origin + 10_001 });
    const spendA = findSpend(syncA, prep, 'initiator');
    const spendB = findSpend(syncB, prep, 'target');
    assert.ok(spendA && spendB);
    sync(env, env.sessionA, 'saveA', 1, [receiptFor(spendA, env.sessionA, 'saveA', 1, 1, 'committed', { preauthId: 'pa-origin' })], { nowMs: origin + 10_002 });
    sync(env, env.sessionB, 'saveB', 1, [receiptFor(spendB, env.sessionB, 'saveB', 1, 1, 'committed', { preauthId: 'pb-origin' })], { nowMs: origin + 10_003 });
    const createNow = origin + 20_000;
    const prepReady = env.engine.preparePreauth(env.sessionA, prepReq(createNow, { clientRequestId: 'req-origin', originCreatedAtMs: origin }));
    const res = env.engine.createOp(env.sessionA, createReq(createNow, prepReady, {
      clientRequestId: 'req-origin', params: req.params, actionType: req.actionType,
      trustedAmountCents: req.trustedAmountCents, originCreatedAtMs: origin,
    }));
    assert.equal(res.created, true);
    const opRow = env.store.db.prepare("SELECT created_at_ms, updated_at_ms FROM duo_coop_ops WHERE client_request_id='req-origin'").get();
    assert.equal(opRow.created_at_ms, origin, '建单创建时间沿用首次发起时点');
    assert.equal(opRow.updated_at_ms, createNow, '更新时间仍用当前时间');
    assert.equal(res.op.createdAtMs, origin);
    const outT = res.tickets.find((t) => t.stage === 'out');
    assert.ok(outT);
    assert.equal(outT.createdAtMs, origin);
    const outRow = env.store.db.prepare('SELECT created_at_ms FROM duo_coop_stage_outbox WHERE ticket_id=?').get(outT.ticketId);
    assert.equal(outRow.created_at_ms, origin);
    const outPayload = JSON.parse(env.store.db.prepare('SELECT payload_json FROM duo_coop_stage_outbox WHERE ticket_id=?').get(outT.ticketId).payload_json);
    assert.equal(outPayload.createdAtMs, origin);
    // 建单重放不改原单时间
    const replay = env.engine.createOp(env.sessionA, createReq(createNow + 9999, prepReady, {
      clientRequestId: 'req-origin', params: req.params, actionType: req.actionType,
      trustedAmountCents: req.trustedAmountCents, originCreatedAtMs: createNow + 9999, nowMs: createNow + 9999,
    }));
    assert.equal(replay.created, false);
    assert.equal(env.store.db.prepare("SELECT created_at_ms FROM duo_coop_ops WHERE client_request_id='req-origin'").get().created_at_ms, origin);
  } finally {
    try { env.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('第五轮回归：旧 outbox 迁移标记投递史未知；已发布 in 失效走目标核对不直退；确认覆盖才清 pending_sync；旧异常 VOIDED 实扣留证隔离', () => {
  // 1) 旧表缺 delivered_at_ms/delivery_unknown：迁移后旧 out/in 行标记投递史未知（不可当未交付撤销）
  const oldDir = mkdtempSync(join(tmpdir(), 'duo-old-outbox-'));
  try {
    const db0 = new DatabaseSync(join(oldDir, 'duo-hub.sqlite'));
    db0.exec(`CREATE TABLE duo_coop_stage_outbox (
      ticket_id TEXT PRIMARY KEY, op_id TEXT, stage TEXT NOT NULL,
      executor_role TEXT NOT NULL, executor_duo_id TEXT NOT NULL, executor_save_id TEXT NOT NULL,
      executor_save_gen INTEGER NOT NULL, preauth_key TEXT, payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
    )`);
    db0.prepare("INSERT INTO duo_coop_stage_outbox (ticket_id, op_id, stage, executor_role, executor_duo_id, executor_save_id, executor_save_gen, preauth_key, payload_json, status, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .run('in_legacy', 'op_legacy', 'in', 'target', 'pb', 'saveB', 1, 'pk', '{}', 'PENDING', 100, 100);
    db0.close();
    const storeOld = new DuoHubStore(oldDir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
    try {
      const row = storeOld.db.prepare('SELECT delivered_at_ms, delivery_unknown FROM duo_coop_stage_outbox WHERE ticket_id=?').get('in_legacy');
      assert.equal(row.delivery_unknown, 1, '旧表行投递史未知必须保守标记');
      assert.equal(row.delivered_at_ms, null);
      const col = storeOld.db.prepare('PRAGMA table_info(duo_coop_stage_outbox)').all().map((c) => c.name);
      assert.ok(col.includes('delivered_at_ms') && col.includes('delivery_unknown'));
    } finally {
      storeOld.close();
    }
  } finally {
    rmSync(oldDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  const env = makeEnv();
  try {
    // 2) 已发布 in 且票未被标记投递：失租后只进 IN_CANCEL_PENDING，不直退；目标持久封票后才 REFUND_PENDING
    const created = createWithPreauth(env, { clientRequestId: 'pub-in-hold', nowMs: env.now + 1000 });
    const opId = created.op.opId;
    env.store.db.prepare("UPDATE duo_coop_ops SET state='IN_PENDING', in_published_at_ms=?, out_deadline_ms=?, in_deadline_ms=?, escrow_payload_json=?, escrow_digest=? WHERE op_id=?")
      .run(env.now + 1500, env.now + 2000, env.now + 900000, JSON.stringify({ kind: 'money', amountCents: 1000, purpose: 'gift_cash' }), 'pub-digest', opId);
    env.store.db.prepare("UPDATE duo_coop_stage_outbox SET status='PENDING', delivered_at_ms=NULL, delivery_unknown=0 WHERE op_id=? AND stage='in'").run(opId);
    // 让租约失效（模拟退租）
    const leaseDb = env.store.db;
    leaseDb.prepare("UPDATE shared_leases SET status='DISSOLVED' WHERE lease_id=?").run(env.leaseId);
    const resHold = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 2000 });
    void resHold;
    let op = env.engine.getOpById(opId);
    assert.equal(op.state, 'IN_CANCEL_PENDING', '已发布 in 不得因 delivered 为空直接退款，先撤回核对');
    const cancelIn = env.store.db.prepare("SELECT status FROM duo_coop_stage_outbox WHERE op_id=? AND stage='cancel_in'").get(opId);
    assert.ok(cancelIn, '应下发目标 cancel_in 封票票');
    const refundEarly = env.store.db.prepare("SELECT ticket_id FROM duo_coop_stage_outbox WHERE op_id=? AND stage='refund'").get(opId);
    assert.equal(refundEarly, undefined, '目标持久证明前不得发退款票');
    // 目标回 cancelled_sealed 后才转退款核对
    const cinPayload = JSON.parse(env.store.db.prepare("SELECT payload_json FROM duo_coop_stage_outbox WHERE op_id=? AND stage='cancel_in'").get(opId).payload_json);
    const bSync = sync(env, env.sessionB, 'saveB', 1, [receiptFor(cinPayload, env.sessionB, 'saveB', 1, 2, 'cancelled_sealed')], { nowMs: env.now + 2100 });
    assert.ok(bSync.ackedTicketIds.includes(cinPayload.ticketId), JSON.stringify(bSync));
    op = env.engine.getOpById(opId);
    assert.equal(op.state, 'REFUND_PENDING');
    assert.ok(env.store.db.prepare("SELECT ticket_id FROM duo_coop_stage_outbox WHERE op_id=? AND stage='refund'").get(opId));

    // 3) pending_sync 仅在逐票身份/指纹/水位均覆盖时清理；空轮询也收敛；未证实或超时不得删
    const hubUuid = env.engine.getHubMeta().hubUuid;
    const rc = { receiptSeq: 9, ticketId: 't9', stage: 'reward', status: 'committed', opId: 'op9', executorRole: 'initiator', executorDuoId: 'pa', executorSaveId: 'saveA', executorSaveGen: 1 };
    const fp = env.engine.receiptAckFingerprintInTx(rc);
    env.store.db.prepare('INSERT INTO duo_coop_receipt_acks (save_instance_id, save_generation, receipt_seq, ticket_id, acked_at_ms, status, fingerprint) VALUES (?,?,?,?,?,?,?)')
      .run('saveA', 1, 9, 't9', env.now, 'committed', fp);
    env.store.db.prepare('INSERT INTO duo_coop_save_floors (save_instance_id, save_generation, origin_hub_uuid, min_receipt_seq, pending_floor_seq, updated_at_ms) VALUES (?,?,?,?,?,?) ON CONFLICT(save_instance_id, save_generation, origin_hub_uuid) DO UPDATE SET min_receipt_seq=excluded.min_receipt_seq, updated_at_ms=excluded.updated_at_ms')
      .run('saveA', 1, hubUuid, 10, 0, env.now);
    const insPending = (id, token, seq, receipts) => env.store.db.prepare('INSERT INTO duo_coop_pending_sync (pending_id, session_token, pet_id, save_instance_id, save_generation, reported_state_seq, receipts_json, now_ms, created_at_ms, expires_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, token, 'pa', 'saveA', 1, seq, JSON.stringify(receipts), env.now, env.now, env.now - 1000);
    insPending('ps_covered', 'old-session', 9, [rc]);
    insPending('ps_unproven', 'old-session2', 9, [{ ...rc, ticketId: 't9-forged' }]);
    insPending('ps_highseq', 'old-session3', 11, []);
    const syncRes = env.engine.syncReceipts(env.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 10, currentServiceDate: SERVICE_DATE,
      receipts: [], legacyFloorCheck: FLOOR_OK, nowMs: env.now + 2200,
    });
    assert.equal(syncRes.reconcileHold, false);
    const remaining = env.store.db.prepare('SELECT pending_id FROM duo_coop_pending_sync ORDER BY pending_id').all().map((r) => r.pending_id);
    assert.deepEqual(remaining, ['ps_highseq', 'ps_unproven'], '覆盖的旧预览被清除；指纹不符/超水位未证实项不得凭超时删除');

    // 4) 旧异常终态 VOIDED 仍留有源托管：只隔离留证，不翻转终态、不发退款
    env.store.db.prepare("UPDATE shared_leases SET status='ACTIVE' WHERE lease_id=?").run(env.leaseId);
    const legacyOp = createWithPreauth(env, { clientRequestId: 'legacy-escrow', nowMs: env.now + 3000, actionType: 'help_farm', params: {}, trustedAmountCents: 0 });
    env.store.db.prepare("UPDATE duo_coop_ops SET state='VOIDED', terminal_reason='legacy_bug_voided', escrow_payload_json=?, escrow_digest=? WHERE op_id=?")
      .run(JSON.stringify({ kind: 'money', amountCents: 1000 }), 'legacy-digest', legacyOp.op.opId);
    env.store.db.prepare("DELETE FROM duo_coop_save_holds WHERE save_instance_id='saveA' AND save_generation=1").run();
    const seen = env.engine.syncReceipts(env.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 10, currentServiceDate: SERVICE_DATE,
      receipts: [], legacyFloorCheck: FLOOR_OK, nowMs: env.now + 3100,
    });
    assert.equal(seen.reconcileHold, true);
    assert.match(String(seen.reconcileHoldReason || ''), /历史已取消单|隔离留证/);
    assert.equal(env.engine.getOpById(legacyOp.op.opId).state, 'VOIDED', '旧终态不得翻转');
    const hold = env.store.db.prepare("SELECT kind, evidence_json FROM duo_coop_save_holds WHERE save_instance_id='saveA' AND save_generation=1").get();
    assert.ok(hold);
    assert.equal(JSON.parse(hold.evidence_json).kind, 'legacy_voided_escrow_reconcile');
    const refundLegacy = env.store.db.prepare("SELECT ticket_id FROM duo_coop_stage_outbox WHERE op_id=? AND stage='refund'").get(legacyOp.op.opId);
    assert.equal(refundLegacy, undefined, '旧异常终单禁止批退');
  } finally {
    env.close();
  }
});

test('第六轮回归：同会话新预览保留旧 pending_sync；过期确认不删未证实预览；历史异常留证随本地隔离保留', () => {
  const env = makeEnv();
  try {
    const now = env.now;
    // 模拟旧会话/同会话未确认预览（含一条未确认回执），随后同会话新预览只含另一条
    env.store.db.prepare('INSERT INTO duo_coop_pending_sync (pending_id, session_token, pet_id, save_instance_id, save_generation, reported_state_seq, current_service_date, receipts_json, now_ms, created_at_ms, expires_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('ps_old', env.sessionA.sessionToken, 'pa', 'saveA', 1, 9, SERVICE_DATE, JSON.stringify([{ receiptSeq: 9, ticketId: 't9', stage: 'reward', status: 'committed' }]), now, now, now + 150000);
    const pres = env.engine.previewSync(env.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 10, currentServiceDate: SERVICE_DATE,
      receipts: [{ receiptSeq: 10, ticketId: 'missing10', stage: 'out', status: 'committed', executorRole: 'initiator', executorDuoId: 'pa', executorSaveId: 'saveA', executorSaveGen: 1 }],
      legacyFloorCheck: FLOOR_OK, nowMs: now + 10,
    });
    assert.ok(pres.pendingAckId);
    const ids = env.store.db.prepare('SELECT pending_id FROM duo_coop_pending_sync').all().map((r) => r.pending_id);
    assert.ok(ids.includes('ps_old'), '同会话新预览不得删除旧未确认预览');
    assert.ok(ids.includes(pres.pendingAckId));
    // 过期确认只拒绝，不删除未证实水位行
    env.store.db.prepare("UPDATE duo_coop_pending_sync SET expires_at_ms = ? WHERE pending_id = 'ps_old'").run(now - 1);
    assert.throws(
      () => env.engine.confirmPendingSync(env.sessionA, 'ps_old', { saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 9, nowMs: now }),
      (e) => e instanceof CoopError && e.code === 'COOP_PENDING_ACK_EXPIRED',
    );
    assert.ok(env.store.db.prepare("SELECT 1 AS x FROM duo_coop_pending_sync WHERE pending_id = 'ps_old'").get(), '未证实不可因超时删除');

    // 旧异常 VOIDED 留证：后续本地隔离同步（带 legacyEscrowHold）保持结构化留证且不翻终态/不退款
    const created = createWithPreauth(env, { clientRequestId: 'legacy-hold-preserve', nowMs: now + 100 });
    env.store.db.prepare("UPDATE duo_coop_ops SET state='VOIDED', terminal_reason='legacy_bug', escrow_payload_json=?, escrow_digest=? WHERE op_id=?")
      .run(JSON.stringify({ kind: 'money', amountCents: 1000 }), 'legacy-dig', created.op.opId);
    env.store.db.prepare("DELETE FROM duo_coop_pending_sync").run();
    const held = env.engine.syncReceipts(env.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 10, currentServiceDate: SERVICE_DATE,
      receipts: [], legacyFloorCheck: FLOOR_OK, nowMs: now + 200,
    });
    assert.equal(held.reconcileHold, true);
    assert.equal(held.legacyEscrowHold?.opId, created.op.opId);
    const held2 = env.engine.syncReceipts(env.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 10, currentServiceDate: SERVICE_DATE,
      receipts: [], localHoldReason: '同档同代历史异常留证持续隔离。', legacyFloorCheck: FLOOR_OK,
      legacyEscrowHold: held.legacyEscrowHold, nowMs: now + 300,
    });
    assert.equal(held2.reconcileHold, true);
    const hold = env.store.db.prepare("SELECT evidence_json FROM duo_coop_save_holds WHERE save_instance_id='saveA' AND save_generation=1").get();
    const ev = JSON.parse(hold.evidence_json);
    assert.equal(ev.kind, 'legacy_voided_escrow_reconcile');
    assert.equal(ev.opId, created.op.opId);
    assert.equal(ev.escrowDigest, 'legacy-dig');
    assert.equal(env.engine.getOpById(created.op.opId).state, 'VOIDED');
  } finally {
    env.close();
  }
});

test('第七轮迁移：已有列未完成回填仍保守标记；完成标记后新生成未投递票重开不被改写；新库正常', () => {
  const mkOldTableSql = `CREATE TABLE duo_coop_stage_outbox (
    ticket_id TEXT PRIMARY KEY, op_id TEXT, stage TEXT NOT NULL,
    executor_role TEXT NOT NULL, executor_duo_id TEXT NOT NULL, executor_save_id TEXT NOT NULL,
    executor_save_gen INTEGER NOT NULL, preauth_key TEXT, payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING', delivered_at_ms INTEGER, delivery_unknown INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
  )`;
  const partialDir = mkdtempSync(join(tmpdir(), 'duo-partial-mig-'));
  const freshDir = mkdtempSync(join(tmpdir(), 'duo-fresh-mig-'));
  try {
    const db0 = new DatabaseSync(join(partialDir, 'duo-hub.sqlite'));
    db0.exec(mkOldTableSql);
    const ins = db0.prepare('INSERT INTO duo_coop_stage_outbox (ticket_id, op_id, stage, executor_role, executor_duo_id, executor_save_id, executor_save_gen, preauth_key, payload_json, status, delivered_at_ms, delivery_unknown, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    ins.run('out_old', 'op_old', 'out', 'initiator', 'pa', 'saveA', 1, null, '{}', 'PENDING', null, 0, 100, 100);
    ins.run('in_old', 'op_old', 'in', 'target', 'pb', 'saveB', 1, null, '{}', 'PENDING', null, 0, 100, 100);
    db0.close();
    // 已有列但无迁移标记（中断后重启）：保守标记旧 out/in 行
    let st = new DuoHubStore(partialDir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
    let rows = st.db.prepare('SELECT ticket_id, delivery_unknown FROM duo_coop_stage_outbox ORDER BY ticket_id').all();
    assert.deepEqual(rows.map((r) => [r.ticket_id, r.delivery_unknown]), [['in_old', 1], ['out_old', 1]]);
    // 标记落盘后新生成且确证未投递的票不得在重开时被改写
    st.db.prepare('INSERT INTO duo_coop_stage_outbox (ticket_id, op_id, stage, executor_role, executor_duo_id, executor_save_id, executor_save_gen, preauth_key, payload_json, status, delivered_at_ms, delivery_unknown, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('out_new', 'op_new', 'out', 'initiator', 'pa', 'saveA', 1, null, '{}', 'PENDING', null, 0, 200, 200);
    st.close();
    st = new DuoHubStore(partialDir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
    rows = st.db.prepare('SELECT ticket_id, delivery_unknown FROM duo_coop_stage_outbox ORDER BY ticket_id').all();
    assert.deepEqual(rows.map((r) => [r.ticket_id, r.delivery_unknown]), [['in_old', 1], ['out_new', 0], ['out_old', 1]]);
    assert.ok(st.db.prepare("SELECT 1 AS x FROM duo_coop_migrations WHERE name='stage_outbox_delivery_unknown_v1'").get());
    st.close();

    // 首次建库：新票默认 0，重开不改写
    let fresh = new DuoHubStore(freshDir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
    fresh.db.prepare('INSERT INTO duo_coop_stage_outbox (ticket_id, op_id, stage, executor_role, executor_duo_id, executor_save_id, executor_save_gen, preauth_key, payload_json, status, delivered_at_ms, delivery_unknown, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('fresh_out', 'op_f', 'out', 'initiator', 'pa', 'saveA', 1, null, '{}', 'PENDING', null, 0, 300, 300);
    fresh.close();
    fresh = new DuoHubStore(freshDir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
    const fr = fresh.db.prepare("SELECT delivery_unknown FROM duo_coop_stage_outbox WHERE ticket_id='fresh_out'").get();
    assert.equal(fr.delivery_unknown, 0, '新生成且确认未投递的票重开不被无差别改写');
    fresh.close();
  } finally {
    rmSync(partialDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(freshDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('第八轮回归：历史库同档同代旧异常只读探测隔离；异库临时 floor_hold 不误判；原库旧异常优先于水位隔离', () => {
  const oldEnv = makeEnv();
  const env2 = makeEnv();
  const probeDir = mkdtempSync(join(tmpdir(), 'duo-coop-probe-'));
  const newDir = join(probeDir, 'newhub');
  try {
    mkdirSync(newDir, { recursive: true });
    const created = createWithPreauth(oldEnv, { clientRequestId: 'legacy-probe' });
    const oldUuid = oldEnv.store.coopEngine.getHubMeta().hubUuid;
    const oldDb = oldEnv.store.db;
    oldDb.prepare("UPDATE duo_coop_ops SET state='VOIDED', terminal_reason='legacy_bug', escrow_digest='d-probe', escrow_payload_json=? WHERE op_id=?")
      .run(JSON.stringify({ kind: 'cash', cents: 1000 }), created.op.opId);
    oldDb.prepare('INSERT OR REPLACE INTO duo_coop_save_floors (save_instance_id, save_generation, origin_hub_uuid, min_receipt_seq, pending_floor_seq, updated_at_ms) VALUES (?,?,?,?,?,?)')
      .run('saveA', 1, oldUuid, 1, 0, oldEnv.now);

    stageSaveFloorPending({ dataDir: probeDir, hubDir: newDir, hubUuid: 'hub-new', saveInstanceId: 'saveA', saveGeneration: 1, seq: 1, nowMs: oldEnv.now });
    commitSaveFloorConfirmed({ dataDir: probeDir, hubDir: newDir, hubUuid: 'hub-new', saveInstanceId: 'saveA', saveGeneration: 1, seq: 1, nowMs: oldEnv.now });
    const reg = loadSaveFloorsFile(probeDir);
    reg.saves['saveA:1'].hubs[oldUuid] = { hubUuid: oldUuid, hubDir: oldEnv.dir, confirmedFloor: 1, pendingFloor: 0, lastVerifiedAtMs: oldEnv.now };
    writeFileSync(join(probeDir, COOP_SAVE_FLOORS_FILE), JSON.stringify(reg));
    const probe = probeAndMergeLegacySaveFloors({
      dataDir: probeDir, currentHubUuid: 'hub-new', currentHubDir: newDir, saveInstanceId: 'saveA', saveGeneration: 1, nowMs: oldEnv.now,
    });
    assert.equal(probe.legacyProofComplete, false, '历史库旧异常必须使新库证明不完整');
    assert.equal(probe.legacyEscrowAnomaly?.opId, created.op.opId);
    assert.equal(probe.legacyEscrowAnomaly?.hubUuid, oldUuid);
    assert.equal(probe.legacyEscrowAnomaly?.source, 'ops');

    // 另一库仅残留临时 floor_hold（非旧异常）：不得误判为旧异常，也不借机阻断历史库核验
    oldDb.prepare("UPDATE duo_coop_ops SET state='APPLIED', terminal_reason='applied', escrow_digest='', escrow_payload_json='' WHERE op_id=?").run(created.op.opId);
    oldDb.prepare('INSERT OR REPLACE INTO duo_coop_save_holds (save_instance_id, save_generation, kind, reason, evidence_json, updated_at_ms) VALUES (?,?,?,?,?,?)')
      .run('saveA', 1, 'floor_hold', 'temporary', JSON.stringify({ kind: 'floor_hold', reportedSeq: 1 }), oldEnv.now);
    const cleanProbe = probeAndMergeLegacySaveFloors({
      dataDir: probeDir, currentHubUuid: 'hub-new', currentHubDir: newDir, saveInstanceId: 'saveA', saveGeneration: 1, nowMs: oldEnv.now + 5,
    });
    assert.equal(cleanProbe.legacyEscrowAnomaly, undefined, '异库临时 floor_hold 不得当成旧异常');
    assert.equal(cleanProbe.legacyProofComplete, true, '仅有异库临时 floor_hold 且水位一致时应能完成历史核验');

    // 原库自身旧异常先于 floor_hold 返回准确证据，不被水位隔离原因覆盖
    const legacy = createWithPreauth(env2, { clientRequestId: 'legacy-precedence' });
    env2.store.db.prepare("UPDATE duo_coop_ops SET state='VOIDED', terminal_reason='legacy_bug', escrow_digest='d-prec', escrow_payload_json=? WHERE op_id=?")
      .run(JSON.stringify({ kind: 'cash', cents: 1000 }), legacy.op.opId);
    const held = env2.engine.syncReceipts(env2.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 10_000, currentServiceDate: SERVICE_DATE,
      receipts: [], legacyFloorCheck: { ...FLOOR_OK, legacyProofComplete: false, missingLegacyHubUuids: ['legacy-missing'] }, nowMs: env2.now + 500,
    });
    assert.equal(held.reconcileHold, true);
    assert.equal(held.legacyEscrowHold?.opId, legacy.op.opId);
    assert.equal(held.legacyEscrowHold?.escrowDigest, 'd-prec');
    const holdRow = env2.store.db.prepare("SELECT kind, evidence_json FROM duo_coop_save_holds WHERE save_instance_id='saveA' AND save_generation=1").get();
    assert.equal(holdRow.kind, 'local_hold');
    assert.equal(JSON.parse(holdRow.evidence_json).kind, 'legacy_voided_escrow_reconcile');
  } finally {
    oldEnv.close();
    env2.close();
    rmSync(probeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
