import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { DUO_DEFAULTS, DuoHubServer, DuoWorld, hashCoopParams, loadPendingIntents } from '../src/index.ts';

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SERVICE_DATE = '2026-12-27';
const OK_CAPS = { coopProtocolVersion: 2, supportsPreauth: true, supportsDualTrackAuth: true, supportsSaveFloor: true };

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function makeHost() {
  const events = [];
  const deferred = [];
  return {
    events,
    deferred,
    host: {
      log: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
      pushEvent: async (e) => { events.push(e); return { ...e, cursor: events.length, origin: 'external', contextDelivery: 'deliver' }; },
      pushDeferred: (e, o) => { deferred.push({ e, o }); return deferred.length; },
      drainPendingEvents: async () => [],
    },
  };
}

function makeSide(base, hubDir, petId, opts = {}) {
  const dataDir = join(base, petId, 'data');
  const botDir = join(base, petId, 'bot');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(botDir, { recursive: true });
  const { host, events, deferred } = makeHost();
  const saveId = opts.saveId || `file_${petId}`;
  const p = {
    petId, dataDir, botDir, saveId, host, events, deferred, world: null, seq: 0, pendingReceipts: [],
    read(name) { return readJson(join(dataDir, `${name}.json`)); },
    write(name, obj) { writeFileSync(join(dataDir, `${name}.json`), JSON.stringify(obj, null, 2)); },
    public(over = {}) {
      const now = Date.now();
      p.write('life-public', {
        protocolVersion: 2, schemaVersion: 1, updatedAtMs: now,
        town: { id: 'lanzhou', name: '兰州' },
        home: { tier: 'old' },
        ledger: { cash: 5000, ownCash: 5000, allowanceCash: 123 },
        herLocalMoment: { dateKey: SERVICE_DATE },
        coopCapabilities: OK_CAPS,
        saveInstanceId: saveId,
        saveGeneration: 1,
        decorSampledAtMs: 0,
        publicDecor: [],
        sharingEnabled: true,
        ...over,
      });
    },
    guard(seq) {
      p.write('duo-coop-guard', { protocolVersion: 2, schemaVersion: 1, saveInstanceId: saveId, saveGeneration: 1, stateSeq: seq });
    },
    receipts(seq, list) {
      p.write('duo-coop-receipts', { protocolVersion: 2, schemaVersion: 1, updatedAtMs: Date.now(), saveInstanceId: saveId, saveGeneration: 1, stateSeq: seq, receipts: list });
    },
    actions() { return p.read('duo-coop-actions'); },
    tickets() { return p.actions()?.tickets || []; },
    t(stage, opId) { return p.tickets().find((x) => x.stage === stage && (!opId || x.opId === opId)); },
    findTicket(stage, includes) { return p.tickets().find((x) => x.stage === stage && JSON.stringify(x).includes(includes)); },
    async init(cfgOver = {}) {
      p.public();
      p.guard(0);
      p.receipts(0, []);
      p.world = new DuoWorld({
        cfg: { ...DUO_DEFAULTS(), enabled: true, mode: 'local', hubDir, petId, petName: petId, wakeTier: 'full', ...cfgOver },
        dataDir, botDir, packageDir: PKG_ROOT, repoRoot: PKG_ROOT, botName: petId, persist: async () => {},
      });
      await p.world.start(host);
      return p;
    },
    call(name, args) { return p.world.tools().find((t) => t.name === name).handler(args); },
    coop(id, args = {}) { return p.call('duo_household', { action: 'gift_roommate', giftKind: 'cash', amount: 10, ...args, clientRequestId: id }); },
    addReceipt(ticket, status = 'committed', extra = {}) {
      p.seq += 1;
      const rc = {
        receiptSeq: p.seq, ticketId: ticket.ticketId, stage: ticket.stage,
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
      p.pendingReceipts.push(rc);
      p.guard(p.seq);
      return rc;
    },
    async tick() {
      p.receipts(p.seq, p.pendingReceipts);
      await p.world.tick();
      const act = p.read('duo-coop-actions');
      const acked = new Set((act?.ackedReceipts || []).map((x) => x.ticketId));
      p.pendingReceipts = p.pendingReceipts.filter((r) => !acked.has(r.ticketId));
      p.receipts(p.seq, p.pendingReceipts);
      return act;
    },
    async stop() { await p.world?.stop?.(); },
  };
  return p;
}

function leaseIdFromHub(hubDir) {
  const db = new DatabaseSync(join(hubDir, 'duo-hub.sqlite'), { readOnly: true });
  const row = db.prepare("SELECT lease_id FROM shared_leases WHERE status='LOCKING' ORDER BY rowid DESC LIMIT 1").get();
  db.close();
  return row?.lease_id || '';
}

function hubQuery(hubDir, sql, ...args) {
  const db = new DatabaseSync(join(hubDir, 'duo-hub.sqlite'), { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}

async function withPair(fn, opts = {}) {
  const base = mkdtempSync(join(tmpdir(), 'duo-world-coop-'));
  const hubDir = join(base, 'hub');
  mkdirSync(hubDir, { recursive: true });
  const server = new DuoHubServer(hubDir, 'peta', 'local-test');
  await server.start();
  const a = makeSide(base, hubDir, 'peta', opts.aOpts || {});
  const b = makeSide(base, hubDir, 'petb', opts.bOpts || {});
  let leaseId = '';
  try {
    await a.init(opts.aCfg || {});
    await b.init(opts.bCfg || {});
    await a.tick();
    await b.tick();
    if (opts.noLease) {
      await fn({ a, b, hubDir, server, base, leaseId });
      return;
    }
    const propose = await a.call('duo_lease', { action: 'propose', homeTier: 'old', townName: '兰州', splitRatio: 0.5 });
    assert.ok(!propose.failed, propose.text);
    const accept = await b.call('duo_lease', { action: 'accept' });
    assert.ok(!accept.failed, accept.text);
    leaseId = leaseIdFromHub(hubDir);
    for (const p of [a, b]) {
      p.write('duo-shared-lease-receipts', {
        schemaVersion: 1, petId: p.petId,
        leaseReceipts: [{ kind: 'lock_commit', opId: `lock:${leaseId}`, leaseId, amountCents: 0 }],
      });
      await p.tick();
    }
    await a.tick();
    await b.tick();
    const active = hubQuery(hubDir, "SELECT COUNT(*) n FROM shared_leases WHERE status='ACTIVE'")[0]?.n;
    assert.equal(active, 1, 'lease ACTIVE');
    await fn({ a, b, hubDir, server, base, leaseId });
  } finally {
    await a.stop();
    await b.stop();
    await server.stop().catch(() => {});
    try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
}

/** 驱动一笔转移类订单直到 APPLIED（真实世界 + 真实 Hub HTTP/SQLite/文件桥）。 */
async function runTransferToApplied(a, b, hubDir, id, args = {}) {
  const created = await a.coop(id, args);
  assert.ok(!created.failed, created.text);
  await b.tick();
  const pa = a.findTicket('preauth_spend', `:${id}:`);
  const pb = b.findTicket('preauth_spend', `:${id}:`);
  assert.ok(pa && pb, '双端 preauth_spend 票');
  a.addReceipt(pa, 'committed', { preauthId: `pa-${id}` });
  await a.tick();
  b.addReceipt(pb, 'committed', { preauthId: `pb-${id}` });
  await b.tick();
  await a.tick();
  const op = hubQuery(hubDir, 'SELECT op_id, state, in_published_at_ms FROM duo_coop_ops WHERE client_request_id=?', id)[0];
  assert.ok(op, '双端确认后已建单');
  assert.equal(op.state, 'OUT_PENDING');
  const out = a.t('out', op.op_id);
  assert.ok(out, '建单后签发 out');
  const escrowPayload = { kind: 'cash', cents: (args.amount || 10) * 100 };
  a.addReceipt(out, 'committed', { escrowPayload, escrowDigest: `digest-${id}` });
  await a.tick();
  await b.tick();
  const inT = b.t('in', op.op_id);
  assert.ok(inT, 'out 扣款后签发 in');
  b.addReceipt(inT, 'committed', { escrowDigest: `digest-${id}` });
  await b.tick();
  await a.tick();
  const erel = a.t('escrow_release', op.op_id);
  assert.ok(erel, '转移类 APPLIED 签发 escrow_release');
  a.addReceipt(erel, 'committed');
  await a.tick();
  return op.op_id;
}

test('真实世界两阶段：预占空 ID 不建单；双端肯定回执后建单发 out→in→escrow_release；ACK 成对合并、零 SSE/互醒', async () => {
  await withPair(async ({ a, b, hubDir, server }) => {
    assert.equal(a.world.tools().length, 8, '顶层 8 工具');
    const hh = a.world.tools().find((t) => t.name === 'duo_household');
    assert.deepEqual(hh.parameters.properties.action.enum, ['add_pantry', 'cook_meal', 'deposit_savings', 'toggle_chore', 'leave_fridge_note', 'set_home_city', 'join_work', 'share_meal', 'care_sick', 'gift_roommate', 'help_farm', 'help_pet', 'coop_status']);
    a.events.length = 0; b.events.length = 0; a.deferred.length = 0; b.deferred.length = 0;
    const broadcasts = [];
    const origBroadcast = server.broadcast.bind(server);
    server.broadcast = (ev, data, ...rest) => { broadcasts.push([ev, data?.kind || '']); return origBroadcast(ev, data, ...rest); };

    const created = await a.coop('g1');
    assert.ok(!created.failed, created.text);
    assert.match(created.text, /等待双方完成不可变预占确认/);
    assert.equal(hubQuery(hubDir, 'SELECT COUNT(*) n FROM duo_coop_ops')[0].n, 0, '预占确认前不得建单');
    assert.deepEqual(a.tickets().map((t) => t.stage), ['preauth_spend'], '只能拿到预占票，绝不提前发 out');
    assert.deepEqual(b.tickets(), [], 'B 尚未取票');
    await b.tick();
    const pa = a.findTicket('preauth_spend', ':g1:');
    const pb = b.findTicket('preauth_spend', ':g1:');
    assert.ok(pa && pb);
    assert.equal(pa.params.giftKind, 'cash');
    assert.equal(pa.params.amount, 10, '预占票携带真实参数供重核');
    assert.equal(loadPendingIntents(a.dataDir).length, 1, '意图持久保留直到确认');

    // A 单侧肯定回执：仍不得建单/发 out
    a.addReceipt(pa, 'committed', { preauthId: 'pa-g1' });
    await a.tick();
    assert.equal(hubQuery(hubDir, 'SELECT COUNT(*) n FROM duo_coop_ops')[0].n, 0);
    assert.deepEqual(a.tickets().map((t) => t.stage), []);
    assert.equal(loadPendingIntents(a.dataDir).length, 1);

    // B 肯定回执 → A 下一 tick 原子建单并取得 out
    b.addReceipt(pb, 'committed', { preauthId: 'pb-g1' });
    await b.tick();
    assert.equal(hubQuery(hubDir, 'SELECT COUNT(*) n FROM duo_coop_ops')[0].n, 0, '仅目标确认/发起方尚未发起建单');
    await a.tick();
    assert.equal(loadPendingIntents(a.dataDir).length, 0, '建单后清理意图');
    const op = hubQuery(hubDir, 'SELECT op_id, state FROM duo_coop_ops WHERE client_request_id=?', 'g1')[0];
    assert.ok(op);
    assert.equal(op.state, 'OUT_PENDING');
    const out = a.t('out', op.op_id);
    assert.ok(out);
    assert.equal(b.t('in', op.op_id), undefined, 'out 未扣款前绝不发布 in');

    const escrowPayload = { kind: 'cash', cents: 1000 };
    a.addReceipt(out, 'committed', { escrowPayload, escrowDigest: 'dg1' });
    await a.tick();
    await b.tick();
    assert.equal(hubQuery(hubDir, 'SELECT state FROM duo_coop_ops WHERE op_id=?', op.op_id)[0].state, 'IN_PENDING');
    const inT = b.t('in', op.op_id);
    assert.ok(inT, '发布 in 票给目标');
    assert.deepEqual(inT.escrowPayload, escrowPayload);
    assert.equal(inT.escrowDigest, 'dg1');
    b.addReceipt(inT, 'committed', { escrowDigest: 'dg1' });
    await b.tick();
    await a.tick();
    const erel = a.t('escrow_release', op.op_id);
    assert.ok(erel, 'APPLIED 后源端收到 escrow_release');
    a.addReceipt(erel, 'committed');
    await a.tick();
    assert.equal(hubQuery(hubDir, 'SELECT state FROM duo_coop_ops WHERE op_id=?', op.op_id)[0].state, 'APPLIED');
    assert.deepEqual(a.tickets(), []);
    const actA = a.actions();
    assert.ok(actA.ackedReceipts.some((p) => p.ticketId === erel.ticketId && Number.isInteger(p.receiptSeq)));
    assert.ok(actA.ackedReceipts.every((p) => p.ticketId && Number.isInteger(p.receiptSeq)));
    assert.equal(a.read('duo-public').pendingCoopOps.length, 0);
    assert.equal(a.events.length + b.events.length, 0, '协作路径不得触发宿主事件');
    assert.equal(a.deferred.length + b.deferred.length, 0, '协作路径不得触发延迟互醒');
    assert.equal(broadcasts.filter(([ev]) => ev === 'message').length, 0, 'SSE 不得有 message 广播');
  });
});

test('目标预占被拒（日额满）：不建单不发执行票；原子封键补投双端 preauth_release 且可 ACK 收敛', async () => {
  await withPair(async ({ a, b, hubDir }) => {
    const res = await a.coop('deny1');
    assert.ok(!res.failed, res.text);
    await b.tick();
    const pb = b.findTicket('preauth_spend', ':deny1:');
    assert.ok(pb);
    b.addReceipt(pb, 'rejected', { reason: 'daily limit', code: 'COOP_DAILY_LIMIT' });
    await b.tick();
    await a.tick();
    const op = hubQuery(hubDir, 'SELECT state FROM duo_coop_ops WHERE client_request_id=?', 'deny1')[0];
    assert.equal(op?.state, 'CREATE_SEALED', '建单前拒绝只会封键，不会留下半成品业务单');
    assert.equal(hubQuery(hubDir, "SELECT COUNT(*) n FROM duo_coop_stage_outbox WHERE stage IN ('out','in')")[0].n, 0, '绝不发执行票');
    await b.tick();
    await a.tick();
    const relA = a.findTicket('preauth_release', 'deny1');
    const relB = b.findTicket('preauth_release', 'deny1');
    assert.ok(relA && relB, '双端都收到释放票');
    assert.equal(relA.noRefundAssets, true);
    assert.equal(relA.opId, undefined, '未建单封键释放票无 opId');
    a.addReceipt(relA, 'acked');
    b.addReceipt(relB, 'acked');
    await a.tick();
    await b.tick();
    assert.equal(a.tickets().length, 0);
    assert.equal(b.tickets().length, 0);
    assert.equal(loadPendingIntents(a.dataDir).length, 0);
    // 同请求键重试：永久封键，不重建
    const retry = await a.coop('deny1');
    assert.equal(retry.failed, true);
    assert.match(retry.text, /CREATE_SEALED|封存|封键/);
  });
});

test('主档回退隔离：guard 低于滞带回执序号触发 hold/freeze，异端拒绝不能推进，guard 恢复后才解除', async () => {
  await withPair(async ({ a, b, hubDir }) => {
    const r = await a.coop('guard1');
    assert.ok(!r.failed, r.text);
    await b.tick();
    const pa = a.findTicket('preauth_spend', ':guard1:');
    const pb = b.findTicket('preauth_spend', ':guard1:');
    a.addReceipt(pa, 'committed', { preauthId: 'pa-g' });
    await a.tick();
    b.addReceipt(pb, 'committed', { preauthId: 'pb-g' });
    await b.tick();
    await a.tick();
    const op = hubQuery(hubDir, 'SELECT op_id,state FROM duo_coop_ops WHERE client_request_id=?', 'guard1')[0];
    assert.ok(op);
    const out = a.t('out', op.op_id);
    assert.ok(out);
    // 模拟 guard 回退到 1、receipts 滞留高序号 50：世界上报 reportedStateSeq=1 与 receipt seq50
    a.seq = 49;
    a.addReceipt(out, 'rejected', { reason: 'late_after_rollback' });
    a.guard(1);
    await a.tick();
    const actHold = a.actions();
    assert.equal(actHold.reconcileHold, true);
    assert.equal(actHold.ackedReceipts.length, 0, '隔离期间不得写 ACK');
    assert.equal(a.tickets().length, 0, '隔离期间不得发新票');
    assert.equal(hubQuery(hubDir, 'SELECT state FROM duo_coop_ops WHERE op_id=?', op.op_id)[0].state, 'FROZEN_RECONCILE');
    // 另一端空轮询与拒绝都不能解冻/推进
    await b.tick();
    assert.equal(b.actions().reconcileHold, true);
    b.addReceipt({
      ticketId: 'peer-fake', stage: 'preauth_spend',
      preauthKey: pb.preauthKey,
      executor: { executorRole: 'target', executorDuoId: 'petb', executorSaveId: b.saveId, executorSaveGen: 1 },
    }, 'rejected');
    await b.tick();
    assert.equal(hubQuery(hubDir, 'SELECT state FROM duo_coop_ops WHERE op_id=?', op.op_id)[0].state, 'FROZEN_RECONCILE');
    // guard 恢复到 50：同档核验通过后解除隔离
    a.guard(50);
    a.pendingReceipts = [];
    await a.tick();
    assert.equal(a.actions().reconcileHold, false);
    assert.equal(hubQuery(hubDir, 'SELECT state FROM duo_coop_ops WHERE op_id=?', op.op_id)[0].state, 'OUT_PENDING');
  });
});

test('登记表损坏/截断与历史水位：不按初装放行；历史库水位仅由原 Hub HTTP floor-sync 修复', async () => {
  {
    const base = mkdtempSync(join(tmpdir(), 'duo-floor-corrupt-'));
    const hubDir = join(base, 'hub');
    mkdirSync(hubDir, { recursive: true });
    const server = new DuoHubServer(hubDir, 'peta', 'local-test');
    await server.start();
    const a = makeSide(base, hubDir, 'peta');
    const b = makeSide(base, hubDir, 'petb');
    try {
      await a.init();
      await b.init();
      await a.tick();
      await b.tick();
      for (const p of [a, b]) p.public({ herLocalMoment: { dateKey: SERVICE_DATE } });
      const propose = await a.call('duo_lease', { action: 'propose', homeTier: 'old', townName: '兰州', splitRatio: 0.5 });
      const accept = await b.call('duo_lease', { action: 'accept' });
      assert.ok(!propose.failed && !accept.failed);
      const leaseId = leaseIdFromHub(hubDir);
      for (const p of [a, b]) {
        p.write('duo-shared-lease-receipts', { schemaVersion: 1, petId: p.petId, leaseReceipts: [{ kind: 'lock_commit', opId: `lock:${leaseId}`, leaseId, amountCents: 0 }] });
        await p.tick();
      }
      await a.tick(); await b.tick();
      writeFileSync(join(a.dataDir, 'duo-coop-save-floors.json'), '{');
      const res = await a.coop('corrupt1');
      assert.equal(res.failed, true);
      assert.match(res.text, /RECONCILE_HOLD|对账隔离/);
      assert.equal(hubQuery(hubDir, 'SELECT COUNT(*) n FROM duo_coop_ops')[0].n, 0, '登记表损坏禁止建单/预占');
      await a.tick();
      assert.equal(a.actions().reconcileHold, true, '损坏登记表不能解释为初装，必须隔离');
      assert.equal(hubQuery(hubDir, 'SELECT COUNT(*) n FROM duo_coop_ops')[0].n, 0);
      assert.equal(loadPendingIntents(a.dataDir).length, 0, '无预占痕迹的确定性失败不留下悬空意图');
    } finally {
      await a.stop(); await b.stop(); await server.stop().catch(() => {});
      try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
    }
  }
  {
    // 历史旧库 pending=4 > DB 3：客户端不得直写；由当前世界经旧 Hub HTTP floor-sync 修复
    const base = mkdtempSync(join(tmpdir(), 'duo-floor-http-'));
    const oldHubDir = join(base, 'oldhub');
    const newHubDir = join(base, 'newhub');
    mkdirSync(oldHubDir, { recursive: true });
    mkdirSync(newHubDir, { recursive: true });
    const oldServer = new DuoHubServer(oldHubDir, 'peta', 'local-test');
    await oldServer.start();
    const oldA = makeSide(base, oldHubDir, 'peta');
    try {
      await oldA.init();
      await oldA.tick();
      // 用一个真实 hub uuid 给旧库登记历史水位 3（通过引擎 upsert 一次真实调用）
      const oldMeta = oldServer.store.coopEngine.getHubMeta();
      oldServer.store.coopEngine.upsertHubSaveFloor(oldA.saveId, 1, 3, oldMeta.hubUuid, Date.now());
      const oldDbFloor = () => {
        const db = new DatabaseSync(join(oldHubDir, 'duo-hub.sqlite'), { readOnly: true });
        const row = db.prepare('SELECT min_receipt_seq m FROM duo_coop_save_floors WHERE save_instance_id=?').get(oldA.saveId);
        db.close();
        return row?.m ?? 0;
      };
      assert.equal(oldDbFloor(), 3);
      await oldA.stop();
      // 独立登记表停留在旧 Hub 且 pending=4（模拟中断未闭环）
      writeFileSync(join(oldA.dataDir, 'duo-coop-save-floors.json'), JSON.stringify({
        protocolVersion: 2, schemaVersion: 1, updatedAtMs: Date.now(),
        saves: {
          [`${oldA.saveId}:1`]: {
            saveInstanceId: oldA.saveId, saveGeneration: 1, globalConfirmedFloor: 4, pendingFloor: 4,
            hubs: { [oldMeta.hubUuid]: { hubUuid: oldMeta.hubUuid, hubDir: oldHubDir, confirmedFloor: 3, pendingFloor: 4, lastVerifiedAtMs: Date.now() } },
            updatedAtMs: Date.now(),
          },
        },
      }));
      // 切到新 Hub 启动新世界（同一 dataDir）
      const newServer = new DuoHubServer(newHubDir, 'peta', 'local-test');
      await newServer.start();
      const newA = makeSide(base, newHubDir, 'peta');
      try {
        await newA.init();
        newA.guard(4);
        await newA.tick();
        assert.equal(oldDbFloor(), 4, '历史库水位由原 Hub HTTP floor-sync 修复到 4');
        const act = newA.actions();
        assert.equal(act.reconcileHold, false, '修复并 guard=4 后应解除隔离');
      } finally {
        await newA.stop();
        await newServer.stop().catch(() => {});
      }
    } finally {
      await oldA.stop().catch(() => {});
      await oldServer.stop().catch(() => {});
      try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
    }
  }
});

test('装饰原子快照与共享归属：lease 旧回执不混入；sharing false/配置关清空；未来样本不覆盖缓存', async () => {
  await withPair(async ({ a, b }) => {
    const t = Date.now() - 1200;
    const current = [{ id: 'new_sofa', name: '新沙发', room: 'living_room' }];
    a.public({ decorSampledAtMs: t, publicDecor: current, sharingEnabled: true });
    a.write('duo-shared-lease-receipts', {
      schemaVersion: 1, petId: 'peta',
      leaseReceipts: [],
      publicDecor: [{ id: 'old', name: '旧沙发', room: 'living_room' }],
      decorSampledAtMs: t - 100000,
      sourceSaveId: 'older', sourceSaveGen: 44, leaseId: 'former',
    });
    await a.tick();
    await b.tick();
    let snap = b.read('duo-shared-lease')?.partnerPublicDecorSnapshot;
    assert.ok(snap, '目标收到公共装饰快照');
    assert.deepEqual(snap.items.map((x) => x.id), ['new_sofa']);
    assert.equal(snap.decorSampledAtMs, t);
    assert.equal(snap.sourceSaveId, a.saveId);
    assert.equal(snap.sharingEnabled, true);
    // 公共文件 sharingEnabled:false 立即清空
    a.public({ decorSampledAtMs: t + 10, publicDecor: current, sharingEnabled: false });
    await a.tick();
    await b.tick();
    snap = b.read('duo-shared-lease')?.partnerPublicDecorSnapshot;
    assert.deepEqual(snap.items, []);
    assert.equal(snap.sharingEnabled, false);
    // 未来样本不得覆盖既有可信缓存：先放有效新样本，再未来样本应保持上一次可信值
    const t2 = Date.now() - 500;
    const newer = [{ id: 'bookshelf', name: '书架', room: 'living_room' }];
    a.public({ decorSampledAtMs: t2, publicDecor: newer, sharingEnabled: true });
    await a.tick(); await b.tick();
    snap = b.read('duo-shared-lease')?.partnerPublicDecorSnapshot;
    assert.deepEqual(snap.items.map((x) => x.id), ['bookshelf']);
    assert.equal(snap.decorSampledAtMs, t2);
    a.public({ decorSampledAtMs: Date.now() + 999999, publicDecor: [{ id: 'future', name: '未来家具', room: 'kitchen' }], sharingEnabled: true });
    await a.tick(); await b.tick();
    snap = b.read('duo-shared-lease')?.partnerPublicDecorSnapshot;
    assert.deepEqual(snap.items.map((x) => x.id), ['bookshelf'], '未来样本不得覆盖缓存');
    assert.equal(snap.decorSampledAtMs, t2);
  });
});

test('配置 shareLifeAndJourney=false 清空公共装饰共享', async () => {
  await withPair(async ({ a, b }) => {
    const t = Date.now() - 1200;
    a.public({ decorSampledAtMs: t, publicDecor: [{ id: 'sofa', name: '沙发', room: 'living_room' }], sharingEnabled: true });
    await a.tick(); await b.tick();
    assert.equal(b.read('duo-shared-lease')?.partnerPublicDecorSnapshot.items.length, 1);
    await a.stop();
    await a.init({ shareLifeAndJourney: false });
    await a.tick(); await b.tick();
    const snap = b.read('duo-shared-lease')?.partnerPublicDecorSnapshot;
    assert.deepEqual(snap.items, []);
    assert.equal(snap.sharingEnabled, false);
  });
});

test('病次固定与选料锁定：预占参数含原病次/唯一 itemId，后续病次变化不串单；跨日预占自动封键释放', async () => {
  await withPair(async ({ a, b, hubDir }) => {
    b.public({ isSick: true, sickEpisodeId: 'ILL-1', sickSampledAtMs: Date.now() - 7000 });
    await b.tick();
    await a.tick();
    const r = await a.coop('care1', { action: 'care_sick', careKind: 'medicine', amount: 999 });
    assert.ok(!r.failed, r.text);
    const pa = a.findTicket('preauth_spend', ':care1:');
    assert.equal(pa.params.expectedSickEpisodeId, 'ILL-1', '预占票携带原始病次');
    assert.equal(pa.trustedAmountCents, 2800, '权威药价 2800 分，不信自报金额');
    const expectedHash = hashCoopParams('care_sick', { careKind: 'medicine', expectedSickEpisodeId: 'ILL-1', amount: 999 });
    const envHash = pa.preauthEnvelope.paramsHash;
    assert.equal(envHash, hashCoopParams('care_sick', pa.params), 'paramsHash 覆盖完整预占参数');
    void expectedHash;
    // B 病次换成 ILL-2 后再确认预占：建单/执行票仍固定 ILL-1
    b.public({ isSick: true, sickEpisodeId: 'ILL-2', sickSampledAtMs: Date.now() - 3000 });
    await b.tick();
    await b.tick();
    const pb = b.findTicket('preauth_spend', ':care1:');
    assert.ok(pb);
    a.addReceipt(pa, 'committed', { preauthId: 'pa-care' });
    await a.tick();
    b.addReceipt(pb, 'committed', { preauthId: 'pb-care' });
    await b.tick();
    await a.tick();
    const op = hubQuery(hubDir, 'SELECT op_id, params_json FROM duo_coop_ops WHERE client_request_id=?', 'care1')[0];
    assert.ok(op);
    assert.equal(JSON.parse(op.params_json).expectedSickEpisodeId, 'ILL-1');
    const out = a.t('out', op.op_id);
    assert.ok(out);
    assert.equal(out.params.expectedSickEpisodeId, 'ILL-1', '执行票仍绑定原病次，不串 ILL-2');

    // 选料锁定：同名异价菜品按显式 itemId 唯一固定，预占参数只带 itemId
    a.public({
      herLocalMoment: { dateKey: SERVICE_DATE },
      cookedDishes: [
        { id: 'other', recipeId: 'tomato_egg_soup', name: '番茄鸡蛋汤', qty: 1, unitCost: 60 },
        { id: 'chosen', recipeId: 'tomato_egg_soup', name: '番茄鸡蛋汤', qty: 1, unitCost: 7 },
      ],
    });
    await a.tick();
    const meal = await a.coop('pin1', { action: 'share_meal', itemId: 'chosen', dishName: '番茄鸡蛋汤' });
    assert.ok(!meal.failed, meal.text);
    const pm = a.findTicket('preauth_spend', ':pin1:');
    assert.equal(pm.params.itemId, 'chosen');
    assert.equal(pm.params.dishName, undefined, '显式 itemId 时不再带可被同名误匹配的菜名');

    // 跨日：预占后服务日切到次日，A 不再建单而是封键并释放
    const mid = await a.coop('mid1');
    assert.ok(!mid.failed, mid.text);
    a.public({ herLocalMoment: { dateKey: '2026-12-28' }, cookedDishes: [] });
    await a.tick();
    const sealed = hubQuery(hubDir, 'SELECT state, service_date FROM duo_coop_ops WHERE client_request_id=?', 'mid1')[0];
    assert.equal(sealed?.state, 'CREATE_SEALED', '跨日首次建单被拒并封键');
    assert.equal(a.actions().serviceDate, '2026-12-28');
    assert.ok(!a.findTicket('out', ':mid1:') && !a.findTicket('in', ':mid1:'));
    assert.ok(a.tickets().some((t) => t.stage === 'preauth_release' && JSON.stringify(t).includes('mid1')));
  });
});

test('第三轮真实入口：任一方隔离暂停建单与首发票、恢复逐方闭合；退租/降级后未交付入账票不再发出并转原路退款', async () => {
  await withPair(async ({ a, b, hubDir }) => {
    const pending = await a.coop('iso1');
    assert.ok(!pending.failed, pending.text);
    await b.tick();
    const pa = a.findTicket('preauth_spend', ':iso1:');
    const pb = b.findTicket('preauth_spend', ':iso1:');
    a.addReceipt(pa, 'committed', { preauthId: 'pa-iso1' });
    await a.tick();
    b.addReceipt(pb, 'committed', { preauthId: 'pb-iso1' });
    await b.tick();
    // 目标方进入隔离（Life quarantine）并在下一轮上报 Hub
    b.public({ quarantined: true, quarantineReason: '合成隔离', herLocalMoment: { dateKey: SERVICE_DATE } });
    await b.tick();
    await a.tick();
    assert.equal(a.actions().reconcileHold, true, '目标仍隔离时发起方必须暂停（不得建单发 out）');
    assert.equal(hubQuery(hubDir, "SELECT COUNT(*) n FROM duo_coop_ops WHERE client_request_id='iso1'")[0].n, 0);
    assert.ok(!a.tickets().some((t) => t.stage === 'out'));
    // 目标恢复后：B 干净同步闭合自身隔离，A 才能继续建单拿 out
    b.public({ herLocalMoment: { dateKey: SERVICE_DATE } });
    await b.tick();
    await a.tick();
    const op = hubQuery(hubDir, "SELECT op_id,state FROM duo_coop_ops WHERE client_request_id='iso1'")[0];
    assert.equal(op?.state, 'OUT_PENDING');
    assert.ok(a.t('out', op.op_id), '逐方闭合后恢复建单并发 out');

    // 源端已扣款，目标尚未取 in 时退租：目标不再得到首次 in 票，直接转退款核对
    a.addReceipt(a.t('out', op.op_id), 'committed', {
      escrowPayload: { kind: 'cash', cents: 1000 }, escrowDigest: 'd-iso1',
    });
    await a.tick();
    assert.equal(hubQuery(hubDir, 'SELECT state FROM duo_coop_ops WHERE op_id=?', op.op_id)[0].state, 'IN_PENDING');
    await b.call('duo_lease', { action: 'dissolve' });
    await b.tick();
    await a.tick();
    // 契约 74/92-94：已发布 in 不得直退，先撤回 in 并等目标持久封票/拒收证据
    assert.equal(hubQuery(hubDir, 'SELECT state FROM duo_coop_ops WHERE op_id=?', op.op_id)[0].state, 'IN_CANCEL_PENDING');
    assert.ok(!b.tickets().some((t) => t.stage === 'in'), '退租后未取过的首次入账票绝不发出');
    const cancelIn = b.t('cancel_in', op.op_id);
    assert.ok(cancelIn, '已发布 in 应撤回并下发 cancel_in 等目标持久证明');
    assert.ok(!a.tickets().some((t) => t.stage === 'refund'), '目标证明前不得提前退款');
    b.addReceipt(cancelIn, 'cancelled_sealed');
    await b.tick();
    await a.tick();
    assert.equal(hubQuery(hubDir, 'SELECT state FROM duo_coop_ops WHERE op_id=?', op.op_id)[0].state, 'REFUND_PENDING');
    assert.ok(a.tickets().some((t) => t.stage === 'refund'), '目标持久封票后走原路退款核对');
  });
  await withPair(async ({ a, b, hubDir }) => {
    // 仅一方批准时退租：不得保留悬空预占/待办，按契约封键并双端释额
    const r = await a.coop('endpending');
    assert.ok(!r.failed, r.text);
    await b.tick();
    const pa = a.findTicket('preauth_spend', ':endpending:');
    a.addReceipt(pa, 'committed', { preauthId: 'pa-endpending' });
    await a.tick();
    await b.call('duo_lease', { action: 'dissolve' });
    await a.tick();
    await b.tick();
    await a.tick();
    assert.equal(hubQuery(hubDir, "SELECT state FROM duo_coop_ops WHERE client_request_id='endpending'")[0]?.state, 'CREATE_SEALED');
    assert.ok(a.tickets().some((t) => t.stage === 'preauth_release'));
    assert.ok(b.tickets().some((t) => t.stage === 'preauth_release'));
    assert.equal(loadPendingIntents(a.dataDir).length, 0, '退租封存后不残留待决意图');
  });
});

test('第三轮真实入口：异参重试不覆盖原意图，已建单同键异参返回冲突不误报已建立', async () => {
  await withPair(async ({ a, b, hubDir }) => {
    const first = await a.coop('c30', { amount: 30 });
    assert.ok(!first.failed, first.text);
    const conflictPending = await a.coop('c30', { amount: 31 });
    assert.equal(conflictPending.failed, true);
    assert.match(conflictPending.text, /冲突|不同/);
    const intents = loadPendingIntents(a.dataDir);
    assert.equal(intents.length, 1);
    assert.equal(intents[0].params.amount, 30, '原意图参数保持不变');
    await b.tick();
    const pa = a.findTicket('preauth_spend', ':c30:');
    const pb = b.findTicket('preauth_spend', ':c30:');
    a.addReceipt(pa, 'committed', { preauthId: 'pa-c30' });
    await a.tick();
    b.addReceipt(pb, 'committed', { preauthId: 'pb-c30' });
    await b.tick();
    await a.tick();
    const op = hubQuery(hubDir, "SELECT op_id,state,trusted_amount_cents FROM duo_coop_ops WHERE client_request_id='c30'")[0];
    assert.equal(op?.state, 'OUT_PENDING');
    assert.equal(op?.trusted_amount_cents, 3000);
    // 已建单后同键改价：Hub 409 冲突，工具必须返回失败冲突且不改原单
    const conflictExisting = await a.coop('c30', { amount: 31 });
    assert.equal(conflictExisting.failed, true);
    assert.match(conflictExisting.text, /COOP_REQUEST_CONFLICT|冲突/);
    assert.doesNotMatch(conflictExisting.text, /已建立|响应丢失/);
    const after = hubQuery(hubDir, "SELECT trusted_amount_cents FROM duo_coop_ops WHERE client_request_id='c30'")[0];
    assert.equal(after.trusted_amount_cents, 3000);
  });
});

test('第三轮真实入口：家具快照来源/租约不一致时不发布旧物关联现租约', async () => {
  await withPair(async ({ a, b }) => {
    const t = Date.now() - 1000;
    a.public({
      decorSampledAtMs: t,
      publicDecor: [{ id: 'oldchair', room: 'living_room' }],
      sharingEnabled: true,
      sourceSaveId: 'stale_save',
      sourceSaveGen: 14,
      leaseId: 'stale_lease',
    });
    await a.tick();
    await b.tick();
    const snap = b.read('duo-shared-lease')?.partnerPublicDecorSnapshot;
    assert.ok(snap);
    assert.deepEqual(snap.items, [], '来源档代/租约不一致的旧家具不得发布');
    assert.equal(snap.sharingEnabled, false);
    assert.equal(snap.leaseId, '', '旧物绝不关联当前租约');
  });
});

test('第四轮真实入口：查单不明后同键重试保留原发起时点/意图，Hub 票据与建单沿用以首次记录时间', async () => {
  await withPair(async ({ a, b, hubDir }) => {
    const client = a.world.localClient;
    const origPrepare = client.coopPreparePreauth.bind(client);
    const origLookup = client.coopLookup.bind(client);
    let drop = true;
    client.coopPreparePreauth = async (...args) => {
      if (drop) throw new Error('simulated unsent prepare');
      return origPrepare(...args);
    };
    client.coopLookup = async (...args) => {
      if (drop) throw new Error('simulated lookup interruption');
      return origLookup(...args);
    };
    const first = await a.coop('ur1');
    assert.equal(first.failed, true);
    assert.match(first.text, /状态待核|暂停/);
    const t0 = loadPendingIntents(a.dataDir)[0];
    assert.ok(t0?.createdAtMs > 0);
    assert.equal(t0.attempts, 1);
    assert.equal(t0.uncertain, true);
    assert.equal(hubQuery(hubDir, 'SELECT COUNT(*) n FROM duo_coop_preauth_links')[0].n, 0, '首发未到 Hub');
    await new Promise((r) => setTimeout(r, 25));
    drop = false;
    const retry = await a.coop('ur1');
    assert.ok(!retry.failed, retry.text);
    const t1 = loadPendingIntents(a.dataDir)[0];
    assert.equal(t1.createdAtMs, t0.createdAtMs, '同键重试不改首次发起时点');
    assert.ok(t1.updatedAtMs > t0.updatedAtMs, '更新时间为本次投递时点');
    assert.equal(t1.attempts, 2);
    assert.ok(t1.lastAttemptAtMs > t0.createdAtMs);
    assert.deepEqual(t1.params, t0.params);
    assert.equal(t1.paramsHash, t0.paramsHash);
    assert.equal(t1.trustedAmountCents, t0.trustedAmountCents);
    assert.equal(t1.serviceDate, t0.serviceDate);
    assert.equal(t1.leaseId, t0.leaseId);
    assert.equal(t1.actionType, t0.actionType);
    assert.equal(t1.uncertain, false);
    const hubLink = hubQuery(hubDir, "SELECT created_at_ms FROM duo_coop_preauth_links WHERE client_request_id='ur1'")[0];
    assert.equal(hubLink.created_at_ms, t0.createdAtMs, '预占映射落首次发起时点');
    const outboxRows = hubQuery(hubDir, "SELECT created_at_ms, payload_json FROM duo_coop_stage_outbox WHERE stage='preauth_spend'");
    assert.equal(outboxRows.length, 2);
    for (const r of outboxRows) {
      assert.equal(r.created_at_ms, t0.createdAtMs, 'Hub 票据行时间为首次发起时点');
      assert.equal(JSON.parse(r.payload_json).createdAtMs, t0.createdAtMs, '票据载荷 createdAtMs 为首次发起时点');
    }
    const pa = a.findTicket('preauth_spend', ':ur1:');
    await b.tick();
    const pb = b.findTicket('preauth_spend', ':ur1:');
    assert.ok(pa && pb);
    assert.equal(pa.createdAtMs, t0.createdAtMs);
    assert.equal(pb.createdAtMs, t0.createdAtMs);
    a.addReceipt(pa, 'committed', { preauthId: 'pa-ur1' });
    await a.tick();
    b.addReceipt(pb, 'committed', { preauthId: 'pb-ur1' });
    await b.tick();
    await a.tick();
    const op = hubQuery(hubDir, "SELECT op_id, state, created_at_ms, updated_at_ms FROM duo_coop_ops WHERE client_request_id='ur1'")[0];
    assert.ok(op);
    assert.equal(op.state, 'OUT_PENDING');
    assert.equal(op.created_at_ms, t0.createdAtMs, '建单创建时间沿用首次发起时点');
    assert.ok(op.updated_at_ms > t0.createdAtMs);
    const out = a.t('out', op.op_id);
    assert.ok(out, '建单后签发 out');
    assert.equal(out.createdAtMs, t0.createdAtMs);
    assert.equal(loadPendingIntents(a.dataDir).length, 0);
  });
});

test('第四轮真实入口：已有预占票未回执时同键重复调用不改原意图时间/字段与票据，仅增投递元数据', async () => {
  await withPair(async ({ a, b, hubDir }) => {
    const first = await a.coop('dw1');
    assert.ok(!first.failed, first.text);
    const t0 = loadPendingIntents(a.dataDir)[0];
    assert.equal(t0.attempts, 1);
    const before = hubQuery(hubDir, "SELECT created_at_ms, payload_json FROM duo_coop_stage_outbox WHERE stage='preauth_spend' ORDER BY rowid");
    assert.equal(before.length, 2);
    await new Promise((r) => setTimeout(r, 25));
    const second = await a.coop('dw1');
    assert.ok(!second.failed, second.text);
    assert.match(second.text, /已登记|等待双方/);
    const t1 = loadPendingIntents(a.dataDir)[0];
    assert.equal(t1.createdAtMs, t0.createdAtMs, '已有票未回执重复调用不改原时间');
    assert.deepEqual(t1.params, t0.params);
    assert.equal(t1.serviceDate, t0.serviceDate);
    assert.equal(t1.leaseId, t0.leaseId);
    assert.equal(t1.targetDuoId, t0.targetDuoId);
    assert.equal(t1.attempts, 2);
    assert.ok(t1.lastAttemptAtMs > t0.createdAtMs);
    const after = hubQuery(hubDir, "SELECT created_at_ms, payload_json FROM duo_coop_stage_outbox WHERE stage='preauth_spend' ORDER BY rowid");
    assert.deepEqual(after, before, '已有预占票内容/时间不变');
    const hubLink = hubQuery(hubDir, "SELECT created_at_ms FROM duo_coop_preauth_links WHERE client_request_id='dw1' ORDER BY role");
    assert.equal(hubLink.length, 2);
    for (const r of hubLink) assert.equal(r.created_at_ms, t0.createdAtMs);
    // 异参重试仍冲突且不写投递元数据/不改原意图
    const conflict = await a.coop('dw1', { amount: 11 });
    assert.equal(conflict.failed, true);
    assert.match(conflict.text, /冲突|不同/);
    const t2 = loadPendingIntents(a.dataDir)[0];
    assert.equal(t2.createdAtMs, t0.createdAtMs);
    assert.equal(t2.attempts, 2);
    assert.deepEqual(t2.params, t0.params);
    await b.tick();
    const pa = a.findTicket('preauth_spend', ':dw1:');
    const pb = b.findTicket('preauth_spend', ':dw1:');
    assert.equal(pa.createdAtMs, t0.createdAtMs);
    assert.equal(pb.createdAtMs, t0.createdAtMs);
    a.addReceipt(pa, 'committed', { preauthId: 'pa-dw1' });
    await a.tick();
    b.addReceipt(pb, 'committed', { preauthId: 'pb-dw1' });
    await b.tick();
    await a.tick();
    const op = hubQuery(hubDir, "SELECT op_id, state, created_at_ms FROM duo_coop_ops WHERE client_request_id='dw1'")[0];
    assert.ok(op);
    assert.equal(op.state, 'OUT_PENDING');
    assert.equal(op.created_at_ms, t0.createdAtMs);
  });
});

test('第四轮真实入口：查单不明期间换新租约后同键重试不得转成新租约授权，按原意图封键释额', async () => {
  await withPair(async ({ a, b, hubDir }) => {
    const client = a.world.localClient;
    const origPrepare = client.coopPreparePreauth.bind(client);
    const origLookup = client.coopLookup.bind(client);
    let drop = true;
    client.coopPreparePreauth = async (...args) => {
      if (drop) throw new Error('simulated unsent prepare');
      return origPrepare(...args);
    };
    client.coopLookup = async (...args) => {
      if (drop) throw new Error('simulated lookup interruption');
      return origLookup(...args);
    };
    const first = await a.coop('lease1');
    assert.equal(first.failed, true);
    const t0 = loadPendingIntents(a.dataDir)[0];
    assert.ok(t0?.createdAtMs > 0);
    const oldLeaseId = t0.leaseId;
    assert.ok(oldLeaseId);
    // 旧租约退租后重新建立新租约（换租）
    await b.call('duo_lease', { action: 'dissolve' });
    await a.tick();
    await b.tick();
    const propose = await a.call('duo_lease', { action: 'propose', homeTier: 'old', townName: '兰州', splitRatio: 0.5 });
    assert.ok(!propose.failed, propose.text);
    const accept = await b.call('duo_lease', { action: 'accept' });
    assert.ok(!accept.failed, accept.text);
    const newLeaseId = leaseIdFromHub(hubDir);
    assert.ok(newLeaseId && newLeaseId !== oldLeaseId, '已换新租约');
    for (const side of [a, b]) {
      side.write('duo-shared-lease-receipts', {
        schemaVersion: 1, petId: side.petId,
        leaseReceipts: [{ kind: 'lock_commit', opId: `lock:${newLeaseId}`, leaseId: newLeaseId, amountCents: 0 }],
      });
      await side.tick();
    }
    await a.tick();
    await b.tick();
    assert.equal(hubQuery(hubDir, "SELECT COUNT(*) n FROM shared_leases WHERE status='ACTIVE' AND lease_id=?", newLeaseId)[0].n, 1);
    await new Promise((r) => setTimeout(r, 25));
    drop = false;
    const retry = await a.coop('lease1');
    assert.equal(retry.failed, true);
    assert.match(retry.text, /封存|CREATE_SEALED|冲突|释放/);
    const op = hubQuery(hubDir, "SELECT state, lease_id, created_at_ms FROM duo_coop_ops WHERE client_request_id='lease1'")[0];
    assert.equal(op?.state, 'CREATE_SEALED', '换租后旧请求按原意图封键，绝不按新租约建单');
    assert.equal(op.created_at_ms, t0.createdAtMs, '封键单创建时间仍为首次发起时点');
    assert.equal(hubQuery(hubDir, "SELECT COUNT(*) n FROM duo_coop_ops WHERE state IN ('OUT_PENDING','IN_PENDING','APPLIED')")[0].n, 0);
    assert.ok(!a.findTicket('out', ':lease1:') && !a.findTicket('in', ':lease1:'));
    await a.tick();
    await b.tick();
    assert.equal(loadPendingIntents(a.dataDir).length, 0, '封键后不残留待决意图');
    assert.ok(a.tickets().some((t) => t.stage === 'preauth_release'), '旧预占进入释放');
    assert.ok(b.tickets().some((t) => t.stage === 'preauth_release'));
  });
});

test('第四轮真实入口：切到无合租新房间首次成功同步清空共享投影，暂时失败不清且旧库历史保留', async () => {
  await withPair(async ({ a, b, hubDir, base }) => {
    const t = Date.now() - 500;
    a.public({ decorSampledAtMs: t, publicDecor: [{ id: 'mint_sofa', name: '薄荷沙发', room: 'living_room' }], sharingEnabled: true });
    await a.tick();
    await b.tick();
    const oldDoc = b.read('duo-shared-lease');
    assert.equal(oldDoc?.activeLease?.status, 'ACTIVE');
    assert.equal(oldDoc?.partnerPublicDecorSnapshot?.items?.[0]?.name, '薄荷沙发');
    // 暂时同步失败：不得清空旧投影
    const c0 = b.world.localClient;
    const origSync0 = c0.syncLease.bind(c0);
    c0.syncLease = async () => { throw new Error('temporary network down'); };
    await b.tick();
    assert.equal(b.read('duo-shared-lease')?.activeLease?.status, 'ACTIVE', '暂时同步失败不得清旧投影');
    c0.syncLease = origSync0;
    await b.tick();
    assert.equal(b.read('duo-shared-lease')?.activeLease?.status, 'ACTIVE');
    await b.stop();
    const hub2 = join(base, 'hub2');
    mkdirSync(hub2, { recursive: true });
    const server2 = new DuoHubServer(hub2, 'peta', 'local-test');
    await server2.start();
    const b2 = makeSide(base, hub2, 'petb');
    try {
      await b2.init();
      await b2.tick();
      const cleared = b2.read('duo-shared-lease');
      assert.equal(cleared?.activeLease, null, '确知无租约后清合租状态');
      assert.deepEqual(cleared?.partnerPublicDecor, [], '清家具列表');
      assert.equal(cleared?.partnerPublicDecorSnapshot?.sharingEnabled, false, '共享标记置假');
      assert.equal(cleared?.partnerPublicDecorSnapshot?.items?.length, 0);
      assert.equal(cleared?.partnerPublicDecorSnapshot?.sourceSaveId, '');
      assert.ok(Number(cleared?.updatedAtMs) > Number(oldDoc?.updatedAtMs || 0), '投影更新时间刷新');
      const snap = await b2.world.webUi('zh').invoke('main', 'snapshot', []);
      assert.equal(snap.snapshot?.sharedLease?.lease || null, null, '新快照无合租');
      assert.equal((snap.snapshot?.pets || []).length, 1);
      assert.equal((snap.snapshot?.pets?.[0]?.publicDecor || []).length, 0);
      const oldRows = hubQuery(hubDir, "SELECT COUNT(*) n FROM shared_leases WHERE status='ACTIVE'")[0]?.n;
      assert.equal(oldRows, 1, '旧 Hub 历史/退租依据不得被删');
    } finally {
      await b2.stop().catch(() => {});
      await server2.stop().catch(() => {});
    }
  });
});

test('第四轮真实入口：登记待双方确认与已建单分列展示，查询与面板不笼统暂无；humanFeed 携带房间身份', async () => {
  await withPair(async ({ a, b, hubDir }) => {
    const r = await a.coop('ui-pend');
    assert.ok(!r.failed, r.text);
    let st = await a.call('duo_household', { action: 'coop_status' });
    assert.match(st.text, /已登记/);
    assert.match(st.text, /待双方确认/);
    assert.match(st.text, /尚未建单/);
    assert.doesNotMatch(st.text, /暂无/);
    assert.doesNotMatch(st.text, /已建单，处理中/);
    let snap = await a.world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.pendingCoopIntents?.length, 1, '面板快照应含待确认登记');
    assert.equal(snap.pendingCoopIntents[0].clientRequestId, 'ui-pend');
    assert.equal(snap.pendingCoopIntents[0].actionType, 'gift_roommate');
    assert.equal(snap.pendingCoopIntents[0].uncertain, false);
    await b.tick();
    const pa = a.findTicket('preauth_spend', ':ui-pend:');
    const pb = b.findTicket('preauth_spend', ':ui-pend:');
    assert.ok(pa && pb);
    a.addReceipt(pa, 'committed', { preauthId: 'pa-ui' });
    await a.tick();
    b.addReceipt(pb, 'committed', { preauthId: 'pb-ui' });
    await b.tick();
    await a.tick();
    snap = await a.world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.pendingCoopIntents?.length, 0, '建单后不再列待确认');
    assert.ok((snap.snapshot?.coopOps || []).some((o) => o.state === 'OUT_PENDING'), '已建单进入处理中');
    st = await a.call('duo_household', { action: 'coop_status' });
    assert.match(st.text, /已建单，处理中/);
    assert.match(st.text, /等待发起方确认/);
    assert.doesNotMatch(st.text, /暂无/);
    const hm = snap.snapshot?.hubMeta;
    assert.ok(hm?.hubUuid && hm?.roomUuid);
    const feed = await a.world.webUi('zh').invoke('main', 'humanFeed', [10]);
    assert.equal(typeof feed.roomKey, 'string');
    assert.equal(feed.roomKey, `local:${snap.hubDir}:${hm.hubUuid}:${hm.roomUuid}:${hm.roomGeneration}`);
    assert.equal(feed.hubMeta?.hubUuid, hm.hubUuid);
    assert.equal(feed.roomKeyKind, 'same-response');
    // 旧 Hub 无 feed hubMeta：不得拿 lastSnapshot 拼同响应；用读取前后新鲜快照夹逼并给出连接身份
    const lc = a.world.localClient;
    const origFeed = lc.humanFeed.bind(lc);
    lc.humanFeed = async (n) => { const r = await origFeed(n); const { hubMeta: _hm, ...rest } = r; return rest; };
    try {
      const oldFeed = await a.world.webUi('zh').invoke('main', 'humanFeed', [10]);
      assert.equal(oldFeed.hubMeta, undefined, '旧 Hub 响应不伪造 hubMeta');
      assert.equal(oldFeed.roomKeyKind, 'connection-bracketed');
      assert.ok(oldFeed.connectionKey && oldFeed.connectionKey.includes('|pid:'));
      assert.equal(oldFeed.roomKey, feed.roomKey);
    } finally {
      lc.humanFeed = origFeed;
    }
    void hubDir;
  });
});
