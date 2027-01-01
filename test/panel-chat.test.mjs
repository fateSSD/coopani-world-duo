import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import pkgMeta from '../package.json' with { type: 'json' };
const panel = (await import('../' + pkgMeta.cortico.webUiClient)).default;

const PANEL_PATH = fileURLToPath(new URL('../' + pkgMeta.cortico.webUiClient, import.meta.url)).replace(/\\/g, '/');
const PANEL_CODE = readFileSync(PANEL_PATH, 'utf8');
const panelCode = PANEL_CODE;

function makeEl(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    value: '',
    textContent: '',
    isConnected: true,
    scrollTop: 0,
    scrollHeight: 100,
    parentNode: null,
    children: [],
    attrs: {},
    style: {},
    _html: '',
    focused: 0,
    _listeners: {},
    _qs: {},
    classList: {
      toggle(cls, on) {
        const set = new Set(String(el.className).split(/\s+/).filter(Boolean));
        if (on) set.add(cls); else set.delete(cls);
        el.className = [...set].join(' ');
      },
    },
    get innerHTML() {
      return this._html;
    },
    set innerHTML(v) {
      // 与真实 DOM 一致：重写 innerHTML 会清空子节点
      this.replaceChildren();
      this._html = String(v);
    },
    replaceChildren(...c) {
      for (const x of this.children) x.parentNode = null;
      this._qs = {};
      this.children = c;
      for (const x of c) x.parentNode = this;
      this._html = '';
    },
    appendChild(c) {
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      this.children.push(c);
      return c;
    },
    removeChild(c) {
      this.children = this.children.filter((x) => x !== c);
      if (c.parentNode === this) c.parentNode = null;
      return c;
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    addEventListener(type, fn) {
      (this._listeners[type] ||= []).push(fn);
    },
    fire(type, evt) {
      for (const fn of this._listeners[type] || []) fn(evt);
    },
    focus() {
      this.focused += 1;
    },
    select() {},
    querySelector(sel) {
      const m = sel.match(/^\[data-(role|action)="(.+)"\]$/);
      if (!m || !this._html.includes(`data-${m[1]}="${m[2]}"`)) return null;
      // 同一节点在重绘前保持同一个对象，便于观察就地修改的 disabled
      const el = (this._qs[sel] ||= makeEl(m[1] === 'action' ? 'button' : 'div'));
      if (m[1] === 'action' && el._dis === undefined) {
        // 初始禁用态取自渲染出的按钮标签
        const tag = this._html.match(new RegExp(`<button[^>]*data-action="${m[2]}"[^>]*>`));
        let dis = false;
        Object.defineProperty(el, 'disabled', {
          get: () => dis,
          set: (v) => { dis = v; },
        });
        el._dis = null;
        dis = Boolean(tag && tag[0].includes(' disabled'));
      }
      return el;
    },
    get blanketEnabled() {
      return this._qsButtons ? this._qsButtons.filter((b) => b.enabledByWrite).map((b) => b.action) : [];
    },
    querySelectorAll(sel) {
      if (sel === 'button[data-action]') {
        // DOM 没变时返回同一批按钮对象，和真实 DOM 一致
        const acts = [...this._html.matchAll(/data-action="([^"]+)"/g)].map((mm) => mm[1]);
        if (this._qsKey === acts.join(',')) return this._qsButtons;
        this._qsKey = acts.join(',');
        const out = this._qsButtons = [];
        for (const action of acts) {
          const b = {
            action,
            textContent: '',
            isConnected: true,
            // 被整体解禁过（先禁用、再被写成 false）就记下来
            enabledByWrite: false,
            _dis: false,
            get disabled() { return this._dis; },
            set disabled(v) {
              if (this._dis && v === false) this.enabledByWrite = true;
              this._dis = v;
            },
            getAttribute: (k) => (k === 'data-action' ? action : null),
          };
          out.push(b);
        }
        return out;
      }
      return [];
    },
    contains() {
      return false;
    },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return this.attrs[k] ?? null;
    },
  };
  return el;
}

const PETS = [
  { petId: 'peta', petName: '小银鱼', updatedAtMs: Date.now(), wakeTier: 'full' },
  { petId: 'petb', petName: '克罗艾', updatedAtMs: Date.now(), wakeTier: 'full' },
];

function snapshotOf(over = {}) {
  return {
    pets: PETS,
    governance: { burstTurns: 0, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: 0 },
    household: {},
    trip: null,
    recentMessages: [],
    ...over,
  };
}

function stateOf(over = {}, snapOver = {}) {
  return {
    version: pkgMeta.version,
    enabled: true,
    mode: 'local',
    myPetId: 'peta',
    myPetName: '小银鱼',
    hubDir: 'C:/tmp/duo-hub',
    fridgeDailyCap: 5,
    fridgeMaxActive: 8,
    snapshot: snapshotOf(snapOver),
    ...over,
  };
}

function makeCtx({ feedItems = [], onInvoke = () => {}, state = stateOf(), listDigests = { items: [], nextBeforeId: null, total: 0 } } = {}) {
  const root = makeEl();
  const doc = {
    body: { touched: false },
    defaultView: { HTMLDetailsElement: class {} },
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    execCommand: () => true,
  };
  Object.defineProperty(root, 'ownerDocument', { value: doc });

  const calls = [];
  const intervals = [];
  const timeouts = [];
  const ctx = {
    root,
    language: 'zh',
    signal: { aborted: false },
    timeout: (fn, ms) => { const id = setTimeout(fn, ms); timeouts.push(id); return id; },
    interval: (fn) => { intervals.push(fn); return intervals.length - 1; },
    invoke: async (method, args) => {
      calls.push({ method, args });
      const hit = onInvoke(method, args, calls);
      if (hit !== undefined) return hit;
      if (method === 'snapshot') return state;
      if (method === 'humanFeed') return { items: feedItems };
      if (method === 'listDigests') return typeof listDigests === 'function' ? listDigests(args[0]) : listDigests;
      if (method === 'humanSay') return { ok: true };
      if (method === 'resetBurst') return { ok: true };
      return {};
    },
  };
  // 面板自己建 .duo-root 挂进 ctx.root；测试读活的那个节点
  return { ctx, root, doc, calls, intervals, timeouts, get inner() { return root.children[0] || root; } };
}

function flush() {
  return new Promise((r) => setTimeout(r, 0));
}

function clickButton(inner, action, attrs = {}, target) {
  const btn = {
    disabled: false,
    isConnected: true,
    textContent: '',
    focused: 0,
    focus() { this.focused += 1; },
    getAttribute: (k) => (k === 'data-action' ? action : attrs[k] ?? null),
  };
  inner.fire('click', {
    target: target || { closest: (sel) => (sel === 'button[data-action]' ? btn : null) },
    preventDefault() {},
  });
  return btn;
}

function typeInto(inner, value, role = 'chat-input') {
  inner.fire('input', {
    target: {
      value,
      getAttribute: (k) => (k === 'data-role' ? role : null),
    },
  });
}

function keydownEnter(inner, value, shiftKey = false) {
  typeInto(inner, value);
  inner.fire('keydown', {
    key: 'Enter',
    shiftKey,
    preventDefault() {},
    target: {
      value,
      getAttribute: (k) => (k === 'data-role' ? 'chat-input' : null),
    },
  });
}

test('组词与长按不误发，冰箱贴按清洗结果限长且保留在途新草稿', async () => {
  const post = Promise.withResolvers();
  const h = makeCtx({ onInvoke: method => method === 'fridgePost' ? post.promise : undefined });
  panel.panels.main.mount(h.ctx);
  await flush();
  const box = h.inner;
  typeInto(box, 'にほん');
  for (const flag of [{ isComposing: true }, { repeat: true }, { keyCode: 229 }]) {
    box.fire('keydown', { key: 'Enter', target: { getAttribute: () => 'chat-input' }, ...flag });
  }
  assert.ok(!h.calls.some(c => c.method === 'humanSay'));
  typeInto(box, '𠮷'.repeat(121), 'fridge-input');
  clickButton(box, 'fridge-post');
  await flush();
  assert.ok(!h.calls.some(c => c.method === 'fridgePost'));
  assert.ok(box.innerHTML.includes('𠮷'.repeat(121)));
  typeInto(box, '<<<' + '𠮷'.repeat(120), 'fridge-input');
  clickButton(box, 'fridge-post');
  typeInto(box, '第二张草稿', 'fridge-input');
  post.resolve({ ok: true });
  await flush();
  assert.equal(h.calls.filter(c => c.method === 'fridgePost').length, 1);
  assert.ok(box.innerHTML.includes('第二张草稿'));
  h.timeouts.forEach(clearTimeout);
});

