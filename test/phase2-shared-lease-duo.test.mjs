import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuoHubStore } from '../src/hub-store.ts';
import { DUO_DESCRIBE } from '../src/tools.ts';
import { SHARED_LEASE_OFFLINE_DISSOLVE_MS, SHARED_LEASE_LOCK_TIMEOUT_MS } from '../src/shared-lease.ts';

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'duo-lease-unit-'));
  const store = new DuoHubStore(dir, { maxBurstTurns: 4, burstCooldownMin: 12, dailyChatCap: 40, ttsMutexMaxSec: 12 });
  const now = Date.now();
  const seedPet = (petId, petName, townId, ownCash, updatedAtMs = now) => {
    store.upsertPet({
      petId, petName, updatedAtMs, updatedAtLocal: new Date(updatedAtMs).toISOString(),
      lifeCity: townId === 'beijing' ? '北京' : '兰州', townId, homeTier: 'old',
      lifeWeather: '晴', asleepUntil: '', isSleeping: false,
      cash: ownCash, ownCash, allowanceCash: 500, vitals: {},
      activityLabel: '在家', journeyPhase: 'home', journeyCity: '', journeyCityId: '',
      hotelTier: 'standard', journeyOnWay: '', journeySpent: 0, pzDangerActive: false,
      handoffQuietUntilMs: 0, ttsSpeakingUntilMs: 0, wakeTier: 'digest',
    });
  };
  return { dir, store, now, seedPet, close: () => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); } };
}

test('DL-01 状态机：propose -> counter(≤3轮) -> accept，第 4 轮还价与自审 counter/accept 均被拒，cancel 可重约', () => {
  const s = makeStore();
  try {
    s.seedPet('pa', '阿柑', 'lanzhou', 9000);
    s.seedPet('pb', '小橘', 'lanzhou', 9000);
    const p = s.store.mutateLease('pa', '阿柑', 'propose', { homeTier: 'new', townName: '兰州', splitRatio: 0.5 }, s.now);
    assert.equal(p.ok, true, p.note);
    assert.equal(p.sharedLease.lease.status, 'DRAFTING');
    assert.equal(p.ticket.activeLease, null, 'DRAFTING 阶段票据 activeLease 必须为 null，防止未同意先扣钱');

    // 自审 accept 拒绝
    const selfAccept = s.store.mutateLease('pa', '阿柑', 'accept', {}, s.now + 10);
    assert.equal(selfAccept.ok, false, '提议方不能自己 accept');

    // counter 第 1/2/3 轮通过，且禁止同一方连续 counter
    const c1 = s.store.mutateLease('pb', '小橘', 'counter', { splitRatio: 0.4 }, s.now + 20);
    assert.equal(c1.ok, true, c1.note);
    assert.equal(c1.sharedLease.lease.counterRounds, 1);
    assert.equal(s.store.mutateLease('pb', '小橘', 'counter', { splitRatio: 0.3 }, s.now + 30).ok, false, '同一方连续 counter 被拒');
    assert.equal(s.store.mutateLease('pa', '阿柑', 'counter', { splitRatio: 0.45 }, s.now + 40).ok, true);
    assert.equal(s.store.mutateLease('pb', '小橘', 'counter', { splitRatio: 0.5 }, s.now + 50).ok, true);
    assert.equal(s.store.mutateLease('pa', '阿柑', 'counter', { splitRatio: 0.5 }, s.now + 60).ok, false, '第 4 轮还价必须被拒');
    assert.equal(s.store.mutateLease('pa', '阿柑', 'counter', { splitRatio: 0.55 }, s.now + 70).ok, false, '第 5 轮同样拒绝（上限仍为3）');

    // 比例夹逼 [0.3, 0.7]：新一轮提案传 0.95 被夹到 0.7
    assert.equal(s.store.mutateLease('pa', '阿柑', 'cancel', {}, s.now + 80).ok, true);
    assert.equal(s.store.getLeaseSnapshot(s.now + 80).lease.status, 'CANCELLED');
    const p2 = s.store.mutateLease('pa', '阿柑', 'propose', { splitRatio: 0.95, homeTier: 'new' }, s.now + 90);
    assert.equal(p2.ok, true);
    assert.equal(p2.sharedLease.lease.proposerRatio, 0.7, 'splitRatio 上限夹逼在 0.7');
    assert.equal(p2.sharedLease.lease.partnerRatio, 0.3, 'partnerRatio 互补和为 1');

    // counter 后必须由对方 accept：B accept 进入 LOCKING（含 10 分钟截止时间）
    const acc = s.store.mutateLease('pb', '小橘', 'accept', {}, s.now + 100);
    assert.equal(acc.ok, true, acc.note);
    assert.equal(acc.sharedLease.lease.status, 'LOCKING');
    assert.equal(acc.sharedLease.lease.lockDeadlineMs, s.now + 100 + SHARED_LEASE_LOCK_TIMEOUT_MS);
    // CANCELLED 不触发 7 天冷却：另测 cancel 后可立即重约已在上方 p2 验证（DRAFTING -> cancel -> propose 成功）
  } finally {
    s.close();
  }
});

