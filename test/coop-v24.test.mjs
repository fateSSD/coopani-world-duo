import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DuoHubStore } from '../src/hub-store.ts';
import { DuoHubServer } from '../src/hub-server.ts';
import {
  advanceSaveFloorDurable,
  batchCoopReceiptsForUpload,
  buildPreauthKey,
  CoopError,
  COOP_FROZEN_TIMEOUT_MS,
  COOP_OUT_TTL_MS,
  COOP_SAVE_FLOORS_FILE,
  hashCoopParams,
  loadSaveFloorsFile,
  probeAndMergeLegacySaveFloors,
  withSqliteBusyRetry,
  writeDuoCoopActionsFile,
  writeDuoPublicFile,
} from '../src/coop-ops.ts';
import { SharedLeaseEngine } from '../src/shared-lease.ts';
import { sanitizeProjectionForCloud } from '../src/cloud-client.ts';

const SERVICE_DATE = '2026-12-27';

function agentProjection(petId, ownCash = 9000, over = {}) {
  return {
    petId,
    petName: petId,
    updatedAtMs: Date.now(),
    updatedAtLocal: new Date().toISOString(),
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
    ...over,
  };
}

function makeEnv(opts = {}) {
  const dir = opts.dir || mkdtempSync(join(tmpdir(), 'duo-coop-v24-'));
  const now = opts.now ?? 1_800_000_000_000;
  const store = new DuoHubStore(dir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
  const seedPet = (petId, nowMs = now) => store.upsertPet(agentProjection(petId, 9000, { updatedAtMs: nowMs, updatedAtLocal: new Date(nowMs).toISOString() }));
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
    lifeCapabilities: { coopProtocolVersion: 2 }, saveInstanceId: 'saveA', saveGeneration: 1, nowMs: now + 40,
  });
  const sessionB = opts.noSessions ? null : engine.registerSession({
    petId: 'pb', runtimeInstanceId: 'rb', dataDirHash: 'db', duoProtocolVersion: 2,
    lifeCapabilities: { coopProtocolVersion: 2 }, saveInstanceId: 'saveB', saveGeneration: 1, nowMs: now + 50,
  });
  const leaseId = store.leaseEngine.getActiveOrPendingLease()?.leaseId || '';
  return {
    dir, now, store, engine, sessionA, sessionB, leaseId, seedPet,
    close(keepDir = false) {
      try { store.close(); } catch {}
      if (!keepDir) {
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
      }
    },
  };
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
    nowMs: now,
    ...over,
  };
}

function preauthInput(slot) {
  return { preauthId: slot.preauthId || '', preauthKey: slot.preauthKey, role: slot.role, envelope: slot.envelope };
}

function createReq(now, prepared, over = {}) {
  return {
    clientRequestId: prepared.initiator.envelope.paramsHash ? over.clientRequestId || 'req-1' : 'req-1',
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
    nowMs: now,
    ...over,
  };
}

function sync(env, session, saveId, saveGen, receipts = [], extra = {}) {
  return env.engine.syncReceipts(session, {
    saveInstanceId: saveId,
    saveGeneration: saveGen,
    reportedStateSeq: extra.reportedStateSeq ?? 10_000,
    currentServiceDate: SERVICE_DATE,
    receipts,
    nowMs: extra.nowMs ?? env.now,
    ...extra,
  });
}

function receiptFor(ticket, session, saveId, saveGen, seq, status = 'committed', extra = {}) {
  return {
    receiptSeq: seq,
    ticketId: ticket.ticketId,
    stage: ticket.stage,
    ...(ticket.opId ? { opId: ticket.opId } : {}),
    ...(ticket.preauthKey ? { preauthKey: ticket.preauthKey } : {}),
    ...(ticket.preauthId ? { preauthId: ticket.preauthId } : {}),
    executorRole: ticket.executor.executorRole,
    executorDuoId: ticket.executor.executorDuoId,
    executorSaveId: session.petId === ticket.executor.executorDuoId ? saveId : ticket.executor.executorSaveId,
    executorSaveGen: session.petId === ticket.executor.executorDuoId ? saveGen : ticket.executor.executorSaveGen,
    status,
    ...extra,
  };
}

test('coop v2.4：建单前双端预占、唯一映射、互助直发 in 原子置 in_published_at_ms 与配额防自阻', () => {
  const env = makeEnv();
  try {
    // 预占：双方各自收到 preauth_spend，且参数不一致硬拒 PREAUTH_CONFLICT
    const prep = env.engine.preparePreauth(env.sessionA, prepReq(env.now));
    assert.equal(prep.initiator.role, 'initiator');
    assert.equal(prep.target.role, 'target');
    assert.equal(prep.initiator.envelope.trustedAmountCents, 1000);
    assert.equal(prep.target.envelope.trustedAmountCents, 1000);
    assert.equal(prep.initiator.envelope.targetSaveId, 'saveB', '目标档代来自目标方会话登记');
    const prep2 = env.engine.preparePreauth(env.sessionA, prepReq(env.now + 1));
    assert.equal(prep2.initiator.preauthKey, prep.initiator.preauthKey, '同键同参幂等');
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now + 2, { params: { giftKind: 'cash', amount: 20 }, trustedAmountCents: 2000 })),
      (err) => err instanceof CoopError && /PREAUTH_CONFLICT|COOP_REQUEST_CONFLICT/.test(err.code + err.message) || /PREAUTH_CONFLICT/.test(String(err)),
    );

    const syncA0 = sync(env, env.sessionA, 'saveA', 1);
    const spendA = syncA0.tickets.find((t) => t.stage === 'preauth_spend');
    assert.ok(spendA, '发起方收到 preauth_spend 票');
    const syncB0 = sync(env, env.sessionB, 'saveB', 1);
    const spendB = syncB0.tickets.find((t) => t.stage === 'preauth_spend');
    assert.ok(spendB, '目标方收到 preauth_spend 票');
    assert.equal(spendB.executor.executorSaveId, 'saveB');

    const created = env.engine.createOp(env.sessionA, createReq(env.now + 10, prep));
    assert.equal(created.created, true);
    assert.equal(created.op.state, 'OUT_PENDING');
    assert.equal(created.op.trustedAmountCents, 1000);
    const links = env.engine.listPreauthLinks(created.op.opId);
    assert.equal(links.length, 2);
    assert.deepEqual(links.map((l) => l.role).sort(), ['initiator', 'target']);
    assert.ok(links.every((l) => l.opId === created.op.opId));

    // 重启同 clientRequestId 重放：返原单、不重复建
    const replay = env.engine.createOp(env.sessionA, createReq(env.now + 20, prep));
    assert.equal(replay.created, false);
    assert.equal(replay.op.opId, created.op.opId);
    // 异参冲突
    assert.throws(
      () => env.engine.createOp(env.sessionA, createReq(env.now + 30, prep, { params: { giftKind: 'cash', amount: 20 }, trustedAmountCents: 2000 })),
      /COOP_REQUEST_CONFLICT|COOP_PARAM|PREAUTH|MISMATCH/,
    );

    // 互助类直发 in：原子置 in_published_at_ms，不发 out；2 浇 + 2 照均合法，仅发 3 奖、第 4 次 rewardCapped
    const helpPlans = [
      { actionType: 'help_pet', params: {} },
      { actionType: 'help_pet', params: {} },
      { actionType: 'help_farm', params: {} },
      { actionType: 'help_farm', params: {} },
    ];
    for (let i = 0; i < helpPlans.length; i += 1) {
      const id = `help-seq-${i}`;
      const plan = helpPlans[i];
      const p = env.engine.preparePreauth(env.sessionA, prepReq(env.now + 60 + i * 100, {
        clientRequestId: id, actionType: plan.actionType, params: plan.params, trustedAmountCents: 0,
      }));
      const c = env.engine.createOp(env.sessionA, createReq(env.now + 60 + i * 100, p, {
        clientRequestId: id, actionType: plan.actionType, params: plan.params, trustedAmountCents: 0,
      }));
      assert.equal(c.op.state, 'IN_PENDING');
      assert.equal(c.op.inPublishedAtMs, env.now + 60 + i * 100, '直发 in 必须原子记录 in_published_at_ms');
      assert.ok(!c.tickets.some((t) => t.stage === 'out'));
      const inTicket = c.tickets.find((t) => t.stage === 'in');
      assert.ok(inTicket);
      const res = sync(env, env.sessionB, 'saveB', 1, [
        receiptFor(inTicket, env.sessionB, 'saveB', 1, 100 + i, 'committed', { workDoneCount: 1 }),
      ], { nowMs: env.now + 61 + i * 100 });
      assert.ok(res.ackedTicketIds.includes(inTicket.ticketId));
      const opNow = env.engine.getOpById(c.op.opId);
      if (i < 3) {
        assert.equal(opNow.state, 'REWARD_PENDING');
        const rewardTickets = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 62 + i * 100 }).tickets.filter((t) => t.stage === 'reward' && t.opId === c.op.opId);
        assert.equal(rewardTickets.length, 1);
        const rr = sync(env, env.sessionA, 'saveA', 1, [
          receiptFor(rewardTickets[0], env.sessionA, 'saveA', 1, 200 + i),
        ], { nowMs: env.now + 63 + i * 100 });
        assert.ok(rr.ackedTicketIds.includes(rewardTickets[0].ticketId));
        assert.equal(env.engine.getOpById(c.op.opId).state, 'APPLIED');
      } else {
        assert.equal(opNow.state, 'APPLIED');
        assert.equal(opNow.rewardCapped, true, '第 4 次合法实工仅免发奖，不拦截');
        assert.ok(!res.tickets.some((t) => t.stage === 'escrow_release' || t.stage === 'reward'));
      }
    }
  } finally {
    env.close();
  }
});

