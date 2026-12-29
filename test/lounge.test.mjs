import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DUO_DEFAULTS, DuoHubStore, DuoWorld, connectOrSpawnHub, normalizeDuoMode } from '../src/index.ts';
import { syncAgreedTripTicket } from '../src/bridge-ticket.ts';
import { LocalLounge } from '../src/lounge.ts';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'duo-lounge-'));
  const loungeDir = join(root, 'lounge');
  const hubDir = join(root, 'pair');
  const actors = [];
  t.after(async () => {
    for (const a of actors.reverse()) await a.world.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  async function open(id, mode = 'lounge', name = '同名') {
    const dataDir = join(root, id);
    mkdirSync(dataDir, { recursive: true });
    const cfg = { ...DUO_DEFAULTS(), enabled: true, mode, petId: id, petName: name, hubDir };
    const world = new DuoWorld({ cfg, dataDir, botDir: dataDir, repoRoot: root, packageDir: root, pollMs: 100_000, loungeDir });
    const hints = [];
    const actor = {
      dataDir, cfg, world, hints,
      invoke: (method, ...args) => world.webUi('zh').invoke('main', method, args),
      tool: (tool, args) => world.tools().find(x => x.name === tool).handler(args),
      run: (op = 'status', args = {}) => actor.invoke('lounge', { op, ...args }),
      issue: async (op, args = {}) => {
        const { key, candidate } = await actor.run();
        return actor.run(op, { key, candidate, ...args });
      },
    };
    actors.push(actor);
    if (mode !== 'cloud') await world.start({
      log: { info() {}, warn() {}, error() {} },
      pushEvent: async e => ({ ...e, cursor: 1, contextDelivery: 'deliver' }),
      pushDeferred: (event, opts) => { if (event.senderKey === 'duo:lounge') hints.push({ event, opts }); },
    });
    return actor;
  }
  return { root, hubDir, loungeDir, open };
}

async function admit(members, newcomer) {
  const { code } = await members[0].issue('invite');
  const request = await newcomer.run('join', { code });
  assert.equal(request.state, 'pending');
  for (const member of members) await member.issue('approve');
  assert.equal((await newcomer.run()).state, 'pending');
  return newcomer.issue('approve');
}

test('三个实例走面板与八工具。原房两人继续，第三位只开客厅，逐人同意，定向便签不进投影与纪要', async t => {
  const { open, hubDir, loungeDir } = sandbox(t);
  const a = await open('a', 'local');
  const b = await open('b', 'local');
  await a.world.tick();
  const c = await open('c');
  assert.ok(!existsSync(loungeDir));
  assert.equal(c.world.tools().length, 8);
  assert.deepEqual(c.world.webUi('zh').panels.map(p => p.id), ['main']);
  assert.deepEqual((await a.invoke('snapshot')).snapshot.pets.map(s => s.petId).sort(), ['a', 'b']);
  await a.invoke('humanSay', '仅双人房旧记录', 'all');
  const pairPost = await a.tool('duo_trip', { action: 'propose', city: '成都', days: 2 });
  assert.ok(!pairPost.failed, pairPost.text);
  assert.equal((await c.invoke('snapshot')).snapshot, null);
  for (const method of ['humanFeed', 'listDigests', 'setMode', 'createCloudRoom', 'fridgePost']) {
    await assert.rejects(c.invoke(method, 'local'), /仅本机客厅/);
  }
  c.world.onHandoffEnded();
  await c.world.tick();
  for (const tool of c.world.tools()) {
    if (tool.name === 'duo_status') continue;
    assert.ok((await c.tool(tool.name, { scope: 'room', action: 'accept', text: '无权提交' })).failed);
  }
  await a.run('create');
  const bv = await admit([a], b);
  await a.issue('send', { text: '两位入场前的旧便签', kind: 'note', target: 'all', requestId: 'old_pair' });
  const invite = await b.issue('invite');
  const app = await c.run('join', { code: invite.code });
  assert.equal(app.members.filter(m => m.name === '同名').length, 3);
  assert.equal(new Set(app.members.map(m => m.id)).size, 3);
  assert.deepEqual((await c.run('inbox')).messages, []);
  await assert.rejects(c.issue('send', { target: 'all', text: '未入场', requestId: 'too_soon' }), /所有人确认/);
  await b.issue('approve');
  await c.issue('approve');
  assert.equal((await c.run()).state, 'pending');
  await a.issue('approve');
  const cv = await c.run('inbox');
  assert.equal(cv.state, 'joined');
  assert.deepEqual(cv.messages, []);
  assert.equal((await a.invoke('snapshot')).snapshot.pets.length, 2);
  const oldTrip = await b.tool('duo_trip', { action: 'accept' });
  assert.ok(!oldTrip.failed, oldTrip.text);
  await a.world.tick();
  assert.deepEqual(JSON.parse(readFileSync(join(a.dataDir, 'duo-agreed-trip.json'))).agreements[0].withPetIds, ['b']);
  const status = await c.tool('duo_status', { scope: 'lounge' });
  assert.ok(status.text.includes(cv.key) && status.text.includes(bv.me));
  assert.doesNotMatch(status.text, /旧记录|旧便签|成都|cash|lifeCity/);
  const note = { scope: 'lounge', loungeKey: cv.key, audience: bv.me, requestId: 'unique_01', kind: 'note', text: '指定留给第二位' };
  assert.ok(!(await c.tool('duo_say', note)).failed);
  assert.ok(!(await c.tool('duo_say', note)).failed);
  assert.ok((await c.tool('duo_say', { ...note, text: '同号变更' })).failed);
  assert.doesNotMatch(JSON.stringify(await a.run('inbox')), /指定留给/);
  const inbox = await b.tool('duo_inbox', { scope: 'lounge', loungeKey: (await b.run()).key, markRead: true });
  assert.equal(inbox.text.split('指定留给').length, 2);
  assert.equal((await b.run()).unread, 0);
  await a.issue('send', { target: 'all', kind: 'chat', requestId: 'public_01', text: '今天一起散步' });
  for (const who of [a, b, c]) assert.match(JSON.stringify(await who.run('inbox')), /一起散步/);
  const old = await a.invoke('snapshot');
  assert.doesNotMatch(JSON.stringify(old), /指定留给|一起散步/);
  assert.doesNotMatch(JSON.stringify(await a.invoke('humanFeed', 100)), /指定留给|一起散步/);
  assert.doesNotMatch(JSON.stringify(await a.invoke('listDigests', {})), /指定留给|一起散步/);
  assert.deepEqual(readdirSync(c.dataDir), ['duo-lounge.id']);
  assert.ok(existsSync(join(hubDir, 'duo-hub.sqlite')));
});

test('同名、错房、过期或重放、未指定听众均拒绝。离线重连可收，退出、重入和换人均撤销前代', async t => {
  const { open, hubDir, loungeDir } = sandbox(t);
  const a = await open('a');
  const b = await open('b');
  let c = await open('c');
  const d = await open('d');
  const foreign = await d.run('create');
  await a.run('create');
  await admit([a], b);
  const { code } = await a.issue('invite');
  const pending = await c.run('join', { code });
  await b.issue('reject');
  await assert.rejects(c.run('join', { code }), /无效/);
  const fresh = await a.issue('invite');
  const next = await c.run('join', { code: fresh.code });
  assert.notEqual(next.me, pending.me);
  await assert.rejects(a.issue('approve', { candidate: pending.me }), /过期/);
  for (const person of [a, b, c]) await person.issue('approve');
  const av = await a.run(), cv = await c.run();
  const send = { op: 'send', key: av.key, target: cv.me, text: '离线重连后取走', requestId: 'reconnect1' };
  for (const target of [undefined, '', '同名', 'nobody', av.me, foreign.me]) {
    await assert.rejects(a.run('send', { ...send, target }), /请选择/);
  }
  await assert.rejects(b.run('send', send), /成员已变更/);
  await assert.rejects(d.run('send', send), /成员已变更/);
  await assert.rejects(c.issue('invite'), /满/);
  await c.world.stop();
  await a.run('send', send);
  await a.run('send', send);
  c = await open('c', 'lounge', '已改名');
  assert.equal((await c.run()).me, cv.me);
  assert.equal((await c.run('inbox')).messages.length, 1);
  assert.equal(c.hints.length, 1);
  assert.equal(c.hints[0].opts.trigger, 'piggyback');
  assert.doesNotMatch(c.hints[0].event.render(), /离线重连/);
  await b.world.tick();
  assert.equal(b.hints.length, 0);
  await c.issue('leave');
  assert.equal(c.hints[0].event.render(), null);
  assert.equal((await c.run('inbox')).state, 'outside');
  await assert.rejects(a.run('send', send), /成员已变更/);
  await assert.rejects(a.run('send', { ...send, target: 'all' }), /成员已变更/);
  const again = await admit([b, a], c);
  assert.notEqual(again.me, cv.me);
  assert.deepEqual((await c.run('inbox')).messages, []);
  await assert.rejects(a.issue('send', { ...send, key: (await a.run()).key }), /请选择/);
  await a.issue('leave');
  assert.equal((await b.run()).members.length, 2);
  await d.issue('leave');
  await admit([b, c], d);
  assert.deepEqual((await d.run('inbox')).messages, []);
  assert.equal((await a.run('inbox')).state, 'outside');
  assert.ok(!existsSync(hubDir));
  const copied = join(c.dataDir, 'clone');
  mkdirSync(copied);
  copyFileSync(join(c.dataDir, 'duo-lounge.id'), join(copied, 'duo-lounge.id'));
  assert.equal(new LocalLounge(copied, loungeDir).run().state, 'outside');
});

test('申请超时、成员离开中止申请。四轮预算在全员、定向与便签间共用，不受伪造面板参数影响', t => {
  const { root, loungeDir } = sandbox(t);
  const [a,b,c] = ['a','b','c'].map(s => new LocalLounge(join(root,s),loungeDir));
  let now = Date.now();
  const panel = (x, op, extra = {}) => {
    const { key, candidate } = x.run({}, '', false, now);
    return x.run({ op, key, candidate, ...extra }, '同名', true, now);
  };
  panel(a, 'create');
  const expired = panel(a, 'invite').code;
  now += 601_000;
  assert.throws(() => panel(b, 'join', { code: expired }), /已过期/);
  panel(b, 'join', { code: panel(a, 'invite').code });
  now += 601_000;
  assert.equal(panel(b, 'status').state, 'outside');
  panel(b, 'join', { code: panel(a, 'invite').code });
  panel(a,'approve');
  panel(b,'approve');
  panel(c, 'join', { code: panel(a, 'invite').code });
  panel(b, 'leave');
  assert.equal(panel(c, 'status').state, 'outside');
  for (const who of [b,c]) {
    panel(who, 'join', { code: panel(a, 'invite').code });
    for (const person of [a,b,c]) {
      if (panel(person, 'status').candidate) panel(person,'approve');
    }
  }
  const speak = (x, n) => x.run({
    op: 'send', key: panel(x,'status').key, text: '合成发言' + n, kind: n % 2 ? 'note' : 'chat',
    target: x === a ? panel(b,'status').me : 'all', requestId: 'request_' + n, manual: true, userTriggered: true,
  }, '', false, now);
  speak(a,1);
  assert.throws(() => speak(c,2), /歇一会儿/);
  for (const [index,person] of [b,c,b].entries()) { now += 20_001; speak(person,index+2); }
  now += 21_000;
  assert.throws(() => speak(a,5), /歇一会儿/);
  now += 720_000;
  speak(a,5);
  assert.throws(() => a.run({ op: 'leave', key: panel(a,'status').key }), /面板/);
  now += 8 * 86400_000;
  assert.equal(panel(b,'inbox').messages.length, 0);
});

test('旧房拒绝第三人，已污染旧库暂停快照、危险操作和旅票，不削减到前两位', async t => {
  const { open, hubDir } = sandbox(t);
  const a = await open('a','local');
  const b = await open('b','local');
  await a.world.tick();
  const store = new DuoHubStore(hubDir);
  try {
    const outsider = await connectOrSpawnHub(hubDir, 'visitor');
    await assert.rejects(outsider.client.snapshot(), /双人房/);
    await assert.rejects(outsider.client.syncPet({ petId: 'visitor' }), /双人房/);
    assert.equal(store.listPets().length, 2);
    const { trip } = store.mutateTrip('a','甲','propose',{ city: '成都', days: 2 });
    const locked = { ...trip, phase: 'LOCKED', agreementId: 'synthetic-agreement', acceptedByPetIds: ['b'] };
    const pets = store.listPets();
    for (const bad of [
      { trip: { ...locked, acceptedByPetIds: [] }, pets },
      { trip: { ...locked, acceptedByPetIds: ['a'] }, pets },
      { trip: { ...locked, acceptedByPetIds: ['visitor'] }, pets },
      { trip: locked, pets: [...pets, { petId: 'visitor' }] },
      { trip: locked, pets: [pets[0], { petId: 'visitor' }] },
    ]) {
      assert.equal(syncAgreedTripTicket(a.dataDir, { ...bad, myPetId: 'a' }), false);
    }
    const db = new DatabaseSync(join(hubDir, 'duo-hub.sqlite'));
    try {
      db.prepare('INSERT INTO pets(pet_id,json,updated_at_ms) VALUES(?,?,?)').run('visitor', JSON.stringify({ petId: 'visitor' }), Date.now());
    } finally { db.close(); }
    assert.throws(() => store.getSnapshot('local', 1), /双人房/);
    assert.throws(() => store.mutateTrip('b','乙','accept',{}), /双人房/);
    assert.throws(() => store.mutateLease('a','甲','propose',{}), /双人房/);
    assert.throws(() => store.mutateHousehold('a','甲','deposit_savings',{ amount: 8 }), /双人房/);
    assert.throws(() => store.submitHumanSay({ text: '不得广播' }), /双人房/);
    const blocked = await b.invoke('snapshot');
    assert.equal(blocked.snapshot, null);
    assert.match(blocked.hubError, /双人房/);
    assert.ok((await a.tool('duo_trip', { action: 'accept' })).failed);
    assert.equal(store.getTrip().phase, 'DRAFTING');
    assert.equal(store.listPets().length, 3);
    for (const pet of [a,b]) assert.ok(!existsSync(join(pet.dataDir, 'duo-agreed-trip.json')));
  } finally { store.close(); }
});

test('误填模式暂停连接，保留缺少模式字段的旧双人设置，面板不能把空值当作切换到本机', async t => {
  const { open, hubDir, loungeDir } = sandbox(t);
  const a = await open('a', 'lougne');
  assert.ok(!existsSync(hubDir));
  const paused = await a.invoke('snapshot');
  assert.equal(paused.snapshot, null);
  assert.match(paused.modeError, /联机模式.*仅本机客厅/);
  assert.match(a.world.envPromptVars().HUB_DIR, /联机模式/);
  await assert.rejects(a.run('create'), /联机模式/);
  for (const tool of a.world.tools()) assert.ok((await tool.handler({})).failed);
  assert.ok(!existsSync(loungeDir));
  assert.ok(!existsSync(hubDir));
  assert.equal(normalizeDuoMode(undefined), 'local');
  delete a.cfg.mode;
  await a.world.tick();
  assert.equal((await a.invoke('snapshot')).mode, 'local');
  for (const bad of ['', 'lougne', null, false, undefined]) {
    await assert.rejects(a.invoke('setMode', bad), /联机模式/);
    assert.equal(a.cfg.mode, undefined);
  }
});

test('客厅入口只在本机。原双人房工具不得把缺参数或错地址降级为广播', async t => {
  const { open, loungeDir } = sandbox(t);
  const cloud = await open('cloud', 'cloud');
  await assert.rejects(cloud.invoke('lounge', { op: 'create' }), /云端/);
  const a = await open('a','local');
  const b = await open('b','local');
  for (const params of [
    { scope: 'lounge', targetPetId: 'all' }, { loungeKey: 'old' }, { audience: 'all' },
    { scope: 'typo' }, { kind: 'note' }, { targetPetId: 'gone' },
  ]) {
    assert.ok((await a.tool('duo_say', { ...params, text: '不能广播' })).failed);
  }
  assert.doesNotMatch(JSON.stringify(await b.invoke('humanFeed', 100)), /不能广播/);
  assert.ok(!existsSync(loungeDir));
});

test('首次输错邀请码能重新进入。两个合成进程抢同一申请名额且重复发件只落一条', async t => {
  const { root, loungeDir } = sandbox(t);
  const a = new LocalLounge(join(root, 'a'), loungeDir);
  const b = new LocalLounge(join(root, 'b'), loungeDir);
  assert.throws(() => b.run({op:'join',code:'bad-code'},'乙',true), /无效/);
  assert.equal(b.run().state,'outside');
  const { key } = a.run({op:'create'},'甲',true);
  const { code } = a.run({op:'invite',key},'',true);
  const moduleUrl = new URL('../src/lounge.ts',import.meta.url).href;
  const action = (dir, input) => promisify(execFile)(process.execPath,['--input-type=module','-e',
    `import {LocalLounge} from ${JSON.stringify(moduleUrl)};
      const [dir,lounge,input] = process.argv.slice(1);
      try { console.log(JSON.stringify(new LocalLounge(dir,lounge).run(JSON.parse(input),'同名',true))); }
      catch (e) { console.log(JSON.stringify({error:e.message})); }`,
    join(root,dir),loungeDir,JSON.stringify(input)],{ windowsHide:true }).then(r=>JSON.parse(r.stdout));
  const requests = await Promise.all(['b','c'].map(dir=>action(dir,{op:'join',code})));
  assert.equal(requests.filter(r=>r.state==='pending').length,1);
  assert.match(requests.find(r=>r.error)?.error??'',/已使用/);
  const winner = requests[0].state==='pending' ? b : new LocalLounge(join(root,'c'),loungeDir);
  const app = winner.run();
  a.run({op:'approve',key,candidate:app.me},'',true);
  winner.run({op:'approve',key:app.key,candidate:app.me},'',true);
  const payload = {op:'send',key:a.run().key,target:app.me,text:'并发重放',requestId:'same_request'};
  const receipts = await Promise.all([action('a',payload),action('a',payload)]);
  assert.ok(receipts[0].sent);
  assert.equal(receipts[0].sent,receipts[1].sent);
  assert.equal(winner.run({op:'inbox'}).messages.length,1);
});

test('定向客厅留言与二人纪要同场。收件人可读，旧房快照、导出和手账入库都不含定向内容', async t => {
  const ks = process.env.DUO_KEEPSAKE_DIR || fileURLToPath(new URL('../../coopani-world-keepsake-memory/', import.meta.url));
  if (!existsSync(join(ks, 'src', 'event-bus-adapter.ts'))) return t.skip('请提供相邻的手账源码归档');
  const { KeepsakeDb } = await import(pathToFileURL(join(ks, 'src', 'db.ts')).href);
  const { ingestOpenJsonlInbox } = await import(pathToFileURL(join(ks, 'src', 'event-bus-adapter.ts')).href);
  const { root, open } = sandbox(t);
  const a = await open('alpha', 'local'), b = await open('beta', 'local'), c = await open('gamma');
  await a.world.tick();
  await a.run('create');
  const bv = await admit([a], b);
  const cv = await admit([a, b], c);
  await c.issue('send', { target: bv.me, text: '定向留给乙的合成便签', kind: 'note', requestId: 'private_beta' });
  await b.issue('send', { target: cv.me, text: '定向留给丙的合成发言', requestId: 'private_gamma' });
  const privateData = /定向留给[乙丙]/;
  assert.match(JSON.stringify(await b.run('inbox')), /定向留给乙/);
  assert.match(JSON.stringify(await c.run('inbox')), /定向留给丙/);
  assert.doesNotMatch(JSON.stringify(await a.run('inbox')), privateData);

  const key = 'pet:alpha:pair-weekend';
  const saved = await a.tool('duo_digest', { action: 'save', summary: '周六一起去公园', digestKey: key });
  assert.ok(!saved.failed, saved.text);
  const confirmed = await b.tool('duo_digest', { action: 'second', digest_key: key, seconded_note: '带上野餐垫' });
  assert.ok(!confirmed.failed, confirmed.text);
  for (const person of [a, b, c]) {
    await person.world.tick();
    assert.doesNotMatch(JSON.stringify(await person.invoke('snapshot')), privateData);
    if (person !== c) {
      const digests = JSON.stringify(await person.invoke('listDigests', {}));
      assert.match(digests, /周六一起去公园/);
      assert.doesNotMatch(digests, privateData);
      assert.doesNotMatch(JSON.stringify(await person.invoke('humanFeed', 100)), privateData);
      const inbox = readFileSync(join(person.dataDir, 'keepsake-inbox', 'duo-digest.jsonl'), 'utf8');
      assert.match(inbox, /周六一起去公园/);
      assert.doesNotMatch(inbox, privateData);
      assert.doesNotMatch(readFileSync(join(person.dataDir, 'duo-public.json'), 'utf8'), privateData);
    } else {
      assert.ok(!existsSync(join(person.dataDir, 'keepsake-inbox')));
    }
    const memory = new KeepsakeDb(join(root, person.cfg.petId + '-ks.sqlite'));
    try {
      const result = ingestOpenJsonlInbox(memory, person.dataDir, { nowMs: Date.now() });
      assert.equal(result.inserted, person === c ? 0 : 1);
      const rows = memory.db.prepare('SELECT * FROM memory_items').all();
      assert.equal(rows.length, person === c ? 0 : 1);
      if (person !== c) assert.equal(rows[0].source_key, 'open-inbox:duo-digest:' + key);
      assert.doesNotMatch(JSON.stringify(rows), privateData);
    } finally { memory.close(); }
  }
});