test('防作弊：ownCash 与 online 参数伪造一律无效，只认 Hub pets 投影真实心跳与余额', () => {
  const s = makeStore();
  try {
    const t0 = s.now - 10 * 60_000; // B 10 分钟前心跳（离线）
    s.seedPet('pa', '阿柑', 'lanzhou', 10, t0 + 5 * 60_000);
    s.seedPet('pb', '小橘', 'lanzhou', 0, t0); // 心跳过期
    // 伪造 ownCash=999999 与 proposerOnline/partnerOnline=true 仍因 B 心跳离线拒绝
    const fake = s.store.mutateLease('pa', '阿柑', 'propose', {
      homeTier: 'old', monthlyRent: 1, depositTotal: 1, ownCash: 999999, proposerOnline: true, partnerOnline: true, splitRatio: 0.5,
    }, s.now);
    assert.equal(fake.ok, false, '伪造在线标志与 ownCash 参数必须无效');
    assert.match(fake.note, /在线/);

    // 工具 schema 严禁暴露 ownCash / online 参数
    const tool = DUO_DESCRIBE.tools.find((t) => t.name === 'duo_lease');
    assert.ok(tool);
    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(tool.parameters.properties.ownCash, undefined);
    assert.equal(tool.parameters.properties.online, undefined);
    assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'propose', 'counter', 'accept', 'cancel', 'dissolve', 'repay_advance']);
  } finally {
    s.close();
  }
});

test('DL-08 与超时护栏：48h 协商超时自动取消、10m 锁定超时回滚退实收押金、7 天失联自动解约', () => {
  // 48h 协商超时
  {
    const s = makeStore();
    try {
      s.seedPet('pa', 'A', 'lanzhou', 9000);
      s.seedPet('pb', 'B', 'lanzhou', 9000);
      s.store.mutateLease('pa', 'A', 'propose', { homeTier: 'old' }, s.now);
      s.store.leaseEngine.leaseTick(s.now + 48 * 3_600_000 + 1000);
      assert.equal(s.store.leaseEngine.getLatestLease().status, 'CANCELLED');
    } finally { s.close(); }
  }
  // 10m 锁定超时回滚 + 实收押金退回指令
  {
    const s = makeStore();
    try {
      s.seedPet('pa', 'A', 'lanzhou', 9000);
      s.seedPet('pb', 'B', 'lanzhou', 9000);
      s.store.mutateLease('pa', 'A', 'propose', { homeTier: 'new', townName: '兰州', splitRatio: 0.5 }, s.now);
      s.store.mutateLease('pb', 'B', 'accept', {}, s.now + 1000);
      const leaseId = s.store.leaseEngine.getActiveOrPendingLease().leaseId;
      // A 提交 lock_commit（2200 元 = 220000 分），B 一直没回应，超过 10 分钟超时
      s.store.leaseEngine.ingestInstanceSync({
        petId: 'pa',
        leaseReceipts: [{ kind: 'lock_commit', leaseId, opId: `lock:${leaseId}`, amountCents: 220000, atMs: s.now + 2000 }],
        nowMs: s.now + 2000,
      });
      // 超时前仍是 LOCKING
      s.store.leaseEngine.leaseTick(s.now + 5 * 60_000);
      assert.equal(s.store.getLeaseByIdForTest?.(leaseId)?.status ?? s.store.leaseEngine.getActiveOrPendingLease().status, 'LOCKING');
      // 超时后进入 FAILED_ROLLBACK 并给 A 下发 220000 分退款指令
      s.store.leaseEngine.leaseTick(s.now + 11 * 60_000);
      const snap = s.store.leaseEngine.getSnapshot(s.now + 11 * 60_000);
      assert.equal(snap.lease.status, 'FAILED_ROLLBACK');
      const ticketA = s.store.leaseEngine.buildTicketForPet('pa', s.now + 11 * 60_000);
      const refund = ticketA.pendingTransfers.find((t) => t.kind === 'deposit_refund');
      assert.ok(refund, '超时回滚必须给已扣押金方下发退款指令');
      assert.equal(refund.amountCents, 220000, '退款金额必须等于实收押金（2200 元 = 220000 分）');
      const ticketB = s.store.leaseEngine.buildTicketForPet('pb', s.now + 11 * 60_000);
      assert.equal(ticketB.pendingTransfers.filter((t) => t.kind === 'deposit_refund').length, 0, '未实扣押金的一方不应收到退款');
    } finally { s.close(); }
  }
  // 7 天失联自动解约（DL-08）
  {
    const s = makeStore();
    try {
      s.seedPet('pa', 'A', 'lanzhou', 9000);
      s.seedPet('pb', 'B', 'lanzhou', 9000);
      // 免押场景（同档）直接双 lock_commit 激活
      s.store.mutateLease('pa', 'A', 'propose', { homeTier: 'old', townName: '兰州', splitRatio: 0.5 }, s.now);
      s.store.mutateLease('pb', 'B', 'accept', {}, s.now + 100);
      const leaseId = s.store.leaseEngine.getActiveOrPendingLease().leaseId;
      assert.equal(s.store.leaseEngine.getActiveOrPendingLease().proposerDepositCents, 0, '同城同档免二次押金（¥0）');
      s.store.leaseEngine.ingestInstanceSync({ petId: 'pa', leaseReceipts: [{ kind: 'lock_commit', leaseId, amountCents: 0 }], nowMs: s.now + 200 });
      s.store.leaseEngine.ingestInstanceSync({ petId: 'pb', leaseReceipts: [{ kind: 'lock_commit', leaseId, amountCents: 0 }], nowMs: s.now + 300 });
      assert.equal(s.store.leaseEngine.getActiveOrPendingLease()?.status, 'ACTIVE', '双 lock_commit 回执齐全才转 ACTIVE');
      // 让 pa 心跳停在 now+300，pb 心跳保持刷新；推进到超过 7 天
      s.store.leaseEngine.leaseTick(s.now + SHARED_LEASE_OFFLINE_DISSOLVE_MS + 5000);
      assert.equal(s.store.leaseEngine.getSnapshot(s.now + SHARED_LEASE_OFFLINE_DISSOLVE_MS + 5000).lease.status, 'DISSOLVED');
    } finally { s.close(); }
  }
});