function createWithPreauth(env, over = {}) {
  const nowMs = over.nowMs ?? env.now + 1000;
  const clientRequestId = over.clientRequestId ?? `req-${Math.random().toString(36).slice(2, 10)}`;
  const actionType = over.actionType || 'gift_roommate';
  const params = over.params || { giftKind: 'cash', amount: 10 };
  const trustedAmountCents = over.trustedAmountCents ?? (actionType === 'gift_roommate' && params.giftKind === 'cash' ? params.amount * 100 : 0);
  const serviceDate = over.serviceDate || SERVICE_DATE;
  const prep = env.engine.preparePreauth(env.sessionA, prepReq(nowMs, {
    clientRequestId, actionType, params, trustedAmountCents, serviceDate, currentServiceDate: over.currentServiceDate || serviceDate,
  }));
  const res = env.engine.createOp(env.sessionA, createReq(nowMs, prep, {
    clientRequestId, actionType, params, trustedAmountCents,
    serviceDate, currentServiceDate: over.currentServiceDate || serviceDate,
  }));
  return { prep, res, op: res.op, opId: res.op.opId, nowMs };
}

function assertReleaseTicketShape(ticket, role, expectedSaveId, expectedGen) {
  assert.ok(ticket, `应有 ${role} preauth_release 票`);
  assert.equal(ticket.stage, 'preauth_release');
  assert.equal(ticket.executor.executorRole, role);
  assert.equal(ticket.executor.executorSaveId, expectedSaveId);
  assert.equal(ticket.executor.executorSaveGen, expectedGen);
  assert.equal(ticket.noRefundAssets, true, '释放票绝不再退钱物');
}

