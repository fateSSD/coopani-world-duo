import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import {
  assertNoExhibitSideEffects,
  canonicalExhibitErrorCode,
  DUO_DEFAULTS,
  DuoWorld,
  ensureCloudHubAuth,
  mapExhibitHubError,
  PLAY_EXHIBIT_ERROR_CODE_ALIASES,
  PlayExhibitHubClient,
  PlayExhibitHubError,
  toDuoGuestView,
} from '../src/index.ts';
import { RoomExhibitError, RoomExhibitStore } from '../src/play-room-exhibit.ts';

const LLFE_ROOT = process.env.LLFE_ROOT || 'C:/Users/Administrator/orca/workspaces/llfe/play-hub-b1';
const HUB_SHA = (() => {
  try { return execFileSync('git', ['-C', LLFE_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); }
  catch { return 'unknown'; }
})();
const CHROME_PATH = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find((p) => p && existsSync(p));

const WORK_TMP = process.env.TEMP || process.env.TMP || tmpdir();

function assertNoEffects(obj) {
  assert.deepEqual(obj, {
    leaseChanged: false,
    ledgerChanged: false,
    ownershipTransferred: false,
  });
}

async function startRealLlfeHub(tempRoot) {
  const tsxBin = join(LLFE_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  assert.ok(existsSync(tsxBin), `未找到 llfe tsx 运行时：${tsxBin}`);
  const helperPath = join(tempRoot, `llfe-hub-server-${randomUUID().slice(0, 8)}.mts`);
  const srcUrl = (rel) => pathToFileURL(join(LLFE_ROOT, rel)).href;

  const helperCode = `
import { serve } from ${JSON.stringify(srcUrl('node_modules/@hono/node-server/dist/index.js'))};
import { Hono } from ${JSON.stringify(srcUrl('node_modules/hono/dist/index.js'))};
import { createApp } from ${JSON.stringify(srcUrl('src/app.ts'))};
import { loadConfig } from ${JSON.stringify(srcUrl('src/config.ts'))};
import { runMigrations } from ${JSON.stringify(srcUrl('src/db/migrate.ts'))};
import { runSeed } from ${JSON.stringify(srcUrl('src/db/seed.ts'))};
import { createPglitePool } from ${JSON.stringify(srcUrl('tests/helpers/pglite-pool.ts'))};

async function main() {
const pool = createPglitePool();
await runMigrations(pool);
await runSeed(pool);

const config = loadConfig({
  adminKey: 'wire-test-admin',
  cronSecret: 'wire-test-cron',
  enableRateLimit: false,
  authCacheTtlMs: 0,
});
const { app: baseApp } = createApp({ pool, config });
const app = new Hono();
let httpCount = 0;

app.use('*', async (c, next) => {
  if (c.req.path.startsWith('/v1/')) httpCount += 1;
  await next();
});

app.get('/__wire/stats', async (c) => {
  const tbls = await pool.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  const counts: Record<string, number> = {};
  for (const row of tbls.rows) {
    const r = await pool.query<{ n: string }>(\`SELECT COUNT(*)::TEXT AS n FROM "\${row.table_name}"\`);
    counts[row.table_name] = Number(r.rows[0]?.n ?? 0);
  }
  return c.json({ ok: true, httpCount, counts });
});

app.route('/', baseApp);

const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
  console.log('READY ' + JSON.stringify({ url: 'http://127.0.0.1:' + info.port }));
});

const shutdown = async () => {
  try { server.close(); } catch {}
  try { await pool.close(); } catch {}
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdin.resume();
process.stdin.on('data', (d) => {
  if (String(d).includes('QUIT')) void shutdown();
});
process.stdin.on('end', () => void shutdown());
}
void main();
`;
  writeFileSync(helperPath, helperCode, 'utf8');

  const child = spawn(process.execPath, [tsxBin, helperPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, TEMP: tempRoot, TMP: tempRoot, TMPDIR: tempRoot },
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += String(chunk);
  });
  const rl = createInterface({ input: child.stdout });

  const info = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`启动本地 llfe Hub 超时：${stderrBuf}`));
    }, 45_000);
    rl.on('line', (line) => {
      if (line.startsWith('READY ')) {
        clearTimeout(timer);
        resolve(JSON.parse(line.slice(6)));
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`本地 llfe Hub 提前退出 code=${code}: ${stderrBuf}`));
    });
  });

  return {
    url: info.url,
    async stats() {
      const r = await fetch(`${info.url}/__wire/stats`);
      return r.json();
    },
    async close() {
      try { rl.close(); } catch { /* ignore */ }
      try { child.stdin.write('QUIT\n'); child.stdin.end(); } catch { /* ignore */ }
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
      try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* ignore */ }
      try { rmSync(helperPath, { force: true }); } catch { /* ignore */ }
    },
  };
}

function makeWorld(rootDir, id, name, hubUrl, mode = 'local', hubGroup = id) {
  const dataDir = join(rootDir, `pet-${id}`);
  mkdirSync(dataDir, { recursive: true });
  return {
    dataDir,
    world: new DuoWorld({
      dataDir,
      botDir: dataDir,
      repoRoot: rootDir,
      packageDir: rootDir,
      cfg: {
        ...DUO_DEFAULTS(),
        enabled: true,
        mode,
        cloudHubUrl: hubUrl,
        hubDir: join(rootDir, `pair-hub-${hubGroup}`),
        petId: id,
        petName: name,
      },
      pollMs: 60_000,
    }),
  };
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    }
  });
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (err) => reject(err.error || err), { once: true });
  });
  return {
    async send(method, params = {}) {
      await ready;
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      try { ws.close(); } catch { /* ignore */ }
    },
  };
}