test('幂等性：重复 lock_commit 回执与重复 transferReceipt 不重复记状态与欠条', () => {
  const s = makeStore();
  try {
    s.seedPet('pa', 'A', 'lanzhou', 9000);
    s.seedPet('pb', 'B', 'lanzhou', 9000);
    s.store.mutateLease('pa', 'A', 'propose', { homeTier: 'new', townName: '兰州' }, s.now);
    s.store.mutateLease('pb', 'B', 'accept', {}, s.now + 10);
    const leaseId = s.store.leaseEngine.getActiveOrPendingLease().leaseId;
    const msg = { leaseReceipts: [{ kind: 'lock_commit', leaseId, opId: `lock:${leaseId}`, amountCents: 220000 }] };
    s.store.leaseEngine.ingestInstanceSync({ petId: 'pa', ...msg, nowMs: s.now + 20 });
    s.store.leaseEngine.ingestInstanceSync({ petId: 'pa', ...msg, nowMs: s.now + 21 });
    let l = s.store.leaseEngine.getActiveOrPendingLease();
    assert.equal(l.status, 'LOCKING', '只有 A 的重复回执不能激活（必须双方回执）');
    assert.equal(l.proposerPaidCents, 220000, '重复 lock_commit 不会重复累加实收押金');
  } finally { s.close(); }
});

test('DL-15 / DL-17：面板合租小屋只读卡与二次确认退租（无强签按钮），ENV/describe 与 7 action 同步', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, '版本号存在');
  const panelPath = join(pkg.version ? new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1') : '', pkg.cortico.webUiClient);
  const panelCode = readFileSync(panelPath, 'utf8');
  assert.ok(panelCode.includes('🏠 合租小屋'), '面板包含合租小屋卡片');
  assert.ok(panelCode.includes("data-action=\"lease-refresh\""), '面板有刷新按钮');
  assert.ok(panelCode.includes("data-action=\"lease-dissolve-arm\""), '面板退租需二次确认（arm）');
  assert.ok(panelCode.includes("data-action=\"lease-dissolve-confirm\""), '面板有确认退租步骤');
  assert.ok(panelCode.includes("'dissolveSharedLease'"), '确认后退租调用 dissolveSharedLease RPC');
  assert.ok(!panelCode.includes("'proposeLease'") && !panelCode.includes("'acceptLease'"), '面板严禁出现强签/代签 RPC');

  // 当前 package.json 已升至 0.2.3 时活跃面板文件名必须同步
  // Development builds must not overwrite a published panel.
  const panel = pkg.version === '0.4.2' ? 'dev' : pkg.version;
  assert.equal(pkg.cortico.webUiClient, 'web/panel-' + panel + '.js');
  assert.equal(pkg.cortico.webUiStyle, 'web/panel-' + panel + '.css');
  assert.ok(existsSync(new URL('../' + pkg.cortico.webUiClient, import.meta.url)));
  assert.ok(existsSync(new URL('../' + pkg.cortico.webUiStyle, import.meta.url)));

  // DL-17：ENV_PROMPT.md 与 describe.json prompts 同步、7 action 声明一致
  const desc = JSON.parse(readFileSync(new URL('../describe.json', import.meta.url), 'utf8'));
  const env = readFileSync(new URL('../ENV_PROMPT.md', import.meta.url), 'utf8');
  assert.equal(desc.prompts[0].content, env.replaceAll("\r\n", "\n"));
  const leaseTool = desc.tools.find((t) => t.name === 'duo_lease');
  assert.ok(leaseTool);
  assert.ok(env.includes('duo_lease'));
  assert.deepEqual(leaseTool.parameters.properties.action.enum, ['status', 'propose', 'counter', 'accept', 'cancel', 'dissolve', 'repay_advance']);
  assert.ok(leaseTool.description && !/\bshe\b|\bher\b|她/.test(leaseTool.description));
});