test('第一组对抗：双端预占释放（预占先到/释放先到/丢 ACK 重投/换租换会话/同 ID 异代/钱物只退一次）', () => {
  const env = makeEnv();
  try {
    // --- A) 预占先到 → 丢 ACK 重投 → out rejected 作废 → 双端独立释额 ---
    const a = createWithPreauth(env, { clientRequestId: 'gift-a', nowMs: env.now + 100 });
    const syncA = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 101 });
    const syncB = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: env.now + 101 });
    const spendAk = syncA.tickets.find((t) => t.stage === 'preauth_spend' && t.executor.executorRole === 'initiator');
    const spendBk = syncB.tickets.find((t) => t.stage === 'preauth_spend' && t.executor.executorRole === 'target');
    assert.ok(spendAk && spendBk);
    const outTicket = syncA.tickets.find((t) => t.stage === 'out' && t.opId === a.opId);
    assert.ok(outTicket);
    // 两端预占先到并 ACK
    const ackSpendA = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(spendAk, env.sessionA, 'saveA', 1, 101, 'committed', { preauthId: 'pa-1' }),
    ], { nowMs: env.now + 102 });
    const ackSpendB = sync(env, env.sessionB, 'saveB', 1, [
      receiptFor(spendBk, env.sessionB, 'saveB', 1, 101, 'committed', { preauthId: 'pb-1' }),
    ], { nowMs: env.now + 102 });
    assert.ok(ackSpendA.ackedTicketIds.includes(spendAk.ticketId));
    assert.ok(ackSpendB.ackedTicketIds.includes(spendBk.ticketId));
    let links = env.engine.listPreauthLinks(a.opId);
    assert.ok(links.every((l) => l.status === 'PREAUTHED'));
    assert.ok(links.find((l) => l.role === 'initiator').preauthId === 'pa-1');
    assert.ok(links.find((l) => l.role === 'target').preauthId === 'pb-1');

    // out rejected 作废 → 双端各自 preauth_release（互不越权，无 op refund 票）
    const voidRes = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(outTicket, env.sessionA, 'saveA', 1, 102, 'rejected', { reason: 'out_insufficient' }),
    ], { nowMs: env.now + 103 });
    assert.ok(voidRes.ackedTicketIds.includes(outTicket.ticketId));
    assert.equal(env.engine.getOpById(a.opId).state, 'VOIDED');
    assert.ok(!voidRes.tickets.some((t) => t.stage === 'refund'));
    const relA = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 104 }).tickets.find((t) => t.opId === a.opId && t.stage === 'preauth_release');
    const relB = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: env.now + 104 }).tickets.find((t) => t.opId === a.opId && t.stage === 'preauth_release');
    assertReleaseTicketShape(relA, 'initiator', 'saveA', 1);
    assertReleaseTicketShape(relB, 'target', 'saveB', 1);
    // A ACK，B 丢 ACK：B 下次同步仍收到同一释放票重投
    const ackRelA = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(relA, env.sessionA, 'saveA', 1, 103, 'acked'),
    ], { nowMs: env.now + 105 });
    assert.ok(ackRelA.ackedTicketIds.includes(relA.ticketId));
    const relBResend = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: env.now + 106 }).tickets.find((t) => t.ticketId === relB.ticketId);
    assert.ok(relBResend, '单侧丢 ACK 必须持续重投直至 ACK');
    // 越权/异代 ACK 必须拒收（B 用 gen2 冒充原档 gen1）
    const badAck = sync(env, env.sessionB, 'saveB', 2, [
      receiptFor(relB, env.sessionB, 'saveB', 1, 102, 'acked'),
    ], { nowMs: env.now + 107 });
    assert.equal(badAck.ackedTicketIds.length, 0);
    assert.ok(badAck.rejectedReceipts.some((r) => /SAVE_GEN|EXECUTOR|OWNER/.test(r.code)));
    // 换新会话 token（原档代）仍可收敛 ACK
    const sessionBnew = env.engine.registerSession({
      petId: 'pb', runtimeInstanceId: 'rb2', dataDirHash: 'db2', duoProtocolVersion: 2,
      lifeCapabilities: { coopProtocolVersion: 2 }, saveInstanceId: 'saveB', saveGeneration: 1, nowMs: env.now + 108,
    });
    const ackRelB = sync(env, sessionBnew, 'saveB', 1, [
      receiptFor(relBResend, sessionBnew, 'saveB', 1, 102, 'acked'),
    ], { nowMs: env.now + 109 });
    assert.ok(ackRelB.ackedTicketIds.includes(relB.ticketId));
    assert.ok(!sync(env, sessionBnew, 'saveB', 1, [], { nowMs: env.now + 110 }).tickets.some((t) => t.ticketId === relB.ticketId));
    links = env.engine.listPreauthLinks(a.opId);
    assert.ok(links.every((l) => l.status === 'RELEASED'), '双端零残占');
    // 目标方当日名额已释放：同一天可以再次受赠（若未释放会 COOP_DAILY_LIMIT）
    const giftAgain = createWithPreauth(env, { clientRequestId: 'gift-a2', nowMs: env.now + 120 });
    assert.equal(giftAgain.res.created, true);

    // --- B) 释放先到：未建单封键 create_rejected_sealed，双端无 opId 释放票；迟到的 preauth_spend 不复活 ---
    const bPrep = env.engine.preparePreauth(env.sessionA, prepReq(env.now + 200, { clientRequestId: 'seal-b', actionType: 'care_sick', params: { careKind: 'medicine' }, trustedAmountCents: 1 }));
    assert.equal(bPrep.initiator.envelope.trustedAmountCents, 2800, '买药强制固定 28 元');
    assert.equal(bPrep.target.envelope.trustedAmountCents, 2800);
    const preSpendTickets = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: env.now + 201 }).tickets.filter((t) => t.stage === 'preauth_spend');
    const lateSpendB = preSpendTickets.find((t) => t.preauthKey === bPrep.target.preauthKey);
    assert.ok(lateSpendB);
    const sealed = env.engine.sealCreateKey(env.sessionA, {
      sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1, clientRequestId: 'seal-b',
      actionType: 'care_sick', paramsHash: bPrep.initiator.envelope.paramsHash,
      leaseId: env.leaseId, initiatorDuoId: 'pa', initiatorSaveId: 'saveA', initiatorSaveGen: 1,
      targetDuoId: 'pb', targetSaveId: 'saveB', targetSaveGen: 1,
      trustedAmountCents: 2800, originDateKey: SERVICE_DATE, reason: 'crash_before_create', nowMs: env.now + 202,
    });
    assert.equal(sealed.sealed, true);
    assert.equal(sealed.releaseTickets.length, 2);
    assert.ok(sealed.releaseTickets.every((t) => !t.opId && t.sealProof?.sealType === 'create_rejected_sealed'));
    const sealRelB = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: env.now + 203 }).tickets.find((t) => t.preauthKey === bPrep.target.preauthKey && t.stage === 'preauth_release');
    assert.ok(sealRelB && !sealRelB.opId && sealRelB.sealProof);
    // 释放先到：目标端尚未见到任何预占记录就 ACK 释放
    const ackSealRel = sync(env, env.sessionB, 'saveB', 1, [
      receiptFor(sealRelB, env.sessionB, 'saveB', 1, 103, 'acked'),
    ], { nowMs: env.now + 204 });
    assert.ok(ackSealRel.ackedTicketIds.includes(sealRelB.ticketId));
    // 迟到的 preauth_spend committed：只记录 preauthId，不撤销 released 态，不挂起新预占
    const lateReceipt = receiptFor(lateSpendB, env.sessionB, 'saveB', 1, 104, 'committed', { preauthId: 'late-sp-1' });
    const lateAck = sync(env, env.sessionB, 'saveB', 1, [lateReceipt], { nowMs: env.now + 205 });
    assert.ok(lateAck.ackedTicketIds.includes(lateSpendB.ticketId));
    const sealLinkB = env.engine.listPreauthLinks().find((l) => l.preauthKey === bPrep.target.preauthKey);
    assert.equal(sealLinkB.status, 'RELEASED', '迟到预占确认不得复活释放态');
    assert.equal(sealLinkB.preauthId, 'late-sp-1');
    // 封键永久不可重建；重复封键幂等
    assert.throws(
      () => env.engine.createOp(env.sessionA, createReq(env.now + 206, bPrep, {
        clientRequestId: 'seal-b', actionType: 'care_sick', params: { careKind: 'medicine' }, trustedAmountCents: 2800,
      })),
      /COOP_CREATE_SEALED/,
    );
    const sealReplay = env.engine.sealCreateKey(env.sessionA, {
      sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1, clientRequestId: 'seal-b',
      actionType: 'care_sick', paramsHash: bPrep.initiator.envelope.paramsHash,
      leaseId: env.leaseId, initiatorDuoId: 'pa', initiatorSaveId: 'saveA', initiatorSaveGen: 1,
      targetDuoId: 'pb', targetSaveId: 'saveB', targetSaveGen: 1,
      trustedAmountCents: 2800, originDateKey: SERVICE_DATE, nowMs: env.now + 207,
    });
    assert.equal(sealReplay.sealed, true);

    // --- C) 已扣款后退租/未发 in 直退 REFUNDED：双端释额 + 退款票仅一张 + 目标名额释放 ----
    {
      const e2 = makeEnv();
      try {
        const c = createWithPreauth(e2, { clientRequestId: 'gift-c', nowMs: e2.now + 100 });
        const sa = sync(e2, e2.sessionA, 'saveA', 1, [], { nowMs: e2.now + 101 });
        const sb = sync(e2, e2.sessionB, 'saveB', 1, [], { nowMs: e2.now + 101 });
        const outT = sa.tickets.find((t) => t.opId === c.opId && t.stage === 'out');
        const spA = sa.tickets.find((t) => t.stage === 'preauth_spend' && t.executor.executorRole === 'initiator');
        const spB = sb.tickets.find((t) => t.stage === 'preauth_spend' && t.executor.executorRole === 'target');
        sync(e2, e2.sessionA, 'saveA', 1, [receiptFor(spA, e2.sessionA, 'saveA', 1, 101)], { nowMs: e2.now + 102 });
        sync(e2, e2.sessionB, 'saveB', 1, [receiptFor(spB, e2.sessionB, 'saveB', 1, 101)], { nowMs: e2.now + 102 });
        // 租约在 out committed 回执前失效（退租）
        const diss = e2.store.mutateLease('pa', 'pa', 'dissolve', { reason: 'move_out' }, e2.now + 103);
        assert.equal(diss.ok, true, diss.note);
        const outCommitted = sync(e2, e2.sessionA, 'saveA', 1, [
          receiptFor(outT, e2.sessionA, 'saveA', 1, 102, 'committed', { escrowPayload: { kind: 'cash', amount: 10 }, escrowDigest: 'dig-1' }),
        ], { nowMs: e2.now + 104 });
        assert.ok(outCommitted.ackedTicketIds.includes(outT.ticketId));
        const op = e2.engine.getOpById(c.opId);
        assert.equal(op.state, 'REFUND_PENDING');
        assert.equal(op.inNeverPublished, true, '从未发 in 的直退必须原子置 in_never_published');
        assert.equal(op.inPublishedAtMs, null);
        assert.ok(!outCommitted.tickets.some((t) => t.stage === 'in'), '过期/退租后绝不发 in 票');
        const refundT = sync(e2, e2.sessionA, 'saveA', 1, [], { nowMs: e2.now + 105 }).tickets.find((t) => t.opId === c.opId && t.stage === 'refund');
        assert.ok(refundT);
        const refundAck = sync(e2, e2.sessionA, 'saveA', 1, [
          receiptFor(refundT, e2.sessionA, 'saveA', 1, 103, 'committed'),
        ], { nowMs: e2.now + 106 });
        assert.ok(refundAck.ackedTicketIds.includes(refundT.ticketId));
        assert.equal(e2.engine.getOpById(c.opId).state, 'REFUNDED');
        // 重复退款回执幂等 ACK，不产生第二张 refund 票
        const refundDup = sync(e2, e2.sessionA, 'saveA', 1, [
          receiptFor(refundT, e2.sessionA, 'saveA', 1, 103, 'committed'),
        ], { nowMs: e2.now + 107 });
        assert.equal(refundDup.rejectedReceipts.length, 0);
        assert.ok(!sync(e2, e2.sessionA, 'saveA', 1, [], { nowMs: e2.now + 108 }).tickets.some((t) => t.stage === 'refund' && t.opId === c.opId));
        assert.ok(!refundAck.tickets.some((t) => t.stage === 'escrow_release'), '未发 in 直退绝不发 escrow_release');
        // 双端释放票
        const rA = sync(e2, e2.sessionA, 'saveA', 1, [], { nowMs: e2.now + 109 }).tickets.find((t) => t.opId === c.opId && t.stage === 'preauth_release');
        const rB = sync(e2, e2.sessionB, 'saveB', 1, [], { nowMs: e2.now + 109 }).tickets.find((t) => t.opId === c.opId && t.stage === 'preauth_release');
        assertReleaseTicketShape(rA, 'initiator', 'saveA', 1);
        assertReleaseTicketShape(rB, 'target', 'saveB', 1);
        // REFUNDED 之后迟到 in committed 冲突告警但不翻转终态
        const conflict = sync(e2, e2.sessionB, 'saveB', 1, [
          receiptFor(rB, e2.sessionB, 'saveB', 1, 102, 'acked'),
        ], { nowMs: e2.now + 110 });
        assert.ok(conflict.ackedTicketIds.includes(rB.ticketId));
        const lateIn = sync(e2, e2.sessionB, 'saveB', 1, [{
          receiptSeq: 103, ticketId: `in_${c.opId}`, stage: 'in', opId: c.opId,
          executorRole: 'target', executorDuoId: 'pb', executorSaveId: 'saveB', executorSaveGen: 1,
          status: 'committed', workDoneCount: 1,
        }], { nowMs: e2.now + 111 });
        assert.ok(lateIn.rejectedReceipts.some((r) => r.code === 'COOP_TERMINAL_CONFLICT'));
        assert.equal(e2.engine.getOpById(c.opId).state, 'REFUNDED');
        // 退款完成后目标方受赠名额已释放（配额行归零，退租后仍可核验）
        assert.equal(e2.engine.getDailyUsageExcludingOp('saveB', 1, SERVICE_DATE, 'gift_roommate_in', 'none'), 0, 'REFUNDED 释放目标受赠名额');
      } finally {
        e2.close();
      }
    }

    // --- D) OUT_PENDING 超时先到（置 in_never_published=1）→ 迟到扣款直退且零发 in ---
    {
      const e3 = makeEnv();
      try {
        const d = createWithPreauth(e3, { clientRequestId: 'gift-d', nowMs: e3.now + 100 });
        const sa = sync(e3, e3.sessionA, 'saveA', 1, [], { nowMs: e3.now + 101 });
        const outT = sa.tickets.find((t) => t.opId === d.opId && t.stage === 'out');
        const expiredAt = d.nowMs + COOP_OUT_TTL_MS + 1;
        const tickRes = sync(e3, e3.sessionA, 'saveA', 1, [], { nowMs: expiredAt });
        const cancelOut = tickRes.tickets.find((t) => t.opId === d.opId && t.stage === 'cancel_out');
        assert.ok(cancelOut, '超时扫描应发 cancel_out 票');
        const opTimed = e3.engine.getOpById(d.opId);
        assert.equal(opTimed.state, 'OUT_CANCEL_PENDING');
        assert.equal(opTimed.inNeverPublished, true, '进入 OUT_CANCEL_PENDING 同事务置 in_never_published=1');
        assert.equal(opTimed.inPublishedAtMs, null);
        // 迟到扣款凭证：in_never_published 守卫放行直退，不发 in
        const lateOut = sync(e3, e3.sessionA, 'saveA', 1, [
          receiptFor(outT, e3.sessionA, 'saveA', 1, 101, 'committed', { escrowPayload: { cash: 10 }, escrowDigest: 'dig-d' }),
        ], { nowMs: expiredAt + 5 });
        assert.ok(lateOut.ackedTicketIds.includes(outT.ticketId));
        assert.equal(e3.engine.getOpById(d.opId).state, 'REFUND_PENDING');
        assert.ok(!lateOut.tickets.some((t) => t.stage === 'in'));
        const refundT = sync(e3, e3.sessionA, 'saveA', 1, [], { nowMs: expiredAt + 6 }).tickets.find((t) => t.opId === d.opId && t.stage === 'refund');
        assert.ok(refundT);
        sync(e3, e3.sessionA, 'saveA', 1, [receiptFor(refundT, e3.sessionA, 'saveA', 1, 102)], { nowMs: expiredAt + 7 });
        assert.equal(e3.engine.getOpById(d.opId).state, 'REFUNDED');
        const rel = sync(e3, e3.sessionB, 'saveB', 1, [], { nowMs: expiredAt + 8 }).tickets.find((t) => t.opId === d.opId && t.stage === 'preauth_release');
        assertReleaseTicketShape(rel, 'target', 'saveB', 1);
        assert.equal(e3.engine.getDailyUsageExcludingOp('saveB', 1, SERVICE_DATE, 'gift_roommate_in', 'none'), 0);
        // 租约仍 ACTIVE：当日目标方可再次受赠
        const again = createWithPreauth(e3, { clientRequestId: 'gift-d2', nowMs: expiredAt + 9 });
        assert.equal(again.res.created, true);
      } finally {
        e3.close();
      }
    }
  } finally {
    env.close();
  }
});