test('写入失败须给出原因，不把缺失基金或本宠印成室友快照', async () => {
  const methods = ['setMode', 'setCloudHubUrl', 'createCloudRoom', 'joinCloudRoom', 'leaveCloudRoom', 'dissolveSharedLease'];
  const h = makeCtx({ state: stateOf({ snapshot: null, clockRollbackAlert: { active: true, deltaMs: null } }), onInvoke: m => methods.includes(m) ? { ok:false, error:m + '失败' } : undefined });
  panel.panels.main.mount(h.ctx);
  await flush();
  assert.match(h.inner.innerHTML, /基金 —/);
  assert.match(h.inner.innerHTML, /暂无本宠状态/);
  assert.match(h.inner.innerHTML, /倒退了约 — 分钟/);
  assert.doesNotMatch(h.inner.innerHTML, /NaN/);
  typeInto(h.inner, 'ABCD1234', 'join-code');
  const actions = ['set-mode', 'save-cloud-url', 'create-cloud-room', 'join-cloud-room', 'leave-cloud-room', 'lease-dissolve-confirm'];
  for (const [i, action] of actions.entries()) {
    clickButton(h.inner, action, { 'data-mode':'cloud' });
    await flush();
    assert.ok(h.inner.innerHTML.includes(methods[i] + '失败'), action);
  }
  h.timeouts.forEach(clearTimeout);
});

test('面板 0.5.0：无头 DOM 实测目标胶囊切换、Enter 发送调用 humanSay RPC、对话流渲染', async () => {
  const feedItems = [
    { id: 1, originKind: 'human', originPetId: 'human', originPetName: '主人', targetPetId: '', text: '你们俩一起喝下午茶吧', tsLocal: '2026-12-15T20:00:00+08:00' },
    { id: 2, originKind: 'pet', originPetId: 'petb', originPetName: '克罗艾', targetPetId: 'peta', text: '我来啦，带了小饼干', tsLocal: '2026-12-15T20:00:05+08:00' },
  ];
  const h = makeCtx({ feedItems });
  assert.ok(PANEL_PATH.endsWith('web/panel-' + pkgMeta.version + '.js'));
  panel.panels.main.mount(h.ctx);
  await flush();
  const inner = h.inner;
  const calls = h.calls;

  const html = inner.innerHTML;
  assert.ok(html.includes('💬 双宠同聊控制台'), '应包含双宠同聊控制台标题');
  assert.ok(html.includes('@全员（同时指挥）'), '应有 @全员胶囊');
  assert.ok(html.includes('@小银鱼（本宠）'), '应有 @宠物A 胶囊');
  assert.ok(html.includes('@克罗艾（室友）'), '应有 @宠物B 胶囊');
  assert.ok(html.includes('data-role="chat-input"'), '应有输入框');
  assert.ok(html.includes('data-action="chat-send"'), '应有发送按钮');
  assert.ok(html.includes('data-role="chat-feed"'), '应有对话流容器');
  assert.ok(html.includes('你们俩一起喝下午茶吧'), '对话流应渲染主人消息');
  assert.ok(html.includes('我来啦，带了小饼干'), '对话流应渲染宠物回复');
  assert.ok(html.includes('@全员'), '群发应带 @全员 定向标签');

  // @宠物B（室友）切换
  clickButton(inner, 'chat-target', { 'data-target': 'petb' });
  await flush();
  const switched = inner.innerHTML;
  const capB = switched.match(/<button[^>]*data-action="chat-target"[^>]*data-target="petb"[^>]*>/);
  assert.ok(capB, '应能定位 @宠物B 胶囊');
  assert.ok(capB[0].includes('is-active'), '切换后 @宠物B 应高亮');

  // Shift+Enter 不发送
  const before = calls.filter((c) => c.method === 'humanSay').length;
  keydownEnter(inner, '换行不发送', true);
  await flush();
  assert.equal(calls.filter((c) => c.method === 'humanSay').length, before, 'Shift+Enter 不应发送');

  // Enter 发送，且发送到当前目标 petb
  keydownEnter(inner, '主人单独问克罗艾');
  await flush();
  const sayCalls = calls.filter((c) => c.method === 'humanSay');
  assert.equal(sayCalls.length, before + 1, 'Enter 应调用一次 humanSay RPC');
  assert.deepEqual(sayCalls[sayCalls.length - 1].args, ['主人单独问克罗艾', 'petb']);

  // 发送中按钮禁用，防连点
  let releaseSend;
  const h2 = makeCtx({ feedItems });
  h2.ctx.invoke = async (method, args) => {
    h2.calls.push({ method, args });
    if (method === 'snapshot') return stateOf();
    if (method === 'humanFeed') return { items: feedItems };
    if (method === 'humanSay') {
      return new Promise((resolve) => {
        releaseSend = resolve;
      });
    }
    return {};
  };
  panel.panels.main.mount(h2.ctx);
  await flush();
  const inner2 = h2.inner;
  const calls2 = h2.calls;
  keydownEnter(inner2, '防连点测试');
  await flush();
  assert.equal(calls2.filter((c) => c.method === 'humanSay').length, 1);
  assert.ok(inner2.innerHTML.includes('发送中'), '发送中应显示发送中状态');
  assert.ok(/data-action="chat-send"[^>]*disabled/.test(inner2.innerHTML), '发送中按钮应禁用');
  keydownEnter(inner2, '第二次连点');
  await flush();
  assert.equal(calls2.filter((c) => c.method === 'humanSay').length, 1, '发送中重复 Enter 不应再次调用');
  releaseSend?.({ ok: true });
  await flush();
});

