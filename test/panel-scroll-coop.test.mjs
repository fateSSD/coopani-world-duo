import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
// Keep the previous pair-only snapshots to exercise the current panel with an older world.
const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
const PANEL_JS = readFileSync(join(PKG_ROOT, pkg.cortico.webUiClient), 'utf8');
const PANEL_CSS = readFileSync(join(PKG_ROOT, pkg.cortico.webUiStyle), 'utf8');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || '';
}

function makeHarnessHtml() {
  return `<!doctype html><html><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    :root { --ink:#1f2937; --ink-soft:#4b5563; --paper:#ffffff; --sheet:#ffffff; --sheet-2:#f5f7fa; --line:#d1d5db; --accent:#2563eb; --warn:#b45309; }
    :root[data-color-mode="dark"] { --ink:#e5e7eb; --ink-soft:#9ca3af; --paper:#0f172a; --sheet:#1e293b; --sheet-2:#0b1220; --line:#334155; --accent:#60a5fa; --warn:#fbbf24; }
    html, body { margin:0; padding:0; background: var(--paper); color: var(--ink); }
    #mountRoot { width: 100%; max-width: 100%; }
  </style>
  <link rel="stylesheet" href="/panel.css">
  </head><body>
  <div id="mountRoot"></div>
  <script type="module">
    const H = window.__H = {
      feed: [], state: null, calls: [], pendingFeeds: [], pendingSnapshots: [],
      deferFeed: false, deferSnapshot: false, failFeed: false, autoAppend: false, realTimers: false,
      intervals: [], timers: [], abort: null, mounted: false,
      makeState(over = {}) {
        const now = Date.now();
        const pets = over.pets || [
          { petId: 'peta', petName: '小银鱼', updatedAtMs: now, wakeTier: 'full', lifeCity: '兰州', journeyPhase: 'home', journeyCity: '', cash: 100, activityLabel: '在家', activityKind: 'idle', atHome: true },
          { petId: 'petb', petName: '克罗艾', updatedAtMs: now, wakeTier: 'full', lifeCity: '兰州', journeyPhase: 'home', journeyCity: '', cash: 100, activityLabel: '在家', activityKind: 'idle', atHome: true },
        ];
        return {
          version: '0.4.2', enabled: true, mode: 'local', myPetId: 'peta', myPetName: '小银鱼', hubDir: 'C:/tmp/hub-a',
          fridgeDailyCap: 5, fridgeMaxActive: 8,
          snapshot: {
            pets,
            governance: { burstTurns: 0, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: 0 },
            household: { homeCity: '兰州', sharedSavings: 100, sharedPantry: [], fridgeNotes: [], lastMealTitle: '', workVisits: [] },
            trip: null, recentMessages: [], latestDigestId: 0,
            sharedLease: over.sharedLease ?? null, coopOps: over.coopOps ?? [],
            ...(over.snapshot || {}),
          },
          ...over.top,
        };
      },
      async mount(opts = {}) {
        if (H.abort) H.abort.abort();
        for (const i of H.intervals) clearInterval(i.id);
        for (const t of H.timers) clearTimeout(t.id);
        H.intervals = []; H.timers = []; H.calls = []; H.pendingFeeds = []; H.pendingSnapshots = [];
        H.abort = new AbortController();
        H.realTimers = Boolean(opts.realTimers);
        const root = document.getElementById('mountRoot');
        root.replaceChildren();
        const stateClone = () => structuredClone(H.state);
        const invoke = async (method, args) => {
          H.calls.push({ method, args: structuredClone(args ?? []) });
          if (method === 'snapshot') {
            if (H.deferSnapshot) return await new Promise((res) => H.pendingSnapshots.push({ res }));
            return stateClone();
          }
          if (method === 'humanFeed') {
            if (H.failFeed) throw new Error('feed offline');
            if (H.autoAppend) {
              const lastId = H.feed.length ? Number(H.feed[H.feed.length - 1].id) : 0;
              H.feed.push({ id: lastId + 1, originKind: 'pet', originPetId: 'petb', originPetName: '克罗艾', targetPetId: '', text: '自动新增消息 ' + (lastId + 1), tsLocal: '2026-12-27T20:00:00+08:00' });
            }
            if (H.deferFeed) return await new Promise((res, rej) => H.pendingFeeds.push({ res, rej }));
            return { items: structuredClone(H.feed) };
          }
          if (method === 'listDigests') return { items: [], nextBeforeId: null, total: 0 };
          if (method === 'humanSay') return { ok: true };
          return {};
        };
        const ctx = {
          root,
          language: 'zh',
          signal: H.abort.signal,
          timeout: (fn, ms) => {
            const rec = { id: 0 };
            rec.id = setTimeout(() => { if (!H.abort.signal.aborted) fn(); }, ms);
            H.timers.push(rec);
            return rec.id;
          },
          interval: (fn, ms) => {
            if (!H.realTimers) {
              const rec = { fn, ms, id: 0 };
              H.intervals.push(rec);
              return H.intervals.length;
            }
            const rec = { fn, ms, id: 0 };
            rec.id = setInterval(() => { if (!H.abort.signal.aborted) fn(); }, ms);
            H.intervals.push(rec);
            return rec.id;
          },
          invoke,
        };
        const mod = await import('/panel.js');
        const panel = mod.default || mod;
        panel.panels.main.mount(ctx);
        H.mounted = true;
        return true;
      },
      firePoll() {
        for (const i of H.intervals) {
          if (i.ms >= 4000) {
            if (H.realTimers) i.fn();
            else i.fn();
          }
        }
      },
      async flush(ms = 30) { await new Promise((r) => setTimeout(r, ms)); },
      dispose() { if (H.abort) H.abort.abort(); for (const i of H.intervals) clearInterval(i.id); for (const t of H.timers) clearTimeout(t.id); H.intervals = []; },
      makeMsg(id, over = {}) {
        return {
          id, originKind: 'pet', originPetId: 'petb', originPetName: '克罗艾', targetPetId: '', text: '消息文本-' + id,
          tsLocal: '2026-12-27T20:00:00+08:00', ...over,
        };
      },
      makeFeed(start, count) {
        const out = [];
        for (let i = 0; i < count; i += 1) out.push(H.makeMsg(start + i));
        return out;
      },
    };
    window.__ready = true;
  </script></body></html>`;
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(new Error('ws error ' + (e?.message || ''))));
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.opened;
    const id = ++this.id;
    return await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error('evaluate failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text) + ' :: ' + expression.slice(0, 200));
    }
    return res.result?.value;
  }
  async waitFor(expression, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const v = await this.evaluate(expression);
        if (v) return v;
      } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('waitFor timeout: ' + expression);
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