function readHubFloorSeq(hubDir, saveId, gen, hubUuid) {
  const db = new DatabaseSync(join(hubDir, 'duo-hub.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT min_receipt_seq, pending_floor_seq FROM duo_coop_save_floors WHERE save_instance_id = ? AND save_generation = ? AND origin_hub_uuid = ?').get(saveId, gen, hubUuid);
    return row ? { min: Number(row.min_receipt_seq), pending: Number(row.pending_floor_seq) } : null;
  } finally {
    db.close();
  }
}

test('第二组对抗：切库迟结动态高水位合并、两处写入中断重启与缺证隔离', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'duo-floors-v24-'));
  const oldEnv = makeEnv();
  const newEnv = makeEnv();
  try {
    const oldHubUuid = oldEnv.engine.getHubMeta().hubUuid;
    const newHubUuid = newEnv.engine.getHubMeta().hubUuid;
    assert.notEqual(oldHubUuid, newHubUuid, '切库后 Hub UUID 不同');

    // 1) 旧库结至 8：独立登记表 + 历史库两处水位一致
    advanceSaveFloorDurable({
      dataDir, hubDir: oldEnv.dir, hubUuid: oldHubUuid, saveInstanceId: 'saveA', saveGeneration: 1,
      newConfirmedSeq: 8,
      writeHubFloor: (seq) => { oldEnv.engine.upsertHubSaveFloor('saveA', 1, seq, oldHubUuid, oldEnv.now); },
      nowMs: oldEnv.now,
    });
    let file = loadSaveFloorsFile(dataDir);
    let rec = file.saves['saveA:1'];
    assert.equal(rec.globalConfirmedFloor, 8);
    assert.equal(rec.hubs[oldHubUuid].confirmedFloor, 8);
    assert.deepEqual(readHubFloorSeq(oldEnv.dir, 'saveA', 1, oldHubUuid), { min: 8, pending: 0 });

    // 2) 两处写入之间中断（文件已写 9、历史库仍 8）：重启探测需先补写历史库再放行
    assert.throws(() => {
      advanceSaveFloorDurable({
        dataDir, hubDir: oldEnv.dir, hubUuid: oldHubUuid, saveInstanceId: 'saveA', saveGeneration: 1,
        newConfirmedSeq: 9,
        writeHubFloor: (seq) => { oldEnv.engine.upsertHubSaveFloor('saveA', 1, seq, oldHubUuid, oldEnv.now); },
        nowMs: oldEnv.now + 10,
        hooks: { onAfterFileWrite: () => { throw new Error('injected-crash-between-floor-writes'); } },
      });
    }, /injected-crash-between-floor-writes/);
    file = loadSaveFloorsFile(dataDir);
    rec = file.saves['saveA:1'];
    assert.equal(rec.globalConfirmedFloor, 9, '文件已先落全局最高确认序号 9');
    assert.equal(rec.hubs[oldHubUuid].pendingFloor, 9);
    assert.deepEqual(readHubFloorSeq(oldEnv.dir, 'saveA', 1, oldHubUuid), { min: 8, pending: 0 }, '历史库写入前中断仍为 8');
    // 重启后探测：自动补写历史库到 9 并放行
    const merged = probeAndMergeLegacySaveFloors({
      dataDir, currentHubUuid: newHubUuid, currentHubDir: newEnv.dir,
      saveInstanceId: 'saveA', saveGeneration: 1, nowMs: oldEnv.now + 20,
    });
    assert.equal(merged.legacyProofComplete, true);
    assert.equal(merged.mergedLegacyFloor, 9);
    assert.equal(merged.hasPendingFloorUpdate, false);
    assert.deepEqual(readHubFloorSeq(oldEnv.dir, 'saveA', 1, oldHubUuid), { min: 9, pending: 0 });
    file = loadSaveFloorsFile(dataDir);
    assert.equal(file.saves['saveA:1'].hubs[oldHubUuid].confirmedFloor, 9);
    assert.equal(file.saves['saveA:1'].hubs[oldHubUuid].pendingFloor, 0);

    // 3) 旧库离线：缺证隔离（绝不推进 ACK/执行/封票/退款），sync 仅报 reconcile_hold 并冻结在途单
    const offlineDir = join(dataDir, 'offline-old-hub');
    advanceSaveFloorDurable({
      dataDir, hubDir: offlineDir, hubUuid: 'hub_offline', saveInstanceId: 'saveA', saveGeneration: 1,
      newConfirmedSeq: 8,
      writeHubFloor: () => { /* 模拟历史库离线，写不进去 */ },
      nowMs: oldEnv.now + 30,
    });
    // 移除离线目录写入后的临时 DB（本就不存在）→ 探测不可达
    const offlineCheck = probeAndMergeLegacySaveFloors({
      dataDir, currentHubUuid: newHubUuid, currentHubDir: newEnv.dir,
      saveInstanceId: 'saveA', saveGeneration: 1, nowMs: oldEnv.now + 40,
    });
    assert.equal(offlineCheck.legacyProofComplete, false, '旧库离线缺证必须隔离');
    assert.ok(offlineCheck.missingLegacyHubUuids.includes('hub_offline'));

    const opNew = createWithPreauth(newEnv, { clientRequestId: 'new-hub-op', nowMs: newEnv.now + 100 });
    const outNew = newEnv.engine.syncReceipts(newEnv.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 10_000, serviceDate: SERVICE_DATE, currentServiceDate: SERVICE_DATE,
      receipts: [], nowMs: newEnv.now + 101,
    }).tickets.find((t) => t.opId === opNew.opId && t.stage === 'out');
    assert.ok(outNew);
    const holdRes = newEnv.engine.syncReceipts(newEnv.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 10_000, currentServiceDate: SERVICE_DATE,
      legacyFloorCheck: offlineCheck,
      receipts: [receiptFor(outNew, newEnv.sessionA, 'saveA', 1, 11, 'rejected')],
      nowMs: newEnv.now + 102,
    });
    assert.equal(holdRes.reconcileHold, true);
    assert.deepEqual(holdRes.ackedTicketIds, []);
    assert.deepEqual(holdRes.ackedSeqs, []);
    assert.deepEqual(holdRes.tickets, [], 'hold 期间不下发任何执行/封票/退款票');
    assert.equal(newEnv.engine.getOpById(opNew.opId).state, 'FROZEN_RECONCILE');
    assert.equal(newEnv.engine.getOpById(opNew.opId).frozenFromState, 'OUT_PENDING');
    assert.throws(
      () => newEnv.engine.createOp(newEnv.sessionA, {
        ...createReq(newEnv.now + 103, opNew.prep, { clientRequestId: 'new-hub-op2' }),
        legacyFloorCheck: offlineCheck, reportedStateSeq: 10_000,
      }),
      /COOP_RECONCILE_HOLD/,
    );
    assert.throws(
      () => newEnv.engine.sealCreateKey(newEnv.sessionA, {
        sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1, clientRequestId: 'seal-hold',
        actionType: 'gift_roommate', paramsHash: opNew.prep.initiator.envelope.paramsHash,
        leaseId: newEnv.leaseId, initiatorDuoId: 'pa', initiatorSaveId: 'saveA', initiatorSaveGen: 1,
        targetDuoId: 'pb', targetSaveId: 'saveB', targetSaveGen: 1, trustedAmountCents: 1000,
        originDateKey: SERVICE_DATE, legacyFloorCheck: offlineCheck, reportedStateSeq: 10_000, nowMs: newEnv.now + 104,
      }),
      /COOP_RECONCILE_HOLD/,
    );

    // 4) 旧库迟结 8→9 后，新库主档+guard 同退 8：每次同步实时合并最新下界 9 立刻拦截
    //    清理离线桩条目（或让它恢复在线：给出可读旧库）；先用旧库在线态验证动态合并
    const cleanFile = loadSaveFloorsFile(dataDir);
    delete cleanFile.saves['saveA:1'].hubs['hub_offline'];
    writeFileSync(join(dataDir, COOP_SAVE_FLOORS_FILE), JSON.stringify(cleanFile, null, 2));
    const newEnvFloorBefore = newEnv.engine.upsertHubSaveFloor('saveA', 1, 8, newHubUuid, newEnv.now + 105);
    assert.equal(newEnvFloorBefore, 8);
    // 旧库第二次迟结到 9（先落文件+历史库）
    advanceSaveFloorDurable({
      dataDir, hubDir: oldEnv.dir, hubUuid: oldHubUuid, saveInstanceId: 'saveA', saveGeneration: 1,
      newConfirmedSeq: 9,
      writeHubFloor: (seq) => { oldEnv.engine.upsertHubSaveFloor('saveA', 1, seq, oldHubUuid, oldEnv.now + 106); },
      nowMs: oldEnv.now + 106,
    });
    const mergedDynamic = probeAndMergeLegacySaveFloors({
      dataDir, currentHubUuid: newHubUuid, currentHubDir: newEnv.dir,
      saveInstanceId: 'saveA', saveGeneration: 1, nowMs: oldEnv.now + 107,
    });
    assert.equal(mergedDynamic.legacyProofComplete, true);
    assert.equal(mergedDynamic.mergedLegacyFloor, 9);
    // 主档与 guard 同退 8；新 Hub 每次同步实时合并旧库 9 → 拦截
    const rollback = newEnv.engine.syncReceipts(newEnv.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 8, currentServiceDate: SERVICE_DATE,
      legacyFloorCheck: mergedDynamic, receipts: [], nowMs: oldEnv.now + 108,
    });
    assert.equal(rollback.reconcileHold, true);
    assert.equal(rollback.effectiveFloor, 9);
    assert.deepEqual(rollback.ackedTicketIds, []);
    assert.deepEqual(rollback.tickets, []);
    assert.equal(newEnv.engine.getOpById(opNew.opId).state, 'FROZEN_RECONCILE');
    assert.equal(newEnv.engine.getOpById(opNew.opId).frozenFromState, 'OUT_PENDING');
    // 尚未带 legacyFloorCheck 的下次同步也因 Hub 已合并下界 9 继续拦截 8
    const rollbackNoLegacy = newEnv.engine.syncReceipts(newEnv.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 8, currentServiceDate: SERVICE_DATE,
      receipts: [], nowMs: oldEnv.now + 109,
    });
    assert.equal(rollbackNoLegacy.reconcileHold, true);
    assert.equal(rollbackNoLegacy.effectiveFloor, 9);
    // 主档推进到 9 后恢复：自动从冻结原分支恢复，票据重新可投递
    const recovered = newEnv.engine.syncReceipts(newEnv.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 9, currentServiceDate: SERVICE_DATE,
      legacyFloorCheck: mergedDynamic, receipts: [], nowMs: oldEnv.now + 110,
    });
    assert.equal(recovered.reconcileHold, false);
    assert.equal(newEnv.engine.getOpById(opNew.opId).state, 'OUT_PENDING');
    assert.equal(newEnv.engine.getOpById(opNew.opId).frozenFromState, null);
    assert.ok(recovered.tickets.some((t) => t.opId === opNew.opId && t.stage === 'out'), '恢复后重新下发原分支待办票');

    // 5) ACK 前中断：两处已落盘，hook 在发送 ACK 前抛错；重启后仍以 9/10 为下界
    assert.throws(() => {
      advanceSaveFloorDurable({
        dataDir, hubDir: oldEnv.dir, hubUuid: oldHubUuid, saveInstanceId: 'saveA', saveGeneration: 1,
        newConfirmedSeq: 10,
        writeHubFloor: (seq) => { oldEnv.engine.upsertHubSaveFloor('saveA', 1, seq, oldHubUuid, oldEnv.now + 111); },
        nowMs: oldEnv.now + 111,
        hooks: { onBeforeAck: () => { throw new Error('injected-crash-before-ack'); } },
      });
    }, /injected-crash-before-ack/);
    assert.deepEqual(readHubFloorSeq(oldEnv.dir, 'saveA', 1, oldHubUuid), { min: 10, pending: 0 });
    const afterAckCrash = probeAndMergeLegacySaveFloors({
      dataDir, currentHubUuid: newHubUuid, currentHubDir: newEnv.dir,
      saveInstanceId: 'saveA', saveGeneration: 1, nowMs: oldEnv.now + 112,
    });
    assert.equal(afterAckCrash.legacyProofComplete, true);
    assert.equal(afterAckCrash.mergedLegacyFloor, 10);
    const stillHold = newEnv.engine.syncReceipts(newEnv.sessionA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 9, currentServiceDate: SERVICE_DATE,
      legacyFloorCheck: afterAckCrash, receipts: [], nowMs: oldEnv.now + 113,
    });
    assert.equal(stillHold.reconcileHold, true);
    assert.equal(stillHold.effectiveFloor, 10);

    // 6) 旧库离线缺证自定义探测：不可达即 legacyProofComplete=false（不误放行）
    const customProbe = probeAndMergeLegacySaveFloors({
      dataDir, currentHubUuid: newHubUuid, currentHubDir: newEnv.dir,
      saveInstanceId: 'saveA', saveGeneration: 1, nowMs: oldEnv.now + 114,
      probeHubFloor: () => ({ reachable: false, minReceiptSeq: 0, pendingFloorSeq: 0 }),
    });
    assert.equal(customProbe.legacyProofComplete, false);
    assert.ok(customProbe.missingLegacyHubUuids.includes(oldHubUuid));
  } finally {
    oldEnv.close();
    newEnv.close();
    try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('三项必验注意 + 状态机：跨日拒绝重建/既有回放、IN 超时必走 IN_CANCEL_PENDING、迟到实工补奖、FROZEN_RECONCILE 恢复、仅转移 APPLIED 发 escrow_release', () => {
  const env = makeEnv();
  try {
    // ① 跨日：既有结果优先回放；首次新单拒绝跨日重建
    const first = createWithPreauth(env, { clientRequestId: 'day-1', nowMs: env.now + 100 });
    const nextDay = env.now + 86_400_000 + 100;
    const replayPrep = env.engine.preparePreauth(env.sessionA, prepReq(nextDay, {
      clientRequestId: 'day-1', currentServiceDate: '2026-12-28', nowMs: nextDay,
    }));
    assert.equal(replayPrep.existingOp?.opId, first.opId, '跨日重试既有请求优先回放原单');
    const replayCreate = env.engine.createOp(env.sessionA, createReq(nextDay, replayPrep, { clientRequestId: 'day-1', currentServiceDate: '2026-12-28' }));
    assert.equal(replayCreate.created, false);
    assert.equal(replayCreate.op.opId, first.opId);
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(nextDay, {
        clientRequestId: 'day-new', serviceDate: SERVICE_DATE, currentServiceDate: '2026-12-28', nowMs: nextDay,
      })),
      /COOP_CROSS_DAY_EXPIRED/,
    );

    // ② 转移类 IN 超时：已发 in 严禁直退/OUT_CANCEL，必走 IN_CANCEL_PENDING 目标核对
    const t = createWithPreauth(env, {
      clientRequestId: 'trans-in-timeout', nowMs: env.now + 200,
      actionType: 'care_sick', params: { careKind: 'medicine' }, trustedAmountCents: 2800,
    });
    const saT = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 201 });
    const outT = saT.tickets.find((x) => x.opId === t.opId && x.stage === 'out');
    const outAck = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(outT, env.sessionA, 'saveA', 1, 120, 'committed', { escrowPayload: { kind: 'cash', amount: 10 }, escrowDigest: 'dig-t1' }),
    ], { nowMs: env.now + 202 });
    assert.ok(outAck.ackedTicketIds.includes(outT.ticketId));
    const inT = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: env.now + 203 }).tickets.find((x) => x.opId === t.opId && x.stage === 'in');
    assert.ok(inT);
    assert.ok(inT.preauthKey, 'in 票携带 target preauthKey 供 Life 首次执行校验');
    // 摘要不一致：拒绝 APPLIED
    const badDigest = sync(env, env.sessionB, 'saveB', 1, [
      receiptFor(inT, env.sessionB, 'saveB', 1, 121, 'committed', { escrowDigest: 'wrong-digest' }),
    ], { nowMs: env.now + 204 });
    assert.ok(badDigest.rejectedReceipts.some((r) => r.code === 'COOP_ESCROW_DIGEST_MISMATCH'));
    assert.equal(env.engine.getOpById(t.opId).state, 'IN_PENDING');
    // 超时扫描 → IN_CANCEL_PENDING（不退款）
    const expiredAt = env.now + 202 + 24 * 3_600_000 + 1000;
    const timeoutRes = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: expiredAt });
    assert.equal(env.engine.getOpById(t.opId).state, 'IN_CANCEL_PENDING');
    const cancelIn = timeoutRes.tickets.find((x) => x.opId === t.opId && x.stage === 'cancel_in');
    assert.ok(cancelIn);
    assert.ok(!timeoutRes.tickets.some((x) => x.stage === 'refund' && x.opId === t.opId), '已发 in 必走目标核对严禁退款');
    // 迟到 already_applied：复用统一结算 → 转移 APPLIED 且仅转移类发 escrow_release
    const lateApply = sync(env, env.sessionB, 'saveB', 1, [
      receiptFor(cancelIn, env.sessionB, 'saveB', 1, 122, 'already_applied', { escrowDigest: 'dig-t1' }),
    ], { nowMs: expiredAt + 10 });
    assert.ok(lateApply.ackedTicketIds.includes(cancelIn.ticketId));
    assert.equal(env.engine.getOpById(t.opId).state, 'APPLIED');
    const escRel = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: expiredAt + 11 }).tickets.find((x) => x.opId === t.opId && x.stage === 'escrow_release');
    assert.ok(escRel, '转移类 APPLIED 发可重投 escrow_release');
    assert.equal(escRel.executor.executorRole, 'initiator');
    assert.ok(!lateApply.tickets.some((x) => x.opId === t.opId && x.stage === 'refund'));
    const escAck = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(escRel, env.sessionA, 'saveA', 1, 123, 'acked'),
    ], { nowMs: expiredAt + 12 });
    assert.ok(escAck.ackedTicketIds.includes(escRel.ticketId));
    assert.equal(env.engine.getOpById(t.opId).state, 'APPLIED');
    assert.equal(env.engine.getOpById(t.opId).inPublishedAtMs, env.now + 202, '已发 in 保留 in_published_at_ms');

    // ③ 互助迟到实工：晚 2 小时（25:00 回执）仍按原 helperRewardDate 核第 3 奖；奖满后不拦合法实工
    const dayStart = Date.parse('2026-12-27T23:59:00+08:00');
    const helpLate = createWithPreauth(env, {
      clientRequestId: 'help-late-1', actionType: 'help_farm', params: {}, trustedAmountCents: 0, nowMs: dayStart,
    });
    const inLate = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: dayStart + 1000 }).tickets.find((x) => x.opId === helpLate.opId && x.stage === 'in');
    const at2500 = Date.parse('2026-12-28T01:00:00+08:00');
    const lateInAck = sync(env, env.sessionB, 'saveB', 1, [
      receiptFor(inLate, env.sessionB, 'saveB', 1, 130, 'committed', { workDoneCount: 2 }),
    ], { nowMs: at2500 });
    assert.ok(lateInAck.ackedTicketIds.includes(inLate.ticketId));
    const opLate = env.engine.getOpById(helpLate.opId);
    assert.equal(opLate.state, 'REWARD_PENDING');
    assert.equal(opLate.helperRewardDate, SERVICE_DATE, '按原服务日核奖，绝不被 25:00 跨日改写');
    const rewardLate = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: at2500 + 1000 }).tickets.find((x) => x.opId === helpLate.opId && x.stage === 'reward');
    assert.ok(rewardLate);
    assert.equal(rewardLate.helperRewardDate, SERVICE_DATE);
    assert.ok(!rewardLate.opId || rewardLate.stage !== 'escrow_release');
    const rewardAck = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(rewardLate, env.sessionA, 'saveA', 1, 131, 'committed'),
    ], { nowMs: at2500 + 2000 });
    assert.ok(rewardAck.ackedTicketIds.includes(rewardLate.ticketId));
    assert.equal(env.engine.getOpById(helpLate.opId).state, 'APPLIED');
    assert.ok(!rewardAck.tickets.some((x) => x.opId === helpLate.opId && x.stage === 'escrow_release'), '互助类绝不发 escrow_release');

    // ④ 对端 reconcile_hold：冻结保留原状态；有效收敛回执恢复原分支
    const f = createWithPreauth(env, { clientRequestId: 'frozen-1', nowMs: env.now + 300, serviceDate: '2026-12-26', currentServiceDate: '2026-12-26' });
    const saF = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 301 });
    const outF = saF.tickets.find((x) => x.opId === f.opId && x.stage === 'out');
    const holdF = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(outF, env.sessionA, 'saveA', 1, 140, 'reconcile_hold', { reason: 'local_floor_mismatch' }),
    ], { nowMs: env.now + 302 });
    assert.ok(holdF.rejectedReceipts.some((r) => r.code === 'COOP_FROZEN_RECONCILE'));
    let opF = env.engine.getOpById(f.opId);
    assert.equal(opF.state, 'FROZEN_RECONCILE');
    assert.equal(opF.frozenFromState, 'OUT_PENDING');
    assert.ok(!sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 303 }).tickets.some((x) => x.opId === f.opId && x.stage === 'out'), '冻结期间不投递待办执行票');
    const recoverF = sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(outF, env.sessionA, 'saveA', 1, 141, 'committed', { escrowPayload: { cash: 10 }, escrowDigest: 'dig-f' }),
    ], { nowMs: env.now + 304 });
    assert.ok(recoverF.ackedTicketIds.includes(outF.ticketId));
    opF = env.engine.getOpById(f.opId);
    assert.equal(opF.state, 'IN_PENDING');
    assert.equal(opF.frozenFromState, null);
    assert.ok(sync(env, env.sessionB, 'saveB', 1, [], { nowMs: env.now + 305 }).tickets.some((x) => x.opId === f.opId && x.stage === 'in'));
  } finally {
    env.close();
  }
});

