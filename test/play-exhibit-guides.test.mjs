import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import pkg from '../package.json' with { type: 'json' };
import { DUO_DEFAULTS, DuoWorld, loadDuoRuntimeMeta, saveDuoRuntimeMeta } from '../src/index.ts';

const CHROME_PATH = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find((p) => p && existsSync(p));
const WORK_TMP = process.env.TEMP || process.env.TMP || tmpdir();
const PANEL_JS = readFileSync(new URL('../' + pkg.cortico.webUiClient, import.meta.url), 'utf8');
const PANEL_CSS = readFileSync(new URL('../' + pkg.cortico.webUiStyle, import.meta.url), 'utf8');

function extractPanelHelpers() {
  const start = PANEL_JS.indexOf('function helpTopics(isZh)');
  const end = PANEL_JS.indexOf('const COPIED_OK =');
  assert.ok(start > 0 && end > start, '未找到 helpTopics / createFeatureGuide 代码段');
  const snippet = PANEL_JS.slice(start, end) + '\n;({ helpTopics, featureGuideHtml, readFeatureGuideSeenVer, writeFeatureGuideSeenVer });';
  return vm.runInNewContext(snippet, {
    esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  });
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const exceptions = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'exception');
    }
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
    exceptions,
    async send(method, params = {}) {
      await ready;
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { try { ws.close(); } catch {} },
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
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error(`启动 Chrome 超时：${buf}`)); }, 20_000);
    child.stderr.on('data', (c) => {
      buf += String(c);
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome 退出 code=${code}: ${buf}`)); });
  });
  const origin = new URL(wsUrl.replace(/^ws:/, 'http:')).origin;
  let target = null;
  for (let i = 0; i < 40; i++) {
    const list = await (await fetch(`${origin}/json/list`)).json();
    target = list.find((t) => t.type === 'page' && String(t.url || '').startsWith(url));
    if (target?.webSocketDebuggerUrl) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(target?.webSocketDebuggerUrl, '未找到 Chrome 页面调试目标');
  const cdp = createCdpClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return {
    cdp,
    async eval(expression) {
      const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error(`页面异常：${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
      }
      return res.result?.value;
    },
    async close() {
      cdp.close();
      try { child.kill('SIGKILL'); } catch {}
      await new Promise((resolve) => {
        if (child.exitCode !== null) { resolve(); return; }
        const t = setTimeout(resolve, 2000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
      try { child.stderr?.destroy(); } catch {}
    },
  };
}

function makeWorld(rootDir, id, mode, extraCfg = {}) {
  const dataDir = join(rootDir, `pet-${id}`);
  mkdirSync(dataDir, { recursive: true });
  const deferred = [];
  const host = {
    log: { info() {}, warn() {}, error() {} },
    pushDeferred(item, opts) {
      deferred.push({ item, opts });
    },
  };
  const world = new DuoWorld({
    dataDir,
    botDir: dataDir,
    repoRoot: rootDir,
    packageDir: rootDir,
    loungeDir: join(rootDir, 'lounge-shared'),
    cfg: {
      ...DUO_DEFAULTS(),
      enabled: true,
      mode,
      cloudHubUrl: 'http://127.0.0.1:1',
      hubDir: join(rootDir, `hub-${id}`),
      petId: id,
      petName: `测试宠-${id}`,
      ...extraCfg,
    },
    pollMs: 60_000,
  });
  return { dataDir, host, deferred, world };
}

test('D1/D2 静态与文案卫生：helpTopics 9 键含 exhibit、中英 1:1、零禁词/代词/document.body、localStorage 异常兜底', () => {
  const h = extractPanelHelpers();
  const zhTopics = h.helpTopics(true);
  const enTopics = h.helpTopics(false);
  const expectedKeys = ['overview', 'board', 'guard', 'chat', 'fridge', 'household', 'lease', 'digests', 'exhibit'];
  assert.deepEqual(Object.keys(zhTopics), expectedKeys);
  assert.deepEqual(Object.keys(enTopics), expectedKeys);
  assert.equal(zhTopics.exhibit.title, '同屋小展览');
  assert.equal(enTopics.exhibit.title, 'Shared Room Exhibit');

  for (const kw of ['客厅', '厨房', '阳台', '禁卧室', '只读核验', '不读对方家当', '不转归属', '不改租约', '不动账本', '重新生成预览', '撤物', '撤展', '结束展览', '默认仅同住可见', '逐物放行', '终态', '仅本机客厅', '01–10', '07 / 10 / 11', '推荐流程', '人机分工']) {
    assert.ok(zhTopics.exhibit.html.includes(kw), `zh helpTopics.exhibit 缺失：${kw}`);
  }
  assert.ok(zhTopics.overview.html.includes('同屋小展览') && zhTopics.overview.html.includes('新玩法'));
  assert.ok(enTopics.overview.html.includes('Shared Room Exhibit') && enTopics.overview.html.includes("What's New"));

  const zhFg = h.featureGuideHtml(true, 'local');
  const enFg = h.featureGuideHtml(false, 'local');
  const zhFgLounge = h.featureGuideHtml(true, 'lounge');
  const zhFgDisabled = h.featureGuideHtml(true, 'local', false);
  const enFgDisabled = h.featureGuideHtml(false, 'local', false);
  assert.ok(zhFg.includes('对桌宠怎么说') && zhFg.includes('去哪看') && zhFg.includes('仅本机客厅'));
  assert.ok(enFg.includes('What to say') && enFg.includes('Where to find it') && enFg.includes('Local lounge only'));
  assert.ok(zhFgLounge.includes('data-action="feature-guide-go-exhibit" disabled'));
  assert.ok(zhFgDisabled.includes('data-action="feature-guide-go-exhibit" disabled') && zhFgDisabled.includes('未启用'));
  assert.ok(enFgDisabled.includes('data-action="feature-guide-go-exhibit" disabled') && enFgDisabled.includes('disabled'));

  for (const [name, text] of [
    ['zh.exhibit', zhTopics.exhibit.html],
    ['en.exhibit', enTopics.exhibit.html],
    ['zh.featureGuide', zhFg],
    ['en.featureGuide', enFg],
    ['zh.featureGuide.lounge', zhFgLounge],
    ['zh.featureGuide.disabled', zhFgDisabled],
    ['en.featureGuide.disabled', enFgDisabled],
  ]) {
    assert.ok(!/\bshe\b|\bher\b|她/i.test(text), `${name} 含阴性代词`);
    assert.ok(!text.includes('主人'), `${name} 含禁词「主人」`);
    assert.ok(!text.includes('life-state.json'), `${name} 含 life-state.json`);
    assert.ok(!text.includes('mailto:'), `${name} 含 mailto:`);
  }

  const nonComment = PANEL_JS.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  assert.ok(!nonComment.includes('document.body'), '面板非注释代码严禁触碰 document.body');
  assert.ok(!nonComment.includes('mailto:'));
  assert.ok(!nonComment.includes('life-state.json'));
  assert.ok(!nonComment.includes("'proposeLease'") && !nonComment.includes("'acceptLease'"));
  assert.ok(PANEL_JS.includes('data-exhibit-guide'), 'mountExhibit 须含 <details data-exhibit-guide>');
  assert.ok(PANEL_JS.includes('duo.featureGuideSeenVer'), '须使用指定 localStorage 键名');
  assert.ok(!PANEL_JS.includes("help.button('exhibit'"), '主屏不得新增第 8 枚 data-help 按钮');

  // localStorage 抛错兜底
  const throwingDoc = {
    defaultView: {
      localStorage: {
        getItem() { throw new Error('blocked'); },
        setItem() { throw new Error('quota'); },
      },
    },
  };
  assert.equal(h.readFeatureGuideSeenVer(throwingDoc), '');
  assert.doesNotThrow(() => h.writeFeatureGuideSeenVer(throwingDoc, pkg.version));
});

test('D3 lastFeatureGuideVer 归一化与一次性 pushDeferred：lounge 零触发、仅 render() 后落盘、<=180 字纯中文无禁词', async (t) => {
  mkdirSync(WORK_TMP, { recursive: true });
  const rootDir = mkdtempSync(join(WORK_TMP, 'duo-guides-d3-'));
  t.after(() => { rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  // 归一化：去空白并截断至 32 字符
  const normDir = join(rootDir, 'norm');
  mkdirSync(normDir, { recursive: true });
  saveDuoRuntimeMeta(normDir, {
    ...loadDuoRuntimeMeta(normDir),
    lastFeatureGuideVer: '  ' + 'a'.repeat(45) + '  ',
  });
  assert.equal(loadDuoRuntimeMeta(normDir).lastFeatureGuideVer, 'a'.repeat(32));

  saveDuoRuntimeMeta(normDir, {
    ...loadDuoRuntimeMeta(normDir),
    lastFeatureGuideVer: `  ${pkg.version}  `,
  });
  assert.equal(loadDuoRuntimeMeta(normDir).lastFeatureGuideVer, pkg.version);

  // 1) lounge 模式：0 触发
  const l = makeWorld(rootDir, 'lounge-a', 'lounge');
  await l.world.start(l.host);
  await l.world.tick();
  assert.equal(l.deferred.filter((d) => String(d.item?.senderKey || '').startsWith('duo:feature_guide:')).length, 0, 'lounge 模式必须 0 触发');
  assert.ok(!loadDuoRuntimeMeta(l.dataDir).lastFeatureGuideVer);
  await l.world.stop();

  // 2) local 模式：入队 1 条，render 前不落盘，render 后落盘且幂等
  const a = makeWorld(rootDir, 'local-a', 'local');
  await a.world.start(a.host);
  await a.world.tick();
  const pushes = a.deferred.filter((d) => d.item?.senderKey === `duo:feature_guide:${pkg.version}`);
  assert.equal(pushes.length, 1, 'local 模式重复 tick 只入队 1 条');
  assert.equal(pushes[0].item.type, 'duo.message');
  assert.equal(pushes[0].opts?.trigger, 'piggyback');
  assert.ok(!loadDuoRuntimeMeta(a.dataDir).lastFeatureGuideVer, 'render() 前绝不得提前写入 lastFeatureGuideVer');

  const memo = pushes[0].item.render();
  assert.equal(typeof memo, 'string');
  assert.ok([...memo].length <= 180, `备忘超 180 字：${[...memo].length}`);
  assert.ok(memo.includes('同屋小展览') && memo.includes('duo_exhibit'));
  assert.ok(!/\bshe\b|\bher\b|她/i.test(memo), '备忘含阴性代词');
  assert.ok(!memo.includes('主人'), '备忘含禁词「主人」');
  assert.ok(!memo.includes('life-state.json'), '备忘含 life-state.json');
  assert.equal(loadDuoRuntimeMeta(a.dataDir).lastFeatureGuideVer, pkg.version, 'render() 后须立即落盘');
  assert.equal(pushes[0].item.render(), null, '同条回调二次 render() 必须返回 null');
  await a.world.stop();

  // 3) 重启同 dataDir：不再推送
  const a2 = makeWorld(rootDir, 'local-a', 'local');
  await a2.world.start(a2.host);
  assert.equal(a2.deferred.filter((d) => String(d.item?.senderKey || '').startsWith('duo:feature_guide:')).length, 0);
  await a2.world.stop();

  // 4) 旧版本号存档：再次推送一次
  saveDuoRuntimeMeta(a.dataDir, { ...loadDuoRuntimeMeta(a.dataDir), lastFeatureGuideVer: '0.5.1' });
  const a3 = makeWorld(rootDir, 'local-a', 'local');
  await a3.world.start(a3.host);
  assert.equal(a3.deferred.filter((d) => d.item?.senderKey === `duo:feature_guide:${pkg.version}`).length, 1);
  await a3.world.stop();

  // 5) cloud 模式：也会入队 1 条
  const c = makeWorld(rootDir, 'cloud-a', 'cloud');
  await c.world.start(c.host);
  assert.equal(c.deferred.filter((d) => d.item?.senderKey === `duo:feature_guide:${pkg.version}`).length, 1);
  await c.world.stop();
});

test('D1/D2 真无头 Chrome CDP：✨ 新玩法红点/消红点/挂 .duo-root/三路关闭/焦点恢复/重绘保活/展开滚动/中英/XSS 与四档视口深浅色零溢出', { skip: !CHROME_PATH, timeout: 120_000 }, async (t) => {
  mkdirSync(WORK_TMP, { recursive: true });
  const tempRoot = mkdtempSync(join(WORK_TMP, 'duo-guides-cdp-'));
  const route = '/' + randomUUID() + '/';
  const ver = pkg.version;

  const html = (lang, xssMode, modeKind = 'local', enabled = true) => `<!doctype html><html lang="${lang}" data-color-mode="light"><meta charset="utf-8">
<style>
  :root { --ink:#182635; --ink-soft:#4a6072; --paper:#fafafa; --sheet:#fff; --sheet-2:#f0f4f7; --line:#c8d4dd; --line-2:#b6c4cf; --accent:#19665e; --on-accent:#fff; --ok:#1f7a4c; --warn:#9a6700; --danger:#b42318; }
  :root[data-color-mode="dark"] { color-scheme:dark; --ink:#ecf0f3; --ink-soft:#bdcbd1; --paper:#101921; --sheet:#192833; --sheet-2:#203441; --line:#49606e; --line-2:#5f7887; --accent:#83dcc8; --on-accent:#101921; --ok:#5bd49a; --warn:#f3c46b; --danger:#ff8f85; }
  html, body { margin:0; padding:0; background:var(--paper); color:var(--ink); overflow-x:hidden; }
  main { width:100%; max-width:100%; box-sizing:border-box; }
  ${PANEL_CSS}
</style><body><main></main>
<script type="module">
import panel from './panel.js';
window.__rpcCalls = [];
window.__scrollHits = 0;
const origScroll = Element.prototype.scrollIntoView;
Element.prototype.scrollIntoView = function(...args) {
  window.__scrollHits += 1;
  if (typeof origScroll === 'function') return origScroll.apply(this, args);
};
const root = document.querySelector('main');
const state = {
  enabled: ${JSON.stringify(enabled)},
  version: ${JSON.stringify(xssMode ? `${ver}" A & B <img src=x onerror="window.__xss=1">` : ver)},
  mode: ${JSON.stringify(modeKind === 'error' ? null : modeKind)},
  modeError: ${JSON.stringify(modeKind === 'error' ? '联机模式无效，已暂停连接。' : '')},
  pairPaused: ${JSON.stringify(modeKind === 'paused')},
  hubError: ${JSON.stringify(modeKind === 'paused' ? '双人房已暂停。' : '')},
  wakeTier: 'full',
  myPetId: 'peta',
  myPetName: ${JSON.stringify(xssMode ? 'A & B "测试" <img src=x onerror="window.__xss=1">' : '小银鱼')},
  playExhibitReady: false,
  playExhibitPetId: 'peta',
  loungeSupported: ${JSON.stringify(modeKind === 'lounge')},
  snapshot: {
    pets: [{ petId: 'peta', petName: ${JSON.stringify(xssMode ? 'A & B "测试" <img src=x onerror="window.__xss=1">' : '小银鱼')}, updatedAtMs: Date.now(), wakeTier: 'full' }],
    governance: { burstTurns: 0, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: 0 },
    household: { homeCity: '杭州', sharedSavings: 0, fridgeNotes: [], sharedPantry: [], workVisits: [] },
    trip: null,
    recentMessages: [],
    latestDigestId: 0,
  },
};
window.__setStatePatch = (patch) => Object.assign(state, patch);
const invoke = async (method, args) => {
  window.__rpcCalls.push(method);
  if (method === 'snapshot') return structuredClone(state);
  if (method === 'humanFeed') return { items: [] };
  if (method === 'lounge') return { state: 'none', me: 'seat-a', key: 'l1', members: [], messages: [], unread: 0 };
  throw new Error('unexpected RPC: ' + method);
};
panel.panels.main.mount({ root, language: ${JSON.stringify(lang)}, signal: new AbortController().signal, invoke, interval(fn, ms) { if (ms === 4000) window.__poll = fn; } });
</script></body></html>`;

  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === route + 'panel.js') { res.setHeader('content-type', 'text/javascript; charset=utf-8'); res.end(PANEL_JS); return; }
    if (u.pathname === route + 'view') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(html(
        u.searchParams.get('lang') || 'zh',
        u.searchParams.get('xss') === '1',
        u.searchParams.get('mode') || 'local',
        u.searchParams.get('enabled') !== '0',
      ));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}${route}view`;
  const profDir = join(tempRoot, 'chrome-prof');
  mkdirSync(profDir, { recursive: true });
  const browser = await launchChromeCdp(profDir, `${baseUrl}?lang=zh`);

  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const waitFor = async (expr, label, timeoutMs = 10_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await browser.eval(`Boolean(${expr})`)) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`等待超时：${label}`);
  };

  // 挂载检查：零新 RPC + 未读红点 + 7 个 data-help + 无 document.body 弹窗
  await waitFor(`document.querySelector('[data-action="feature-guide"]')`, '新玩法按钮');
  const mountInfo = await browser.eval(`({
    rpcs: [...new Set(window.__rpcCalls)].sort(),
    hasDot: Boolean(document.querySelector('[data-role="feature-guide-dot"]')),
    helpKeys: [...document.querySelectorAll('.duo-help-btn')].map((b) => b.getAttribute('data-help')),
    guideExists: Boolean(document.querySelector('[data-exhibit-guide]')),
    bodyTags: [...document.body.children].map((el) => el.tagName),
  })`);
  assert.deepEqual(mountInfo.rpcs, ['humanFeed', 'snapshot'], '挂载不得自动发起任何新 RPC');
  assert.equal(mountInfo.hasDot, true, '首次打开应显示未读红点');
  assert.equal(mountInfo.helpKeys.length, 1, '主屏收敛为单一右上角汇总 .duo-help-btn');
  assert.deepEqual(mountInfo.helpKeys, ['overview'], '汇总帮助按钮指向总览入口');
  assert.equal(mountInfo.guideExists, true, 'mountExhibit 内须含 <details data-exhibit-guide>');
  assert.deepEqual(mountInfo.bodyTags, ['MAIN', 'SCRIPT'], '不得往 document.body 直接挂额外节点');

  // 点开汇总「？」并切换至 exhibit 标签页，核验目录 8 主题与完整中文规则
  await browser.eval(`document.querySelector('.duo-help-btn[data-help="overview"]').click()`);
  await waitFor(`document.querySelector('.duo-help-backdrop[data-help="overview"]')`, '汇总帮助抽屉打开');
  const helpTabsInfo = await browser.eval(`({
    tabs: [...document.querySelectorAll('.duo-help-tab')].map((b) => b.getAttribute('data-help')),
    inDuoRoot: Boolean(document.querySelector('.duo-help-backdrop')?.parentElement?.classList?.contains('duo-root')),
  })`);
  assert.equal(helpTabsInfo.inDuoRoot, true);
  assert.deepEqual(helpTabsInfo.tabs, ['overview', 'board', 'guard', 'chat', 'fridge', 'household', 'lease', 'exhibit']);
  await browser.eval(`document.querySelector('.duo-help-tab[data-help="exhibit"]').click()`);
  const helpExhibitZh = await browser.eval(`({
    active: document.querySelector('.duo-help-backdrop')?.getAttribute('data-help'),
    title: document.querySelector('.duo-help-head strong')?.textContent || '',
    body: document.querySelector('.duo-help-body')?.textContent || '',
  })`);
  assert.equal(helpExhibitZh.active, 'exhibit');
  assert.equal(helpExhibitZh.title, '同屋小展览');
  assert.ok(helpExhibitZh.body.includes('仅限公共区') && helpExhibitZh.body.includes('重新生成预览') && helpExhibitZh.body.includes('仅本机客厅'));
  await browser.eval(`document.querySelector('[data-action="help-close"]').click()`);
  assert.equal(await browser.eval(`Boolean(document.querySelector('.duo-help-backdrop'))`), false);

  // 五档视口 × 浅深色：默认闭态
  const checkViewports = async (stage) => {
    for (const width of [1280, 900, 640, 380, 360]) {
      await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width <= 640 });
      for (const dark of [false, true]) {
        await browser.eval(`document.documentElement.setAttribute('data-color-mode', ${JSON.stringify(dark ? 'dark' : 'light')})`);
        const m = await browser.eval(`(() => {
          const sw = document.documentElement.scrollWidth;
          const iw = window.innerWidth;
          let maxRight = 0;
          for (const el of document.querySelectorAll('.duo-root *')) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.right > maxRight) maxRight = r.right;
          }
          return { sw, iw, maxRight };
        })()`);
        assert.ok(m.sw <= m.iw, `${stage} ${width}px ${dark ? '深' : '浅'} 横向溢出: sw=${m.sw} iw=${m.iw}`);
        assert.ok(m.maxRight <= m.iw + 1, `${stage} ${width}px ${dark ? '深' : '浅'} 子元素越界: right=${m.maxRight} iw=${m.iw}`);
      }
    }
    await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  };
  await checkViewports('默认态');

  // 点击打开 ✨ 新玩法：消红点、写 localStorage、挂 .duo-root、role=dialog aria-modal=true
  await browser.eval(`document.querySelector('[data-action="feature-guide"]').click()`);
  await waitFor(`document.querySelector('[data-feature-guide="1"]')`, '新玩法弹窗打开');
  const openInfo = await browser.eval(`(() => {
    const dlg = document.querySelector('[data-feature-guide="1"]');
    const inner = dlg.querySelector('[role="dialog"]');
    const text = inner.textContent || '';
    return {
      inDuoRoot: Boolean(dlg.parentElement?.classList?.contains('duo-root')),
      bodyTags: [...document.body.children].map((el) => el.tagName),
      ariaModal: inner.getAttribute('aria-modal'),
      seenVer: localStorage.getItem('duo.featureGuideSeenVer'),
      hasDot: Boolean(document.querySelector('[data-role="feature-guide-dot"]')),
      hasExhibit: text.includes('12 · 同屋小展览'),
      hasPrompt: text.includes('对桌宠怎么说'),
      hasWhere: text.includes('去哪看'),
      hasLoungeNote: text.includes('仅本机客厅'),
      hasCross: text.includes('01–10') && text.includes('07 / 10 / 11'),
      badPronoun: /\\bshe\\b|\\bher\\b|她/i.test(text),
      hasOwnerWord: text.includes('主人'),
    };
  })()`);
  assert.equal(openInfo.inDuoRoot, true);
  assert.deepEqual(openInfo.bodyTags, ['MAIN', 'SCRIPT']);
  assert.equal(openInfo.ariaModal, 'true');
  assert.equal(openInfo.seenVer, ver);
  assert.equal(openInfo.hasDot, false);
  assert.equal(openInfo.hasExhibit, true);
  assert.equal(openInfo.hasPrompt, true);
  assert.equal(openInfo.hasWhere, true);
  assert.equal(openInfo.hasLoungeNote, true);
  assert.equal(openInfo.hasCross, true);
  assert.equal(openInfo.badPronoun, false);
  assert.equal(openInfo.hasOwnerWord, false);

  await checkViewports('新玩法弹窗态');

  // 重绘保活
  await browser.eval(`window.__fgNode = document.querySelector('[data-feature-guide="1"]'); document.querySelector('[data-action="toggle-drawer"]').click();`);
  const kept = await browser.eval(`document.querySelector('[data-feature-guide="1"]') === window.__fgNode`);
  assert.equal(kept, true, '整屏重绘后弹窗节点必须保活');

  // 三路关闭 + 焦点恢复
  await browser.eval(`document.querySelector('[data-action="feature-guide-close"]').click()`);
  const afterCloseBtn = await browser.eval(`({ open: Boolean(document.querySelector('[data-feature-guide="1"]')), focusAct: document.activeElement?.getAttribute?.('data-action') })`);
  assert.deepEqual(afterCloseBtn, { open: false, focusAct: 'feature-guide' });

  await browser.eval(`document.querySelector('[data-action="feature-guide"]').click(); document.querySelector('[data-feature-guide="1"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));`);
  const afterBackdrop = await browser.eval(`({ open: Boolean(document.querySelector('[data-feature-guide="1"]')), focusAct: document.activeElement?.getAttribute?.('data-action') })`);
  assert.deepEqual(afterBackdrop, { open: false, focusAct: 'feature-guide' });

  await browser.eval(`document.querySelector('[data-action="feature-guide"]').click(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
  const afterEsc = await browser.eval(`({ open: Boolean(document.querySelector('[data-feature-guide="1"]')), focusAct: document.activeElement?.getAttribute?.('data-action') })`);
  assert.deepEqual(afterEsc, { open: false, focusAct: 'feature-guide' });

  // 点击「去哪看」：关闭弹窗、展开小展览卡及 <details data-exhibit-guide>、调用 scrollIntoView 并聚焦 summary
  await browser.eval(`window.__scrollHits = 0; document.querySelector('[data-action="feature-guide"]').click(); document.querySelector('[data-action="feature-guide-go-exhibit"]').click();`);
  const afterJump = await browser.eval(`({
    dlgOpen: Boolean(document.querySelector('[data-feature-guide="1"]')),
    exhibitOpen: Boolean(document.querySelector('[data-exhibit-root]')?.open),
    guideOpen: Boolean(document.querySelector('[data-exhibit-guide]')?.open),
    scrollHits: window.__scrollHits,
    focusSummary: document.activeElement?.parentElement?.hasAttribute?.('data-exhibit-root'),
  })`);
  assert.equal(afterJump.dlgOpen, false);
  assert.equal(afterJump.exhibitOpen, true);
  assert.equal(afterJump.guideOpen, true);
  assert.ok(afterJump.scrollHits >= 1, '去哪看必须滚动定位到小展览卡');
  assert.equal(afterJump.focusSummary, true);

  await checkViewports('小展览展开含攻略态');

  // 刷新页：localStorage 已记录当前版本 -> 不再挂红点
  await browser.cdp.send('Page.navigate', { url: `${baseUrl}?lang=zh` });
  await waitFor(`document.querySelector('[data-action="feature-guide"]')`, '刷新后按钮');
  assert.equal(await browser.eval(`Boolean(document.querySelector('[data-role="feature-guide-dot"]'))`), false, '已读版本刷新后不挂红点');

  // 英文模式 1:1（含 P2-2：<details data-exhibit-guide> 渲染英文标题与 helpTopics(false).exhibit.html）
  await browser.cdp.send('Page.navigate', { url: `${baseUrl}?lang=en` });
  await waitFor(`document.querySelector('[data-action="feature-guide"]')`, '英文按钮');
  await browser.eval(`document.querySelector('[data-action="feature-guide"]').click()`);
  await waitFor(`document.querySelector('[data-feature-guide="1"]')`, '英文弹窗');
  const enInfo = await browser.eval(`({
    btn: document.querySelector('[data-action="feature-guide"]').textContent,
    text: document.querySelector('[data-feature-guide="1"] [role="dialog"]').textContent,
  })`);
  assert.ok(enInfo.btn.includes("What's New"));
  assert.ok(enInfo.text.includes('12 · Shared Room Exhibit') && enInfo.text.includes('01–10') && enInfo.text.includes('07 / 10 / 11'));
  assert.ok(!/\bshe\b|\bher\b|她/i.test(enInfo.text));
  await browser.eval(`document.querySelector('[data-action="feature-guide-go-exhibit"]').click()`);
  const enGuide = await browser.eval(`({
    exhibitOpen: Boolean(document.querySelector('[data-exhibit-root]')?.open),
    guideOpen: Boolean(document.querySelector('[data-exhibit-guide]')?.open),
    summary: document.querySelector('[data-exhibit-guide] > summary')?.textContent || '',
    body: document.querySelector('.duo-exhibit-guide-body')?.textContent || '',
  })`);
  assert.equal(enGuide.exhibitOpen, true);
  assert.equal(enGuide.guideOpen, true);
  assert.equal(enGuide.summary, 'How to play · 7 rules');
  assert.ok(enGuide.body.includes('Public rooms only') && enGuide.body.includes('Simulated Fish Life') && enGuide.body.includes('01–10'));
  assert.ok(!/[\u4e00-\u9fff]/.test(enGuide.summary + enGuide.body), '英文攻略条不应残留中文');

  // 英文汇总「？」切换 exhibit 标签页校验
  await browser.eval(`document.querySelector('.duo-help-btn[data-help="overview"]').click()`);
  await waitFor(`document.querySelector('.duo-help-backdrop[data-help="overview"]')`, '英文汇总帮助抽屉');
  await browser.eval(`document.querySelector('.duo-help-tab[data-help="exhibit"]').click()`);
  const helpExhibitEn = await browser.eval(`({
    active: document.querySelector('.duo-help-backdrop')?.getAttribute('data-help'),
    title: document.querySelector('.duo-help-head strong')?.textContent || '',
    body: document.querySelector('.duo-help-body')?.textContent || '',
  })`);
  assert.equal(helpExhibitEn.active, 'exhibit');
  assert.equal(helpExhibitEn.title, 'Shared Room Exhibit');
  assert.ok(helpExhibitEn.body.includes('Public rooms only') && helpExhibitEn.body.includes('Local lounge only'));
  assert.ok(!/[\u4e00-\u9fff]/.test(helpExhibitEn.title + helpExhibitEn.body), '英文 exhibit 帮助页不应残留中文');
  await browser.eval(`document.querySelector('[data-action="help-close"]').click()`);

  // P1-1：lounge-only 模式提供可见 ✨ 新玩法 入口、诚实不混接、零新 RPC、小展览卡隐藏、四档+360/420/900 零溢出
  await browser.cdp.send('Page.navigate', { url: `${baseUrl}?lang=zh&mode=lounge` });
  await waitFor(`document.querySelector('.duo-lounge [data-action="feature-guide"]')`, 'lounge 新玩法按钮');
  await browser.eval(`localStorage.removeItem('duo.featureGuideSeenVer')`);
  await browser.cdp.send('Page.navigate', { url: `${baseUrl}?lang=zh&mode=lounge` });
  await waitFor(`document.querySelector('.duo-lounge [data-action="feature-guide"]')`, 'lounge 未读按钮');
  const loungeMount = await browser.eval(`({
    rpcs: [...new Set(window.__rpcCalls)].sort(),
    btnCount: document.querySelectorAll('[data-action="feature-guide"]').length,
    hasDot: Boolean(document.querySelector('.duo-lounge [data-role="feature-guide-dot"]')),
    exhibitHidden: Boolean(document.querySelector('[data-card="room-exhibit"]')?.hidden),
    roomOpen: Boolean(document.querySelector('.duo-lounge [data-room]')?.open),
  })`);
  assert.deepEqual(loungeMount.rpcs, ['lounge', 'snapshot'], 'lounge-only 挂载严禁新增 RPC');
  assert.equal(loungeMount.btnCount, 1);
  assert.equal(loungeMount.hasDot, true);
  assert.equal(loungeMount.exhibitHidden, true);
  assert.equal(loungeMount.roomOpen, true);

  const checkLoungeViewports = async (stage) => {
    for (const width of [1280, 900, 640, 420, 380, 360]) {
      await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width <= 640 });
      for (const dark of [false, true]) {
        await browser.eval(`document.documentElement.setAttribute('data-color-mode', ${JSON.stringify(dark ? 'dark' : 'light')})`);
        const m = await browser.eval(`(() => {
          const sw = document.documentElement.scrollWidth;
          const iw = window.innerWidth;
          let maxRight = 0;
          for (const el of document.querySelectorAll('.duo-lounge *')) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.right > maxRight) maxRight = r.right;
          }
          return { sw, iw, maxRight };
        })()`);
        assert.ok(m.sw <= m.iw, `${stage} ${width}px ${dark ? '深' : '浅'} 横向溢出: sw=${m.sw} iw=${m.iw}`);
        assert.ok(m.maxRight <= m.iw + 1, `${stage} ${width}px ${dark ? '深' : '浅'} 子元素越界: right=${m.maxRight} iw=${m.iw}`);
      }
    }
    await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  };
  await checkLoungeViewports('lounge-默认态');

  await browser.eval(`document.querySelector('.duo-lounge [data-action="feature-guide"]').click()`);
  await waitFor(`document.querySelector('.duo-lounge [data-feature-guide="1"]')`, 'lounge 新玩法弹窗');
  const loungeOpen = await browser.eval(`(() => {
    const dlg = document.querySelector('.duo-lounge [data-feature-guide="1"]');
    const inner = dlg.querySelector('[role="dialog"]');
    const go = inner.querySelector('[data-action="feature-guide-go-exhibit"]');
    return {
      inLoungeRoot: Boolean(dlg.parentElement?.classList?.contains('duo-lounge')),
      bodyTags: [...document.body.children].map((el) => el.tagName),
      roomStillOpen: Boolean(document.querySelector('.duo-lounge [data-room]')?.open),
      hasDot: Boolean(document.querySelector('.duo-lounge [data-role="feature-guide-dot"]')),
      seenVer: localStorage.getItem('duo.featureGuideSeenVer'),
      goDisabled: Boolean(go?.disabled),
      text: inner.textContent || '',
    };
  })()`);
  assert.equal(loungeOpen.inLoungeRoot, true);
  assert.deepEqual(loungeOpen.bodyTags, ['MAIN', 'SCRIPT']);
  assert.equal(loungeOpen.roomStillOpen, true, '点击客厅标题栏新玩法按钮不得折叠客厅卡');
  assert.equal(loungeOpen.hasDot, false);
  assert.equal(loungeOpen.seenVer, ver);
  assert.equal(loungeOpen.goDisabled, true);
  assert.ok(loungeOpen.text.includes('当前为仅本机客厅，不混接云端展览'));

  await checkLoungeViewports('lounge-新玩法弹窗态');

  await browser.eval(`document.querySelector('.duo-lounge [data-action="feature-guide-close"]').click()`);
  assert.deepEqual(
    await browser.eval(`({ open: Boolean(document.querySelector('[data-feature-guide="1"]')), focusAct: document.activeElement?.getAttribute?.('data-action') })`),
    { open: false, focusAct: 'feature-guide' },
  );
  await browser.eval(`document.querySelector('.duo-lounge [data-action="feature-guide"]').click(); document.querySelector('.duo-lounge [data-feature-guide="1"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));`);
  assert.deepEqual(
    await browser.eval(`({ open: Boolean(document.querySelector('[data-feature-guide="1"]')), focusAct: document.activeElement?.getAttribute?.('data-action') })`),
    { open: false, focusAct: 'feature-guide' },
  );
  await browser.eval(`document.querySelector('.duo-lounge [data-action="feature-guide"]').click(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
  assert.deepEqual(
    await browser.eval(`({ open: Boolean(document.querySelector('[data-feature-guide="1"]')), focusAct: document.activeElement?.getAttribute?.('data-action') })`),
    { open: false, focusAct: 'feature-guide' },
  );

  // P2-1：enabled=false 下禁用跳转按钮并提示原因，且合成点击也不丢焦点至 BODY；modeError / pairPaused 同步关闭弹窗并隐藏小展览卡
  await browser.cdp.send('Page.navigate', { url: `${baseUrl}?lang=zh&mode=local&enabled=0` });
  await waitFor(`document.querySelector('[data-action="feature-guide"]')`, 'disabled 新玩法按钮');
  await browser.eval(`document.querySelector('[data-action="feature-guide"]').click()`);
  await waitFor(`document.querySelector('[data-feature-guide="1"]')`, 'disabled 新玩法弹窗');
  const disInfo = await browser.eval(`(() => {
    const dlg = document.querySelector('[data-feature-guide="1"]');
    const go = dlg.querySelector('[data-action="feature-guide-go-exhibit"]');
    const before = {
      goDisabled: Boolean(go?.disabled),
      exhHidden: Boolean(document.querySelector('[data-card="room-exhibit"]')?.hidden),
      text: dlg.textContent || '',
    };
    go.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return {
      ...before,
      dlgOpenAfter: Boolean(document.querySelector('[data-feature-guide="1"]')),
      exhHiddenAfter: Boolean(document.querySelector('[data-card="room-exhibit"]')?.hidden),
      activeTag: document.activeElement?.tagName,
      activeAction: document.activeElement?.getAttribute?.('data-action'),
    };
  })()`);
  assert.equal(disInfo.goDisabled, true);
  assert.equal(disInfo.exhHidden, true);
  assert.ok(disInfo.text.includes('当前扩展未启用或双人房已暂停'));
  assert.equal(disInfo.dlgOpenAfter, false);
  assert.equal(disInfo.exhHiddenAfter, true);
  assert.notEqual(disInfo.activeTag, 'BODY', '不可用态关闭弹窗绝不得把焦点丢回 BODY');
  assert.equal(disInfo.activeAction, 'feature-guide');

  // pairPaused / modeError 动态切入：关闭已开弹窗并保持小展览卡隐藏
  await browser.eval(`document.querySelector('[data-action="feature-guide"]').click(); window.__setStatePatch({ pairPaused: true, hubError: '双人房已暂停。' }); window.__poll();`);
  await waitFor(`!document.querySelector('[data-feature-guide="1"]')`, 'pairPaused 关窗');
  assert.equal(await browser.eval(`Boolean(document.querySelector('[data-card="room-exhibit"]')?.hidden)`), true);

  await browser.cdp.send('Page.navigate', { url: `${baseUrl}?lang=zh&mode=error` });
  await waitFor(`document.querySelector('.duo-lounge')?.textContent?.includes('联机模式无效')`, 'modeError 文案');
  assert.equal(await browser.eval(`Boolean(document.querySelector('[data-card="room-exhibit"]')?.hidden)`), true);

  // XSS 与防双重转义探针
  await browser.cdp.send('Page.navigate', { url: `${baseUrl}?lang=zh&xss=1` });
  await waitFor(`document.querySelector('[data-action="feature-guide"]')`, 'XSS 页按钮');
  await browser.eval(`document.querySelector('[data-action="feature-guide"]').click()`);
  await waitFor(`document.querySelector('[data-feature-guide="1"]')`, 'XSS 弹窗');
  const xssInfo = await browser.eval(`({
    xss: window.__xss,
    imgCount: document.querySelectorAll('img[onerror]').length,
    dialogText: document.querySelector('[data-feature-guide="1"] [role="dialog"]').textContent,
    rootText: document.querySelector('[data-feature-guide="1"]').parentElement.textContent,
  })`);
  assert.equal(xssInfo.xss, undefined, 'XSS 载荷绝不得执行');
  assert.equal(xssInfo.imgCount, 0, 'XSS 节点绝不得落地');
  assert.ok(xssInfo.rootText.includes('A & B "测试"'), '正常 & 和双引号不应被双重转义');
  assert.ok(!xssInfo.dialogText.includes('&amp;') && !xssInfo.dialogText.includes('&quot;'), '弹窗文本不得含双重转义实体');
  assert.deepEqual(browser.cdp.exceptions, [], `真无头 Chrome 存在未捕获异常：${browser.cdp.exceptions.join('; ')}`);
});