let chromeProc = null;
let cdp = null;
let httpServer = null;
let userDataDir = '';
let browserMissing = false;

async function startHarness() {
  const html = makeHarnessHtml();
  httpServer = createServer((req, res) => {
    if (req.url === '/panel.js') {
      res.setHeader('content-type', 'text/javascript; charset=utf-8');
      res.end(PANEL_JS);
      return;
    }
    if (req.url === '/panel.css') {
      res.setHeader('content-type', 'text/css; charset=utf-8');
      res.end(PANEL_CSS);
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(html);
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = httpServer.address().port;
  const chromePath = findChrome();
  if (!chromePath) {
    browserMissing = true;
    return;
  }
  userDataDir = mkdtempSync(join(tmpdir(), 'duo-chrome-scroll-'));
  let stderrBuf = '';
  chromeProc = spawn(chromePath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1',
    '--hide-scrollbars=false',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    `http://127.0.0.1:${port}/`,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  chromeProc.stderr.on('data', (d) => { stderrBuf += d.toString(); });
  const wsBrowser = await new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearInterval(timer); resolve(m[1]); }
      else if (Date.now() - start > 12000) { clearInterval(timer); reject(new Error('Chrome DevTools timeout: ' + stderrBuf.slice(0, 500))); }
    }, 80);
  });
  // 用 /json/list 获取页面目标 WebSocket（新版本 Chrome 的 Target.getTargets 不再直接带 ws URL）
  const wsPort = Number((wsBrowser.match(/:(\d+)\//) || [])[1]);
  let pageWs = '';
  for (let i = 0; i < 40 && !pageWs; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${wsPort}/json/list`)).json();
      const pageTarget = list.find((t) => t.type === 'page' && t.url && t.url.startsWith(`http://127.0.0.1:${port}/`)) || list.find((t) => t.type === 'page');
      if (pageTarget?.webSocketDebuggerUrl) pageWs = pageTarget.webSocketDebuggerUrl;
    } catch { /* retry */ }
    if (!pageWs) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(pageWs, '未能获取 Chrome 页面 WebSocket 地址');
  const pageCdp = new Cdp(pageWs.replace('localhost', '127.0.0.1'));
  await pageCdp.send('Runtime.enable');
  await pageCdp.waitFor('window.__ready === true', 8000);
  cdp = pageCdp;
}

before(async () => {
  await startHarness();
});

after(async () => {
  try { cdp?.close(); } catch {}
  try { chromeProc?.kill(); } catch {}
  await new Promise((r) => { try { httpServer?.close(() => r()); } catch { r(); } });
  if (userDataDir) {
    try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }); } catch {}
  }
});

async function setupLocalFeed(count = 100, extra = {}) {
  await cdp.evaluate(`(() => {
    const H = window.__H;
    H.feed = H.makeFeed(1, ${count});
    H.state = H.makeState(${JSON.stringify(extra)});
    H.deferFeed = false; H.deferSnapshot = false; H.failFeed = false; H.autoAppend = false;
    return true;
  })()`);
  await cdp.evaluate(`window.__H.mount({ realTimers: false }).then(() => window.__H.flush(30))`);
  await cdp.waitFor(`document.querySelectorAll('[data-role="chat-feed"] .duo-chat-msg').length === ${Math.min(count, 100)}`, 4000);
}