test('ACK 稀疏 1/3 保 2、preauth 异信封硬拒、121+ 回执超 256KiB 分批上传不 413', async () => {
  const env = makeEnv();
  let server = null;
  try {
    // 稀疏 ACK：seq 1、3 成功，seq 2 非法（异代）→ 仅 ACK 1、3
    const o1 = createWithPreauth(env, { clientRequestId: 'ack-1', nowMs: env.now + 100 });
    const o2 = createWithPreauth(env, { clientRequestId: 'ack-2', nowMs: env.now + 200, actionType: 'care_sick', params: { careKind: 'medicine' }, trustedAmountCents: 2800 });
    const t1 = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 101 }).tickets.find((x) => x.opId === o1.opId && x.stage === 'out');
    const t2 = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 201 }).tickets.find((x) => x.opId === o2.opId && x.stage === 'out');
    const r1 = receiptFor(t1, env.sessionA, 'saveA', 1, 1, 'committed', { escrowPayload: { cash: 10 }, escrowDigest: 'd1' });
    const r2Bad = { ...receiptFor(t2, env.sessionA, 'saveA', 1, 2, 'committed', { escrowPayload: { cash: 28 }, escrowDigest: 'd2' }), executorSaveGen: 99 };
    const r3 = receiptFor(t2, env.sessionA, 'saveA', 1, 3, 'committed', { escrowPayload: { cash: 28 }, escrowDigest: 'd2' });
    const sparse = sync(env, env.sessionA, 'saveA', 1, [r1, r2Bad, r3], { nowMs: env.now + 300 });
    assert.deepEqual(sparse.ackedSeqs, [1, 3]);
    assert.ok(sparse.rejectedReceipts.some((r) => r.receiptSeq === 2));
    assert.deepEqual(env.engine.getAckedSeqs('saveA', 1), [1, 3], 'ACK 1、3 必保留 2 的稀疏空洞，绝不重编号');

    // preauth 同键异字段（改金额/改收件人/换租）硬拒 PREAUTH_CONFLICT
    const basePrep = env.engine.preparePreauth(env.sessionA, prepReq(env.now + 400, { clientRequestId: 'preauth-conflict' }));
    assert.throws(
      () => env.engine.preparePreauth(env.sessionA, prepReq(env.now + 401, {
        clientRequestId: 'preauth-conflict', params: { giftKind: 'cash', amount: 20 }, trustedAmountCents: 2000,
      })),
      /PREAUTH_CONFLICT|COOP_PARAM|COOP_AMOUNT|PREAUTH/,
    );
    const badEnvelope = { ...basePrep.initiator, envelope: { ...basePrep.initiator.envelope, leaseId: 'lease_other' } };
    const createBase = createReq(env.now + 402, basePrep, { clientRequestId: 'preauth-conflict' });
    assert.throws(
      () => env.engine.createOp(env.sessionA, { ...createBase, initiatorPreauth: preauthInput(badEnvelope) }),
      /COOP_LEASE_PREAUTH_MISMATCH|LEASE_PREAUTH_MISMATCH|PREAUTH/,
    );

    // 121+ 回执总大小 > 256 KiB：按 <= 180 KiB 分批，且真实本机 Hub 不 413
    const receipts = [];
    for (let i = 0; i < 130; i += 1) {
      receipts.push({
        receiptSeq: 1000 + i,
        ticketId: 't-big',
        stage: 'out',
        opId: 'op-big',
        executorRole: 'initiator',
        executorDuoId: 'pa',
        executorSaveId: 'saveA',
        executorSaveGen: 1,
        status: 'committed',
        targetProof: { blob: 'x'.repeat(2400) },
      });
    }
    const totalBytes = Buffer.byteLength(JSON.stringify(receipts), 'utf8');
    assert.ok(totalBytes > 256 * 1024, '构造的回执总大小必须超过 256 KiB');
    const batches = batchCoopReceiptsForUpload(receipts, { saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 99999 });
    assert.ok(batches.length > 1);
    assert.equal(batches.reduce((n, b) => n + b.length, 0), 130);
    for (const batch of batches) {
      const bytes = Buffer.byteLength(JSON.stringify({ saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 99999, receipts: batch }), 'utf8');
      assert.ok(bytes <= 180 * 1024, `单批必须 <= 180 KiB，实际 ${bytes}`);
      assert.ok(bytes < 256 * 1024);
    }

    // 真实 HTTP 本机 Hub：直接发送超 256 KiB 会被 413；按批发送全部 200 且 ACK
    const hubDir = mkdtempSync(join(tmpdir(), 'duo-http-coop-'));
    server = new DuoHubServer(hubDir, 'pa', 'tok-http');
    const now = env.now;
    const mkPet = (id) => agentProjection(id, 9000, { updatedAtMs: now, updatedAtLocal: new Date(now).toISOString() });
    server.store.upsertPet(mkPet('pa'));
    server.store.upsertPet(mkPet('pb'));
    server.store.mutateLease('pa', 'pa', 'propose', { homeTier: 'old', townName: '兰州', splitRatio: 0.5 }, now);
    server.store.mutateLease('pb', 'pb', 'accept', {}, now + 10);
    const srvLeaseId = server.store.leaseEngine.getActiveOrPendingLease().leaseId;
    const lockReceipt = { kind: 'lock_commit', leaseId: srvLeaseId, opId: `lock:${srvLeaseId}`, amountCents: 0 };
    server.store.leaseEngine.ingestInstanceSync({ petId: 'pa', leaseReceipts: [lockReceipt], nowMs: now + 20 });
    server.store.leaseEngine.ingestInstanceSync({ petId: 'pb', leaseReceipts: [lockReceipt], nowMs: now + 30 });
    const sA = server.store.coopEngine.registerSession({
      petId: 'pa', runtimeInstanceId: 'ra', dataDirHash: 'da', duoProtocolVersion: 2,
      lifeCapabilities: { coopProtocolVersion: 2 }, saveInstanceId: 'saveA', saveGeneration: 1, nowMs: now + 40,
    });
    server.store.coopEngine.registerSession({
      petId: 'pb', runtimeInstanceId: 'rb', dataDirHash: 'db', duoProtocolVersion: 2,
      lifeCapabilities: { coopProtocolVersion: 2 }, saveInstanceId: 'saveB', saveGeneration: 1, nowMs: now + 50,
    });
    const srvPrep = server.store.coopEngine.preparePreauth(sA, prepReq(now + 60, { clientRequestId: 'http-big' }));
    const srvCreate = server.store.coopEngine.createOp(sA, createReq(now + 61, srvPrep, { clientRequestId: 'http-big' }));
    const srvOut = server.store.coopEngine.syncReceipts(sA, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 99999, currentServiceDate: SERVICE_DATE, receipts: [], nowMs: now + 62,
    }).tickets.find((x) => x.opId === srvCreate.op.opId && x.stage === 'out');
    assert.ok(srvOut, '服务端应签发 out 票');
    const bigReceipts = [];
    for (let i = 0; i < 121; i += 1) {
      bigReceipts.push({
        receiptSeq: 5000 + i,
        ticketId: srvOut.ticketId,
        stage: 'out',
        opId: srvOut.opId,
        executorRole: 'initiator',
        executorDuoId: 'pa',
        executorSaveId: 'saveA',
        executorSaveGen: 1,
        status: 'committed',
        escrowPayload: { cash: 10 },
        escrowDigest: 'dig-http',
        targetProof: { pad: 'y'.repeat(2400) },
      });
    }
    const lock = await server.start();
    const baseUrl = `http://127.0.0.1:${lock.port}`;
    const rawBody = JSON.stringify({
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 99999, currentServiceDate: SERVICE_DATE,
      receipts: bigReceipts,
    });
    assert.ok(Buffer.byteLength(rawBody, 'utf8') > 256 * 1024);
    const tooBig = await fetch(`${baseUrl}/api/coop/sync`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-http', 'content-type': 'application/json', 'x-duo-session': sA.sessionToken },
      body: rawBody,
    });
    assert.equal(tooBig.status, 413, '未分批超过 256 KiB 必须 413');
    const uploadBatches = batchCoopReceiptsForUpload(bigReceipts, {
      saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 99999, currentServiceDate: SERVICE_DATE,
    });
    let ackedTotal = 0;
    for (const batch of uploadBatches) {
      const res = await fetch(`${baseUrl}/api/coop/sync`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-http', 'content-type': 'application/json', 'x-duo-session': sA.sessionToken },
        body: JSON.stringify({
          saveInstanceId: 'saveA', saveGeneration: 1, reportedStateSeq: 99999, currentServiceDate: SERVICE_DATE,
          receipts: batch, nowMs: now + 100,
        }),
      });
      assert.equal(res.status, 200, '分批上传必须 200 不 413');
      const data = await res.json();
      assert.equal(data.reconcileHold, false);
      ackedTotal += data.ackedTicketIds.length;
    }
    assert.equal(ackedTotal, 121, '121 条回执全部 ACK');
  } finally {
    try { server?.stop?.(); } catch {}
    env.close();
  }
});