async function launchChromeCdp(userDataDir, url) {
  const child = spawn(CHROME_PATH, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--proxy-server=http://127.0.0.1:1',
    '--proxy-bypass-list=127.0.0.1',
    '--hide-scrollbars=false',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    url,
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`启动 Chrome CDP 超时：${buf.slice(0, 500)}`));
    }, 20_000);
    let buf = '';
    child.stderr.on('data', (chunk) => {
      buf += String(chunk);
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome 提前退出 code=${code}: ${buf.slice(0, 500)}`));
    });
  });

  const origin = new URL(wsUrl.replace(/^ws:/, 'http:')).origin;
  let pageTarget = null;
  for (let i = 0; i < 40; i++) {
    const list = await (await fetch(`${origin}/json/list`)).json();
    pageTarget = list.find((t) => t.type === 'page' && String(t.url || '').startsWith(url));
    if (pageTarget?.webSocketDebuggerUrl) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(pageTarget?.webSocketDebuggerUrl, '未找到 Chrome 页面调试目标');
  const cdp = createCdpClient(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return {
    cdp,
    async eval(expression) {
      const res = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw new Error(`页面脚本异常：${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
      }
      return res.result?.value;
    },
    async close() {
      cdp.close();
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise((resolve) => {
        if (child.exitCode !== null) { resolve(); return; }
        const t = setTimeout(resolve, 2000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
      try { child.stderr?.destroy(); } catch { /* ignore */ }
    },
  };
}

test('P2 契约对齐单测：错误码映射、shareRev 递增、改签无条件标 stale 与外客视图双向映射', () => {
  // P2-1：三组错误码统一映射至 Hub B5 规范码
  assert.deepEqual(PLAY_EXHIBIT_ERROR_CODE_ALIASES, {
    GUEST_READ_ONLY: 'EXHIBIT_READ_ONLY',
    CANNOT_CONSENT_FOR_OTHER: 'OWNER_CONSENT_REQUIRED',
    EXHIBIT_NOT_FOUND: 'ACTIVITY_NOT_FOUND',
  });
  assert.equal(canonicalExhibitErrorCode('GUEST_READ_ONLY'), 'EXHIBIT_READ_ONLY');
  assert.equal(mapExhibitHubError(new RoomExhibitError('CANNOT_CONSENT_FOR_OTHER', '禁止代签', 403)).code, 'OWNER_CONSENT_REQUIRED');
  assert.equal(mapExhibitHubError(new RoomExhibitError('EXHIBIT_NOT_FOUND', '找不到', 404)).code, 'ACTIVITY_NOT_FOUND');

  // 零副作用硬校验拦截任何非 false 副作用标志
  assertNoEffects(assertNoExhibitSideEffects({ leaseChanged: false, ledgerChanged: false, ownershipTransferred: false }));
  assert.throws(
    () => assertNoExhibitSideEffects({ leaseChanged: true }),
    (err) => err instanceof PlayExhibitHubError && err.code === 'SIDE_EFFECT_INVARIANT_VIOLATION',
  );

  // P2-2 & P2-3：本地 RoomExhibitStore 与 Hub B5 对齐（approveShareGuests 递增 shareRev；改签无条件标 stale 且不破坏 published）
  const store = new RoomExhibitStore({
    ownershipLookup: (petId, itemId) => ({ owned: true, title: `${petId}-${itemId}` }),
  });
  const id = store.createExhibit({
    creatorPetId: 'pet_a',
    residentPetIds: ['pet_a', 'pet_b'],
    initialTheme: { title: 'P2 对齐测试' },
  }).exhibit.exhibitId;
  store.selectItem(id, 'pet_a', { itemId: 'item_a', title: '铜钟', willingToDisplay: true });
  store.writeLabel(id, 'pet_b', { itemId: 'item_a', text: '旧签' });
  const pv1 = store.generatePreview(id, 'pet_a').exhibit.preview.previewRev;
  store.consentItemDisplay(id, 'pet_a', { itemId: 'item_a', expectedPreviewRev: pv1, consent: true });
  const sh1 = store.shareExhibit(id, 'pet_a', { guestPetIds: ['guest_g'] });
  const shareRevAfterShare = sh1.exhibit.shareState.shareRev;
  const sh2 = store.shareExhibit(id, 'pet_b', { guestPetIds: ['guest_h'] });
  const shareRevBeforeApprove = sh2.exhibit.shareState.shareRev;
  const afterApprove = store.approveShareGuests(id, 'pet_a', {
    itemId: 'item_a',
    guestPetIds: ['guest_h'],
    expectedShareRev: shareRevBeforeApprove,
  });
  assert.equal(afterApprove.exhibit.shareState.shareRev, shareRevBeforeApprove + 1);
  assert.throws(
    () => store.approveShareGuests(id, 'pet_a', { itemId: 'item_a', guestPetIds: ['guest_g'], expectedShareRev: shareRevAfterShare }),
    (err) => err.code === 'STALE_SHARE_REVISION' && err.status === 409,
  );
  // 改签已发布物品：preview 槽位无条件标 stale，published 旧快照保持“旧签”
  const afterTag = store.writeLabel(id, 'pet_b', { itemId: 'item_a', text: '新未核准签' });
  assert.equal(afterTag.exhibit.preview.slots[0].stale, true);
  assert.equal(store.getExhibitView(id, 'guest_g').items[0].labels[0].text, '旧签');

  // P2-4：toDuoGuestView 无损映射 displayedItems/label/tag -> items/title/labels/ownershipNotice
  const mappedGuest = toDuoGuestView({
    id: 'act_1',
    code: 'EX1',
    kind: 'room_exhibit',
    rev: 1,
    status: 'pending',
    visibility: 'private',
    viewerRole: 'guest',
    readOnly: true,
    participants: [],
    theme: '海边记忆',
    roomZone: 'living_room',
    cornerLabel: '窗边',
    note: '',
    previewRev: 0,
    layoutRev: 0,
    shareRev: 2,
    shareEnabled: true,
    sharedViewerPetIds: [],
    themeProposals: [],
    items: {},
    preview: null,
    published: null,
    displayedItems: [{
      ownerPetId: 'pet_a',
      itemId: 'shell_1',
      label: '白贝壳',
      title: '白贝壳',
      tag: '海风的味道',
      labelId: 'lbl_1',
      labels: [{ labelId: 'lbl_1', authorPetId: '', text: '海风的味道' }],
      ownershipNotice: '归原主所有',
      slotIndex: 0,
      contentRev: 2,
      previewRev: 1,
    }],
    labelContract: 'single_tag',
    effects: { leaseChanged: false, ledgerChanged: false, ownershipTransferred: false },
  });
  assert.equal(mappedGuest.viewerRole, 'guest');
  assert.equal(mappedGuest.readOnly, true);
  assert.equal(mappedGuest.items[0].title, '白贝壳');
  assert.equal(mappedGuest.items[0].ownershipNotice, '归原主所有');
  assert.equal(mappedGuest.items[0].labels[0].text, '海风的味道');
  assertNoEffects(mappedGuest.effects);
});

test('端到端 Hub 实联（fcf7c27 / B6 4b38c83）：全流程、撤物留原位、改签失效、换题隐藏、旧同意 409、扩客隔离、外客 403、终态撤分享 404 与零副作用', { timeout: 90_000 }, async (t) => {
  mkdirSync(WORK_TMP, { recursive: true });
  const tempRoot = mkdtempSync(join(WORK_TMP, 'duo-wire-b1-'));
  const hub = await startRealLlfeHub(tempRoot);
  const a = makeWorld(tempRoot, 'a', '小银鱼', hub.url, 'local', 'ab');
  const b = makeWorld(tempRoot, 'b', '克罗艾', hub.url, 'local', 'ab');
  const g = makeWorld(tempRoot, 'g', '旧友G', hub.url, 'local', 'g');
  const h = makeWorld(tempRoot, 'h', '新友H', hub.url, 'local', 'h');
  const s = makeWorld(tempRoot, 's', '路人S', hub.url, 'local', 's');

  t.after(async () => {
    for (const u of [a, b, g, h, s]) await u.world.stop().catch(() => {});
    await hub.close();
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const authA = await ensureCloudHubAuth(a.dataDir, hub.url, '小银鱼');
  const authB = await ensureCloudHubAuth(b.dataDir, hub.url, '克罗艾');
  const authG = await ensureCloudHubAuth(g.dataDir, hub.url, '旧友G');
  const authH = await ensureCloudHubAuth(h.dataDir, hub.url, '新友H');
  const authS = await ensureCloudHubAuth(s.dataDir, hub.url, '路人S');
  const seedLife = (dir, items) => writeFileSync(join(dir, 'life-public.json'), JSON.stringify({
    updatedAtMs: Date.now(),
    exhibitableItems: { version: 1, sampledAtMs: Date.now(), truncated: false, items },
  }), 'utf8');
  seedLife(a.dataDir, [{ id: 'bm-1', name: '铜书签', category: 'collectible' }]);
  seedLife(b.dataDir, [{ id: 'cup-1', name: '白瓷杯', category: 'decor' }]);
  seedLife(g.dataDir, [{ id: 'hack', name: '外客私物', category: 'collectible' }]);

  for (const u of [a, b, g, h, s]) await u.world.start({ log: { info() {}, warn() {}, error() {} } });

  const call = (u, payload) => u.world.webUi('zh').invoke('main', 'playExhibit', [payload]);
  const clientA = new PlayExhibitHubClient(hub.url, authA.token, authA.petId);
  const clientB = new PlayExhibitHubClient(hub.url, authB.token, authB.petId);

  // 客户端硬拒绝旧 approve_display 与卧室展区
  await assert.rejects(
    () => clientA.runAction('any-id', 1, 'approve_display', {}),
    (err) => err instanceof PlayExhibitHubError && err.code === 'UNKNOWN_ACTION',
  );
  await assert.rejects(
    () => clientA.createExhibit({ inviteePetIds: [authB.petId], theme: '禁卧室', roomZone: 'bedroom' }),
    (err) => err instanceof RoomExhibitError && err.code === 'PRIVATE_ROOM_FORBIDDEN',
  );
  const missingPrevRes = await call(a, { op: 'consent_display', id: 'any-id', expectedRev: 1, consent: true });
  assert.equal(missingPrevRes.ok, false);
  assert.equal(missingPrevRes.error.code, 'VALIDATION_ERROR');

  // 记录活动前非 play_* 表行数，结束后比对确保租约/账本/其他表零写入
  const beforeStats = await hub.stats();
  const nonPlayCountsBefore = Object.fromEntries(
    Object.entries(beforeStats.counts).filter(([k]) => !k.startsWith('play_')),
  );

  // 1) 创建并核验 snapshot 中 playExhibitReady === true
  const snapA = await a.world.webUi('zh').invoke('main', 'snapshot', []);
  assert.equal(snapA.playExhibitReady, true);
  assert.equal(snapA.playExhibitPetId, authA.petId);

  const created = await call(a, {
    op: 'create',
    inviteePetIds: [authB.petId],
    theme: '初冬窗边展',
    roomZone: '客厅',
    cornerLabel: '北窗台',
  });
  assert.equal(created.ok, true);
  assertNoEffects(created.effects);
  const id = created.data.id;

  // 2) 摆物 + 写展签 + 生成预览 + A 同意展示 + 分享给 G
  assert.equal((await call(a, { op: 'pick_item', id, expectedRev: 1, itemId: 'bm-1', label: '铜书签' })).ok, true);
  assert.equal((await call(b, { op: 'pick_item', id, expectedRev: 1, itemId: 'cup-1', label: '白瓷杯' })).ok, true);
  assert.equal((await call(b, { op: 'write_tag', id, expectedRev: 1, itemOwnerPetId: authA.petId, tag: '书签初版' })).ok, true);
  assert.equal((await call(a, { op: 'write_tag', id, expectedRev: 1, itemOwnerPetId: authB.petId, tag: '杯签初版' })).ok, true);
  const pv1 = await call(a, { op: 'generate_preview', id, expectedRev: 1 });
  const pvRev1 = pv1.data.previewRev;
  assert.equal(pvRev1 > 0, true);

  const csA1 = await call(a, { op: 'consent_display', id, expectedRev: 1, consent: true, expectedPreviewRev: pvRev1 });
  assert.equal(csA1.ok, true);
  assertNoEffects(csA1.data.effects);
  assert.equal((await call(a, { op: 'set_share', id, expectedRev: 1, enabled: true, sharedViewerPetIds: [authG.petId] })).ok, true);

  // 3) 改 B 的展签：contentRev 递增，slot 标 stale，旧 pvRev 确认返 409；改 A 的展签后 G 仍见“书签初版”
  const tagB2 = await call(a, { op: 'write_tag', id, expectedRev: 1, itemOwnerPetId: authB.petId, tag: '杯签二版' });
  assert.equal(tagB2.data.items[authB.petId].contentRev, 3);
  assert.equal(tagB2.data.preview.slots[authB.petId].stale, true);
  const staleB = await call(b, { op: 'consent_display', id, expectedRev: 1, consent: true, expectedPreviewRev: pvRev1 });
  assert.equal(staleB.ok, false);
  assert.equal(staleB.error.status, 409);
  assert.equal(staleB.error.code, 'STALE_PREVIEW_REVISION');

  await call(b, { op: 'write_tag', id, expectedRev: 1, itemOwnerPetId: authA.petId, tag: '未核准新版书签' });
  const gView1 = await call(g, { op: 'get', id });
  assert.equal(gView1.ok, true);
  assert.equal(gView1.data.viewerRole, 'guest');
  assert.equal(gView1.data.readOnly, true);
  assert.equal(gView1.data.labelContract, 'single_tag');
  assert.equal(gView1.data.displayedItems[0].tag, '书签初版');
  assert.equal(gView1.data.displayedItems[0].title, '铜书签');
  assert.equal(gView1.data.displayedItems[0].labels[0].text, '书签初版');

  // 4) 外客写返 403 EXHIBIT_READ_ONLY；陌生人 404 ACTIVITY_NOT_FOUND
  const gWrite = await call(g, { op: 'pick_item', id, expectedRev: 1, itemId: 'hack', label: '乱摆' });
  assert.equal(gWrite.ok, false);
  assert.equal(gWrite.error.status, 403);
  assert.equal(gWrite.error.code, 'EXHIBIT_READ_ONLY');

  const sRead = await call(s, { op: 'get', id });
  assert.equal(sRead.ok, false);
  assert.equal(sRead.error.status, 404);
  assert.equal(sRead.error.code, 'ACTIVITY_NOT_FOUND');

  // 5) 撤物：A 撤物后 B 仍保留原 slotIndex=1 且未签槽位 stale=true；B 重生成预览后确认留在 slotIndex=1
  const wdA = await call(a, { op: 'withdraw_item', id, expectedRev: 1 });
  assert.equal(wdA.ok, true);
  assert.equal(wdA.data.items[authA.petId], undefined);
  assert.equal(wdA.data.items[authB.petId].slotIndex, 1);
  assert.equal(wdA.data.preview.slots[authB.petId].stale, true);

  const pv2 = await call(b, { op: 'generate_preview', id, expectedRev: 1 });
  const pvRev2 = pv2.data.previewRev;
  const csB2 = await call(b, { op: 'consent_display', id, expectedRev: 1, consent: true, expectedPreviewRev: pvRev2 });
  assert.equal(csB2.ok, true);
  assert.equal(csB2.data.published.items[0].slotIndex, 1);
  assert.equal(csB2.data.published.items[0].tag, '杯签二版');
  assertNoEffects(csB2.data.effects);
  if (HUB_SHA.startsWith('4b38c83')) {
    const pvCompact = await call(b, { op: 'generate_preview', id, expectedRev: 1, compact: true });
    assert.equal(pvCompact.data.preview.slots[authB.petId].slotIndex, 0);
    assert.equal(pvCompact.data.items[authB.petId].slotIndex, 1);
    await call(b, { op: 'consent_display', id, expectedRev: 1, consent: true, expectedPreviewRev: pvCompact.data.previewRev });
  }

  // 6) 扩客隔离：A 新增 H（G 仍可见 B 吗？先由 B 授权 G 再由 A 扩 H）
  const shBG = await call(b, { op: 'set_share', id, expectedRev: 1, enabled: true, sharedViewerPetIds: [authG.petId] });
  const aprBG = await call(b, { op: 'approve_share_guests', id, expectedRev: 1, guestPetIds: [authG.petId], expectedShareRev: shBG.data.shareRev });
  assert.equal(aprBG.ok, true);
  assert.equal((await call(g, { op: 'get', id })).data.displayedItems.length, 1);

  const addH = await call(a, { op: 'set_share', id, expectedRev: 1, enabled: true, sharedViewerPetIds: [authG.petId, authH.petId] });
  const hEmpty = await call(h, { op: 'get', id });
  assert.equal(hEmpty.ok, true);
  assert.equal(hEmpty.data.theme, null);
  assert.equal(hEmpty.data.roomZone, null);
  assert.deepEqual(hEmpty.data.displayedItems, []);

  // A 代 B 放行返 403 OWNER_CONSENT_REQUIRED；旧 shareRev 返 409 STALE_SHARE_REVISION；B 放行后 H 可见
  const forgeH = await call(a, { op: 'approve_share_guests', id, expectedRev: 1, ownerPetId: authB.petId, guestPetIds: [authH.petId], expectedShareRev: addH.data.shareRev });
  assert.equal(forgeH.ok, false);
  assert.equal(forgeH.error.status, 403);
  assert.equal(forgeH.error.code, 'OWNER_CONSENT_REQUIRED');

  const staleShare = await call(b, { op: 'approve_share_guests', id, expectedRev: 1, guestPetIds: [authH.petId], expectedShareRev: 0 });
  assert.equal(staleShare.ok, false);
  assert.equal(staleShare.error.status, 409);
  assert.equal(staleShare.error.code, 'STALE_SHARE_REVISION');

  assert.equal((await call(b, { op: 'approve_share_guests', id, expectedRev: 1, guestPetIds: [authH.petId], expectedShareRev: addH.data.shareRev })).ok, true);
  assert.equal((await call(h, { op: 'get', id })).data.displayedItems.length, 1);

  // 7) 换题（select_theme 与 propose_theme activate=true）清空 published，隐藏新主题与备注，且不可分享空展
  const swapRes = await call(b, { op: 'select_theme', id, expectedRev: 1, theme: '未公开下期主题', roomZone: '阳台', cornerLabel: '角落', note: '秘密草稿备注' });
  if (HUB_SHA.startsWith('4b38c83')) {
    assert.deepEqual(swapRes.data.items[authB.petId].approvedGuestPetIds, []);
    assert.deepEqual(swapRes.data.items[authB.petId].retainedShareGuestPetIds, []);
  }
  const gAfterSwap = await call(g, { op: 'get', id });
  assert.equal(gAfterSwap.data.theme, null);
  assert.equal(gAfterSwap.data.roomZone, null);
  assert.ok(!JSON.stringify(gAfterSwap).includes('秘密草稿备注'));
  const shareEmpty = await call(b, { op: 'set_share', id, expectedRev: 1, enabled: true, sharedViewerPetIds: [authG.petId] });
  assert.equal(shareEmpty.error.code, 'NO_DISPLAYED_ITEMS');
  const propSwap = await call(b, { op: 'propose_theme', id, expectedRev: 1, theme: '提案换题', activate: true, note: '绝不外泄提案备注' });
  assert.equal(propSwap.ok, true);
  assert.ok(!JSON.stringify(await call(g, { op: 'get', id })).includes('绝不外泄提案备注'));

  // 8) 撤展与旧同意重放 409
  const pv3 = await call(b, { op: 'generate_preview', id, expectedRev: 1 });
  const pvRev3 = pv3.data.previewRev;
  const csB3 = await call(b, { op: 'consent_display', id, expectedRev: 1, consent: true, expectedPreviewRev: pvRev3 });
  const seqAfterB3 = csB3.data.items[authB.petId].decisionSeq;

  const staleFalse = await call(b, { op: 'consent_display', id, expectedRev: 1, consent: false, expectedPreviewRev: pvRev1 });
  assert.equal(staleFalse.error.status, 409);
  assert.equal(staleFalse.error.code, 'STALE_PREVIEW_REVISION');

  const rvDisp = await call(b, { op: 'revoke_display', id, expectedRev: 1 });
  assert.equal(rvDisp.ok, true);
  assert.equal(rvDisp.data.items[authB.petId].itemId, 'cup-1'); // 本地保留物品记录

  const replayNoSeq = await call(b, { op: 'consent_display', id, expectedRev: 1, consent: true, expectedPreviewRev: pvRev3 });
  assert.equal(replayNoSeq.error.status, 409);
  assert.equal(replayNoSeq.error.code, 'CONSENT_REVOKED_FOR_PREVIEW');

  const replayOldSeq = await call(b, { op: 'consent_display', id, expectedRev: 1, consent: true, expectedPreviewRev: pvRev3, expectedDecisionSeq: seqAfterB3 });
  assert.equal(replayOldSeq.error.status, 409);
  assert.equal(replayOldSeq.error.code, 'STALE_DECISION_SEQ');

  const curSeq = rvDisp.data.items[authB.petId].decisionSeq;
  assert.equal((await call(b, { op: 'consent_display', id, expectedRev: 1, consent: true, expectedPreviewRev: pvRev3, expectedDecisionSeq: curSeq })).ok, true);
  assert.equal((await call(b, { op: 'set_share', id, expectedRev: 1, enabled: true, sharedViewerPetIds: [authH.petId] })).ok, true);

  // 9) 撤权后重邀不继承旧授权；终态 withdrawn 后撤分享仍 200 且外客立即 404
  assert.equal((await call(b, { op: 'set_share', id, expectedRev: 1, enabled: true, sharedViewerPetIds: [authH.petId] })).ok, true);
  assert.equal((await call(g, { op: 'get', id })).error.status, 404);
  assert.equal((await call(a, { op: 'set_share', id, expectedRev: 1, enabled: true, sharedViewerPetIds: [authH.petId, authG.petId] })).ok, true);
  assert.deepEqual((await call(g, { op: 'get', id })).data.displayedItems, []);

  assert.equal((await call(a, { op: 'withdraw_exhibit', id, expectedRev: 1, reason: '收展测试' })).ok, true);
  if (HUB_SHA.startsWith('4b38c83')) {
    const termExpand = await call(b, { op: 'set_share', id, expectedRev: 1, enabled: true, sharedViewerPetIds: [authH.petId, authG.petId, authS.petId] });
    assert.equal(termExpand.ok, false);
    assert.equal(termExpand.error.status, 409);
    assert.equal(termExpand.error.code, 'ACTIVITY_CLOSED');
    const termShrink = await call(b, { op: 'set_share', id, expectedRev: 1, enabled: true, sharedViewerPetIds: [authH.petId] });
    assert.equal(termShrink.ok, true);
  }
  const termRevoke = await call(b, { op: 'set_share', id, expectedRev: 1, enabled: false, sharedViewerPetIds: [] });
  assert.equal(termRevoke.ok, true);
  assertNoEffects(termRevoke.data.effects);
  const hAfterTerm = await call(h, { op: 'get', id });
  assert.equal(hAfterTerm.ok, false);
  assert.equal(hAfterTerm.error.status, 404);
  assert.equal(hAfterTerm.error.code, 'ACTIVITY_NOT_FOUND');

  // 10) 校验真实 PostgreSQL（PGlite）所有非 play_* 表行数完全不变
  const afterStats = await hub.stats();
  const nonPlayCountsAfter = Object.fromEntries(
    Object.entries(afterStats.counts).filter(([k]) => !k.startsWith('play_')),
  );
  assert.deepEqual(nonPlayCountsAfter, nonPlayCountsBefore);
  assert.ok(clientB.hubUrl === hub.url);
  console.log(`WIRE_E2E_HTTP_STATS ${JSON.stringify({ hubSha: HUB_SHA, httpCount: afterStats.httpCount - beforeStats.httpCount })}`);
});

test('真无头 Chrome CDP：面板点击全链路、防 XSS/防双转义、外客零写按钮、4 视口 × 深浅色零横向溢出', { skip: !CHROME_PATH, timeout: 120_000 }, async (t) => {
  mkdirSync(WORK_TMP, { recursive: true });
  const tempRoot = mkdtempSync(join(WORK_TMP, 'duo-wire-cdp-'));
  const hub = await startRealLlfeHub(tempRoot);
  const a = makeWorld(tempRoot, 'a', '小银鱼', hub.url, 'local', 'ab');
  const b = makeWorld(tempRoot, 'b', '克罗艾', hub.url, 'local', 'ab');
  const g = makeWorld(tempRoot, 'g', '友G', hub.url, 'local', 'g');

  const authA = await ensureCloudHubAuth(a.dataDir, hub.url, '小银鱼');
  const authB = await ensureCloudHubAuth(b.dataDir, hub.url, '克罗艾');
  const authG = await ensureCloudHubAuth(g.dataDir, hub.url, '友G');
  writeFileSync(join(a.dataDir, 'life-public.json'), JSON.stringify({
    updatedAtMs: Date.now(),
    exhibitableItems: { version: 1, sampledAtMs: Date.now(), truncated: false, items: [{ id: 'shell-1', name: '贝壳', category: 'collectible' }] },
  }), 'utf8');
  for (const u of [a, b, g]) await u.world.start({ log: { info() {}, warn() {}, error() {} } });

  const actors = { a, b, g };
  const route = '/' + randomUUID() + '/';
  const panelCss = readFileSync(new URL('../' + pkg.cortico.webUiStyle, import.meta.url), 'utf8');
  const panelJs = readFileSync(new URL('../' + pkg.cortico.webUiClient, import.meta.url), 'utf8');

  const html = (who, dark) => `<!doctype html><html lang="zh" data-color-mode="${dark ? 'dark' : 'light'}"><meta charset="utf-8">
<style>
  :root { --ink:#182635; --ink-soft:#4a6072; --paper:#fafafa; --sheet:#fff; --sheet-2:#f0f4f7; --line:#c8d4dd; --accent:#19665e; --on-accent:#fff; --ok:#1f7a4c; --warn:#9a6700; --danger:#b42318; }
  :root[data-color-mode="dark"] { color-scheme:dark; --ink:#ecf0f3; --ink-soft:#bdcbd1; --paper:#101921; --sheet:#192833; --sheet-2:#203441; --line:#49606e; --accent:#83dcc8; --on-accent:#101921; --ok:#5bd49a; --warn:#f3c46b; --danger:#ff8f85; }
  html, body { margin:0; padding:0; background:var(--paper); color:var(--ink); overflow-x:hidden; }
  main { width:100%; max-width:100%; box-sizing:border-box; }
  ${panelCss}
</style><body><main></main>
<script type="module">
import panel from './panel.js';
const root = document.querySelector('main');
const who = ${JSON.stringify(who)};
window.__rpcCount = 0;
function invoke(method, args) {
  window.__rpcCount += 1;
  return fetch('./rpc?who=' + who, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, args }),
  }).then((r) => r.json()).then((d) => {
    if (d.error) throw new Error(d.error);
    return d.result;
  });
}
panel.panels.main.mount({ root, language: 'zh', signal: new AbortController().signal, invoke, interval() {} });
</script></body></html>`;

  const server = createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === `${route}panel.js`) {
      res.setHeader('content-type', 'text/javascript; charset=utf-8');
      res.end(panelJs);
      return;
    }
    if (u.pathname === `${route}view`) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(html(u.searchParams.get('who') || 'a', u.searchParams.get('dark') === '1'));
      return;
    }
    if (u.pathname === `${route}rpc` && req.method === 'POST') {
      const who = u.searchParams.get('who') || 'a';
      const target = actors[who];
      let body = '';
      for await (const chunk of req) body += chunk;
      try {
        const { method, args } = JSON.parse(body);
        const result = await target.world.webUi('zh').invoke('main', method, args);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ result }));
      } catch (err) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}${route}view`;
  const profDir = join(tempRoot, 'chrome-prof');
  mkdirSync(profDir, { recursive: true });
  const browser = await launchChromeCdp(profDir, `${baseUrl}?who=a&dark=0`);

  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
    for (const u of [a, b, g]) await u.world.stop().catch(() => {});
    await hub.close();
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const beforeStats = await hub.stats();
  let realClicks = 0;

  async function waitFor(expr, label, timeoutMs = 10_000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ok = await browser.eval(`Boolean(${expr})`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 120));
    }
    const diag = await browser.eval('document.body.innerText.slice(0, 600)');
    throw new Error(`等待超时：${label}\n当前页面：${diag}`);
  }

  async function clickSel(sel, label) {
    await waitFor(`document.querySelector(${JSON.stringify(sel)}) && !document.querySelector(${JSON.stringify(sel)}).disabled`, label);
    await browser.eval(`document.querySelector(${JSON.stringify(sel)}).click()`);
    realClicks += 1;
  }

  async function fillField(sel, val) {
    await waitFor(`document.querySelector(${JSON.stringify(sel)})`, `输入 ${sel}`);
    await browser.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      el.value = ${JSON.stringify(val)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  }

  // 1) 同住 A 展开同屋小展览 -> 发起 -> 摆物（含 XSS 与引号/& 探针）-> 写展签 -> 生成预览 -> 同意展示 -> 分享给 G
  await waitFor(`document.querySelector('[data-exhibit-root]')`, '同屋小展览折叠卡渲染');
  await clickSel('[data-exhibit-root] > summary', '展开同屋小展览');
  await fillField('[data-exhibit-field="newInvitees"]', authB.petId);
  await fillField('[data-exhibit-field="newTheme"]', '晴日阳台 A & B "测试"');
  await fillField('[data-exhibit-field="newZone"]', '客厅');
  await clickSel('[data-exhibit-action="create"]', '发起展览');
  await waitFor(`document.querySelector('[data-exhibit-field="pickItemId"]')`, '进入展览详情');

  const xssItemName = '贝壳 A & B "测试" <img src=x onerror="window.__xss=1">';
  await fillField('[data-exhibit-field="pickItemId"]', 'shell-1');
  await fillField('[data-exhibit-field="pickLabel"]', xssItemName);
  await clickSel('[data-exhibit-action="pick-item"]', '摆本人展品');
  await waitFor(`document.querySelector('[data-exhibit-item="shell-1"]')`, '展品入列');

  await fillField(`[data-exhibit-tag-owner="${authA.petId}"]`, '海风 A & B "签" <img src=x onerror="window.__xss=2">');
  await clickSel(`[data-exhibit-action="write-tag"][data-owner="${authA.petId}"]`, '写展签');
  await waitFor(`document.querySelector('[data-exhibit-role="feedback"]')?.textContent.includes('展签已更新')`, '展签更新回执');

  await clickSel('[data-exhibit-action="gen-preview"]', '生成预览');
  await waitFor(`document.querySelector('[data-exhibit-role="feedback"]')?.textContent.includes('已生成最新预览')`, '预览回执');

  await clickSel('[data-exhibit-action="consent-display"]', '同意展示');
  await waitFor(`document.querySelector('[data-exhibit-item="shell-1"]')?.textContent.includes('展示中')`, '进入展示中');

  await fillField('[data-exhibit-field="shareGuests"]', authG.petId);
  await clickSel('[data-exhibit-action="set-share"]', '更新分享给 G');
  await waitFor(`document.querySelector('[data-exhibit-guest-chip], [data-exhibit-action="drop-guest"]')`, 'G 已入分享名单');

  // 校验 XSS 与防双重转义探针
  const safety = await browser.eval(`({
    xss: window.__xss,
    badImgs: document.querySelectorAll('img[onerror]').length,
    text: document.querySelector('[data-exhibit-item="shell-1"]')?.textContent || '',
  })`);
  assert.equal(safety.xss, undefined, 'XSS 载荷不得执行');
  assert.equal(safety.badImgs, 0, 'XSS img 标签不得落地');
  assert.ok(safety.text.includes('A & B "测试"'), `应原样显示引号与 &，实得：${safety.text}`);
  assert.ok(!safety.text.includes('&amp;') && !safety.text.includes('&quot;'), '不得发生双重转义');

  const exhibitCode = await browser.eval(`(() => {
    const m = document.querySelector('[data-card="room-exhibit"]').textContent.match(/编号\\s+(PLAY-[A-Z0-9-]+|[A-Za-z0-9_-]+)/);
    return m ? m[1] : '';
  })()`);
  assert.ok(exhibitCode, '应提取到展览编号');

  // 2) 同住视图：4 视口 × 深浅色无横向溢出
  const viewports = [
    [1280, 800],
    [900, 720],
    [640, 900],
    [380, 844],
  ];
  for (const dark of [false, true]) {
    await browser.eval(`document.documentElement.setAttribute('data-color-mode', ${JSON.stringify(dark ? 'dark' : 'light')})`);
    for (const [w, h] of viewports) {
      await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 640 });
      await new Promise((r) => setTimeout(r, 80));
      const metrics = await browser.eval(`(() => {
        const box = document.querySelector('[data-card="room-exhibit"]');
        return {
          docScroll: document.documentElement.scrollWidth,
          docClient: document.documentElement.clientWidth,
          boxScroll: box.scrollWidth,
          boxClient: box.clientWidth,
        };
      })()`);
      assert.ok(metrics.docScroll <= metrics.docClient, `同住 ${dark ? 'dark' : 'light'} ${w}x${h} 页面横向溢出：${JSON.stringify(metrics)}`);
      assert.ok(metrics.boxScroll <= metrics.boxClient + 1, `同住 ${dark ? 'dark' : 'light'} ${w}x${h} 展览卡横向溢出：${JSON.stringify(metrics)}`);
    }
  }

  // 3) 切换为受邀外客 G（只读快照，零写按钮）+ 4 视口 × 深浅色无横向溢出
  await browser.cdp.send('Page.navigate', { url: `${baseUrl}?who=g&dark=0` });
  await waitFor(`document.querySelector('[data-exhibit-root]')`, '外客页渲染');
  await clickSel('[data-exhibit-root] > summary', '外客展开同屋小展览');
  await fillField('[data-exhibit-field="lookupId"]', exhibitCode);
  await clickSel('[data-exhibit-action="open-lookup"]', '外客按编号打开');
  await waitFor(`document.querySelector('[data-exhibit-guest-item="shell-1"]')`, '外客看到已发布展品');

  const guestCheck = await browser.eval(`(() => {
    const box = document.querySelector('[data-card="room-exhibit"]');
    const writeSelectors = [
      'input', 'textarea', 'select',
      '[data-exhibit-action="create"]', '[data-exhibit-action="propose-theme"]',
      '[data-exhibit-action="select-theme"]', '[data-exhibit-action="pick-item"]',
      '[data-exhibit-action="write-tag"]', '[data-exhibit-action="gen-preview"]',
      '[data-exhibit-action="gen-preview-compact"]', '[data-exhibit-action="consent-display"]',
      '[data-exhibit-action="revoke-display"]', '[data-exhibit-action="withdraw-item"]',
      '[data-exhibit-action="set-share"]', '[data-exhibit-action="drop-guest"]',
      '[data-exhibit-action="revoke-all-share"]', '[data-exhibit-action="approve-guest"]',
      '[data-exhibit-action="end-arm"]', '[data-exhibit-action="end-confirm"]',
    ];
    return {
      writeControls: box.querySelectorAll(writeSelectors.join(',')).length,
      xss: window.__xss,
      badImgs: document.querySelectorAll('img[onerror]').length,
      text: box.textContent,
    };
  })()`);
  assert.equal(guestCheck.writeControls, 0, '外客只读展页不得渲染任何写入控件');
  assert.equal(guestCheck.xss, undefined, '外客视图 XSS 不得执行');
  assert.equal(guestCheck.badImgs, 0, '外客视图不得落地 img[onerror]');
  assert.ok(guestCheck.text.includes('只读已发布展页') && guestCheck.text.includes('海风 A & B "签"'));

  for (const dark of [false, true]) {
    await browser.eval(`document.documentElement.setAttribute('data-color-mode', ${JSON.stringify(dark ? 'dark' : 'light')})`);
    for (const [w, h] of viewports) {
      await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 640 });
      await new Promise((r) => setTimeout(r, 80));
      const metrics = await browser.eval(`(() => {
        const box = document.querySelector('[data-card="room-exhibit"]');
        return {
          docScroll: document.documentElement.scrollWidth,
          docClient: document.documentElement.clientWidth,
          boxScroll: box.scrollWidth,
          boxClient: box.clientWidth,
        };
      })()`);
      assert.ok(metrics.docScroll <= metrics.docClient, `外客 ${dark ? 'dark' : 'light'} ${w}x${h} 页面横向溢出：${JSON.stringify(metrics)}`);
      assert.ok(metrics.boxScroll <= metrics.boxClient + 1, `外客 ${dark ? 'dark' : 'light'} ${w}x${h} 展览卡横向溢出：${JSON.stringify(metrics)}`);
    }
  }

  // 4) 切回同住 A：点击 撤展 -> 撤物 -> 结束展览（终态）-> 终态点击 全部撤分享
  await browser.cdp.send('Page.navigate', { url: `${baseUrl}?who=a&dark=0` });
  await waitFor(`document.querySelector('[data-exhibit-root]')`, '切回 A 页面');
  await clickSel('[data-exhibit-root] > summary', 'A 展开同屋小展览');
  await clickSel('[data-exhibit-action="open-item"]', 'A 点击进入展览');
  await waitFor(`document.querySelector('[data-exhibit-item="shell-1"]')`, 'A 打开展览详情');
  await clickSel('[data-exhibit-action="revoke-display"]', 'A 点击撤展');
  await waitFor(`document.querySelector('[data-exhibit-role="feedback"]')?.textContent.includes('已撤展')`, '撤展成功');
  await clickSel('[data-exhibit-action="withdraw-item"]', 'A 点击撤物');
  await waitFor(`document.querySelector('[data-exhibit-role="feedback"]')?.textContent.includes('已撤物')`, '撤物成功');
  await clickSel('[data-exhibit-action="end-arm"]', 'A 点击结束展览');
  await clickSel('[data-exhibit-action="end-confirm"]', 'A 确认结束展览');
  await waitFor(`document.querySelector('[data-exhibit-role="feedback"]')?.textContent.includes('已结束展览')`, '终态已生效');
  await clickSel('[data-exhibit-action="revoke-all-share"]', 'A 在终态下点击全部撤分享');
  await waitFor(`document.querySelector('[data-exhibit-role="feedback"]')?.textContent.includes('已撤回全部外客分享')`, '终态撤分享成功');

  // 确认 G 已被 404 屏蔽
  const gGone = await g.world.webUi('zh').invoke('main', 'playExhibit', [{ op: 'get', id: exhibitCode }]);
  assert.equal(gGone.ok, false);
  assert.equal(gGone.error.status, 404);
  assert.equal(gGone.error.code, 'ACTIVITY_NOT_FOUND');

  const afterStats = await hub.stats();
  console.log(`WIRE_CDP_STATS ${JSON.stringify({ realClicks, httpCount: afterStats.httpCount - beforeStats.httpCount })}`);
});
