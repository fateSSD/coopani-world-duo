import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import pkgMeta from '../package.json' with { type: 'json' };
import panel from '../web/panel-0.2.3.js';

const PANEL_PATH = fileURLToPath(new URL('../' + pkgMeta.cortico.webUiClient, import.meta.url)).replace(/\\/g, '/');

function makeEl(tag = 'div') {
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    value: '',
    textContent: '',
    isConnected: true,
    scrollTop: 0,
    scrollHeight: 100,
    children: [],
    _html: '',
    _listeners: {},
    get innerHTML() {
      return this._html;
    },
    set innerHTML(v) {
      this._html = String(v);
    },
    replaceChildren(...c) {
      this.children = c;
      this._html = '';
    },
    appendChild(c) {
      this.children.push(c);
      return c;
    },
    removeChild(c) {
      this.children = this.children.filter((x) => x !== c);
    },
    addEventListener(type, fn) {
      (this._listeners[type] ||= []).push(fn);
    },
    fire(type, evt) {
      for (const fn of this._listeners[type] || []) fn(evt);
    },
    querySelector(sel) {
      const m = sel.match(/^\[data-role="(.+)"\]$/);
      if (m && this._html.includes(`data-role="${m[1]}"`)) return makeEl('div');
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'button[data-action]') {
        const out = [];
        const re = /data-action="([^"]+)"/g;
        let mm;
        while ((mm = re.exec(this._html))) {
          out.push({
            disabled: false,
            textContent: '',
            isConnected: true,
            getAttribute: (k) => (k === 'data-action' ? mm[1] : null),
          });
        }
        return out;
      }
      return [];
    },
    contains() {
      return false;
    },
    setAttribute() {},
    getAttribute() {
      return null;
    },
  };
  return el;
}

function makeCtx({ feedItems = [], onInvoke = () => {} } = {}) {
  const root = makeEl();
  const inner = makeEl();
  root.replaceChildren(inner);
  const doc = {
    defaultView: { HTMLDetailsElement: class {} },
    activeElement: null,
    createElement: (tag) => makeEl(tag),
    execCommand: () => true,
  };
  Object.defineProperty(root, 'ownerDocument', { value: doc });

  const calls = [];
  const ctx = {
    root,
    language: 'zh',
    signal: { aborted: false },
    timeout: () => 0,
    interval: () => 0,
    invoke: async (method, args) => {
      calls.push({ method, args });
      onInvoke(method, args, calls);
      if (method === 'snapshot') {
        return {
          version: '0.2.2',
          enabled: true,
          mode: 'local',
          myPetId: 'peta',
          myPetName: '小银鱼',
          hubDir: 'C:/tmp/duo-hub',
          snapshot: {
            pets: [
              { petId: 'peta', petName: '小银鱼', updatedAtMs: Date.now(), wakeTier: 'full' },
              { petId: 'petb', petName: '克罗艾', updatedAtMs: Date.now(), wakeTier: 'full' },
            ],
            governance: { burstTurns: 0, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: 0 },
            household: {},
            trip: null,
            recentMessages: [],
          },
        };
      }
      if (method === 'humanFeed') return { items: feedItems };
      if (method === 'humanSay') return { ok: true };
      if (method === 'resetBurst') return { ok: true };
      return {};
    },
  };
  return { ctx, root, calls, get inner() { return root.children[0] || root; } };
}

function flush() {
  return new Promise((r) => setTimeout(r, 0));
}

function clickButton(inner, action, attrs = {}) {
  const btn = {
    disabled: false,
    isConnected: true,
    textContent: '',
    getAttribute: (k) => (k === 'data-action' ? action : attrs[k] ?? null),
  };
  inner.fire('click', { target: { closest: (sel) => (sel === 'button[data-action]' ? btn : null) } });
  return btn;
}

function typeInto(inner, value) {
  inner.fire('input', {
    target: {
      value,
      getAttribute: (k) => (k === 'data-role' ? 'chat-input' : null),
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

test('面板 0.2.2：无头 DOM 实测目标胶囊切换、Enter 发送调用 humanSay RPC、对话流渲染', async () => {
  const feedItems = [
    { id: 1, originKind: 'human', originPetId: 'human', originPetName: '主人', targetPetId: '', text: '你们俩一起喝下午茶吧', tsLocal: '2026-12-15T20:00:00+08:00' },
    { id: 2, originKind: 'pet', originPetId: 'petb', originPetName: '克罗艾', targetPetId: 'peta', text: '我来啦，带了小饼干', tsLocal: '2026-12-15T20:00:05+08:00' },
  ];
  const h = makeCtx({ feedItems });
  assert.ok(PANEL_PATH.endsWith('web/panel-0.2.3.js'));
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
    if (method === 'snapshot') {
      return {
        version: '0.2.2', enabled: true, mode: 'local', myPetId: 'peta', myPetName: '小银鱼', hubDir: 'x',
        snapshot: {
          pets: [
            { petId: 'peta', petName: '小银鱼', updatedAtMs: Date.now(), wakeTier: 'full' },
            { petId: 'petb', petName: '克罗艾', updatedAtMs: Date.now(), wakeTier: 'full' },
          ],
          governance: { burstTurns: 0, maxBurstTurns: 4, dailyCounts: {}, dailyChatCap: 40, cooldownUntilMs: 0 },
          household: {}, trip: null, recentMessages: [],
        },
      };
    }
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