test('原子公共装饰快照、关共享清空、云端白名单脱敏、duo-public 带 expiresAtMs 与面板协作动态/8 工具 13 动作同步', async () => {
  const env = makeEnv();
  const tmpFiles = [];
  try {
    // 1) 原子装饰快照：items + decorSampledAtMs + sourceSaveId/Gen + leaseId + sharingEnabled 一体传递
    env.store.leaseEngine.ingestInstanceSync({
      petId: 'pa',
      publicDecor: [{ id: 'sofa_1', room: 'living_room', slot: 'furniture', name: '沙发' }],
      decorSampledAtMs: env.now,
      sourceSaveId: 'saveA',
      sourceSaveGen: 1,
      leaseId: env.leaseId,
      sharingEnabled: true,
      heartbeatAtMs: env.now,
      nowMs: env.now,
    });
    let ticket = env.store.leaseEngine.buildTicketForPet('pb', env.now);
    assert.equal(ticket.partnerPublicDecorSnapshot?.sharingEnabled, true);
    assert.equal(ticket.partnerPublicDecorSnapshot?.decorSampledAtMs, env.now);
    assert.equal(ticket.partnerPublicDecorSnapshot?.sourceSaveId, 'saveA');
    assert.equal(ticket.partnerPublicDecorSnapshot?.sourceSaveGen, 1);
    assert.equal(ticket.partnerPublicDecorSnapshot?.leaseId, env.leaseId);
    assert.equal(ticket.partnerPublicDecorSnapshot?.items.length, 1);
    assert.equal(ticket.partnerPublicDecor.length, 1);
    // 关共享显式清空旧缓存，不再暴露旧家具
    env.store.leaseEngine.ingestInstanceSync({
      petId: 'pa', publicDecor: [{ id: 'sofa_1', room: 'living_room' }], decorSampledAtMs: env.now, sourceSaveId: 'saveA', sourceSaveGen: 1,
      leaseId: env.leaseId, sharingEnabled: false, heartbeatAtMs: env.now + 1, nowMs: env.now + 1,
    });
    ticket = env.store.leaseEngine.buildTicketForPet('pb', env.now + 1);
    assert.equal(ticket.partnerPublicDecorSnapshot?.sharingEnabled, false);
    assert.deepEqual(ticket.partnerPublicDecorSnapshot?.items, []);
    assert.equal(ticket.partnerPublicDecorSnapshot?.decorSampledAtMs, 0);
    assert.deepEqual(ticket.partnerPublicDecor, []);
    // 未来时间戳严格拒绝（0 秒宽限），不得覆盖旧快照
    env.store.leaseEngine.ingestInstanceSync({
      petId: 'pa', publicDecor: [{ id: 'hack_future', room: 'living_room' }], decorSampledAtMs: env.now + 5000,
      sourceSaveId: 'saveA', sourceSaveGen: 1, leaseId: env.leaseId, sharingEnabled: true, heartbeatAtMs: env.now + 2, nowMs: env.now + 2,
    });
    ticket = env.store.leaseEngine.buildTicketForPet('pb', env.now + 2);
    assert.ok(!ticket.partnerPublicDecor.some((d) => d.id === 'hack_future'), '未来装饰样本必须拒绝');
    // 缺采样（旧 Life）不得采信为空样本共享
    env.store.leaseEngine.ingestInstanceSync({
      petId: 'pa', publicDecor: [{ id: 'legacy_no_sample' }], sourceSaveId: 'saveA', sourceSaveGen: 1,
      leaseId: env.leaseId, sharingEnabled: true, heartbeatAtMs: env.now + 3, nowMs: env.now + 3,
    });
    ticket = env.store.leaseEngine.buildTicketForPet('pb', env.now + 3);
    assert.equal(ticket.partnerPublicDecorSnapshot?.sharingEnabled, false);
    assert.deepEqual(ticket.partnerPublicDecorSnapshot?.items, []);

    // 2) 云端白名单脱敏：常规同步/手动刷新统一走 sanitizeProjectionForCloud，禁止外发本机身份/病次/原件/额外字段
    const dirtyProjection = agentProjection('pa', 1200, {
      publicDecor: [{ id: 'd1', room: 'living_room', name: '灯', secret: 's' }],
      decorSampledAtMs: env.now,
      decorSharingEnabled: true,
      sickEpisodeId: 'sick-001',
      sickSampledAtMs: env.now,
      isSick: true,
      token: 'secret-token',
      sourceSaveId: 'saveA',
      coopOps: [{ opId: 'x' }],
      escrowPayload: { secret: 1 },
    });
    const clean = sanitizeProjectionForCloud(dirtyProjection);
    assert.equal(clean.sickEpisodeId, undefined);
    assert.equal(clean.sickSampledAtMs, undefined);
    assert.equal(clean.isSick, undefined);
    assert.equal(clean.decorSampledAtMs, undefined);
    assert.equal(clean.decorSharingEnabled, undefined);
    assert.equal(clean.token, undefined);
    assert.equal(clean.sourceSaveId, undefined);
    assert.equal(clean.coopOps, undefined);
    assert.equal(clean.escrowPayload, undefined);
    assert.deepEqual(clean.publicDecor, [{ id: 'd1', room: 'living_room', name: '灯' }]);
    assert.equal(clean.petId, 'pa');
    // 真实调用 CloudDuoHubClient.syncAndPull 检查发出的 HTTP 体已完成白名单脱敏
    const http = await import('node:http');
    let receivedBody = null;
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, projection: clean, snapshot: { pets: [], household: null, governance: {}, recentMessages: [] } }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const port = srv.address().port;
      const { CloudDuoHubClient } = await import('../src/cloud-client.ts');
      const client = new CloudDuoHubClient(`http://127.0.0.1:${port}`, 'cloud-token', 'pa', 'room-1');
      await client.syncAndPull(dirtyProjection).catch(() => {});
      assert.ok(receivedBody?.projection, '应收到 sync 投影');
      assert.equal(receivedBody.projection.sickEpisodeId, undefined);
      assert.equal(receivedBody.projection.decorSampledAtMs, undefined);
      assert.equal(receivedBody.projection.token, undefined);
      assert.equal(receivedBody.projection.coopOps, undefined);
      assert.deepEqual(receivedBody.projection.publicDecor, [{ id: 'd1', room: 'living_room', name: '灯' }]);
    } finally {
      await new Promise((r) => srv.close(r));
    }

    // 3) duo-public.json 白名单：必含真实 expiresAtMs、零便签原文/纪要正文；协作单龄与阶段
    const pubDir = mkdtempSync(join(tmpdir(), 'duo-public-v24-'));
    tmpFiles.push(pubDir);
    const pubPath = writeDuoPublicFile(pubDir, {
      protocolVersion: 2, schemaVersion: 1, updatedAtMs: env.now, mode: 'local', selfPetId: 'pa', partnerPetId: 'pb',
      hubUuid: 'hub-1', roomUuid: 'room-1', roomGeneration: 1,
      unreadFridgeNotes: [{
        noteId: 'n1', targetPetId: 'pa', eligible: true, authorKind: 'pet', createdAtMs: env.now - 1000, expiresAtMs: env.now + 3600_000,
        // @ts-ignore deliberate leak test
        text: '绝密便签正文',
      }],
      partnerSick: { isSick: true, sickEpisodeId: 'sick-9', sampledAtMs: env.now - 500 },
      digests: { latestDigestId: 7, pendingSecondCount: 1, items: [{ digestKey: 'dg-1', tier: 'T1_CANDIDATE', dueLocalDate: '2026-12-28' }] },
      pendingCoopOps: [{ opId: 'coop_1', actionType: 'care_sick', state: 'OUT_PENDING', role: 'initiator', ageMs: 42_000, createdAtMs: env.now - 42_000, updatedAtMs: env.now }],
    });
    const pub = JSON.parse(readFileSync(pubPath, 'utf8'));
    assert.equal(pub.protocolVersion, 2);
    assert.equal(pub.unreadFridgeNotes[0].expiresAtMs, env.now + 3600_000, '必含真实 expiresAtMs');
    assert.equal(pub.unreadFridgeNotes[0].text, undefined, '绝不含便签原文');
    assert.ok(!JSON.stringify(pub).includes('绝密便签正文'));
    assert.equal(pub.partnerSick.sickEpisodeId, 'sick-9');
    assert.equal(pub.pendingCoopOps[0].state, 'OUT_PENDING');
    assert.equal(pub.pendingCoopOps[0].ageMs, 42_000);
    assert.equal(pub.digests.items[0].digestKey, 'dg-1');

    // 4) 面板：纯中文「同居协作动态」展示阶段与单龄；8 顶层工具 + duo_household 13 动作 1:1 同步
    const panelCode = readFileSync(new URL('../web/panel-0.4.1.js', import.meta.url), 'utf8');
    assert.ok(panelCode.includes('同居协作动态'), '面板含中文「同居协作动态」');
    assert.ok(panelCode.includes('单龄'), '面板展示协作单龄');
    for (const stateKey of ['OUT_PENDING', 'IN_PENDING', 'REFUND_PENDING', 'FROZEN_RECONCILE']) {
      assert.ok(panelCode.includes(`${stateKey}:`), `面板含协作阶段中文映射 ${stateKey}`);
    }
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.cortico.webUiClient, 'web/panel-0.4.1.js');
    assert.equal(pkg.cortico.webUiStyle, 'web/panel-0.4.1.css');
    const desc = JSON.parse(readFileSync(new URL('../describe.json', import.meta.url), 'utf8'));
    assert.equal(desc.tools.length, 8, '严格维持 8 个顶层工具');
    const { DUO_DESCRIBE } = await import('../src/tools.ts');
    assert.equal(DUO_DESCRIBE.tools.length, 8);
    const expectedActions = [
      'add_pantry', 'cook_meal', 'deposit_savings', 'toggle_chore', 'leave_fridge_note', 'set_home_city', 'join_work',
      'share_meal', 'care_sick', 'gift_roommate', 'help_farm', 'help_pet', 'coop_status',
    ];
    const descHouse = desc.tools.find((t) => t.name === 'duo_household');
    const srcHouse = DUO_DESCRIBE.tools.find((t) => t.name === 'duo_household');
    assert.deepEqual(descHouse.parameters.properties.action.enum, expectedActions);
    assert.deepEqual(srcHouse.parameters.properties.action.enum, expectedActions);
    assert.deepEqual(desc.tools.map((t) => t.name), DUO_DESCRIBE.tools.map((t) => t.name));
  } finally {
    env.close();
    for (const d of tmpFiles) {
      try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
    }
  }
});