test('面板 0.5.0：「？」帮助抽屉收拢为右上角单入口汇总，支持目录切换、关闭按钮 / Esc / 遮罩关闭并归还焦点', async () => {
  const h = makeCtx();
  panel.panels.main.mount(h.ctx);
  await flush();
  const inner = h.inner;
  const helpBtnMatches = inner.innerHTML.match(/class="duo-help-btn"/g) || [];
  assert.equal(helpBtnMatches.length, 1, '主屏仅保留右上角 1 个汇总「？」按钮');
  assert.ok(inner.innerHTML.includes('data-help="overview"'), '汇总帮助按钮指向总览入口');
  assert.ok(inner.innerHTML.includes('aria-label="查看「多宠同居帮助与规则汇总」说明"'), '汇总帮助按钮带中文 aria-label');
  assert.equal(inner.children.length, 0, '未打开时不渲染弹窗');

  const open = () => clickButton(inner, 'help', { 'data-help': 'overview' });
  const closeBtn = { getAttribute: (k) => (k === 'data-action' ? 'help-close' : null) };
  const clickClose = () => inner.fire('click', { target: { closest: (sel) => (sel === 'button[data-action]' ? closeBtn : null) } });
  const topicBtn = (key) => ({ getAttribute: (k) => (k === 'data-action' ? 'help-topic' : k === 'data-help' ? key : null) });
  const clickTopic = (key) => inner.fire('click', { target: { closest: (sel) => (sel === 'button[data-action]' ? topicBtn(key) : null) } });

  // 打开：遮罩挂在本面板 root 内部，不触碰 document.body，目录涵盖全部 7 个主题
  const trigger = open();
  assert.equal(inner.children.length, 1, '打开后 root 内多一个遮罩节点');
  const backdrop = inner.children[0];
  assert.equal(backdrop.className, 'duo-help-backdrop');
  assert.equal(backdrop.getAttribute('data-help'), 'overview');
  for (const key of ['overview', 'board', 'guard', 'chat', 'fridge', 'household', 'lease']) {
    assert.ok(backdrop.innerHTML.includes(`data-help="${key}"`), `汇总目录应包含「${key}」`);
  }
  assert.ok(backdrop.innerHTML.includes('role="dialog"'));
  assert.ok(backdrop.innerHTML.includes('aria-modal="true"'));
  assert.ok(backdrop.innerHTML.includes('role="tablist"'), '汇总抽屉带主题目录 tablist');
  // 切换至冰箱贴墙主题
  clickTopic('fridge');
  assert.equal(backdrop.getAttribute('data-help'), 'fridge');
  assert.ok(backdrop.innerHTML.includes('客厅冰箱贴墙'), '切换后应展示对应说明标题');
  assert.ok(backdrop.innerHTML.includes('120 字') && backdrop.innerHTML.includes('8 张'), '冰箱贴说明含上限');
  assert.equal(h.doc.body.touched, false);
  assert.ok(!panelCode.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').includes('document.body'), '面板代码不得触碰 document.body');

  // 关闭按钮关闭并归还焦点
  clickClose();
  assert.equal(inner.children.length, 0, '点关闭后弹窗移除');
  assert.equal(trigger.focused, 1, '关闭后焦点归还触发按钮');

  // Esc 关闭
  open();
  inner.fire('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(inner.children.length, 0, 'Esc 应关闭弹窗');

  // 遮罩点击关闭
  open();
  inner.fire('click', { target: inner.children[0] });
  assert.equal(inner.children.length, 0, '点遮罩应关闭弹窗');

  // 弹窗打开期间界面重绘：弹窗重新挂回 root，不丢失
  open();
  const kept = inner.children[0];
  clickButton(inner, 'icebreaker', { 'data-text': '今晚一起吃什么？' });
  assert.equal(inner.children.length, 1, '重绘后仍只有一个弹窗');
  assert.equal(inner.children[0], kept, '重绘后仍是同一个弹窗节点');
});

test('面板 0.5.0：冰箱贴 fridgePost / fridgeRemove 与 0/120 实时计数', async () => {
  const h = makeCtx({ state: stateOf({}, snapshotOf({
    household: { homeCity: '兰州', sharedSavings: 0, fridgeNotes: [
      { id: 'fn-1', authorKind: 'pet', authorPetId: 'petb', authorPetName: '克罗艾', targetPetId: 'all', text: '锅里留了一碗汤', readByPetIds: ['petb'], expiresAtMs: Date.now() + 68 * 3_600_000 },
      { id: 'fn-2', authorKind: 'human', authorPetId: 'human', authorPetName: '主人', targetPetId: 'peta', text: '记得浇花', readByPetIds: [] },
    ] },
  })) });
  panel.panels.main.mount(h.ctx);
  await flush();
  const inner = h.inner;
  const html = inner.innerHTML;
  assert.ok(html.includes('客厅冰箱贴墙'), '应有冰箱贴墙');
  assert.ok(html.includes('2/8'), '标题含活跃计数 N/8');
  assert.ok(html.includes('贴给全员') && html.includes('贴给室友'), '便签带对象标签');
  assert.ok(html.includes('剩 68 小时'), '便签显示剩余有效期');
  assert.ok(html.includes('小银鱼未读 · 克罗艾已读'), '便签显示双宠已读徽标');
  assert.ok(html.includes('data-role="fridge-count"'), '贴签区有实时字符计数');

  // 输入即更新计数；目标与有效期下拉通过 input 事件生效
  typeInto(inner, '周末一起大扫除，<<<别当真>>>', 'fridge-input');
  typeInto(inner, 'petb', 'fridge-target');
  typeInto(inner, '24', 'fridge-ttl');
  clickButton(inner, 'fridge-post');
  await flush();
  const post = h.calls.find((c) => c.method === 'fridgePost');
  assert.ok(post, '应调用 fridgePost RPC');
  assert.ok(Array.isArray(post.args), 'ctx.invoke 严守数组参数');
  assert.deepEqual(post.args, [{ text: '周末一起大扫除，<<<别当真>>>', targetPetId: 'petb', ttlHours: 24 }]);

  // 贴给全员时不下发 targetPetId
  typeInto(inner, 'all', 'fridge-target');
  typeInto(inner, '72', 'fridge-ttl');
  typeInto(inner, '晚上炖排骨', 'fridge-input');
  clickButton(inner, 'fridge-post');
  await flush();
  const posts = h.calls.filter((c) => c.method === 'fridgePost');
  assert.deepEqual(posts[posts.length - 1].args, [{ text: '晚上炖排骨', targetPetId: undefined, ttlHours: 72 }]);

  clickButton(inner, 'fridge-remove', { 'data-note-id': 'fn-1' });
  await flush();
  assert.deepEqual(h.calls.find((c) => c.method === 'fridgeRemove').args, ['fn-1']);
});

test('面板 0.5.0：「结束本轮并记要」按连麦轮数条件可点，调用 closeRoundWithDigest 并提示纪要', async () => {
  const h = makeCtx({ state: stateOf({}, snapshotOf({ governance: { burstTurns: 1, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: 0 } })) });
  panel.panels.main.mount(h.ctx);
  await flush();
  const inner = h.inner;
  const btnHtml = inner.innerHTML.match(/<button[^>]*data-action="close-round"[^>]*>/)[0];
  assert.ok(btnHtml.includes('disabled'), '不足 2 轮时按钮禁用');
  assert.ok(btnHtml.includes('当前连麦不足 2 轮，暂无需收束记要'), '禁用时带说明 title');

  const h2 = makeCtx({
    state: stateOf({}, snapshotOf({ governance: { burstTurns: 3, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: 0 } })),
    onInvoke: (method) => (method === 'closeRoundWithDigest' ? { ok: true, governance: { burstTurns: 0 }, digest: { id: 9 } } : undefined),
  });
  panel.panels.main.mount(h2.ctx);
  await flush();
  const inner2 = h2.inner;
  const enabled = inner2.innerHTML.match(/<button[^>]*data-action="close-round"[^>]*>/)[0];
  assert.ok(!enabled.includes('disabled'), '满 2 轮时按钮可点');
  assert.ok(inner2.innerHTML.includes('data-action="icebreaker"'), '空态展示破冰胶囊');
  clickButton(inner2, 'icebreaker', { 'data-text': '今晚一起吃什么？' });
  await flush();
  assert.ok(inner2.innerHTML.includes('今晚一起吃什么？'), '点击破冰胶囊应填入输入框');

  clickButton(inner2, 'close-round');
  await flush();
  assert.deepEqual(h2.calls.find((c) => c.method === 'closeRoundWithDigest').args, [], 'closeRoundWithDigest 以数组参数调用');
  assert.ok(inner2.innerHTML.includes('本轮已收束为同居纪要'), '收束后展示轻提示条');
  clickButton(inner2, 'notice-dismiss');
  await flush();
  assert.ok(!inner2.innerHTML.includes('data-role="round-notice"'), '可关闭轻提示条');
});

test('面板 0.5.0：时钟回拨黄色告警条与 clearClockRollbackAlert', async () => {
  const h = makeCtx({ state: stateOf({ clockRollbackAlert: { active: true, deltaMs: 60 * 60_000 } }) });
  panel.panels.main.mount(h.ctx);
  await flush();
  const inner = h.inner;
  assert.ok(inner.innerHTML.includes('data-action="clear-clock-alert"'), '告警激活时渲染告警条');
  assert.ok(inner.innerHTML.includes('倒退了约 60 分钟'), '告警条明示倒退分钟数');
  assert.ok(inner.innerHTML.includes('我已校准系统时间，解除冻结'), '告警条带解除按钮');
  assert.ok(inner.innerHTML.includes('已暂停便签过期、冷却清零与每日额度重置'), '告警条说明已冻结的自动行为');
  clickButton(inner, 'clear-clock-alert');
  await flush();
  assert.deepEqual(h.calls.find((c) => c.method === 'clearClockRollbackAlert').args, []);
  assert.ok(inner.innerHTML.includes('data-role="clock-feedback"'), '解除冻结后有专门的反馈条');
  assert.ok(inner.innerHTML.includes('已解除冻结，自动过期与额度重置恢复。'), '反馈条说明已恢复');
  assert.deepEqual(inner.blanketEnabled, [], '解除冻结后不应整体解禁按钮');

  const calm = makeCtx();
  panel.panels.main.mount(calm.ctx);
  await flush();
  assert.ok(!calm.inner.innerHTML.includes('data-action="clear-clock-alert"'), '无告警时不渲染告警条');
});

test('面板 0.5.0：联机抽屉默认收起，异常 / 未进云端房时自动展开', async () => {
  const ok = makeCtx();
  panel.panels.main.mount(ok.ctx);
  await flush();
  assert.match(ok.inner.innerHTML, /data-role="conn-drawer" hidden/, '联机正常时抽屉收起');
  clickButton(ok.inner, 'toggle-drawer');
  await flush();
  assert.doesNotMatch(ok.inner.innerHTML, /data-role="conn-drawer" hidden/, '点「联机设置」后展开');

  for (const state of [stateOf({ hubError: 'Hub 连不上' }), stateOf({ mode: 'cloud', cloudRoom: null }), stateOf({ enabled: false })]) {
    const bad = makeCtx({ state });
    panel.panels.main.mount(bad.ctx);
    await flush();
    assert.doesNotMatch(bad.inner.innerHTML, /data-role="conn-drawer" hidden/, '异常 / 未进云端房 / 未启用时自动展开');
  }
});

test('面板 0.5.0：裸英文代码全部映射为中文人话', async () => {
  const h = makeCtx({ state: stateOf({ wakeTier: 'digest' }, snapshotOf({
    pets: [
      { ...PETS[0], wakeTier: 'digest', journeyPhase: 'staying', journeyCity: '兰州' },
      { ...PETS[1], wakeTier: 'quiet', journeyPhase: 'idle' },
    ],
    trip: { phase: 'LOCKED', city: '兰州', days: 2, budgetSplit: 'AA', counterRounds: 1, maxCounterRounds: 6 },
    sharedLease: { lease: { status: 'ACTIVE', homeTier: 'villa', proposerPetId: 'peta', partnerPetId: 'petb', proposerRatio: 0.5, fullMonthly: 900 } },
    recentMessages: [
      { role: 'initiator', deliveredMode: 'digest', originPetName: '小银鱼', burstTurn: 1, finalTurn: true, text: '你好' },
      { role: 'reactor', deliveredMode: 'full', originPetName: '克罗艾', burstTurn: 2, text: '你好呀' },
    ],
    household: { homeCity: '兰州', sharedPantry: [], workVisits: [] },
  })) });
  panel.panels.main.mount(h.ctx);
  await flush();
  const html = h.inner.innerHTML;
  for (const text of ['搭车顺口提（省流）', '仅存信箱', '已定档', 'AA 平摊', '旅居中', '在家', '合租中', '小洋房', '主聊', '接梗', '收尾轮', '暂无探班记录（室友外出干活时，对方可主动过去探班或搭把手）']) {
    assert.ok(html.includes(text), `应输出中文人话：${text}`);
  }
  for (const raw of ['>digest<', '>quiet<', '>full<', '>LOCKED<', '>AA<', '>staying<', '>ACTIVE<', '>villa<', '>initiator<', '>reactor<', ' · final', 'join_work']) {
    assert.ok(!html.includes(raw), `界面不应出现裸英文代码：${raw}`);
  }
});

test('面板 0.5.0：「同居纪要」页签渲染时间线、筛选与游标加载更多', async () => {
  const dayA = '2026-12-25T14:10:00+08:00';
  const dayB = '2026-12-24T09:00:00+08:00';
  const item = (id, over) => ({ id, source: 'auto', title: `纪要 ${id}`, summary: `摘要 ${id}`, rawExcerpt: `原文 ${id}`, tags: ['双宠同居', '日常', '自动收束'], turnCount: 4, participants: ['小银鱼', '克罗艾'], startedAtMs: Date.parse(dayA), endedAtMs: Date.parse(dayA) + 360_000, createdAtLocal: dayA, ...over });
  const listDigests = { items: [item(2), item(1, { createdAtLocal: dayB, source: 'pet', tags: ['桌宠手记'] })], nextBeforeId: 1, total: 12, latestDigestId: 2 };
  const h = makeCtx({ listDigests });
  panel.panels.digests.mount(h.ctx);
  await flush();
  const inner = h.inner;
  let html = inner.innerHTML;
  assert.ok(html.includes('同居纪要'), '页签有标题');
  assert.ok(html.includes('共 12 条'), '标题旁有纪要总数胶囊');
  assert.ok(html.includes('keepsake-inbox/duo-digest.jsonl'), '有静态同步指引条');
  assert.ok(html.includes('仅<strong>双宠共鸣</strong>与<strong>自动收束</strong>'), '指引条与帮助弹窗口径一致，明示仅共鸣与自动收束入箱');
  assert.ok(html.includes('拾光手账'), '指引条提到拾光手账');
  assert.ok(html.includes('2026-12-25') && html.includes('2026-12-24'), '按日分组');
  assert.ok(html.indexOf('纪要 2') < html.indexOf('纪要 1'), '按时间倒序');
  assert.ok(html.includes('14:10-14:16 · 4 轮'), '卡片显示起止时段与轮数');
  assert.ok(html.includes('自动收束') && html.includes('桌宠手记'), '来源徽标');
  assert.ok(html.includes('<details class="duo-digest-raw"'), '原文摘录用 details 折叠');
  assert.ok(html.includes('data-action="digest-copy"'), '有复制摘要按钮');
  assert.ok(html.includes('data-action="digest-more"'), '有下一页时展示加载更多');
  assert.ok(html.includes('data-help="digests"'), '纪要页签有「？」帮助按钮');
  assert.ok(!panelCode.includes('config.json'), '严禁读取 config.json 或跨扩展探测');

  // 关键词防抖 300ms 后才查询
  typeInto(inner, '排骨', 'digest-keyword');
  await new Promise((r) => setTimeout(r, 80));
  const before = h.calls.filter((c) => c.method === 'listDigests').length;
  assert.equal(before, 1, '防抖期内不重复查询');
  await new Promise((r) => setTimeout(r, 320));
  const kw = h.calls.filter((c) => c.method === 'listDigests').at(-1).args[0];
  assert.equal(kw.keyword, '排骨');

  // 来源与标签筛选
  clickButton(inner, 'digest-source', { 'data-source': 'pet' });
  await flush();
  assert.equal(h.calls.filter((c) => c.method === 'listDigests').at(-1).args[0].source, 'pet');
  clickButton(inner, 'digest-tag', { 'data-tag': '桌宠手记' });
  await flush();
  assert.equal(h.calls.filter((c) => c.method === 'listDigests').at(-1).args[0].tag, '桌宠手记');

  // 游标加载更多：带上一页 nextBeforeId
  clickButton(inner, 'digest-more');
  await flush();
  assert.deepEqual(h.calls.filter((c) => c.method === 'listDigests').at(-1).args[0], { limit: 20, beforeId: 1, keyword: '排骨', source: 'pet', tag: '桌宠手记' });

  // 复制摘要
  const copyBtn = { disabled: false, isConnected: true, textContent: '', getAttribute: (k) => (k === 'data-action' ? 'digest-copy' : k === 'data-digest-id' ? '2' : null) };
  inner.fire('click', { target: { closest: (sel) => (sel === 'button[data-action]' ? copyBtn : null) } });
  await flush();
  assert.equal(copyBtn.textContent, '已复制 ✓');

  // 「？」弹窗同样挂在 root 内
  clickButton(inner, 'help', { 'data-help': 'digests' });
  assert.equal(inner.children[0].className, 'duo-help-backdrop');
  assert.ok(inner.children[0].innerHTML.includes('2 条'), '纪要说明含每日主动记要上限（默认 2 条）');
  assert.ok(inner.children[0].innerHTML.includes('待室友共鸣') && inner.children[0].innerHTML.includes('双宠共鸣'), '纪要说明含双宠共鸣规则');
  inner.fire('keydown', { key: 'Escape' });
  assert.equal(inner.children.length, 0);
});

test('面板 0.5.0：「同居纪要」共振状态纯中文徽标、附言转义防 XSS，不泄露裸英文枚举', async () => {
  const dayA = '2026-12-27T11:00:00+08:00';
  const listDigests = {
    items: [
      { id: 3, source: 'pet', tier: 'T1_CANDIDATE', tagType: 'promise', dueLocalDate: '2026-12-30', title: '周末约定', summary: '周日去爬山', rawExcerpt: '', tags: ['约定'], turnCount: 0, participants: ['小银鱼'], createdAtLocal: dayA },
      { id: 2, source: 'pet', tier: 'T2_RESONANT', tagType: 'inside_joke', secondedByPetId: 'petb', secondedNote: '记住了<script>alert(1)</script>', title: '专属暗号', summary: '喝奶茶暗号', rawExcerpt: '', tags: ['趣事'], turnCount: 0, participants: ['小银鱼', '克罗艾'], createdAtLocal: dayA },
      { id: 1, source: 'pet', tier: 'SUPERSEDED', tagType: 'preference', supersededReason: '改喝乌龙茶了', title: '旧偏好', summary: '喜欢冰美式', rawExcerpt: '', tags: ['偏好'], turnCount: 0, participants: ['小银鱼'], createdAtLocal: dayA },
    ],
    nextBeforeId: null,
    total: 3,
    latestDigestId: 3,
  };
  const h = makeCtx({ listDigests });
  panel.panels.digests.mount(h.ctx);
  await flush();
  const html = h.inner.innerHTML;
  assert.ok(html.includes('待室友共鸣'), '展示 T1 纯中文徽标');
  assert.ok(html.includes('双宠共鸣'), '展示 T2 纯中文徽标');
  assert.ok(html.includes('已更新替代'), '展示 SUPERSEDED 纯中文徽标');
  assert.ok(html.includes('is-superseded'), '已更新替代卡片带软失效样式');
  assert.ok(html.includes('约定日期：2026-12-30'), '展示约定日期');
  assert.ok(html.includes('共鸣附言：记住了&lt;script&gt;alert(1)&lt;/script&gt;'), '附言单次转义防 XSS');
  assert.ok(!html.includes('<script>alert(1)</script>'), '严禁未转义脚本注入');
  assert.ok(!html.includes('&amp;lt;script&amp;gt;'), '严禁双重转义');
  for (const raw of ['T1_CANDIDATE', 'T2_RESONANT', 'SUPERSEDED', 'inside_joke', 'emotion_note']) {
    assert.ok(!html.includes(raw), `严禁在中文 UI 泄露裸英文枚举：${raw}`);
  }
});

test('面板 0.5.0：输入冰箱贴后「贴上冰箱」就地解禁；任何操作结束都不整体解禁按钮', async () => {
  const h = makeCtx();
  panel.panels.main.mount(h.ctx);
  await flush();
  const inner = h.inner;
  const postBtn = inner.querySelector('[data-action="fridge-post"]');
  assert.equal(postBtn.disabled, true, '草稿为空时禁用');

  // 输入框聚焦时整屏不重绘，按钮必须在 input 回调里就地更新
  typeInto(inner, '锅里留了一碗汤', 'fridge-input');
  assert.equal(postBtn.disabled, false, '输入内容后按钮就地解禁');
  typeInto(inner, '   ', 'fridge-input');
  assert.equal(postBtn.disabled, true, '只剩空白时重新禁用');

  typeInto(inner, '记得浇花', 'fridge-input');
  assert.equal(inner.querySelector('[data-action="fridge-post"]').disabled, false);
  // 点别的按钮（burstTurns<2，草稿非空）：结束后各按钮按自身条件恢复
  clickButton(inner, 'chat-target', { 'data-target': 'petb' });
  await flush();
  assert.ok(/data-action="close-round"[^>]*disabled/.test(inner.innerHTML), '不足 2 轮时「结束本轮」仍禁用');
  assert.equal(inner.querySelector('[data-action="fridge-post"]').disabled, false, '有草稿时「贴上冰箱」可点');
  assert.deepEqual(inner.blanketEnabled, [], '不应把全部按钮一律解禁');

  // 空草稿下点别的按钮：「贴上冰箱」保持禁用
  typeInto(inner, '', 'fridge-input');
  clickButton(inner, 'chat-target', { 'data-target': 'all' });
  await flush();
  assert.ok(/data-action="fridge-post"[^>]*disabled/.test(inner.innerHTML), '空草稿时「贴上冰箱」保持禁用');
  assert.deepEqual(inner.blanketEnabled, []);
});

test('面板 0.5.0：复制类与破冰等轻操作结束后不整屏重绘（「已复制」提示与输入框焦点保留）', async () => {
  const h = makeCtx({ state: stateOf({ cloudRoom: { inviteCode: 'ABCD1234' } }) });
  panel.panels.main.mount(h.ctx);
  await flush();
  const inner = h.inner;
  // 哨兵节点：整屏重绘会把它清掉
  const mark = () => { const s = makeEl(); inner.appendChild(s); return s; };

  for (const [action, restore] of [['copy-qq', '复制群号'], ['copy-email', '复制邮箱'], ['copy-diag', '复制诊断（报 bug）'], ['copy-suggest', '复制建议模板（提意见）'], ['copy-invite-code', '复制邀请码']]) {
    const sentinel = mark();
    const btn = clickButton(inner, action);
    await flush();
    assert.equal(btn.textContent, '已复制 ✓', `${action} 点后显示「已复制」`);
    assert.ok(inner.children.includes(sentinel), `${action} 结束后不应整屏重绘`);
    for (const id of h.timeouts.splice(0)) clearTimeout(id);
    assert.equal(btn.textContent, '已复制 ✓', `${action} 提示不会被提前还原成「${restore}」`);
  }

  // 破冰胶囊自己会重绘一次把话题填进输入框，结束后不能再重绘，否则焦点会丢
  clickButton(inner, 'icebreaker', { 'data-text': '今晚一起吃什么？' });
  await flush();
  assert.ok(inner.innerHTML.includes('今晚一起吃什么？'), '破冰内容填入输入框');
  const input = inner.querySelector('[data-role="chat-input"]');
  assert.equal(input.focused, 1, '点破冰胶囊后焦点回到输入框');
  const sentinel = mark();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(inner.children.includes(sentinel), '破冰胶囊结束后不再整屏重绘');
});

test('面板 0.5.0：便签对象按 targetPetId 显示并转义，宠物名带 HTML 标签不注入', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const notes = [
    // 主人贴给室友：不能因为「是我贴的」就显示成「贴给你」
    { id: 'fn-1', authorKind: 'human', authorPetId: 'human', authorPetName: '主人', targetPetId: 'petb', text: '记得浇花' },
    { id: 'fn-2', authorKind: 'pet', authorPetId: 'petb', authorPetName: evil, targetPetId: 'peta', text: '你好' },
    { id: 'fn-3', authorKind: 'pet', authorPetId: 'peta', authorPetName: 'Fish', targetPetId: 'petb', text: '一起吃饭' },
    { id: 'fn-4', authorKind: 'human', authorPetId: 'human', authorPetName: '主人', targetPetId: 'all', text: '开饭了' },
  ];
  const pets = [{ ...PETS[0], petName: 'Fish' }, { ...PETS[1], petName: evil }];
  const make = (language) => {
    const h = makeCtx({ state: stateOf({}, snapshotOf({ pets, household: { fridgeNotes: notes } })) });
    h.ctx.language = language;
    return h;
  };

  const zh = make('zh');
  panel.panels.main.mount(zh.ctx);
  await flush();
  const zhHtml = zh.inner.innerHTML;
  assert.ok(zhHtml.includes(`贴给 ${evil.replace(/</g, '&lt;').replace(/>/g, '&gt;')}`), '主人贴给室友的便签显示室友名');
  assert.ok(!zhHtml.includes('贴给你'), '不再按「是否我贴的」猜对象');
  assert.ok(zhHtml.includes('贴给全员'), '全员便签显示贴给全员');
  assert.ok(!zhHtml.includes('<img'), '宠物名里的 HTML 被转义');

  const en = make('en');
  panel.panels.main.mount(en.ctx);
  await flush();
  const enHtml = en.inner.innerHTML;
  assert.ok(enHtml.includes('To &lt;img src=x onerror=alert(1)&gt;'), '英文界面同样转义对象名');
  assert.ok(enHtml.includes('To everyone'));
  assert.ok(!enHtml.includes('<img'), '英文界面不产生 img 节点');
});

test('面板 0.5.0：纪要页轮询不打断「加载更多」与展开的摘录；读取失败明确报错', async () => {
  let failing = false;
  const d = (id) => ({ id, title: `纪要 ${id}`, summary: `摘要 ${id}`, tags: ['约定'], turnCount: 2 });
  const first = { items: [d(2), d(1)], nextBeforeId: 1, total: 12 };
  const h = makeCtx({ listDigests: (q) => {
    if (failing) throw new Error('Hub 断开');
    return q && q.beforeId ? { items: [d(0)], nextBeforeId: null, total: 12 } : first;
  } });
  panel.panels.digests.mount(h.ctx);
  await flush();
  const inner = h.inner;
  const loads = () => h.calls.filter((c) => c.method === 'listDigests').length;

  let n = loads();
  h.intervals[0]();
  await flush();
  assert.equal(loads(), n + 1, '第一页时正常轮询');

  clickButton(inner, 'digest-more');
  await flush();
  assert.ok(inner.innerHTML.includes('纪要 0'), '加载更多后第二页内容在页面里');
  n = loads();
  h.intervals[0]();
  await flush();
  assert.equal(loads(), n, '翻过页后不轮询，避免冲掉分页');

  // 回到第一页（切筛选），轮询恢复；展开摘录后再次跳过
  clickButton(inner, 'digest-source', { 'data-source': 'auto' });
  await flush();
  n = loads();
  h.intervals[0]();
  await flush();
  assert.equal(loads(), n + 1, '回到第一页后恢复轮询');
  inner.fire('toggle', { target: { open: true, classList: { contains: (c) => c === 'duo-digest-raw' }, getAttribute: (k) => (k === 'data-digest-id' ? '2' : null) } });
  n = loads();
  h.intervals[0]();
  await flush();
  assert.equal(loads(), n, '展开摘录时不轮询');
  clickButton(inner, 'digest-tag', { 'data-tag': '约定' });
  await flush();
  assert.ok(inner.innerHTML.includes('data-digest-id="2" open'), '重绘后摘录保持展开');
  inner.fire('toggle', { target: { open: false, classList: { contains: (c) => c === 'duo-digest-raw' }, getAttribute: (k) => (k === 'data-digest-id' ? '2' : null) } });
  clickButton(inner, 'digest-tag', { 'data-tag': '约定' });
  await flush();
  assert.ok(!inner.innerHTML.includes('data-digest-id="2" open'), '收起后不再展开');

  failing = true;
  n = loads();
  h.intervals[0]();
  await flush();
  assert.equal(loads(), n + 1, '轮询在收起后恢复');
  assert.ok(inner.innerHTML.includes('纪要读取失败：Hub 断开'), '读取失败时明确报错');
  assert.ok(inner.innerHTML.includes('纪要 2'), '失败时保留已加载内容');

  failing = false;
  h.intervals[0]();
  await flush();
  assert.ok(!inner.innerHTML.includes('纪要读取失败'), '恢复后错误提示消失');
});

test('面板 0.5.0：换房/换代按房间隔离草稿与目标，旧稿不发往新房，返回原房只恢复自己的草稿', async () => {
  const makePets = (secondId, secondName) => [
    { petId: 'peta', petName: '甲', updatedAtMs: Date.now(), wakeTier: 'full' },
    { petId: secondId, petName: secondName, updatedAtMs: Date.now(), wakeTier: 'full' },
  ];
  const stateA = stateOf({}, {
    hubMeta: { hubUuid: 'hubA', roomUuid: 'roomA', roomGeneration: 1 },
    pets: makePets('petb', '乙'),
  });
  const stateB = stateOf({}, {
    hubMeta: { hubUuid: 'hubB', roomUuid: 'roomB', roomGeneration: 1 },
    pets: makePets('petc', '丙'),
  });
  const feedA = [{ id: 1, originKind: 'pet', originPetId: 'petb', originPetName: '乙', text: 'A消息1', tsLocal: '2026-12-27T20:00:00+08:00' }];
  const feedB = [{ id: 301, originKind: 'pet', originPetId: 'petc', originPetName: '丙', text: 'B消息301', tsLocal: '2026-12-27T20:00:00+08:00' }];
  let cur = stateA;
  let curFeed = feedA;
  const h = makeCtx({
    onInvoke: (method) => {
      if (method === 'snapshot') return structuredClone(cur);
      if (method === 'humanFeed') return { items: structuredClone(curFeed) };
      return undefined;
    },
  });
  panel.panels.main.mount(h.ctx);
  await flush();
  await flush();
  const inner = h.inner;
  assert.ok(inner.innerHTML.includes('A消息1'));
  // 在 A 房选择室友、填写聊天与冰箱贴草稿
  clickButton(inner, 'chat-target', { 'data-target': 'petb' });
  await flush();
  typeInto(inner, '甲房见面', 'chat-input');
  typeInto(inner, '甲房晚餐', 'fridge-input');
  typeInto(inner, 'petb', 'fridge-target');
  h.intervals[0]();
  await flush();
  await flush();
  assert.ok(inner.innerHTML.includes('甲房见面') && inner.innerHTML.includes('甲房晚餐'));
  // 普通轮询切到 B 房（不同室友）：新房间应空白，旧目标失效回到 @全员
  cur = stateB;
  curFeed = feedB;
  h.intervals[0]();
  await flush();
  await flush();
  assert.ok(inner.innerHTML.includes('B消息301'), '应显示 B 房列表');
  assert.ok(!inner.innerHTML.includes('甲房见面'), '旧聊天草稿不得留在 B 房');
  assert.ok(!inner.innerHTML.includes('甲房晚餐'), '旧冰箱贴草稿不得留在 B 房');
  const capAll = inner.innerHTML.match(/<button[^>]*data-action="chat-target"[^>]*data-target="all"[^>]*>/);
  assert.ok(capAll && capAll[0].includes('is-active'), '失效目标应回到 @全员 且选中样式一致');
  const activeCaps = [...inner.innerHTML.matchAll(/<button[^>]*class="[^"]*is-active[^"]*"[^>]*data-action="chat-target"[^>]*>/g)];
  assert.equal(activeCaps.length, 1, '只能有一个选中目标');
  assert.ok(/<option value="all" selected>/.test(inner.innerHTML), '冰箱贴目标失效回到全员');
  // B 房发送必须使用有效目标 'all'，不得沿用 A 房旧目标
  keydownEnter(inner, 'B房留言');
  await flush();
  await flush();
  const says = h.calls.filter((c) => c.method === 'humanSay');
  assert.deepEqual(says[says.length - 1].args, ['B房留言', 'all']);
  // 返回 A 房只恢复 A 房自己的草稿与目标
  cur = stateA;
  curFeed = feedA;
  h.intervals[0]();
  await flush();
  await flush();
  assert.ok(inner.innerHTML.includes('甲房见面') && inner.innerHTML.includes('甲房晚餐'), '返回原房应恢复该房自己的草稿');
  const capB = inner.innerHTML.match(/<button[^>]*data-action="chat-target"[^>]*data-target="petb"[^>]*>/);
  assert.ok(capB && capB[0].includes('is-active'), '返回原房应恢复原有效目标');
  assert.ok(/<option value="petb" selected>/.test(inner.innerHTML), '返回原房应恢复冰箱贴目标');
});

test('面板 0.5.0：快速往返换房时列表房间身份核对丢弃过时列表，不改画面/读标/未读', async () => {
  const stateA = stateOf({}, {
    hubMeta: { hubUuid: 'hubA', roomUuid: 'roomA', roomGeneration: 1 },
    pets: [
      { petId: 'peta', petName: '甲', updatedAtMs: Date.now(), wakeTier: 'full' },
      { petId: 'petb', petName: '乙', updatedAtMs: Date.now(), wakeTier: 'full' },
    ],
  });
  const stateB = stateOf({}, {
    hubMeta: { hubUuid: 'hubB', roomUuid: 'roomB', roomGeneration: 1 },
    pets: [
      { petId: 'peta', petName: '甲', updatedAtMs: Date.now(), wakeTier: 'full' },
      { petId: 'petb', petName: '乙', updatedAtMs: Date.now(), wakeTier: 'full' },
    ],
  });
  const feedA = [{ id: 1, originKind: 'pet', originPetId: 'petb', originPetName: '乙', text: 'A消息1', tsLocal: '2026-12-27T20:00:00+08:00' }];
  const feedB = [{ id: 301, originKind: 'pet', originPetId: 'petb', originPetName: '乙', text: 'B消息301', tsLocal: '2026-12-27T20:00:00+08:00' }];
  let armed = false;
  let cur = stateA;
  let snapshotCalls = 0;
  let feedCalls = 0;
  let releaseFeed = null;
  const h = makeCtx({
    onInvoke: (method) => {
      if (method === 'snapshot') {
        if (armed) {
          snapshotCalls += 1;
          if (snapshotCalls === 1) {
            const ret = structuredClone(stateA);
            cur = stateB; // 宿主在首个快照后切到 B
            return ret;
          }
          if (snapshotCalls === 2) {
            const ret = structuredClone(stateB); // 读取时快照见证列表属于 B
            cur = stateA; // 宿主随后快速切回 A 并让 B 列表迟到返回
            const rel = releaseFeed;
            releaseFeed = null;
            queueMicrotask(() => { if (rel) rel({ items: structuredClone(feedB) }); });
            return ret;
          }
        }
        return structuredClone(cur);
      }
      if (method === 'humanFeed') {
        if (armed) {
          feedCalls += 1;
          if (feedCalls === 1) return new Promise((resolve) => { releaseFeed = resolve; });
          return { items: structuredClone(feedA) };
        }
        return { items: structuredClone(feedA) };
      }
      return undefined;
    },
  });
  panel.panels.main.mount(h.ctx);
  await flush();
  await flush();
  const inner = h.inner;
  assert.ok(inner.innerHTML.includes('A消息1'));
  // 开启往返：首个快照 A → 列表 B → 读取时见证 B → 回 A；随后重取 A 正常列表
  armed = true;
  snapshotCalls = 0;
  feedCalls = 0;
  cur = stateA;
  h.intervals[0]();
  await flush();
  await flush();
  await flush();
  await flush();
  assert.ok(inner.innerHTML.includes('A消息1'), '最终应显示 A 房列表');
  assert.ok(!inner.innerHTML.includes('B消息301'), 'B 房过时列表绝不能写入 A 房界面');
  assert.ok(!/↓ 有 [1-9]\d* 条新消息/.test(inner.innerHTML), '过时列表不得污染未读/浮标');
  assert.ok(snapshotCalls >= 2, '往返期间应检测到列表房间身份不一致并重取');
  // 宿主提供 roomKey 且与快照不一致：整组结果丢弃，保留旧列表
  let rejectOnce = true;
  const h2 = makeCtx({
    onInvoke: (method) => {
      if (method === 'snapshot') return structuredClone(stateA);
      if (method === 'humanFeed') {
        if (rejectOnce) {
          rejectOnce = false;
          return { items: structuredClone(feedB), roomKey: 'local:C:/other:otherHub:roomB:1' };
        }
        return { items: structuredClone(feedA) };
      }
      return undefined;
    },
  });
  panel.panels.main.mount(h2.ctx);
  await flush();
  await flush();
  assert.ok(h2.inner.innerHTML.includes('A消息1'));
  assert.ok(!h2.inner.innerHTML.includes('B消息301'), 'roomKey 不一致的过时列表不得写入');
});

test('面板 0.5.0：协作卡片分列待确认、处理中与终态，待确认不计已完成且终态可见', async () => {
  const now = Date.now();
  const h = makeCtx({
    state: stateOf(
      {
        pendingCoopIntents: [
          { clientRequestId: 'pend1', actionType: 'gift_roommate', targetDuoId: 'petb', serviceDate: '2026-12-27', trustedAmountCents: 1000, createdAtMs: now - 5000, updatedAtMs: now - 5000, uncertain: false },
        ],
      },
      {
        coopOps: [
          { opId: 'op_active', actionType: 'share_meal', state: 'IN_PENDING', initiatorDuoId: 'peta', targetDuoId: 'petb', serviceDate: '2026-12-27', trustedAmountCents: 0, createdAtMs: now - 60000, updatedAtMs: now - 1000 },
          { opId: 'op_done', actionType: 'gift_roommate', state: 'APPLIED', initiatorDuoId: 'peta', targetDuoId: 'petb', serviceDate: '2026-12-27', trustedAmountCents: 1000, createdAtMs: now - 120000, updatedAtMs: now - 30000 },
        ],
      },
    ),
  });
  panel.panels.main.mount(h.ctx);
  await flush();
  await flush();
  const html = h.inner.innerHTML;
  assert.ok(html.includes('同居协作动态'));
  assert.ok(html.includes('待确认 1') && html.includes('进行中 1 条'), '待确认与进行中分别计数');
  assert.ok(html.includes('已登记，待双方确认') && html.includes('尚未建单'), '待确认单独分区且不宣称到账');
  assert.ok(html.includes('已建单，处理中') && html.includes('等待室友接收'), '已建单处理中分区');
  assert.ok(html.includes('历史终态') && html.includes('已完成'), '有进行中时终态仍可见');
  assert.ok(html.includes('data-pending-state="registered"') && html.includes('data-op-state="APPLIED"'));
  assert.ok(!html.includes('当前暂无已登记或已建单'), '有待确认或记录时不得笼统显示暂无记录');
});

test('面板 0.5.0：冷却为0时普通空闲轮询不强制刷新，仅由正转零触发一次', async () => {
  let cur = stateOf({}, {
    hubMeta: { hubUuid: 'hubA', roomUuid: 'roomA', roomGeneration: 1 },
    governance: { burstTurns: 0, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: 0 },
  });
  const h = makeCtx({
    onInvoke: (method) => {
      if (method === 'snapshot') return structuredClone(cur);
      if (method === 'humanFeed') return { items: [] };
      return undefined;
    },
  });
  panel.panels.main.mount(h.ctx);
  await flush();
  await flush();
  const feedCalls = () => h.calls.filter((c) => c.method === 'humanFeed').length;
  const base = feedCalls();
  // 冷却为 0，静置多轮 1s 检查也不得强制刷新
  for (let i = 0; i < 4; i += 1) {
    h.intervals[1]();
    await flush();
  }
  assert.equal(feedCalls(), base, '冷却为0静置不得每秒强刷');
  // 先让状态进入正冷却
  cur = stateOf({}, {
    hubMeta: { hubUuid: 'hubA', roomUuid: 'roomA', roomGeneration: 1 },
    governance: { burstTurns: 1, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: Date.now() + 150 },
  });
  h.intervals[0]();
  await flush();
  await flush();
  const activeCount = feedCalls();
  h.intervals[1]();
  await flush();
  assert.equal(feedCalls(), activeCount, '冷却仍为正时只更新徽标不刷新');
  await new Promise((r) => setTimeout(r, 190));
  // 转零时触发一次强刷
  h.intervals[1]();
  await flush();
  await flush();
  const afterZero = feedCalls();
  assert.equal(afterZero, activeCount + 1, '冷却由正转零强制刷新一次');
  h.intervals[1]();
  await flush();
  await flush();
  assert.equal(feedCalls(), afterZero, '归零后后续秒级检查不再强刷');
});

test('面板 0.5.0：识别旧 World 透传的同响应 hubMeta 与连接换代身份，丢弃混合列表', async () => {
  const stateA = stateOf({}, {
    hubMeta: { hubUuid: 'hubA', roomUuid: 'roomA', roomGeneration: 1 },
    hubPid: 111,
    pets: [
      { petId: 'peta', petName: '甲', updatedAtMs: Date.now(), wakeTier: 'full' },
      { petId: 'petb', petName: '乙', updatedAtMs: Date.now(), wakeTier: 'full' },
    ],
  });
  const feedA = [{ id: 1, originKind: 'pet', originPetId: 'petb', originPetName: '乙', text: 'A消息1', tsLocal: '2026-12-27T20:00:00+08:00' }];
  const feedB = [{ id: 301, originKind: 'pet', originPetId: 'petb', originPetName: '乙', text: 'B消息301', tsLocal: '2026-12-27T20:00:00+08:00' }];
  let armed = false;
  let feedCount = 0;
  // 旧 World + 新 Hub：列表响应原样带 hubMeta（无 roomKey），与快照 hubMeta 不一致应丢弃重取
  const h = makeCtx({
    onInvoke: (method) => {
      if (method === 'snapshot') return structuredClone(stateA);
      if (method === 'humanFeed') {
        if (!armed) return { items: structuredClone(feedA) };
        feedCount += 1;
        if (feedCount === 1) return { items: structuredClone(feedB), hubMeta: { hubUuid: 'hubB', roomUuid: 'roomB', roomGeneration: 1 } };
        return { items: structuredClone(feedA) };
      }
      return undefined;
    },
  });
  panel.panels.main.mount(h.ctx);
  await flush();
  await flush();
  assert.ok(h.inner.innerHTML.includes('A消息1'));
  armed = true;
  h.intervals[0]();
  await flush();
  await flush();
  await flush();
  assert.ok(h.inner.innerHTML.includes('A消息1'));
  assert.ok(!h.inner.innerHTML.includes('B消息301'), '同响应 hubMeta 与快照不一致的列表不得写入');

  // 旧 Hub + 新 World（仅目录 + 连接号）：connectionKey 不一致（同目录重启）应丢弃重取
  const stateOld = stateOf({}, {
    hubPid: 111,
    pets: [
      { petId: 'peta', petName: '甲', updatedAtMs: Date.now(), wakeTier: 'full' },
      { petId: 'petb', petName: '乙', updatedAtMs: Date.now(), wakeTier: 'full' },
    ],
  });
  let armed2 = false;
  let feedCount2 = 0;
  const h2 = makeCtx({
    onInvoke: (method) => {
      if (method === 'snapshot') return structuredClone(stateOld);
      if (method === 'humanFeed') {
        if (!armed2) return { items: structuredClone(feedA), roomKey: 'local:C:/tmp/duo-hub:::', roomKeyKind: 'connection', connectionKey: 'local:C:/tmp/duo-hub:::|pid:111' };
        feedCount2 += 1;
        if (feedCount2 === 1) return { items: structuredClone(feedB), roomKey: 'local:C:/tmp/duo-hub:::', roomKeyKind: 'connection', connectionKey: 'local:C:/tmp/duo-hub:::|pid:222' };
        return { items: structuredClone(feedA), roomKey: 'local:C:/tmp/duo-hub:::', roomKeyKind: 'connection', connectionKey: 'local:C:/tmp/duo-hub:::|pid:111' };
      }
      return undefined;
    },
  });
  panel.panels.main.mount(h2.ctx);
  await flush();
  await flush();
  assert.ok(h2.inner.innerHTML.includes('A消息1'), h2.inner.innerHTML.slice(0,300));
  armed2 = true;
  h2.intervals[0]();
  await flush();
  await flush();
  await flush();
  assert.ok(h2.inner.innerHTML.includes('A消息1'));
  assert.ok(!h2.inner.innerHTML.includes('B消息301'), '同目录连接号不一致的旧列表不得写入');
});

test('面板 0.5.0：同房同代仅进程重连保留草稿、目标与时限，真换房/换代及无完整标记旧端仍隔离', async () => {
  const pets = [
    { petId: 'peta', petName: '甲', updatedAtMs: Date.now(), wakeTier: 'full' },
    { petId: 'petb', petName: '乙', updatedAtMs: Date.now(), wakeTier: 'full' },
  ];
  const feedA = [{ id: 1, originKind: 'pet', originPetId: 'petb', originPetName: '乙', text: 'A消息1', tsLocal: '2026-12-27T20:00:00+08:00' }];
  const feedB = [{ id: 301, originKind: 'pet', originPetId: 'petb', originPetName: '乙', text: 'B消息301', tsLocal: '2026-12-27T20:00:00+08:00' }];
  const mk = (room, pid) => stateOf({}, {
    hubPid: pid,
    hubMeta: { hubUuid: `hub${room}`, roomUuid: room, roomGeneration: 1 },
    pets,
  });
  let cur = mk('A', 111);
  let curFeed = feedA;
  const h = makeCtx({
    onInvoke: (method) => {
      if (method === 'snapshot') return structuredClone(cur);
      if (method === 'humanFeed') return { items: structuredClone(curFeed) };
      return undefined;
    },
  });
  panel.panels.main.mount(h.ctx);
  await flush();
  await flush();
  const inner = h.inner;
  assert.ok(inner.innerHTML.includes('A消息1'));
  clickButton(inner, 'chat-target', { 'data-target': 'petb' });
  await flush();
  typeInto(inner, '同房聊天草稿', 'chat-input');
  typeInto(inner, '同房冰箱贴草稿', 'fridge-input');
  typeInto(inner, 'petb', 'fridge-target');
  typeInto(inner, '24', 'fridge-ttl');
  // 只重启本机 Hub：PID 变化，Hub UUID/房 UUID/代次/成员完全相同
  cur = mk('A', 222);
  h.intervals[0]();
  await flush();
  await flush();
  assert.ok(inner.innerHTML.includes('同房聊天草稿'), '仅 PID 变化不得清空聊天草稿');
  assert.ok(inner.innerHTML.includes('同房冰箱贴草稿'), '仅 PID 变化不得清空冰箱贴草稿');
  const capB = inner.innerHTML.match(/<button[^>]*data-action="chat-target"[^>]*data-target="petb"[^>]*>/);
  assert.ok(capB && capB[0].includes('is-active'), '仅 PID 变化不得丢失有效聊天目标');
  assert.ok(/<option value="petb" selected>/.test(inner.innerHTML), '仅 PID 变化不得丢失有效冰箱贴目标');
  assert.ok(/<option value="24" selected>/.test(inner.innerHTML), '仅 PID 变化不得把 24 小时时限重置为 72');
  // 真正换房仍隔离：B 房空白，返回 A 房恢复自己的草稿与目标
  cur = mk('B', 222);
  curFeed = feedB;
  h.intervals[0]();
  await flush();
  await flush();
  assert.ok(inner.innerHTML.includes('B消息301'));
  assert.ok(!inner.innerHTML.includes('同房聊天草稿') && !inner.innerHTML.includes('同房冰箱贴草稿'), '真正换房不得把 A 房草稿带入 B 房');
  assert.ok(/<option value="all" selected>/.test(inner.innerHTML) && /<option value="72" selected>/.test(inner.innerHTML), '真正换房目标归全员、时限归 72');
  cur = mk('A', 222);
  curFeed = feedA;
  h.intervals[0]();
  await flush();
  await flush();
  assert.ok(inner.innerHTML.includes('同房聊天草稿') && inner.innerHTML.includes('同房冰箱贴草稿'), '返回 A 房应恢复自己的草稿');
  // 同 UUID 换代仍隔离
  cur = stateOf({}, { hubPid: 222, hubMeta: { hubUuid: 'hubA', roomUuid: 'A', roomGeneration: 2 }, pets });
  h.intervals[0]();
  await flush();
  await flush();
  assert.ok(!inner.innerHTML.includes('同房聊天草稿') && !inner.innerHTML.includes('同房冰箱贴草稿'), '同房换代不得沿用旧代草稿');

  // 缺少完整房间标记的旧 Hub：PID 变化按连接身份隔离，不保留草稿
  const old = (pid) => stateOf({}, { hubPid: pid, pets });
  let oldCur = old(111);
  const hOld = makeCtx({
    onInvoke: (method) => {
      if (method === 'snapshot') return structuredClone(oldCur);
      if (method === 'humanFeed') return { items: structuredClone(feedA) };
      return undefined;
    },
  });
  panel.panels.main.mount(hOld.ctx);
  await flush();
  await flush();
  typeInto(hOld.inner, '旧端草稿', 'chat-input');
  hOld.intervals[0]();
  await flush();
  await flush();
  assert.ok(hOld.inner.innerHTML.includes('旧端草稿'));
  oldCur = old(222);
  hOld.intervals[0]();
  await flush();
  await flush();
  assert.ok(!hOld.inner.innerHTML.includes('旧端草稿'), '无完整房间标记的旧端换进程仍应按连接身份隔离');
});

test('面板 0.5.0：connection 类型只带 roomKey 无 connectionKey 时，房间键不同也必须丢弃重取', async () => {
  const pets = [
    { petId: 'peta', petName: '甲', updatedAtMs: Date.now(), wakeTier: 'full' },
    { petId: 'petb', petName: '乙', updatedAtMs: Date.now(), wakeTier: 'full' },
  ];
  const feedA = [{ id: 1, originKind: 'pet', originPetId: 'petb', originPetName: '乙', text: 'A消息1', tsLocal: '2026-12-27T20:00:00+08:00' }];
  const feedB = [{ id: 301, originKind: 'pet', originPetId: 'petb', originPetName: '乙', text: 'B消息301', tsLocal: '2026-12-27T20:00:00+08:00' }];
  const stateCloud = stateOf({
    mode: 'cloud',
    cloudHubUrl: 'http://127.0.0.1:10',
    cloudRoom: { roomId: 'roomA', inviteCode: 'A'.repeat(8), memberCount: 2 },
  }, {
    hubPid: 111,
    hubMeta: { hubUuid: 'hubA', roomUuid: 'roomA', roomGeneration: 1 },
    pets,
  });
  const keyA = 'cloud:roomA:http://127.0.0.1:10:hubA:roomA:1';
  const keyB = 'cloud:roomB:http://127.0.0.1:10:hubB:roomB:1';
  let armed = false;
  let feedCount = 0;
  const h = makeCtx({
    onInvoke: (method) => {
      if (method === 'snapshot') return structuredClone(stateCloud);
      if (method === 'humanFeed') {
        feedCount += 1;
        if (!armed) return { items: structuredClone(feedA), roomKey: keyA, roomKeyKind: 'connection' };
        if (feedCount === 2) return { items: structuredClone(feedB), roomKey: keyB, roomKeyKind: 'connection' };
        return { items: structuredClone(feedA), roomKey: keyA, roomKeyKind: 'connection' };
      }
      return undefined;
    },
  });
  panel.panels.main.mount(h.ctx);
  await flush();
  await flush();
  assert.ok(h.inner.innerHTML.includes('A消息1'));
  armed = true;
  h.intervals[0]();
  await flush();
  await flush();
  await flush();
  assert.ok(h.inner.innerHTML.includes('A消息1'), '房间键不同的 connection 列表应丢弃并重取到 A');
  assert.ok(!h.inner.innerHTML.includes('B消息301'), '仅带 roomKey 的 connection 过时列表不得写入画面');
  assert.ok(feedCount >= 3, '应因房间键不一致重取而非直接采用 B 列表');
});