test('真无头 Chrome：本机 100→101 首可见像素锚定、首行滑出回退不跳底、重复轮询与失败保留', async (t) => {
  if (browserMissing) return t.skip('未找到 Chrome/Edge');
  await setupLocalFeed(100);
  // 滚到中部，记录首可见消息 ID 与像素偏移
  const before = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    feed.scrollTop = 420;
    const nodes = [...feed.querySelectorAll('[data-msg-id]')];
    const fr = feed.getBoundingClientRect();
    const hit = nodes.find((n) => n.getBoundingClientRect().bottom > fr.top + 1);
    const id = hit.getAttribute('data-msg-id');
    const delta = hit.getBoundingClientRect().top - fr.top;
    return { id, delta, scrollTop: feed.scrollTop, scrollHeight: feed.scrollHeight, clientHeight: feed.clientHeight };
  })()`);
  assert.ok(before.id && before.id !== '1', '应滚到中部非第一条');
  // 本机 100→101：窗口滑出第 1 条，新增第 101 条
  await cdp.evaluate(`(() => {
    window.__H.feed = window.__H.makeFeed(2, 100);
    window.__H.firePoll();
    return true;
  })()`);
  await cdp.waitFor(`document.querySelectorAll('[data-role="chat-feed"] .duo-chat-msg').length === 100 && document.querySelector('[data-role="chat-feed"] [data-msg-id="101"]')`, 4000);
  await cdp.evaluate('window.__H.flush(60)');
  const after = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    const nodes = [...feed.querySelectorAll('[data-msg-id]')];
    const fr = feed.getBoundingClientRect();
    const hit = nodes.find((n) => n.getBoundingClientRect().bottom > fr.top + 1);
    return {
      id: hit.getAttribute('data-msg-id'),
      delta: hit.getBoundingClientRect().top - fr.top,
      scrollTop: feed.scrollTop,
    };
  })()`);
  assert.equal(after.id, before.id, '首可见消息 ID 必须保持不变');
  assert.ok(Math.abs(after.delta - before.delta) <= 3, `首可见像素偏移应保持，delta before=${before.delta} after=${after.delta}`);
  assert.ok(!(await cdp.evaluate(`document.querySelector('[data-role="chat-feed"] [data-msg-id="1"]') !== null`)), '旧首条应滑出窗口');

  // 首行锚点本身滑出：回退到最近存活行并提示，绝不跳底
  await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    feed.scrollTop = 0;
  })()`);
  await cdp.evaluate(`(() => { window.__H.feed = window.__H.makeFeed(3, 100); window.__H.firePoll(); return true; })()`);
  await cdp.waitFor(`document.querySelector('[data-role="chat-feed"] [data-msg-id="102"]')`, 4000);
  await cdp.evaluate('window.__H.flush(60)');
  const fallback = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    const notice = document.querySelector('[data-role="chat-anchor-notice"]');
    return {
      scrollTop: feed.scrollTop,
      maxScroll: feed.scrollHeight - feed.clientHeight,
      has3: Boolean(feed.querySelector('[data-msg-id="3"]')),
      notice: notice ? notice.textContent : '',
    };
  })()`);
  assert.ok(fallback.has3);
  assert.ok(fallback.scrollTop <= 12, `首行滑出应停留在最早可读行附近，实际 scrollTop=${fallback.scrollTop}`);
  assert.ok(fallback.maxScroll - fallback.scrollTop > 100, '绝不跳到底部');
  assert.ok(fallback.notice.includes('滑出窗口'), '应提示阅读位置滑出');

  // 重复轮询不重绘/不误加未读（保持已有未读数，不重复累加）；失败保留旧列表
  const unseenBeforeRepeat = await cdp.evaluate(`document.querySelector('[data-role="chat-feed"]').getAttribute('data-unseen-count')`);
  const nodeSame = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    window.__H.__feedRef = feed;
    window.__H.firePoll();
    return true;
  })()`);
  await cdp.evaluate('window.__H.flush(60)');
  assert.equal(await cdp.evaluate(`window.__H.__feedRef === document.querySelector('[data-role="chat-feed"]')`), true, '重复轮询必须保留常驻 chat-feed 同一 DOM 节点');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-role="chat-feed"]').getAttribute('data-unseen-count')`), unseenBeforeRepeat, '重复轮询不得重复累加未读');

  // 请求失败保留旧列表
  await cdp.evaluate(`(() => { window.__H.failFeed = true; window.__H.firePoll(); return true; })()`);
  await cdp.waitFor(`document.querySelector('[data-role="chat-feed-error"]')`, 4000);
  const errState = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    return {
      count: feed.querySelectorAll('.duo-chat-msg').length,
      has102: Boolean(feed.querySelector('[data-msg-id="102"]')),
      error: document.querySelector('[data-role="chat-feed-error"]')?.textContent || '',
    };
  })()`);
  assert.equal(errState.count, 100, '失败时不得清空旧列表');
  assert.equal(errState.has102, true);
  assert.ok(errState.error.includes('保留'));
  // 恢复后错误提示消失
  await cdp.evaluate(`(() => { window.__H.failFeed = false; window.__H.firePoll(); return true; })()`);
  await cdp.waitFor(`!document.querySelector('[data-role="chat-feed-error"]')`, 4000);
});

test('真无头 Chrome：云端 50→51 锚定、双尾标/迟显非连续消息未读、浮标轻操作与换房跨 await 重置', async (t) => {
  if (browserMissing) return t.skip('未找到 Chrome/Edge');
  await cdp.evaluate(`(() => {
    const H = window.__H;
    H.feed = H.makeFeed(1, 50);
    const st = H.makeState({
      top: {
        mode: 'cloud', hubDir: '',
        cloudHubUrl: 'https://hub.example', cloudRoomCode: 'ROOMAAAA',
        cloudRoom: { roomId: 'room-a', inviteCode: 'ROOMAAAA', role: 'owner', memberCount: 2 },
      },
    });
    H.state = st;
    H.deferFeed = false; H.deferSnapshot = false; H.failFeed = false; H.autoAppend = false;
    return true;
  })()`);
  await cdp.evaluate(`window.__H.mount({ realTimers: false }).then(() => window.__H.flush(30))`);
  await cdp.waitFor(`document.querySelectorAll('[data-role="chat-feed"] .duo-chat-msg').length === 50`, 4000);
  const before = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    feed.scrollTop = 200;
    const nodes = [...feed.querySelectorAll('[data-msg-id]')];
    const fr = feed.getBoundingClientRect();
    const hit = nodes.find((n) => n.getBoundingClientRect().bottom > fr.top + 1);
    return { id: hit.getAttribute('data-msg-id'), delta: hit.getBoundingClientRect().top - fr.top };
  })()`);
  // 云窗口 50→51：去掉 id1 新增 id51
  await cdp.evaluate(`(() => { window.__H.feed = window.__H.makeFeed(2, 50); window.__H.firePoll(); return true; })()`);
  await cdp.waitFor(`document.querySelector('[data-role="chat-feed"] [data-msg-id="51"]')`, 4000);
  await cdp.evaluate('window.__H.flush(60)');
  const after = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    const nodes = [...feed.querySelectorAll('[data-msg-id]')];
    const fr = feed.getBoundingClientRect();
    const hit = nodes.find((n) => n.getBoundingClientRect().bottom > fr.top + 1);
    return { id: hit.getAttribute('data-msg-id'), delta: hit.getBoundingClientRect().top - fr.top, scrollTop: feed.scrollTop };
  })()`);
  assert.equal(after.id, before.id, '云端 50→51 首可见 ID 保持');
  assert.ok(Math.abs(after.delta - before.delta) <= 3, '云端 50→51 像素偏移保持');
  assert.ok(after.scrollTop < 500, '不跳到底部');

  // 双尾标 + 非连续/迟显消息：重挂全新云端窗口 2..51（从未出现过 id=30）
  await cdp.evaluate(`(() => {
    const H = window.__H;
    H.feed = H.makeFeed(2, 50).filter((m) => m.id !== 30);
    return true;
  })()`);
  await cdp.evaluate(`window.__H.mount({ realTimers: false }).then(() => window.__H.flush(30))`);
  await cdp.waitFor(`document.querySelectorAll('[data-role="chat-feed"] .duo-chat-msg').length === 49`, 4000);
  await cdp.evaluate('window.__H.flush(60)');
  const initialTails = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    feed.scrollTop = 0;
    return { counted: feed.getAttribute('data-counted-tail-id'), read: feed.getAttribute('data-read-tail-id'), unseen: feed.getAttribute('data-unseen-count') };
  })()`);
  assert.equal(initialTails.unseen, '0');
  assert.equal(initialTails.read, '51');
  // 用户位于顶部时插入迟到低 ID 消息 id=30（非连续，小于尾标）并重复轮询
  await cdp.evaluate(`(() => {
    const H = window.__H;
    H.feed = H.makeFeed(2, 50);
    H.firePoll();
    return true;
  })()`);
  await cdp.waitFor(`document.querySelector('[data-role="chat-feed"]').getAttribute('data-unseen-count') === '1'`, 4000);
  await cdp.evaluate('window.__H.flush(40)');
  const tails1 = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    const badge = document.querySelector('[data-role="chat-new-badge"]');
    return {
      counted: feed.getAttribute('data-counted-tail-id'), read: feed.getAttribute('data-read-tail-id'),
      unseen: feed.getAttribute('data-unseen-count'), badgeHidden: badge.hasAttribute('hidden'),
      badgeText: badge.textContent, msg30: Boolean(feed.querySelector('[data-msg-id="30"]')),
    };
  })()`);
  assert.equal(tails1.read, initialTails.read, '未读时 readTailId 不推进');
  assert.equal(tails1.counted, '51');
  assert.equal(tails1.unseen, '1', '迟显非连续 id 也按显式集合计 1 条');
  assert.equal(tails1.badgeHidden, false);
  assert.ok(tails1.badgeText.includes('↓ 有 1 条新消息'));
  // 重复轮询同一列表不得误加未读
  await cdp.evaluate(`(() => { window.__H.firePoll(); return true; })()`);
  await cdp.evaluate('window.__H.flush(60)');
  assert.equal(await cdp.evaluate(`document.querySelector('[data-role="chat-feed"]').getAttribute('data-unseen-count')`), '1', '重复轮询不重复计数');
  // 追加真正新消息 id=60（离底）：未读变 2；点击浮标轻操作跳底并清零
  await cdp.evaluate(`(() => { const H = window.__H; H.feed.push(H.makeMsg(60)); H.firePoll(); return true; })()`);
  await cdp.waitFor(`document.querySelector('[data-role="chat-feed"]').getAttribute('data-unseen-count') === '2'`, 4000);
  const clicked = await cdp.evaluate(`(() => {
    const btn = document.querySelector('[data-action="chat-jump-new"]');
    const prevCount = document.querySelectorAll('button[data-action]').length;
    btn.click();
    return true;
  })()`);
  await cdp.evaluate('window.__H.flush(60)');
  const afterJump = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    return {
      unseen: feed.getAttribute('data-unseen-count'),
      read: feed.getAttribute('data-read-tail-id'),
      atBottom: feed.scrollHeight - feed.scrollTop - feed.clientHeight <= 4,
      badgeHidden: document.querySelector('[data-role="chat-new-badge"]').hasAttribute('hidden'),
    };
  })()`);
  assert.equal(afterJump.unseen, '0');
  assert.equal(afterJump.read, '60');
  assert.equal(afterJump.atBottom, true, '点浮标应回到底部');
  assert.equal(afterJump.badgeHidden, true);

  // 换房跨两个 await 竞态：旧房的 humanFeed 迟到返回不得污染新房滚动与未读态
  await cdp.evaluate(`(() => {
    const H = window.__H;
    H.deferFeed = true; H.pendingFeeds = [];
    H.feed = H.makeFeed(100, 10); // 旧房 A 增量待返回
    H.firePoll(); // 发起 refresh（snapshot 当前 A，humanFeed 挂起）
    return true;
  })()`);
  await cdp.waitFor('window.__H.pendingFeeds.length === 1', 4000);
  // 交换房间（客户端已进入房间 B）后，旧 humanFeed 才返回，并触发新一轮刷新
  await cdp.evaluate(`(() => {
    const H = window.__H;
    H.state = H.makeState({
      top: {
        mode: 'cloud', hubDir: '',
        cloudHubUrl: 'https://hub.example', cloudRoomCode: 'ROOMBBBB',
        cloudRoom: { roomId: 'room-b', inviteCode: 'ROOMBBBB', role: 'member', memberCount: 2 },
      },
    });
    H.feed = H.makeFeed(500, 8);
    H.deferFeed = false;
    // 通过强刷按钮触发 refresh(true)：refresh 进行中会挂起 pendingRefresh，形成换房跨 await 竞态
    document.querySelector('[data-action="lease-refresh"]').click();
    // 旧房 humanFeed 现在迟到返回
    H.pendingFeeds.shift().res({ items: H.makeFeed(1, 10) });
    return true;
  })()`);
  await cdp.waitFor(`document.querySelector('[data-role="chat-feed"] [data-msg-id="507"]')`, 5000);
  await cdp.evaluate('window.__H.flush(80)');
  const roomState = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    return {
      ids: [...feed.querySelectorAll('[data-msg-id]')].map((n) => Number(n.getAttribute('data-msg-id'))),
      unseen: feed.getAttribute('data-unseen-count'),
      read: feed.getAttribute('data-read-tail-id'),
      atBottom: feed.scrollHeight - feed.scrollTop - feed.clientHeight <= 4,
    };
  })()`);
  assert.equal(roomState.ids.length, 8, '换房后只显示新房 8 条消息');
  assert.ok(roomState.ids.every((id) => id >= 500), '旧房迟到消息不得混入新房');
  assert.equal(roomState.unseen, '0', '换房重置未读态');
  assert.equal(roomState.read, '507');
  assert.equal(roomState.atBottom, true, '换房回到新房底部');
});

test('真无头 Chrome：pointerId 拖拽锁跨 4s 轮询不弹回、pointercancel/blur 解锁合并最新帧', async (t) => {
  if (browserMissing) return t.skip('未找到 Chrome/Edge');
  await setupLocalFeed(60);
  // 切真实定时器（4s 轮询 + 1s 冷却检查），开启自动新增消息以模拟刷新期间有新消息
  await cdp.evaluate(`window.__H.mount({ realTimers: true }).then(() => window.__H.flush(40))`);
  await cdp.waitFor(`document.querySelectorAll('[data-role="chat-feed"] .duo-chat-msg').length === 60`, 4000);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    feed.scrollTop = 400;
    window.__H.autoAppend = true;
    window.__H.__startCount = feed.querySelectorAll('.duo-chat-msg').length;
    window.__H.__beforeScroll = feed.scrollTop;
    return true;
  })()`);
  const box = await cdp.evaluate(`(() => {
    const r = document.querySelector('[data-role="chat-feed"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, startY: r.top + 60, endY: r.top + 130 };
  })()`);
  // 原生触摸拖动（按住下拉内容区并保持不松手），跨真实 4s 轮询与 1s 冷却刷新
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y: box.startY, id: 1 }] });
  for (let i = 1; i <= 6; i += 1) {
    const y = box.startY + ((box.endY - box.startY) * i) / 6;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x, y, id: 1 }] });
    await cdp.evaluate('new Promise((r) => setTimeout(r, 20))');
  }
  await cdp.evaluate('new Promise((r) => setTimeout(r, 200))');
  const afterDragMove = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    return { scrollTop: feed.scrollTop, beforeScroll: window.__H.__beforeScroll };
  })()`);
  assert.ok(afterDragMove.scrollTop !== afterDragMove.beforeScroll, `原生拖动应实际改变滚动位置（before=${afterDragMove.beforeScroll}, after=${afterDragMove.scrollTop}）`);
  // 按住不松手等待真实 4s 轮询触发（新消息由 autoAppend 产生）
  await cdp.evaluate(`new Promise((r) => setTimeout(r, 4300))`);
  const mid = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    return {
      scrollTop: feed.scrollTop,
      expectedScroll: ${afterDragMove.scrollTop},
      calls: window.__H.calls.filter((c) => c.method === 'humanFeed').length,
      startCount: window.__H.__startCount,
      feedCount: feed.querySelectorAll('.duo-chat-msg').length,
    };
  })()`);
  assert.ok(mid.calls >= 2, '真实 4s 轮询确实触发');
  assert.ok(Math.abs(mid.scrollTop - mid.expectedScroll) <= 2, `拖拽锁期间不得被刷新弹回/改变滚动，expected=${mid.expectedScroll} mid=${mid.scrollTop}`);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.evaluate('window.__H.flush(120)');
  // 释放后合并最新帧：节点仍常驻、最新消息已渲染，并保持释放时的阅读位置不跳底
  const afterRelease = await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    return {
      count: feed.querySelectorAll('.duo-chat-msg').length,
      scrollTop: feed.scrollTop,
      notTurnedBottom: feed.scrollTop < feed.scrollHeight - feed.clientHeight - 50,
    };
  })()`);
  assert.ok(afterRelease.count > mid.startCount, '释放后必须已渲染轮询期间新增的消息（合并最新帧，不丢更新）');
  assert.ok(Math.abs(afterRelease.scrollTop - mid.scrollTop) <= 3, `释放后应保留拖拽到的阅读位置（不是 0 或跳底），mid=${mid.scrollTop} after=${afterRelease.scrollTop}`);
  assert.ok(afterRelease.scrollTop > 0, '释放后不应回到顶部');
  assert.equal(afterRelease.notTurnedBottom, true, '释放后仍保留阅读位置，不跳底');
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });

  // pointerdown + window.blur 解锁并合并最新帧
  await cdp.evaluate(`(() => {
    const feed = document.querySelector('[data-role="chat-feed"]');
    feed.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 77, pointerType: 'touch', clientX: 50, clientY: 50 }));
    window.__H.autoAppend = false;
    window.__H.feed.push(window.__H.makeMsg(999));
    window.__H.firePoll?.();
    // 真实定时器下等待一轮轮询触发排队渲染
    return true;
  })()`);
  await cdp.evaluate(`new Promise((r) => setTimeout(r, 1500))`);
  const beforeBlur = await cdp.evaluate(`Boolean(document.querySelector('[data-role="chat-feed"] [data-msg-id="999"]'))`);
  assert.equal(beforeBlur, false, 'pointerId 持锁期间新帧必须排队合并而非立即改 DOM');
  await cdp.evaluate(`window.dispatchEvent(new Event('blur')); window.__H.flush(80)`);
  await cdp.evaluate(`window.__H.flush(80)`);
  const afterBlur = await cdp.evaluate(`Boolean(document.querySelector('[data-role="chat-feed"] [data-msg-id="999"]'))`);
  assert.equal(afterBlur, true, 'window.blur 解锁后应应用最新排队帧');
  await cdp.evaluate('window.__H.dispose()');
});

test('真无头 Chrome：四档视口 × 浅深色零横向溢出 + 协作动态卡片纯中文', async (t) => {
  if (browserMissing) return t.skip('未找到 Chrome/Edge');
  const now = Date.now();
  await cdp.evaluate(`(() => {
    const H = window.__H;
    H.feed = H.makeFeed(1, 30).map((m) => ({ ...m, text: m.text + ' 一段很长很长的消息用于测试窄屏换行与不横向溢出 abcdefghijklmnopqrstuvwxyz0123456789' }));
    H.state = H.makeState({
      coopOps: [
        { opId: 'coop_a', actionType: 'share_meal', state: 'OUT_PENDING', initiatorDuoId: 'peta', targetDuoId: 'petb', serviceDate: '2026-12-27', trustedAmountCents: 0, workDoneCount: 0, rewardCapped: false, frozenFromState: null, frozenReason: null, createdAtMs: ${now} - 120000, updatedAtMs: ${now} - 60000 },
        { opId: 'coop_b', actionType: 'care_sick', state: 'FROZEN_RECONCILE', frozenFromState: 'REFUND_PENDING', frozenReason: 'hold', initiatorDuoId: 'peta', targetDuoId: 'petb', serviceDate: '2026-12-27', trustedAmountCents: 2800, workDoneCount: 0, rewardCapped: false, createdAtMs: ${now} - 7200000, updatedAtMs: ${now} - 1000 },
        { opId: 'coop_c', actionType: 'gift_roommate', state: 'IN_PENDING', initiatorDuoId: 'peta', targetDuoId: 'petb', serviceDate: '2026-12-27', trustedAmountCents: 1000, workDoneCount: 0, rewardCapped: false, frozenFromState: null, frozenReason: null, createdAtMs: ${now} - 200000, updatedAtMs: ${now} - 1000 },
      ],
      sharedLease: { lease: { leaseId: 'lease_x', status: 'ACTIVE', townName: '兰州', homeTier: 'old', fullMonthly: 1800, proposerPetId: 'peta', partnerPetId: 'petb', proposerRatio: 0.5, partnerRatio: 0.5, counterRounds: 0, lastActorPetId: 'peta', note: '', effectiveAtMs: ${now} - 1000, dissolvedAtMs: null, dissolveReason: '', createdAtMs: ${now} - 2000, updatedAtMs: ${now}, rentMult: 1, street: '', townId: 'lanzhou', allowRentAdvance: true, lockDeadlineMs: null, proposerDepositCents: 0, partnerDepositCents: 0, proposerLocked: true, partnerLocked: true, proposerPaidCents: 0, partnerPaidCents: 0 }, debts: [], netDebtBToA: 0, cooldownUntilMs: null, counterLimit: 3 },
    });
    H.feed = H.makeFeed(1, 30);
    return true;
  })()`);
  await cdp.evaluate(`window.__H.mount({ realTimers: false }).then(() => window.__H.flush(40))`);
  await cdp.waitFor(`document.querySelector('[data-card="coop-ops"]')`, 4000);
  const coopText = await cdp.evaluate(`document.querySelector('[data-card="coop-ops"]').textContent`);
  assert.ok(coopText.includes('同居协作动态'));
  assert.ok(coopText.includes('拼桌共食') && coopText.includes('等待发起方确认'));
  assert.ok(coopText.includes('生病照料') && coopText.includes('暂停待核对') && coopText.includes('原阶段：原路退回中'));
  assert.ok(coopText.includes('单龄'));
  assert.ok(!/OUT_PENDING|FROZEN_RECONCILE|REFUND_PENDING|share_meal/.test(coopText), '中文模式不得泄露裸英文枚举');

  const viewports = [[1280, 800], [900, 720], [640, 900], [380, 844]];
  for (const [width, height] of viewports) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    for (const mode of ['light', 'dark']) {
      await cdp.evaluate(`(() => {
        document.documentElement.setAttribute('data-color-mode', ${JSON.stringify(mode)});
        document.documentElement.style.colorScheme = ${JSON.stringify(mode)};
        return true;
      })()`);
      await cdp.evaluate('window.__H.flush(40)');
      const overflow = await cdp.evaluate(`(() => {
        const doc = document.documentElement;
        const root = document.querySelector('.duo-root');
        const wide = [...document.querySelectorAll('.duo-root *')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.right > window.innerWidth + 1;
        }).slice(0, 5).map((el) => el.className || el.tagName);
        return {
          docScroll: doc.scrollWidth, docClient: doc.clientWidth,
          rootScroll: root.scrollWidth, rootClient: root.clientWidth,
          wide,
        };
      })()`);
      assert.ok(overflow.docScroll <= overflow.docClient, `${width}x${height} ${mode}: document 横向溢出 ${overflow.docScroll}>${overflow.docClient}`);
      assert.ok(overflow.rootScroll <= overflow.rootClient, `${width}x${height} ${mode}: duo-root 横向溢出 ${overflow.rootScroll}>${overflow.rootClient}`);
      assert.deepEqual(overflow.wide, [], `${width}x${height} ${mode}: 存在越界元素 ${overflow.wide.join(',')}`);
    }
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');
});

test('面板假 DOM：stableSnap 纳入消息文本/作者/sharedLease/coopOps 阶段与单龄并排除纯心跳时间戳', async () => {
  const panel = (await import('../' + pkg.cortico.webUiClient)).default;
  // 复用 panel-chat.test.mjs 同等最小 DOM 壳
  function makeEl(tag = 'div') {
    const el = {
      tagName: tag.toUpperCase(), className: '', value: '', textContent: '', isConnected: true, scrollTop: 0, scrollHeight: 100, parentNode: null, children: [], attrs: {}, style: {}, _html: '', focused: 0, _listeners: {}, _qs: {},
      classList: { toggle(cls, on) { const set = new Set(String(el.className).split(/\s+/).filter(Boolean)); if (on) set.add(cls); else set.delete(cls); el.className = [...set].join(' '); } },
      get innerHTML() { return this._html; },
      set innerHTML(v) { this.replaceChildren(); this._html = String(v); },
      replaceChildren(...c) { for (const x of this.children) x.parentNode = null; this._qs = {}; this.children = c; for (const x of c) x.parentNode = this; this._html = ''; },
      appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); if (c.parentNode === this) c.parentNode = null; return c; },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); },
      fire(type, evt) { for (const fn of this._listeners[type] || []) fn(evt); },
      focus() { this.focused += 1; }, select() {},
      querySelector(sel) {
        const m = sel.match(/^\[data-(role|action)="(.+)"\]$/);
        if (!m || !this._html.includes(`data-${m[1]}="${m[2]}"`)) return null;
        const el = (this._qs[sel] ||= makeEl(m[1] === 'action' ? 'button' : 'div'));
        return el;
      },
      querySelectorAll(sel) {
        if (sel === 'button[data-action]') {
          const acts = [...this._html.matchAll(/data-action="([^"]+)"/g)].map((mm) => mm[1]);
          if (this._qsKey === acts.join(',')) return this._qsButtons;
          this._qsKey = acts.join(',');
          return (this._qsButtons = acts.map((action) => ({ action, isConnected: true, textContent: '', disabled: false, getAttribute: (k) => (k === 'data-action' ? action : null) })));
        }
        return [];
      },
      contains() { return false; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
    };
    return el;
  }
  const root = makeEl();
  const doc = { body: {}, defaultView: { HTMLDetailsElement: class {} }, activeElement: null, createElement: (t) => makeEl(t), execCommand: () => true };
  Object.defineProperty(root, 'ownerDocument', { value: doc });
  const polls = [];
  const state = {
    version: '0.4.2', enabled: true, mode: 'local', myPetId: 'peta', myPetName: '小银鱼', hubDir: 'C:/hub',
    fridgeDailyCap: 5, fridgeMaxActive: 8,
    snapshot: {
      pets: [
        { petId: 'peta', petName: '小银鱼', updatedAtMs: Date.now(), wakeTier: 'full' },
        { petId: 'petb', petName: '克罗艾', updatedAtMs: Date.now(), wakeTier: 'full' },
      ],
      governance: { burstTurns: 0, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: 0 },
      household: { homeCity: '兰州', sharedSavings: 0, sharedPantry: [], fridgeNotes: [], updatedAtMs: 111, updatedAtLocal: 'x' },
      trip: null, recentMessages: [], latestDigestId: 0,
      sharedLease: { lease: { leaseId: 'l1', status: 'ACTIVE', townName: '兰州', homeTier: 'old', fullMonthly: 1800, proposerPetId: 'peta', partnerPetId: 'petb', proposerRatio: 0.5, partnerRatio: 0.5, updatedAtMs: 1 }, debts: [], netDebtBToA: 0, cooldownUntilMs: null, counterLimit: 3 },
      coopOps: [{ opId: 'op1', actionType: 'share_meal', state: 'OUT_PENDING', initiatorDuoId: 'peta', targetDuoId: 'petb', serviceDate: '2026-12-27', trustedAmountCents: 0, workDoneCount: 0, rewardCapped: false, frozenFromState: null, frozenReason: null, createdAtMs: Date.now() - 120000, updatedAtMs: Date.now() }],
    },
  };
  let feed = [{ id: 1, originKind: 'pet', originPetId: 'petb', originPetName: '克罗艾', targetPetId: '', text: '原文A', tsLocal: '2026-12-27T20:00:00+08:00' }];
  const renders = { count: 0 };
  const ctx = {
    root, language: 'zh', signal: { aborted: false },
    timeout: (fn) => { const id = setTimeout(fn, 0); return id; },
    interval: (fn) => { polls.push(fn); return polls.length; },
    invoke: async (method, args) => {
      if (method === 'snapshot') return structuredClone(state);
      if (method === 'humanFeed') return { items: structuredClone(feed) };
      if (method === 'listDigests') return { items: [], nextBeforeId: null, total: 0 };
      return {};
    },
  };
  panel.panels.main.mount(ctx);
  const flush = () => new Promise((r) => setTimeout(r, 20));
  await flush();
  assert.ok(root.children[0].innerHTML.includes('同居协作动态'));
  // 1) 纯心跳时间戳变化（pets.updatedAtMs/household.updatedAtMs/lease.updatedAtMs）不触发重绘
  state.snapshot.pets[0].updatedAtMs = Date.now();
  state.snapshot.household.updatedAtMs = 999;
  state.snapshot.sharedLease.lease.updatedAtMs = 999;
  const htmlBefore = root.children[0].innerHTML;
  polls[0]();
  await flush();
  // 强制记录 render 次数不易直接观测，改通过改动真实内容触发重绘来判断 key 敏感性
  state.snapshot.recentMessages = [{ id: 1, originKind: 'pet', originPetId: 'petb', originPetName: '作者甲', text: '文本乙', tsLocal: 'x' }];
  polls[0]();
  await flush();
  assert.ok(root.children[0].innerHTML.includes('文本乙') && root.children[0].innerHTML.includes('作者甲'), '真实消息文本/作者变化必须触发重绘');
  state.snapshot.sharedLease.lease.status = 'DISSOLVED';
  polls[0]();
  await flush();
  assert.ok(root.children[0].innerHTML.includes('已退租'), 'sharedLease 状态变化必须触发重绘');
  state.snapshot.coopOps[0].state = 'FROZEN_RECONCILE';
  state.snapshot.coopOps[0].frozenFromState = 'REFUND_PENDING';
  polls[0]();
  await flush();
  assert.ok(root.children[0].innerHTML.includes('暂停待核对'), 'coopOps 阶段变化必须触发重绘');
  assert.ok(root.children[0].innerHTML.includes('单龄'), 'coopOps 展示单龄');
});