test('7 天无终局冻结不自动解冻、有效回执恢复收敛；封键信封不一致硬拒；SQLITE_BUSY 5 次带抖动重试', () => {
  const env = makeEnv();
  try {
    const op = createWithPreauth(env, {
      clientRequestId: 'stale-freeze-1', nowMs: env.now + 100,
      actionType: 'care_sick', params: { careKind: 'medicine' }, trustedAmountCents: 2800,
    });
    const sa = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: env.now + 101 });
    const outT = sa.tickets.find((x) => x.opId === op.opId && x.stage === 'out');
    sync(env, env.sessionA, 'saveA', 1, [
      receiptFor(outT, env.sessionA, 'saveA', 1, 150, 'committed', { escrowPayload: { cash: 28 }, escrowDigest: 'dig-s1' }),
    ], { nowMs: env.now + 102 });
    // 24h 超时 → IN_CANCEL_PENDING
    const expiredAt = env.now + 102 + 24 * 3_600_000 + 1;
    const exp = sync(env, env.sessionB, 'saveB', 1, [], { nowMs: expiredAt });
    assert.equal(env.engine.getOpById(op.opId).state, 'IN_CANCEL_PENDING');
    const cancelIn = exp.tickets.find((x) => x.opId === op.opId && x.stage === 'cancel_in');
    assert.ok(cancelIn);
    // 超过 7 天无终局 → FROZEN_RECONCILE，保留原状态且不得误退款
    const staleAt = expiredAt + COOP_FROZEN_TIMEOUT_MS + 1000;
    env.engine.tickTimeouts(staleAt);
    const frozen = env.engine.getOpById(op.opId);
    assert.equal(frozen.state, 'FROZEN_RECONCILE');
    assert.equal(frozen.frozenFromState, 'IN_CANCEL_PENDING');
    assert.ok(!sync(env, env.sessionA, 'saveA', 1, [], { nowMs: staleAt + 1 }).tickets.some((x) => x.opId === op.opId && (x.stage === 'refund' || x.stage === 'cancel_in')), '冻结期间禁自动退款/禁投递原票');
    // 普通同步不会自动解冻 7 天冻结单
    sync(env, env.sessionB, 'saveB', 1, [], { nowMs: staleAt + 2 });
    assert.equal(env.engine.getOpById(op.opId).state, 'FROZEN_RECONCILE');
    // 有效目标拒收回执：从 frozenFromState 恢复并转入 REFUND_PENDING（不直接退款）
    const rec = sync(env, env.sessionB, 'saveB', 1, [
      receiptFor(cancelIn, env.sessionB, 'saveB', 1, 151, 'rejected', { reason: 'stale_target_reject' }),
    ], { nowMs: staleAt + 3 });
    assert.ok(rec.ackedTicketIds.includes(cancelIn.ticketId));
    assert.equal(env.engine.getOpById(op.opId).state, 'REFUND_PENDING');
    const refundT = sync(env, env.sessionA, 'saveA', 1, [], { nowMs: staleAt + 4 }).tickets.find((x) => x.opId === op.opId && x.stage === 'refund');
    assert.ok(refundT, '恢复后走原分支发退款票');
    sync(env, env.sessionA, 'saveA', 1, [receiptFor(refundT, env.sessionA, 'saveA', 1, 152)], { nowMs: staleAt + 5 });
    assert.equal(env.engine.getOpById(op.opId).state, 'REFUNDED');

    // 封键请求改金额/换租：与原预占信封不一致必须硬拒 PREAUTH_CONFLICT
    const prep = env.engine.preparePreauth(env.sessionA, prepReq(env.now + 1000, { clientRequestId: 'seal-tamper' }));
    assert.throws(
      () => env.engine.sealCreateKey(env.sessionA, {
        sourceSaveInstanceId: 'saveA', sourceSaveGeneration: 1, clientRequestId: 'seal-tamper',
        actionType: 'gift_roommate', paramsHash: prep.initiator.envelope.paramsHash,
        leaseId: env.leaseId, initiatorDuoId: 'pa', initiatorSaveId: 'saveA', initiatorSaveGen: 1,
        targetDuoId: 'pb', targetSaveId: 'saveB', targetSaveGen: 1,
        trustedAmountCents: 9999, originDateKey: SERVICE_DATE, nowMs: env.now + 1001,
      }),
      /PREAUTH_CONFLICT/,
    );

    // SQLITE_BUSY 5 次带退避重试：耗尽后抛原错，成功时只重试必要次数
    let attempts = 0;
    const busyErr = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
    assert.throws(() => withSqliteBusyRetry(() => { attempts += 1; throw busyErr; }), /SQLITE_BUSY/);
    assert.equal(attempts, 6, '首次 + 5 次重试');
    let attempts2 = 0;
    const okVal = withSqliteBusyRetry(() => { attempts2 += 1; if (attempts2 < 3) throw busyErr; return 'ok'; });
    assert.equal(okVal, 'ok');
    assert.equal(attempts2, 3);
  } finally {
    env.close();
  }
});
