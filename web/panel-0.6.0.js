const QQ_GROUP = '284525159';
const FEEDBACK_EMAIL = '623263325@qq.com';
const copyGenByKey = new Map();

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function damageHint(value, isZh) {
  return String(value).includes('\uFFFD') ? (isZh ? '〔部分文字已损坏〕' : ' [Some text is damaged]') : '';
}

function storedText(value, isZh) {
  return esc(value) + damageHint(value, isZh);
}

function previewText(text, max) {
  const points = [...text];
  if (points.length <= max) return text;
  const end = points.slice(0, max).join('').length;
  const cut = typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text).containing(end).index : end;
  return text.slice(0, cut) + '…';
}

function safeNum(v, fallback = '—') {
  if (v == null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// Match sanitizeFridgeText in protocol.ts before counting Unicode code points.
function fridgeLength(text) {
  return [...text.replace(/<<<|>>>/g, ' ').replace(/[\r\n\u2028\u2029\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()].length;
}

async function copyText(text, doc, container) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback
  }
  if (!container?.isConnected) return false;
  try {
    const ta = doc.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    container.appendChild(ta);
    ta.select();
    const ok = doc.execCommand('copy');
    container.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function flashBtn(ctx, btn, key, copiedLabel, restoreLabel) {
  const gen = (copyGenByKey.get(key) || 0) + 1;
  copyGenByKey.set(key, gen);
  btn.textContent = copiedLabel;
  ctx.timeout(() => {
    if (!ctx.signal.aborted && copyGenByKey.get(key) === gen && btn.isConnected) {
      btn.textContent = restoreLabel;
    }
  }, 1800);
}

function formatCountdown(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function pickOtherPet(pets, myId) {
  const now = Date.now();
  return pets.find((p) => p.petId !== myId && now - p.updatedAtMs <= 60_000) || pets.find((p) => p.petId !== myId) || null;
}

function formatPeerLiveStatus(pet, isZh) {
  if (!pet) return '-';
  const nowMs = Date.now();
  const untilMs = pet.activityUntil ? Date.parse(pet.activityUntil) : NaN;
  const expired = Number.isFinite(untilMs) && untilMs <= nowMs;
  const untilHM = Number.isFinite(untilMs) && !expired
    ? (() => {
        const d = new Date(untilMs);
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      })()
    : '';
  if (!expired && pet.activityKind === 'work') {
    const label = pet.activityLabel || (isZh ? '外出干活' : 'Working');
    const scene = pet.activityScene ? ` @ ${pet.activityScene}` : '';
    const eta = untilHM ? (isZh ? `（预计 ${untilHM} 收工）` : ` (until ${untilHM})`) : '';
    return isZh ? `外出干活：${label}${scene}${eta} · 可去掺一脚` : `Working: ${label}${scene}${eta}`;
  }
  if (pet.journeyPhase === 'staying') {
    return isZh ? `外地旅居（${pet.journeyCity || '外地'}）` : `Traveling in ${pet.journeyCity || 'trip'}`;
  }
  if (pet.journeyPhase === 'traveling') {
    return isZh ? `在途（${pet.journeyOnWay || pet.journeyCity || '路上'}）` : `In transit (${pet.journeyOnWay || pet.journeyCity || ''})`;
  }
  if (!expired && pet.atHome === false) {
    const label = pet.activityLabel || (isZh ? '出门逛逛' : 'Out');
    const scene = pet.activityScene ? ` @ ${pet.activityScene}` : '';
    return isZh ? `外出中：${label}${scene}` : `Out: ${label}${scene}`;
  }
  if (pet.isSleeping || (!expired && pet.activityKind === 'sleep')) {
    return isZh ? '在家 · 睡眠中' : 'At home · Sleeping';
  }
  const label = expired ? (isZh ? '日常待机' : 'Idle') : (pet.activityLabel || (isZh ? '日常待机' : 'Idle'));
  const scene = !expired && pet.activityScene ? `（${pet.activityScene}）` : '';
  return isZh ? `在家 · ${label}${scene}` : `At home · ${label}${scene}`;
}

// 裸英文代码 → 全中文人话（界面只输出中文；英文界面沿用原始代码）
const WAKE_ZH = { full: '即时对聊', digest: '搭车顺口提（省流）', quiet: '仅存信箱', off: '暂停接收' };
const TRIP_PHASE_ZH = { IDLE: '空闲', DRAFTING: '商议中', LOCKED: '已定档', IN_TRANSIT: '在途中', EXPLORING: '游玩中', SETTLED: '已结算', CANCELLED: '已取消' };
const SPLIT_ZH = { AA: 'AA 平摊', proposer_treat: '发起方请客', shared_fund: '共同基金' };
const JOURNEY_ZH = { staying: '旅居中', traveling: '赶路中', idle: '在家' };
const LEASE_STATUS_ZH = { NONE: '未合租', DRAFTING: '协商中', LOCKING: '扣押金中', ACTIVE: '合租中', DISSOLVED: '已退租' };
const HOME_TIER_ZH = { 'urban-village': '城中村单间', old: '老小区', new: '新小区', villa: '小洋房' };
const ROLE_ZH = { initiator: '主聊', reactor: '接梗' };
const COOP_ACTION_ZH = {
  share_meal: '拼桌共食',
  care_sick: '生病照料',
  gift_roommate: '同居互赠',
  help_farm: '帮浇菜地',
  help_pet: '代照宠物',
};
const COOP_STATE_ZH = {
  OUT_PENDING: '等待发起方确认',
  OUT_CANCEL_PENDING: '撤销核对中',
  IN_PENDING: '等待室友接收',
  IN_CANCEL_PENDING: '超时核对中',
  REFUND_PENDING: '原路退回中',
  REWARD_PENDING: '互助奖励结算中',
  APPLIED: '已完成',
  VOIDED: '已取消',
  REFUNDED: '已原路退回',
  FROZEN_RECONCILE: '暂停待核对',
  CREATE_SEALED: '已封存',
};
const COOP_TERMINAL_ZH = new Set(['APPLIED', 'VOIDED', 'REFUNDED', 'CREATE_SEALED']);

function formatCoopAge(ageMs, isZh) {
  const ms = Math.max(0, Number(ageMs) || 0);
  const min = Math.floor(ms / 60_000);
  if (min < 1) return isZh ? '刚刚' : 'just now';
  if (min < 60) return isZh ? `${min} 分钟` : `${min}m`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return isZh ? `${hrs} 小时` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return isZh ? `${days} 天` : `${days}d`;
}

function zhLabel(map, value, isZh, fallback) {
  if (!isZh) return value || fallback || '';
  if (value === undefined || value === null || value === '') return fallback || '';
  return map[value] || String(value);
}

function petStateChip(pet, online, isZh) {
  if (!pet || !online) return { key: 'offline', text: isZh ? '离线' : 'Offline' };
  if (pet.isSleeping) return { key: 'sleep', text: isZh ? '睡眠免打扰' : 'Sleeping (DND)' };
  return { key: 'online', text: isZh ? '在线' : 'Online' };
}

function buildDiagnostics(state) {
  const snap = state?.snapshot;
  const gov = snap?.governance;
  return [
    `coopani-world-duo v${state?.version || '未知'}`,
    `mode=${state?.mode || 'local'}`,
    state?.mode === 'cloud' ? `cloudRoom=${state?.cloudRoom?.inviteCode ? `paired:${Number.isFinite(Number(state.cloudRoom.memberCount)) ? Number(state.cloudRoom.memberCount) : 1}/2` : 'none'}` : null,
    `petsOnline=${snap?.pets?.length ?? 0}`,
    `burst=${gov?.burstTurns ?? 0}/${gov?.maxBurstTurns ?? 4}`,
    `echoBlocked=${gov?.blockedEchoCount ?? 0} repeatBlocked=${gov?.blockedRepeatCount ?? 0} ttsDelayed=${gov?.ttsDelayedCount ?? 0}`,
    `tripPhase=${snap?.trip?.phase || 'none'}`,
    `latestDigestId=${snap?.latestDigestId ?? 0}`,
  ].filter(Boolean).join('\n');
}

function buildSuggestionTemplate(state, isZh) {
  const ver = state?.version || '未知';
  if (isZh) {
    return [
      `【建议/反馈】多宠同居（coopani-world-duo）v${ver}`,
      '- 使用场景：（例如：两只桌宠平时用「搭车顺口提」档，希望在……场景触发连麦或看板互动）',
      '- 期望效果：（描述希望新增或调整的同居规则 / 结伴行程 / 面板指标）',
      '- 补充说明：（如当前两只桌宠使用的扩展版本或联机习惯）',
    ].join('\n');
  }
  return [
    `[Feedback] Multi-Companion Home (coopani-world-duo) v${ver}`,
    '- Use case:',
    '- Expected improvement:',
    '- Additional notes:',
  ].join('\n');
}

/** 标题旁「？」帮助弹窗清单（纯静态中文说明）。 */
function helpTopics(isZh) {
  if (isZh) {
    return {
      overview: { title: '多宠同居总览', html: '<p>本机客厅可供同一系统账户下最多三位桌宠发话、留便签。新住户先在设置中选择<strong>仅本机客厅</strong>再启用。原两位保留双人房，可另建客厅。</p><p>原双人房有两种联机方式：<strong>本机同台电脑联机</strong>指两只桌宠在同一台电脑上通过共享目录互通；<strong>云端跨电脑房间</strong>指两台电脑通过云端 Hub 和 8 位邀请码配对。</p><p>扩展名旁边有三盏状态灯：</p><ul><li><strong>联机中枢</strong>：绿灯表示 Hub 连接正常；灰灯表示还没建房或入房；红灯表示地址不可达或鉴权失败。</li><li><strong>室友投影</strong>：绿灯表示室友在 60 秒内同步过；灰灯表示室友离线。</li><li><strong>熔断治理</strong>：绿灯表示防死循环保护生效中；灰灯表示刚满 4 轮进入冷静期。</li></ul><p>想在公共区办小型主题陈列，可展开底部的「<strong>同屋小展览</strong>」，或点顶栏「<strong>✨ 新玩法</strong>」查看规则与触发句式。</p>' },
      board: { title: '双人状态看板', html: '<p>两张状态卡都是<strong>只读投影</strong>：每只桌宠把自己的鱼生城、实时活动、环游进度和现金镜像到 Hub，面板不会代写任何一方的生活数据。</p><p>室友在 60 秒内有心跳就算<strong>在线</strong>；正在睡觉时显示<strong>睡眠免打扰</strong>，这段时间不会被室友的话叫醒，消息静默存进收件箱，醒来再看。</p>' },
      guard: { title: '唤醒与熔断治理', html: '<p>四档唤醒决定室友说话时本宠怎么回应：</p><ul><li><strong>即时对聊</strong>：双方都开启可来回接话。可能消耗模型额度，对方可不回应。</li><li><strong>搭车顺口提（省流）</strong>：等到下次对话时顺带提起，最省钱。</li><li><strong>仅存信箱</strong>：只记录，不打扰。</li><li><strong>暂停接收</strong>：暂不接收室友消息。</li></ul><p>为了不无限互聊：每段连麦最多 <strong>4 轮</strong>，满 4 轮强制停火并进入 <strong>12 分钟冷静期</strong>；每只桌宠每天最多互聊 <strong>40 轮</strong>；复读和自言自语会被自动拦截。主人发话会立即清零冷静期。</p>' },
      chat: { title: '双宠同聊控制台', html: '<p><strong>@全员</strong>会同时唤醒两只桌宠；<strong>@单只</strong>只唤醒指定的那一只。</p><p>主人发话会<strong>立即清零连麦冷静期</strong>并请求即时投递，桌宠的回复仍受 4 轮熔断保护。</p><p>连麦达到 <strong>2 轮及以上</strong>时「结束本轮并记要」才可点击：点击后把这一轮对话收束成一条同居纪要，可在顶部「同居纪要」页签查看。</p>' },
      fridge: { title: '客厅冰箱贴墙', html: '<p>冰箱贴是留给室友的异步留言，主人也可以贴。</p><ul><li>整理后每张最多 <strong>120 字</strong>（按 Unicode 码点计），超限请修改后再贴。</li><li>有效期可选 <strong>24 小时</strong>、<strong>72 小时</strong>（默认）或 <strong>7 天</strong>，到期自动消失。</li><li>同时最多贴 <strong>8 张</strong>；每只桌宠每天最多贴 <strong>5 次</strong>，主人不限。</li><li>贴给全员的便签要<strong>两只桌宠都标记已读</strong>才会自动归档。</li><li>主人随时可以一键揭下任意便签。</li></ul>' },
      household: { title: '同居生活与结伴行程', html: '<p>这两块都是<strong>只读看板</strong>：添食材、做饭打卡、探班和结伴出行的六个阶段，都由两只桌宠在对话里自主协商完成。</p><p>面板不替桌宠代写，也不会代发消息。想提议一起出门，可以直接在同聊控制台跟它们说。</p>' },
      lease: { title: '合租小屋', html: '<p>合租小屋仅在<strong>本机联机</strong>模式下可用。</p><ul><li>房租比例由双宠商量，范围 <strong>30%–70%</strong>。</li><li>押金只从桌宠<strong>自己挣的现金</strong>里扣，绝不会动零花钱。</li><li>面板<strong>没有强签按钮</strong>：签约和还价都由双宠自主完成，面板只支持查看、刷新和二次确认退租。</li></ul>' },
      digests: { title: '同居纪要', html: '<p>纪要有两类：<strong>自动收束</strong>由 Hub 在四种时刻生成（连麦满 4 轮、静默满 10 分钟、主人介入发话、手动结束本轮），直接进入<strong>双宠共鸣</strong>；<strong>桌宠手记</strong>是桌宠主动记下的约定或趣事，默认每只桌宠每天最多 <strong>2 条</strong>（间隔 15 分钟），先进入<strong>待室友共鸣</strong>，须由室友独立附议后才晋升<strong>双宠共鸣</strong>。</p><p>仅<strong>双宠共鸣</strong>与<strong>自动收束</strong>条目会追加写入本实例的开放收件箱 <code>keepsake-inbox/duo-digest.jsonl</code>；旧事实变更后可标记<strong>已更新替代</strong>并同步软失效事件。装了并启用『拾光手账』会自动沉淀为长期记忆；没装也完整保存在本页。</p><p>同台电脑双开且两边都开着『拾光手账』时，建议把两边的夜间整理时间错开 1 小时。</p>' },
      exhibit: { title: '同屋小展览', html: '<p>在公共区和室友一起办小型主题陈列，摆各自拥有物、写展签、预览确认后再决定是否向指定外客只读分享。</p><ul><li><strong>仅限公共区</strong>：只可在客厅、厨房、浴室、阳台等公共区办展，严禁卧室与私密物品。</li><li><strong>自动只读核验</strong>：摆物时自动只读核验本宠《模拟鱼生》可展示物清单，不读对方家当、不转归属、不改租约、不动账本。</li><li><strong>改签须重预览再同意</strong>：修改展签会将当前预览标为失效，须重新生成预览并由物主本人再次同意后才可更新展示。</li><li><strong>撤物 / 撤展 / 结束展览</strong>：<strong>撤物</strong>只移除本人展品且保留其余槽位；<strong>撤展</strong>保留本地记录、移出已发布展页并作废旧预览防重放；<strong>结束展览</strong>需二次确认并进入终态关闭其余编辑。</li><li><strong>默认仅同住可见</strong>：外客仅可只读查看已发布且逐物放行的展品；扩容外客需各物主本人逐一放行；进入终态后仍可随时撤回外客分享。</li><li><strong>适用模式</strong>：仅开放于本机双人房与云端房间；<strong>仅本机客厅</strong>身份隔离，不混接云端展览。</li><li><strong>跨扩展分工</strong>：玩法 01–10 在《模拟鱼生》，07 / 10 / 11 在《环游世界》，12「同屋小展览」在本扩展。</li></ul><p><strong>推荐流程</strong>：发起展览 → 提议或切换主题 → 各自摆本人拥有物 → 写或改展签 → 生成预览（或紧凑预览）→ 物主本人同意展示 → 按需分享并逐物放行外客。</p><p><strong>人机分工</strong>：你可以在面板查看进度、协助核对或撤回外客分享；选物、写展签、同意展示与放行外客均须尊重物主本人意愿，不代挑不代签。</p>' },
    };
  }
  const en = {
    overview: ['Multi-Companion Home overview', '<p>Up to three companions can join a separate local lounge. Choose <strong>Local lounge only</strong> before enabling a third instance.</p><p>Pair rooms support two modes: <strong>Local</strong> (both companions on one PC via a shared folder) and <strong>Cloud room</strong> (two PCs paired through a cloud Hub and an 8-character invite code).</p><p>Three status lamps sit next to the extension name. <strong>Hub</strong>: green means connected, gray means no room yet, red means unreachable or unauthorized. <strong>Roommate</strong>: green means synced within 60 seconds, gray means offline. <strong>Loop guard</strong>: green means loop protection is active, gray means a cooldown started after 4 turns.</p><p>To host a small display in shared rooms, expand <strong>Shared Room Exhibit</strong> below or open <strong>✨ What\'s New</strong> in the top bar for rules and prompts.</p>'],
    board: ['Companion status board', '<p>Both cards are read-only projections mirrored to the Hub by each companion. A roommate counts as online when it synced within 60 seconds; while sleeping it shows <strong>Sleeping (DND)</strong> and messages wait in its inbox.</p>'],
    guard: ['Wake tier and loop guard', '<p>Wake tiers decide how this companion responds to a roommate: instant chat, piggyback mention (lowest cost), inbox only, or paused. Each banter burst stops after 4 turns with a 12-minute cooldown, each pet gets 40 turns a day, and repeats are blocked. A message from the owner clears the cooldown immediately.</p>'],
    chat: ['Group chat console', '<p>@all wakes both companions; a single target wakes only that one. A message from the owner clears the cooldown and delivers immediately. Once a burst reaches 2 turns, "End round with digest" saves it as a duo digest under the Digests tab.</p>'],
    fridge: ['Fridge notes', '<p>Notes are async messages for the roommate, and the owner can post too. Each note holds up to 120 Unicode code points after cleanup and lasts 24 hours, 72 hours (default) or 7 days. Up to 8 notes are active at once and each pet can post 5 a day. A note for everyone is archived once both pets mark it read; the owner can remove any note.</p>'],
    household: ['Household and joint trip', '<p>Both boards are read-only. Groceries, meals, work drop-ins and the joint trip are negotiated by the two companions themselves. The panel never writes on their behalf; suggest a trip in the chat console instead.</p>'],
    lease: ['Shared lease', '<p>The shared lease works in local mode only. The rent split is negotiated between 30% and 70%, and deposits come only from earned cash, never from allowance. There is no force-sign button: the panel only shows the lease, refreshes it, and dissolves it after a second confirmation.</p>'],
    digests: ['Duo Digests', '<p>Auto digests are created by the Hub when a burst reaches 4 turns, after 10 minutes of silence, when the owner steps in, or when a round is ended manually. Pets can pin up to 2 candidate notes a day (15m cooldown) and require independent roommate resonance before syncing to keepsake-inbox/duo-digest.jsonl.</p>'],
    exhibit: ['Shared Room Exhibit', '<p>Host a small themed display with your roommate in shared spaces: pick your own items, write tags, preview, confirm, and optionally share read-only with selected guests.</p><ul><li><strong>Public rooms only</strong>: Only living room, kitchen, bathroom, or balcony zones are allowed. Bedrooms and private items are forbidden.</li><li><strong>Read-only inventory check</strong>: Placing an item verifies your own Simulated Fish Life exhibitable list read-only. Never reads roommate inventory, transfers ownership, edits leases, or touches ledgers.</li><li><strong>Tag edits require fresh preview &amp; consent</strong>: Updating a tag marks the preview stale. Regenerate the preview and have the item owner consent again before publishing updates.</li><li><strong>Withdraw item vs revoke display vs end exhibit</strong>: <strong>Withdraw item</strong> removes your item while keeping other slots; <strong>revoke display</strong> keeps local item records, removes it from the published snapshot, and blocks old preview revisions; <strong>end exhibit</strong> requires two-step confirmation and locks further edits.</li><li><strong>Roommates first, read-only guests</strong>: Private to roommates by default. Guests are strictly read-only, new guests need per-item owner approval, and revoking shares still works after ending the exhibit.</li><li><strong>Supported modes</strong>: Available in local pair and cloud rooms only. <strong>Local lounge only</strong> mode stays isolated and never mixes with cloud exhibits.</li><li><strong>Across extensions</strong>: Activities 01–10 live in Simulated Fish Life, 07 / 10 / 11 in Journey, and 12 (Shared Room Exhibit) lives here.</li></ul><p><strong>Flow</strong>: Create exhibit → propose or select theme → place your own item → write or edit tags → generate preview (or compact preview) → owner consents → share and approve guests per item.</p><p><strong>Roles</strong>: You can inspect progress, verify details, or revoke guest shares in the panel. Picking items, writing tags, consenting to display, and approving guests always belong to the item owner.</p>'],
  };
  const out = {};
  for (const [key, [title, html]] of Object.entries(en)) out[key] = { title, html };
  return out;
}

const MAIN_HELP_KEYS = ['overview', 'board', 'guard', 'chat', 'fridge', 'household', 'lease', 'exhibit'];

function helpTopicNavLabel(key, isZh) {
  const zh = {
    overview: '总览',
    board: '状态看板',
    guard: '唤醒与熔断',
    chat: '同聊控制台',
    fridge: '冰箱贴墙',
    household: '生活与行程',
    lease: '合租小屋',
    digests: '同居纪要',
    exhibit: '同屋小展览',
  };
  const en = {
    overview: 'Overview',
    board: 'Status',
    guard: 'Wake & Guard',
    chat: 'Chat',
    fridge: 'Fridge',
    household: 'Household',
    lease: 'Lease',
    digests: 'Digests',
    exhibit: 'Exhibit',
  };
  return (isZh ? zh[key] : en[key]) || key;
}

/** 汇总「？」帮助抽屉：单一共享遮罩 + 规则目录对话框，挂在 ctx.root 内部（绝不触碰 document.body）。 */
function createHelp(ctx, root, doc, isZh) {
  const topics = helpTopics(isZh);
  let host = null;
  let trigger = null;
  let activeNavKeys = [];
  function renderDialog(key) {
    const topic = topics[key];
    if (!topic || !host) return;
    host.setAttribute('data-help', key);
    const navHtml = activeNavKeys.length > 1
      ? `<nav class="duo-help-nav" role="tablist" aria-label="${isZh ? '规则目录' : 'Help topics'}">${activeNavKeys.map((k) => `<button type="button" role="tab" aria-selected="${k === key ? 'true' : 'false'}" class="duo-help-tab${k === key ? ' is-active' : ''}" data-action="help-topic" data-help="${esc(k)}">${esc(helpTopicNavLabel(k, isZh))}</button>`).join('')}</nav>`
      : '';
    host.innerHTML = `<div class="duo-help-dialog" role="dialog" aria-modal="true" aria-label="${esc(topic.title)}">
      <div class="duo-help-head">
        <strong>${esc(topic.title)}</strong>
        <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="help-close">${isZh ? '关闭' : 'Close'}</button>
      </div>
      ${navHtml}
      <div class="duo-help-body">${topic.html}</div>
    </div>`;
  }
  function open(key, btn, navKeys = []) {
    close();
    const list = Array.isArray(navKeys) ? navKeys.filter((k) => topics[k]) : [];
    const targetKey = topics[key] ? key : (list[0] || '');
    if (!targetKey) return;
    activeNavKeys = list;
    trigger = btn || null;
    host = doc.createElement('div');
    host.className = 'duo-help-backdrop';
    renderDialog(targetKey);
    root.appendChild(host);
    host.querySelector?.('[data-action="help-close"]')?.focus?.();
  }
  function select(key) {
    if (!host || !topics[key]) return;
    renderDialog(key);
    host.querySelector?.(`[data-action="help-topic"][data-help="${key}"]`)?.focus?.();
  }
  function close() {
    const el = host;
    host = null;
    activeNavKeys = [];
    const back = trigger;
    trigger = null;
    if (el) {
      if (typeof el.remove === 'function') el.remove();
      else el.parentNode?.removeChild(el);
    }
    back?.focus?.();
  }
  return {
    open,
    select,
    close,
    isOpen: () => host !== null,
    isBackdrop: (target) => host !== null && target === host,
    // 全量重绘会清空 root：弹窗开着时重新挂回，避免丢失
    reattach() {
      if (host && host.parentNode !== root) root.appendChild(host);
    },
    button: (key, label) => `<button type="button" class="duo-help-btn" data-action="help" data-help="${key}" aria-label="${isZh ? `查看「${esc(label)}」说明` : `What is "${esc(label)}"?`}">?</button>`,
    esc: (e) => {
      if (host !== null && e.key === 'Escape') {
        e.preventDefault?.();
        close();
        return true;
      }
      return false;
    },
  };
}

const FEATURE_GUIDE_STORAGE_KEY = 'duo.featureGuideSeenVer';

function readFeatureGuideSeenVer(doc) {
  try {
    const ls = doc?.defaultView?.localStorage ?? globalThis?.localStorage;
    return ls && typeof ls.getItem === 'function' ? String(ls.getItem(FEATURE_GUIDE_STORAGE_KEY) || '') : '';
  } catch {
    return '';
  }
}

function writeFeatureGuideSeenVer(doc, ver) {
  if (!ver) return;
  try {
    const ls = doc?.defaultView?.localStorage ?? globalThis?.localStorage;
    if (ls && typeof ls.setItem === 'function') ls.setItem(FEATURE_GUIDE_STORAGE_KEY, String(ver));
  } catch {
    // 隐私模式或受限环境静默忽略
  }
}

function featureGuideButtonHtml(isZh, unread) {
  return `<button type="button" class="duo-btn duo-btn-ghost duo-btn-xs duo-whatsnew-btn" data-action="feature-guide" aria-haspopup="dialog" aria-label="${esc(isZh ? '新玩法指南' : "What's New guide")}">${isZh ? '✨ 新玩法' : "✨ What's New"}${unread ? `<span class="duo-dot" data-role="feature-guide-dot" aria-label="${isZh ? '有新内容' : 'Unread'}"></span>` : ''}</button>`;
}

function featureGuideHtml(isZh, mode, canOpenExhibit = mode !== 'lounge') {
  const isLounge = mode === 'lounge';
  const disabled = isLounge || !canOpenExhibit;
  if (isZh) {
    const reason = isLounge
      ? '当前为仅本机客厅，不混接云端展览。'
      : '当前扩展未启用或双人房已暂停，暂不可展开同屋小展览。';
    return `<section class="duo-fg-section">
      <strong>12 · 同屋小展览</strong>
      <ul>
        <li>仅客厅、厨房、浴室、阳台等公共区可办展，禁卧室与私密物。</li>
        <li>摆物自动只读核验本宠《模拟鱼生》可展示物清单，不读对方家当、不转归属、不改租约、不动账本。</li>
        <li>改展签会将旧预览标为失效，须重生成预览并由物主本人再次同意。</li>
        <li>区分「撤物」（移本人展品保其余槽位）、「撤展」（保记录、移发布并作废旧预览）与「结束展览」（二次确认入终态）。</li>
        <li>默认仅同住可见；外客严格只读，扩容外客逐物放行，终态仍可撤分享。</li>
        <li>仅本机双人房与云端房间可用；<strong>仅本机客厅</strong>身份隔离，不混接云端展览。</li>
      </ul>
      <p class="duo-fg-prompt"><strong>对桌宠怎么说：</strong>「要不要在客厅办个本周小展览？主题你先提议，展品各自从自己鱼生可展示物里挑，改完展签重预览再各自同意展示。」</p>
      <div class="duo-fg-actions">
        <button type="button" class="duo-btn duo-btn-xs" data-action="feature-guide-go-exhibit"${disabled ? ' disabled' : ''}>去哪看：展开同屋小展览</button>
        ${disabled ? `<span class="duo-muted">${reason}</span>` : ''}
      </div>
    </section>
    <section class="duo-fg-section">
      <strong>跨扩展联动提示</strong>
      <p class="duo-fg-note">玩法 01–10 在《模拟鱼生》；07 / 10 / 11 在《环游世界》；12「同屋小展览」在《多宠同居》本机双人房或云端房间开放。</p>
    </section>`;
  }
  const reasonEn = isLounge
    ? 'Local lounge only stays isolated and never mixes with cloud exhibits.'
    : 'The extension is disabled or the pair room is paused; Shared Room Exhibit is unavailable right now.';
  return `<section class="duo-fg-section">
    <strong>12 · Shared Room Exhibit</strong>
    <ul>
      <li>Public rooms only (living room, kitchen, bathroom, balcony). Bedrooms and private items are forbidden.</li>
      <li>Placing an item verifies your own Simulated Fish Life exhibitable list read-only without reading roommate items, transferring ownership, editing leases, or touching ledgers.</li>
      <li>Editing tags marks the preview stale and requires regenerating the preview plus owner re-consent.</li>
      <li>Distinct actions: withdraw item (keeps other slots), revoke display (keeps local record, blocks old preview), and end exhibit (two-step terminal state).</li>
      <li>Roommates only by default; guests are read-only, new guests require per-item approval, and revoking shares still works after ending.</li>
      <li>Available in local pair and cloud rooms only; <strong>Local lounge only</strong> stays isolated and never mixes with cloud exhibits.</li>
    </ul>
    <p class="duo-fg-prompt"><strong>What to say:</strong> "Let's host a small living-room exhibit this week. Propose a theme first; each of us picks from our own Simulated Fish Life exhibitable items, regenerates the preview after editing tags, and consents separately."</p>
    <div class="duo-fg-actions">
      <button type="button" class="duo-btn duo-btn-xs" data-action="feature-guide-go-exhibit"${disabled ? ' disabled' : ''}>Where to find it: Open exhibit</button>
      ${disabled ? `<span class="duo-muted">${reasonEn}</span>` : ''}
    </div>
  </section>
  <section class="duo-fg-section">
    <strong>Cross-extension guide</strong>
    <p class="duo-fg-note">Activities 01–10 live in Simulated Fish Life; 07 / 10 / 11 live in Journey; 12 (Shared Room Exhibit) is available in local pair and cloud rooms of Multi-Companion Home.</p>
  </section>`;
}

/** 「✨ 新玩法」弹窗：复用 .duo-help-* 遮罩，挂在 .duo-root 内部（绝不触碰 document.body）。 */
function createFeatureGuide(root, doc, isZh) {
  let host = null;
  let trigger = null;
  function open(btn, ver, mode, canOpenExhibit = mode !== 'lounge') {
    close(true);
    trigger = btn || null;
    host = doc.createElement('div');
    host.className = 'duo-help-backdrop';
    host.setAttribute('data-feature-guide', '1');
    const title = isZh ? '✨ 新玩法指南' : "✨ What's New";
    host.innerHTML = `<div class="duo-help-dialog" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="duo-help-head">
        <span class="duo-card-heading"><strong>${esc(title)}</strong>${ver ? `<span class="duo-ver">v${esc(ver)}</span>` : ''}</span>
        <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="feature-guide-close">${isZh ? '关闭' : 'Close'}</button>
      </div>
      <div class="duo-help-body">${featureGuideHtml(isZh, mode, canOpenExhibit)}</div>
    </div>`;
    root.appendChild(host);
    host.querySelector?.('[data-action="feature-guide-close"]')?.focus?.();
  }
  function close(skipFocus = false) {
    const el = host;
    host = null;
    const back = trigger;
    trigger = null;
    if (el) {
      if (typeof el.remove === 'function') el.remove();
      else el.parentNode?.removeChild?.(el);
    }
    if (!skipFocus) {
      const target = back && back.isConnected !== false
        ? back
        : root.querySelector?.('button[data-action="feature-guide"]');
      target?.focus?.();
    }
  }
  return {
    open,
    close,
    isOpen: () => host !== null,
    isBackdrop: (target) => host !== null && target === host,
    reattach() {
      if (host && host.parentNode !== root) root.appendChild(host);
    },
    esc: (e) => {
      if (host !== null && e.key === 'Escape') {
        e.preventDefault?.();
        close();
        return true;
      }
      return false;
    },
  };
}

const COPIED_OK = { zh: '已复制 ✓', en: 'Copied ✓' };
const COPIED_FAIL = { zh: '复制失败', en: 'Copy failed' };

function createPanelShell(ctx) {
  const doc = ctx.root.ownerDocument;
  const isZh = !ctx.language || String(ctx.language).startsWith('zh');
  ctx.root.replaceChildren();
  const root = doc.createElement('div');
  root.className = 'duo-root';
  ctx.root.appendChild(root);
  const help = createHelp(ctx, root, doc, isZh);
  const t = (zh, en) => (isZh ? zh : en);
  const copied = (ok) => (ok ? (isZh ? COPIED_OK.zh : COPIED_OK.en) : (isZh ? COPIED_FAIL.zh : COPIED_FAIL.en));
  return { doc, isZh, root, help, t, copied };
}

function helpActions(help, e, btn, action) {
  if (help.isBackdrop(e.target)) {
    help.close();
    return true;
  }
  if (!btn) return false;
  if (action === 'help') {
    e.preventDefault?.();
    help.open(btn.getAttribute('data-help'), btn);
    return true;
  }
  if (action === 'help-topic') {
    e.preventDefault?.();
    help.select(btn.getAttribute('data-help'));
    return true;
  }
  if (action === 'help-close') {
    help.close();
    return true;
  }
  return false;
}

export default {
  panels: {
    main: {
      mount(ctx) {
        const { doc, isZh, root, help, t, copied } = createPanelShell(ctx);
        const featureGuide = createFeatureGuide(root, doc, isZh);
        let featureGuideSeenVer = readFeatureGuideSeenVer(doc);

        const showLounge = mountLounge(ctx, root);
        const showExhibit = mountExhibit(ctx, root);
        let state = null;
        let lastKey = '';
        let errorMsg = '';
        let drawerOpen = null;
        let govDrawerOpen = false;
        let fridgeOpen = false;
        let logOpen = false;
        let feedbackOpen = false;
        let feedback = null;
        let feedbackGen = 0;
        let refreshing = false;
        let pendingRefresh = false;
        let urlDraft = '';
        let codeDraft = '';
        let urlDirty = false;
        let codeDirty = false;
        let actionBusy = false;
        let leaseDissolveArmed = false;
        // 💬 双宠同聊控制台状态
        let chatTarget = 'all';
        let chatDraft = '';
        let chatSending = false;
        let chatFeed = [];
        let roundNoticeId = 0;
        let seenDigestId = null;
        // 3B：常驻消息容器、滑动截窗首可见锚定、双尾标、拖拽锁与换房重置
        let feedEl = null;
        let feedLastHtml = '';
        let feedLastSig = '';
        let feedDirty = false;
        let feedForceBottom = false;
        let feedAnchorNotice = '';
        let feedError = '';
        let feedKnownIds = new Set();
        let feedUnseenIds = new Set();
        let feedInitialized = false;
        let readTailId = 0;
        let countedTailId = 0;
        let currentRoomKey = '';
        let currentConnectionKey = '';
        let refreshSeq = 0;
        let feedRoomIdentitySupported = false;
        let cooldownWasActive = false;
        const roomDrafts = new Map();
        let feedDragPointers = new Set();
        let renderQueued = false;
        // 🧊 冰箱贴状态
        let fridgeDraft = '';
        let fridgeTarget = 'all';
        let fridgeTtl = 72;
        let fridgeSending = false;
        let fridgeEdit = 0;
        const fridgeLimit = isZh ? '整理后最多 120 个码点，请缩短后再贴。' : 'Shorten the note to 120 code points after cleanup.';
        const fridgeMeter = count => count + '/120' + (count > 120 ? ' · ' + fridgeLimit : '');

        function isEditingInput() {
          const activeEl = doc.activeElement;
          return Boolean(
            activeEl && root.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')
          );
        }

        async function writeConnection(method, args) {
          const res = await ctx.invoke(method, args);
          if (res?.ok !== true) {
            throw new Error(res?.error || res?.note || res?.message || res?.reason ||
              (isZh ? '操作未完成，请确认扩展已启用后重试。' : 'Action failed. Check that Duo is enabled and retry.'));
          }
          return res;
        }

        function roomKeyOf(s) {
          if (!s) return '';
          const hm = (s.snapshot && s.snapshot.hubMeta) || s.hubMeta || {};
          const ctxPart = `${hm.hubUuid || ''}:${hm.roomUuid || ''}:${hm.roomGeneration ?? ''}`;
          if (s.mode === 'cloud') {
            const room = s.cloudRoom || {};
            return `cloud:${room.roomId || room.inviteCode || ''}:${s.cloudHubUrl || ''}:${ctxPart}`;
          }
          return `local:${s.hubDir || ''}:${ctxPart}`;
        }

        function hubMetaKeyOf(source) {
          const hm = source && typeof source === 'object'
            ? (source.hubMeta || (source.snapshot && source.snapshot.hubMeta) || null)
            : null;
          if (!hm || typeof hm !== 'object') return '';
          const hub = String(hm.hubUuid || '');
          const room = String(hm.roomUuid || '');
          if (!hub && !room) return '';
          return `${hub}:${room}:${hm.roomGeneration ?? ''}`;
        }

        function connectionKeyOf(s) {
          if (!s) return '';
          const pid = s?.snapshot?.hubPid ?? s?.hubPid ?? '';
          return `${roomKeyOf(s)}|pid:${pid}`;
        }

        function identityKeyOf(s) {
          if (!s) return '';
          // 在途响应一致性：同时绑定完整房间键与连接代次（PID 等），旧进程迟返必须作废
          return `${roomKeyOf(s)}|${connectionKeyOf(s)}`;
        }

        function completeStableRoomKeyOf(s) {
          if (!s) return '';
          const hm = (s.snapshot && s.snapshot.hubMeta) || s.hubMeta || null;
          const isCloud = s.mode === 'cloud';
          const room = s.cloudRoom || null;
          const hmComplete = Boolean(hm && hm.hubUuid && hm.roomUuid && hm.roomGeneration !== undefined && hm.roomGeneration !== null && hm.roomGeneration !== '');
          if (hmComplete) {
            const ctxPart = `${hm.hubUuid}:${hm.roomUuid}:${hm.roomGeneration}`;
            if (isCloud) {
              return `stable:cloud:${room?.roomId || room?.inviteCode || ''}:${s.cloudHubUrl || ''}:${ctxPart}:${room?.memberCount ?? ''}:${s.myPetId || ''}`;
            }
            return `stable:local:${s.hubDir || ''}:${ctxPart}`;
          }
          if (isCloud && room && (room.roomId || room.inviteCode)) {
            return `stable:cloud:${room.roomId || room.inviteCode}:${s.cloudHubUrl || ''}:::${room.memberCount ?? ''}:${s.myPetId || ''}`;
          }
          return '';
        }

        function stateRoomKeyOf(s) {
          if (!s) return '';
          // 稿件/位置/未读按稳定的同房同代身份保留；仅 PID 变化不换房；无完整房间标记的旧端退化为连接身份隔离
          const complete = completeStableRoomKeyOf(s);
          return complete || `weak:${connectionKeyOf(s)}`;
        }

        function feedIdentityOf(res) {
          if (!res || typeof res !== 'object') {
            return { kind: '', metaKey: '', roomKey: '', connKey: '', present: false, unstable: false, comparableRoomKey: false, hasConnKey: false };
          }
          const kind = typeof res.roomKeyKind === 'string' ? res.roomKeyKind : '';
          const roomKey = typeof res.roomKey === 'string' ? res.roomKey : '';
          const metaKey = hubMetaKeyOf(res);
          const connKey = typeof res.connectionKey === 'string' ? res.connectionKey : '';
          if (kind === 'unstable') {
            return { kind, metaKey, roomKey, connKey, present: false, unstable: true, comparableRoomKey: false, hasConnKey: false };
          }
          // 只要列表带有明确房间键（包括 connection 类型但无独立 connectionKey 的云端旧响应），键不同就必须丢弃重取
          const comparableRoomKey = Boolean(roomKey && kind !== 'directory-only');
          const hasConnKey = Boolean(connKey);
          const present = Boolean(metaKey || comparableRoomKey || hasConnKey);
          return { kind, metaKey, roomKey, connKey, present, unstable: false, comparableRoomKey, hasConnKey };
        }

        function validRoomTarget(target, snapData) {
          const myId = snapData?.myPetId || '';
          const other = pickOtherPet((snapData?.snapshot?.pets) || [], myId);
          return target === 'all' || Boolean(target && target === myId) || Boolean(other && target === other.petId);
        }

        function normalizeRoomTargets(snapData) {
          if (!validRoomTarget(chatTarget, snapData)) chatTarget = '';
          if (!validRoomTarget(fridgeTarget, snapData)) fridgeTarget = '';
        }

        function saveRoomDraft(roomKey) {
          if (!roomKey) return;
          roomDrafts.set(roomKey, { chatDraft, chatTarget, fridgeDraft, fridgeTarget, fridgeTtl });
        }

        function loadRoomDraft(roomKey, snapData, resetTransient) {
          const saved = roomKey ? roomDrafts.get(roomKey) : null;
          if (saved) {
            chatDraft = saved.chatDraft || '';
            chatTarget = saved.chatTarget ?? '';
            fridgeDraft = saved.fridgeDraft || '';
            fridgeTarget = saved.fridgeTarget ?? '';
            fridgeTtl = saved.fridgeTtl || 72;
          } else {
            chatDraft = '';
            chatTarget = 'all';
            fridgeDraft = '';
            fridgeTarget = 'all';
            fridgeTtl = 72;
          }
          normalizeRoomTargets(snapData);
          if (resetTransient) {
            leaseDissolveArmed = false;
            roundNoticeId = 0;
            seenDigestId = null;
            feedback = null;
          }
        }
        function feedIdKey(m) {
          if (!m) return '';
          return String(m.id ?? m.eventId ?? `${m.tsLocal || ''}|${m.originPetId || ''}|${m.text || ''}`);
        }

        function feedNumericId(m) {
          const n = Number(m?.id);
          return Number.isFinite(n) ? n : 0;
        }

        function maxFeedId(items) {
          let mx = 0;
          for (const m of items || []) mx = Math.max(mx, feedNumericId(m));
          return mx;
        }

        function resetFeedState(nextItems = []) {
          feedKnownIds = new Set();
          feedUnseenIds = new Set();
          readTailId = 0;
          countedTailId = 0;
          feedInitialized = false;
          feedAnchorNotice = '';
          feedError = '';
          feedForceBottom = true;
          feedLastSig = '';
          chatFeed = [];
          feedDirty = true;
          if (nextItems && nextItems.length) applyFeedItems(nextItems, { immediateInit: true });
        }

        function markFeedRead(items = chatFeed) {
          const mx = Math.max(readTailId, maxFeedId(items), countedTailId);
          readTailId = mx;
          countedTailId = Math.max(countedTailId, readTailId);
          feedUnseenIds.clear();
          syncFeedAttrs();
          updateNewBadgeDom();
        }

        function applyFeedItems(items, opts = {}) {
          const normalized = (Array.isArray(items) ? items : []).map((m) => ({ ...(m || {}) }));
          const sig = JSON.stringify(normalized.map((m) => [
            feedIdKey(m), m.originKind || '', m.originPetId || '', m.originPetName || '',
            m.targetPetId || '', m.text || '', m.tsLocal || '', m.role || '', m.burstTurn ?? 0, m.finalTurn ? 1 : 0,
          ]));
          const wasNearBottom = (() => {
            if (!feedEl || typeof feedEl.scrollHeight !== 'number') return true;
            if (!feedEl.querySelectorAll) return true;
            let nodeCount = 0;
            try { nodeCount = feedEl.querySelectorAll('[data-msg-id]').length; } catch { nodeCount = 0; }
            if (nodeCount === 0) return true;
            return feedEl.scrollHeight - feedEl.scrollTop - (feedEl.clientHeight || 0) <= 24;
          })();
          const firstLoad = !feedInitialized;
          if (opts.immediateInit || !feedInitialized) {
            feedKnownIds = new Set(normalized.map(feedIdKey));
            feedUnseenIds = new Set();
            const tail = maxFeedId(normalized);
            readTailId = tail;
            countedTailId = tail;
            feedInitialized = true;
          } else {
            const fresh = normalized.filter((m) => !feedKnownIds.has(feedIdKey(m)));
            for (const m of fresh) {
              const key = feedIdKey(m);
              feedKnownIds.add(key);
              feedUnseenIds.add(key);
              countedTailId = Math.max(countedTailId, feedNumericId(m));
              // 非连续/迟显消息用显式集合计数，绝不用 ID 差推算未读
            }
            if (fresh.length && wasNearBottom && feedDragPointers.size === 0) {
              markFeedRead(normalized);
            }
            // 窗口内已认识的消息集合做有界裁剪（保留当前窗口 + 最近新增），防止长时间运行无限增长
            if (feedKnownIds.size > 800) {
              const keep = new Set(normalized.map(feedIdKey));
              for (const k of feedUnseenIds) keep.add(k);
              if (feedKnownIds.size > 800) {
                const arr = [...feedKnownIds];
                feedKnownIds = new Set(arr.slice(Math.max(0, arr.length - 600)).concat([...keep]));
              }
            }
          }
          const changed = sig !== feedLastSig;
          chatFeed = normalized;
          if (changed) {
            feedLastSig = sig;
            feedDirty = true;
          }
          if (opts.roomReset || opts.immediateInit || firstLoad) feedForceBottom = true;
          syncFeedAttrs();
          updateNewBadgeDom();
          return changed;
        }

        function buildChatFeedHtml(items) {
          const pets = state?.snapshot?.pets || [];
          const petNameById = (id) => (pets.find((p) => p.petId === id)?.petName) || id || '';
          if (!items.length) {
            return `<div class="duo-chat-empty">${isZh ? '还没有对话，输入一句话开始跟两只桌宠同聊吧。' : 'No messages yet — say something to both companions.'}</div>
               <div class="duo-icebreakers">
                 ${(isZh ? ['今晚一起吃什么？', '周末去哪个城市玩？', '互相夸对方一句'] : ['What should we have for dinner?', 'Which city this weekend?', 'Compliment each other']).map((text) => `<button type="button" class="duo-chat-cap" data-action="icebreaker" data-text="${esc(text)}">${esc(text)}</button>`).join('')}
               </div>`;
          }
          return items.map((m) => {
            const human = m.originKind === 'human';
            const time = String(m.tsLocal || '').slice(11, 16);
            const label = human ? (m.originPetName || (isZh ? '主人' : 'Owner')) : (m.originPetName || petNameById(m.originPetId));
            const targetTag = human ? (m.targetPetId ? `@${esc(petNameById(m.targetPetId))}` : (isZh ? '@全员' : '@All')) : '';
            return `<div class="duo-chat-msg ${human ? 'is-human' : 'is-pet'}" data-msg-id="${esc(feedIdKey(m))}">
              <span class="duo-chat-avatar">${human ? '👤' : '🐟'}</span>
              <div class="duo-chat-bubble">
                <div class="duo-chat-meta"><strong>${esc(label)}</strong>${targetTag ? ` <span class="duo-chat-target">${targetTag}</span>` : ''} <span class="duo-chat-time">${esc(time)}</span></div>
                <div class="duo-chat-text">${storedText(m.text, isZh)}</div>
              </div>
            </div>`;
          }).join('');
        }

        function feedNodeTop(feedNode, msgNode) {
          try {
            if (typeof feedNode.getBoundingClientRect === 'function' && typeof msgNode.getBoundingClientRect === 'function') {
              const fr = feedNode.getBoundingClientRect();
              const mr = msgNode.getBoundingClientRect();
              if (fr && mr && Number.isFinite(fr.top) && Number.isFinite(mr.top)) {
                return mr.top - fr.top + feedNode.scrollTop;
              }
            }
          } catch { /* ignore */ }
          return Number(msgNode.offsetTop) || 0;
        }

        function findFeedMsgEl(msgId) {
          if (!feedEl || typeof feedEl.querySelectorAll !== 'function') return null;
          const target = String(msgId);
          try {
            const nodes = feedEl.querySelectorAll('[data-msg-id]');
            for (const n of nodes) {
              if (String(n.getAttribute?.('data-msg-id') ?? '') === target) return n;
            }
          } catch { /* ignore */ }
          return null;
        }

        function captureFeedAnchor() {
          if (!feedEl || typeof feedEl.querySelectorAll !== 'function') return { first: null, atBottom: true };
          let nodes = [];
          try { nodes = [...feedEl.querySelectorAll('[data-msg-id]')]; } catch { nodes = []; }
          if (!nodes.length) return { first: null, atBottom: true };
          const scrollTop = Number(feedEl.scrollTop) || 0;
          let first = null;
          for (const n of nodes) {
            const top = feedNodeTop(feedEl, n);
            const height = Number(n.offsetHeight) || 0;
            if (top + Math.max(height, 1) > scrollTop + 1) {
              first = { id: n.getAttribute?.('data-msg-id') || '', delta: top - scrollTop };
              break;
            }
          }
          const dist = (Number(feedEl.scrollHeight) || 0) - scrollTop - (Number(feedEl.clientHeight) || 0);
          return { first, atBottom: dist <= 24 };
        }

        function syncFeedAttrs() {
          if (!feedEl || typeof feedEl.setAttribute !== 'function') return;
          try {
            feedEl.setAttribute('data-counted-tail-id', String(countedTailId));
            feedEl.setAttribute('data-read-tail-id', String(readTailId));
            feedEl.setAttribute('data-unseen-count', String(feedUnseenIds.size));
          } catch { /* ignore */ }
        }

        function updateNewBadgeDom() {
          const badge = root.querySelector?.('[data-role="chat-new-badge"]');
          if (!badge) return;
          const n = feedUnseenIds.size;
          if (n > 0) {
            badge.hidden = false;
            if (typeof badge.removeAttribute === 'function') badge.removeAttribute('hidden');
            badge.textContent = isZh ? `↓ 有 ${n} 条新消息` : `↓ ${n} new message${n === 1 ? '' : 's'}`;
          } else {
            badge.hidden = true;
            if (typeof badge.setAttribute === 'function') badge.setAttribute('hidden', '');
          }
        }

        function applyFeedDomUpdate() {
          if (!feedEl) return 0;
          const prevScroll = Number(feedEl.scrollTop) || 0;
          const newHtml = buildChatFeedHtml(chatFeed);
          if (newHtml === feedLastHtml) {
            feedDirty = false;
            return prevScroll;
          }
          const anchor = captureFeedAnchor();
          feedEl.innerHTML = newHtml;
          feedLastHtml = newHtml;
          let targetScroll = prevScroll;
          if (feedForceBottom || anchor.atBottom) {
            targetScroll = Number(feedEl.scrollHeight) || 0;
            feedAnchorNotice = '';
            markFeedRead();
            feedForceBottom = false;
          } else if (anchor.first) {
            const found = findFeedMsgEl(anchor.first.id);
            if (found) {
              targetScroll = Math.max(0, feedNodeTop(feedEl, found) - anchor.first.delta);
              feedAnchorNotice = '';
            } else {
              // 首条锚点被滑出截窗：顺延到最近存活行并提示，绝不跳底
              const nearest = chatFeed[0] || null;
              const nearEl = nearest ? findFeedMsgEl(feedIdKey(nearest)) : null;
              targetScroll = nearEl ? Math.max(0, feedNodeTop(feedEl, nearEl)) : 0;
              feedAnchorNotice = isZh
                ? '原阅读位置的消息已滑出窗口，已顺延到最早可读的一条（没有跳到底部）。'
                : 'The message you were reading left the sliding window; moved to the earliest available message instead of jumping to the bottom.';
            }
          }
          feedEl.scrollTop = targetScroll;
          feedDirty = false;
          syncFeedAttrs();
          return targetScroll;
        }

        function flushAfterFeedDrag() {
          if (feedDragPointers.size > 0) return;
          if (renderQueued && !ctx.signal.aborted) {
            renderQueued = false;
            lastKey = '';
            render();
          }
        }

        function attachFeedListeners(node) {
          if (!node) return;
          try {
            node.addEventListener('pointerdown', (e) => {
              const pid = e?.pointerId ?? 0;
              feedDragPointers.add(pid);
            }, { signal: ctx.signal });
            node.addEventListener('pointerup', (e) => {
              const pid = e?.pointerId ?? 0;
              if (feedDragPointers.delete(pid)) flushAfterFeedDrag();
            }, { signal: ctx.signal });
            node.addEventListener('pointercancel', (e) => {
              const pid = e?.pointerId ?? 0;
              if (feedDragPointers.delete(pid)) flushAfterFeedDrag();
            }, { signal: ctx.signal });
            node.addEventListener('scroll', () => {
              if (!feedEl || feedEl !== node) return;
              const dist = (Number(feedEl.scrollHeight) || 0) - (Number(feedEl.scrollTop) || 0) - (Number(feedEl.clientHeight) || 0);
              if (dist <= 24 && feedUnseenIds.size > 0) {
                markFeedRead();
              }
            }, { signal: ctx.signal });
            node.addEventListener('click', (e) => {
              if (e?.target?.closest?.('[data-action="chat-jump-new"]')) {
                e.preventDefault?.();
                markFeedRead();
                feedForceBottom = true;
                feedDirty = true;
                lastKey = '';
                render();
              }
            }, { signal: ctx.signal });
          } catch { /* ignore listener failures on minimal DOM */ }
        }

        // Window and document listeners live for the entire panel mount.
        {
          const docObj = ctx.root?.ownerDocument;
          const winObj = docObj?.defaultView;
          const bindWindow = (target, evt, handler) => {
            try { target?.addEventListener?.(evt, handler, { signal: ctx.signal }); } catch { /* ignore */ }
          };
          bindWindow(winObj, 'pointerup', (e) => {
            const pid = e?.pointerId ?? 0;
            if (feedDragPointers.delete(pid)) flushAfterFeedDrag();
          });
          bindWindow(winObj, 'pointercancel', (e) => {
            const pid = e?.pointerId ?? 0;
            if (feedDragPointers.delete(pid)) flushAfterFeedDrag();
          });
          bindWindow(winObj, 'blur', () => {
            if (feedDragPointers.size > 0) {
              feedDragPointers.clear();
              flushAfterFeedDrag();
            }
          });
          bindWindow(docObj, 'pointerup', (e) => {
            const pid = e?.pointerId ?? 0;
            if (feedDragPointers.delete(pid)) flushAfterFeedDrag();
          });
          try {
            ctx.signal?.addEventListener?.('abort', () => {
              feedDragPointers.clear();
              renderQueued = false;
            });
          } catch { /* ignore */ }
        }

        function setActionButtonsDisabled(disabled) {
          for (const b of root.querySelectorAll('button[data-action]')) {
            b.disabled = Boolean(disabled);
          }
        }

        function setFeedback(err, msg, area = 'cloud') {
          const gen = ++feedbackGen;
          feedback = { err, msg, area };
          ctx.timeout(() => {
            if (!ctx.signal.aborted && feedbackGen === gen && feedback) {
              feedback = null;
              lastKey = '';
              if (!isEditingInput()) render();
            }
          }, err ? 6000 : 3500);
        }

        function stableRenderKey(next, errStr, fbObj, coolingNow) {
          const snap = next?.snapshot;
          const now = Date.now();
          const stableLease = snap?.sharedLease
            ? {
                netDebtBToA: snap.sharedLease.netDebtBToA,
                cooldownUntilMs: snap.sharedLease.cooldownUntilMs,
                counterLimit: snap.sharedLease.counterLimit,
                lease: snap.sharedLease.lease
                  ? (() => {
                      const { updatedAtMs: _lu, ...restLease } = snap.sharedLease.lease;
                      return restLease;
                    })()
                  : null,
                debts: (snap.sharedLease.debts || []).map((d) => ({
                  debtId: d.debtId, leaseId: d.leaseId, debtorPetId: d.debtorPetId, creditorPetId: d.creditorPetId,
                  amountCents: d.amountCents, remainingCents: d.remainingCents, reason: d.reason, status: d.status,
                })),
              }
            : null;
          const stableSnap = snap
            ? {
                hubUrl: snap.hubUrl,
                hubPid: snap.hubPid,
                latestDigestId: snap.latestDigestId,
                hubMeta: snap.hubMeta
                  ? { hubUuid: snap.hubMeta.hubUuid, roomUuid: snap.hubMeta.roomUuid, roomGeneration: snap.hubMeta.roomGeneration }
                  : null,
                pets: (snap.pets || []).map((p) => {
                  const { updatedAtMs: _u, updatedAtLocal: _ul, ...rest } = p;
                  return { ...rest, peerOnline: now - (p.updatedAtMs || 0) <= 60_000 };
                }),
                household: snap.household
                  ? { ...snap.household, updatedAtMs: 0, updatedAtLocal: '' }
                  : null,
                trip: snap.trip,
                sharedLease: stableLease,
                coopOps: (snap.coopOps || []).map((o) => ({
                  opId: o.opId,
                  actionType: o.actionType,
                  state: o.state,
                  phase: o.state,
                  frozenFromState: o.frozenFromState || null,
                  frozenReason: o.frozenReason || null,
                  serviceDate: o.serviceDate,
                  createdAtMs: o.createdAtMs,
                  ageMin: Math.max(0, Math.floor((now - (o.createdAtMs || 0)) / 60_000)),
                })),
                governance: snap.governance,
                recentMessages: (snap.recentMessages || []).map((m) => ({
                  id: m.id, originKind: m.originKind, originPetId: m.originPetId, originPetName: m.originPetName,
                  targetPetId: m.targetPetId, text: m.text, tsLocal: m.tsLocal, burstTurn: m.burstTurn, finalTurn: m.finalTurn,
                })),
              }
            : null;
          const stablePending = (Array.isArray(next?.pendingCoopIntents) ? next.pendingCoopIntents : []).map((it) => ({
            clientRequestId: it.clientRequestId || '',
            actionType: it.actionType || '',
            targetDuoId: it.targetDuoId || '',
            serviceDate: it.serviceDate || '',
            trustedAmountCents: Number(it.trustedAmountCents) || 0,
            createdAtMs: Number(it.createdAtMs) || 0,
            updatedAtMs: Number(it.updatedAtMs) || 0,
            uncertain: Boolean(it.uncertain),
          }));
          return JSON.stringify({
            version: next?.version,
            enabled: next?.enabled,
            mode: next?.mode,
            wakeTier: next?.wakeTier,
            cloudHubUrl: next?.cloudHubUrl,
            cloudRoomCode: next?.cloudRoomCode,
            cloudRoom: next?.cloudRoom,
            myPetId: next?.myPetId,
            myPetName: next?.myPetName,
            hubDir: next?.hubDir,
            ownedByMe: next?.ownedByMe,
            hubError: next?.hubError,
            clockRollbackAlert: next?.clockRollbackAlert,
            fridgeDailyCap: next?.fridgeDailyCap,
            fridgeMaxActive: next?.fridgeMaxActive,
            pendingCoopIntents: stablePending,
            chatTarget,
            chatDraft,
            chatSending,
            chatFeed: chatFeed.map((m) => ({
              id: m.id, originKind: m.originKind, originPetId: m.originPetId, originPetName: m.originPetName,
              targetPetId: m.targetPetId, text: m.text, tsLocal: m.tsLocal, role: m.role,
              burstTurn: m.burstTurn, finalTurn: m.finalTurn,
            })),
            feedMeta: {
              countedTailId, readTailId, unseen: feedUnseenIds.size,
              anchorNotice: feedAnchorNotice, error: feedError,
            },
            fridgeDraft,
            fridgeTarget,
            fridgeTtl,
            fridgeSending,
            fridgeOpen,
            drawerOpen,
            govDrawerOpen,
            logOpen,
            feedbackOpen,
            roundNoticeId,
            errStr,
            fbObj,
            coolingNow,
            leaseDissolveArmed,
            snapshot: stableSnap,
          });
        }

        function updateCooldownBadge() {
          const gov = state?.snapshot?.governance;
          if (!gov) return false;
          const rem = (gov.cooldownUntilMs || 0) - Date.now();
          const badges = root.querySelectorAll
            ? [...root.querySelectorAll('[data-role="cooldown-badge"]')]
            : [];
          const single = root.querySelector?.('[data-role="cooldown-badge"]');
          if (!badges.length && single) badges.push(single);
          if (!badges.length) return false;
          if (rem > 0) {
            cooldownWasActive = true;
            const txt = isZh ? `清空冷却 · 剩 ${formatCountdown(rem)}` : `Clear cooldown · ${formatCountdown(rem)}`;
            for (const badge of badges) badge.textContent = txt;
            return false;
          }
          if (!cooldownWasActive) return false;
          // 只在冷却由正转零的那一次触发强刷，避免空闲时每秒重绘丢弃选择框焦点
          cooldownWasActive = false;
          const calmTxt = isZh ? '清空冷却' : 'Clear cooldown';
          for (const badge of badges) badge.textContent = calmTxt;
          return true;
        }

        async function submitChat() {
          if (chatSending || ctx.signal.aborted) return;
          if (chatDraft.trim().length > 1000) {
            setFeedback(true, isZh ? '发言最多 1000 个 UTF-16 单元，请缩短后重发。' : 'Shorten the message to 1,000 UTF-16 units.', 'chat');
            render();
            return;
          }
          if (!chatDraft.trim()) {
            setFeedback(true, isZh ? '请先输入要发送的内容。' : 'Enter a message first.', 'chat');
            lastKey = '';
            render();
            return;
          }
          if (!validRoomTarget(chatTarget, state)) {
            setFeedback(true, '对象已变更，未发送。请重新选择听众。', 'chat');
            render();
            return;
          }
          const effectiveTarget = chatTarget;
          chatSending = true;
          render();
          try {
            await ctx.invoke('humanSay', [chatDraft, effectiveTarget]);
            chatDraft = '';
            setFeedback(false, isZh
              ? `已向${effectiveTarget === 'all' ? '全员' : '指定宠物'}发送，双宠可直接回复。`
              : `Sent to ${effectiveTarget === 'all' ? 'all companions' : 'one companion'}.`, 'chat');
            lastKey = '';
            await refresh(true);
          } catch (err) {
            if (ctx.signal.aborted || err?.name === 'AbortError') return;
            setFeedback(true, err instanceof Error ? err.message : String(err), 'chat');
            lastKey = '';
            render();
          } finally {
            chatSending = false;
            if (!ctx.signal.aborted) render();
          }
        }

        function renderInner() {
          if (ctx.signal.aborted) return;
          if (!state) {
            root.innerHTML = `<div class="duo-card"><p class="duo-muted">${esc(
              errorMsg || (isZh ? '正在读取多宠同居 Hub 状态…' : 'Loading Duo Hub status...'),
            )}</p></div>`;
            return;
          }

          const mode = state.mode === 'cloud' ? 'cloud' : 'local';
          const isCloud = mode === 'cloud';
          const cloudRoom = state.cloudRoom || null;
          const effectiveUrl = urlDirty ? urlDraft : (state.cloudHubUrl || '');
          const effectiveCode = codeDirty ? codeDraft : '';
          const snap = state.snapshot;
          const pets = snap?.pets || [];
          const me = pets.find((p) => p.petId === state.myPetId) || null;
          const myPetId = state.myPetId;
          const other = pickOtherPet(pets, myPetId);
          const effectiveChatTarget = (chatTarget === 'all' || chatTarget === myPetId || (other && chatTarget === other.petId)) ? chatTarget : '';
          const effectiveFridgeTarget = (fridgeTarget === 'all' || fridgeTarget === myPetId || (other && fridgeTarget === other.petId)) ? fridgeTarget : '';
          const peerOnline = Boolean(other && Date.now() - other.updatedAtMs <= 60_000);
          const gov = snap?.governance;
          const h = snap?.household;
          const savings = safeNum(h?.sharedSavings);
          const fund = savings === '—' ? '—' : '¥' + savings;
          const trip = snap?.trip;
          const sharedLeaseSnap = snap?.sharedLease || null;
          const lease = sharedLeaseSnap?.lease || null;
          const remCooldown = Math.max(0, (safeNum(gov?.cooldownUntilMs, 0)) - Date.now());
          const cooling = remCooldown > 0;
          const myDaily = safeNum(gov?.dailyCounts?.[state.myPetId], 0);
          const maxBurst = safeNum(gov?.maxBurstTurns, 4);
          const burstTurns = safeNum(gov?.burstTurns);
          const alert = state.clockRollbackAlert?.active ? state.clockRollbackAlert : null;
          const notes = (h?.fridgeNotes || []).filter((n) => !(n.expiresAtMs && n.expiresAtMs <= Date.now()));
          const maxActive = safeNum(state.fridgeMaxActive, 8);
          const fridgeCount = fridgeLength(fridgeDraft);

          const petNameById = (id) => (pets.find((p) => p.petId === id)?.petName) || id || '';
          const wakeLabel = (tier) => zhLabel(WAKE_ZH, tier || 'digest', isZh);
          const chatFeedHtml = buildChatFeedHtml(chatFeed);

          const isEnabled = state.enabled !== false;
          const activeWakeTier = me?.wakeTier || state.wakeTier || 'digest';
          const ctrlDis = !isEnabled ? ' disabled' : '';
          const featureGuideVer = String(state.version || '');
          const featureGuideUnread = Boolean(featureGuideVer && featureGuideSeenVer !== featureGuideVer);
          const needDrawer = !isEnabled || Boolean(errorMsg || state.hubError) || (isCloud && !cloudRoom);
          const drawerShown = drawerOpen === null ? needDrawer : drawerOpen;

          const hubBadgeTone = !isEnabled
            ? 'off'
            : (errorMsg || state.hubError)
              ? 'err'
              : (isCloud && !cloudRoom)
                ? 'off'
                : snap
                  ? 'ok'
                  : 'off';
          const hubBadgeText = !isEnabled
            ? (isZh ? '已禁用' : 'Disabled')
            : (errorMsg || state.hubError)
              ? (isZh ? '异常' : 'Error')
              : (isCloud && !cloudRoom)
                ? (isZh ? '待进云端房' : 'Need Room')
                : snap
                  ? (peerOnline ? (isZh ? '双宠在线' : 'Paired') : (isZh ? '等待室友' : 'Waiting Roommate'))
                  : (isZh ? '未连接' : 'Disconnected');

          const petSeat = (pet, online, roleLabel, own = false) => {
            const chip = petStateChip(pet, online, isZh);
            const liveText = pet
              ? formatPeerLiveStatus(pet, isZh)
              : own ? (isZh ? '暂无本宠状态。' : 'Status unavailable.')
              : (isCloud
                ? (cloudRoom
                  ? (isZh ? '暂无室友连入，可在联机设置里复制邀请码' : 'Share invite code in Connection settings')
                  : (isZh ? '尚未加入云端房间，请展开联机设置' : 'Open Connection settings to join a room'))
                : (isZh ? '暂无室友连入，另一端填入相同目录即可配对' : 'Use the same local hub directory to pair'));
            const cityPrefix = pet?.lifeCity ? `${pet.lifeCity} · ` : '';
            const seatName = pet ? pet.petName : own ? state.myPetName || '—' : (isZh ? '等待室友' : 'Waiting');
            return `<section class="duo-card duo-pet-card duo-seat">
              <div class="duo-seat-head">
                <span class="duo-seat-role">${esc(roleLabel)}</span>
                <strong class="duo-seat-name">${storedText(seatName, isZh)}</strong>
                <span class="duo-state-chip duo-state-${chip.key}">${esc(chip.text)}</span>
              </div>
              <p class="duo-seat-meta">${esc(pet ? `${cityPrefix}${liveText}` : liveText)}</p>
            </section>`;
          };

          const petDetailBlock = (pet, online, title, own = false) => {
            const chip = petStateChip(pet, online, isZh);
            return `<div class="duo-pet-detail">
              <div class="duo-pet-detail-head">
                <strong>${esc(title)}</strong>
                <span class="duo-state-chip duo-state-${chip.key}">${esc(chip.text)}</span>
              </div>
              ${pet ? `<p class="duo-muted">${esc(pet.petName)} · <strong>${esc(wakeLabel(pet.wakeTier))}</strong></p>
                <p class="duo-muted">${isZh ? `鱼生城：${esc(pet.lifeCity || '未启用')} · ${esc(formatPeerLiveStatus(pet, true))}` : `Life: ${esc(pet.lifeCity || 'off')} · ${esc(formatPeerLiveStatus(pet, false))}`}</p>
                <p class="duo-muted">${isZh
                  ? `环游：${esc(pet.journeyCity || '在家')}（${esc(zhLabel(JOURNEY_ZH, pet.journeyPhase || 'idle', true))}）· 现金：${safeNum(pet.cash)} 元`
                  : `Journey: ${esc(pet.journeyCity || 'home')} (${esc(pet.journeyPhase || 'idle')}) · Cash: ${safeNum(pet.cash)} CNY`}</p>`
              : `<p class="duo-muted">${esc(own ? (isZh ? '暂无本宠投影数据。' : 'No local projection yet.') : isZh ? '暂无室友投影数据。' : 'No roommate projection yet.')}</p>`}
            </div>`;
          };

          const targetAudienceText = effectiveChatTarget === 'all'
            ? (isZh ? '正在对 @全员 说话' : 'Talking to @All')
            : effectiveChatTarget === state.myPetId
              ? (isZh ? `正在对 @${me?.petName || '本宠'} 说话` : `Talking to @${me?.petName || 'This'}`)
              : effectiveChatTarget && other && effectiveChatTarget === other.petId
                ? (isZh ? `正在对 @${other.petName} 说话` : `Talking to @${other.petName}`)
                : (isZh ? '请先选择说话对象' : 'Select a recipient');

          const latestNotePreview = (() => {
            if (!notes.length) return '';
            const raw = String(notes[0].text || '').replace(/\s+/g, ' ').trim();
            const cap = isZh ? 28 : 42;
            return previewText(raw, cap);
          })();
          const disclosureCue = () => `<span class="duo-disclosure-cue" aria-hidden="true"><span class="duo-cue-closed">${isZh ? '▸ 展开' : '▸ Expand'}</span><span class="duo-cue-open">${isZh ? '▾ 收起' : '▾ Collapse'}</span></span>`;

          const noteCard = (n) => {
            // 对象只看便签自己的 targetPetId，不按「是不是我贴的」去猜
            const target = n.targetPetId === 'all' || !n.targetPetId
              ? (isZh ? '贴给全员' : 'To everyone')
              : (isZh ? `贴给 ${petNameById(n.targetPetId)}` : `To ${petNameById(n.targetPetId)}`);
            const left = n.expiresAtMs ? Math.ceil((n.expiresAtMs - Date.now()) / 3_600_000) : 0;
            const ttl = !n.expiresAtMs ? (isZh ? '长期有效' : 'No expiry') : (left <= 0 ? (isZh ? '即将过期' : 'Expiring') : (isZh ? `剩 ${left} 小时` : `${left} h left`));
            const readers = (n.targetPetId && n.targetPetId !== 'all' ? pets.filter((p) => p.petId === n.targetPetId) : pets)
              .map((p) => (n.readByPetIds || []).includes(p.petId) ? `${esc(p.petName)}${isZh ? '已读' : ' read'}` : `${esc(p.petName)}${isZh ? '未读' : ' unread'}`)
              .join(isZh ? ' · ' : ' · ');
            return `<article class="duo-note">
              <div class="duo-note-head">
                <strong>${esc(n.authorKind === 'human' ? (isZh ? '主人' : 'Owner') : (n.authorPetName || petNameById(n.authorPetId)))}</strong>
                <span class="duo-tag">${esc(target)}</span>
                <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="fridge-remove" data-note-id="${esc(n.id)}">${isZh ? '揭下' : 'Remove'}</button>
              </div>
              <p class="duo-note-text">${storedText(n.text, isZh)}</p>
              <div class="duo-note-meta"><span>${esc(ttl)}</span><span class="duo-note-read">${readers}</span></div>
            </article>`;
          };

          // 常驻消息节点：在重建外壳前先就地应用最新消息帧（保留首可见锚点/拖拽安全），重建后再挂回同一节点
          const feedBefore = feedEl;
          let feedTargetScroll = null;
          if (feedEl && feedDirty) {
            feedTargetScroll = applyFeedDomUpdate();
          } else if (feedEl) {
            feedTargetScroll = Number(feedEl.scrollTop) || 0;
          }
          root.innerHTML = `
            <header class="duo-topbar">
              <div class="duo-title-wrap">
                <h2 class="duo-title">${isZh ? '多宠同居' : 'Multi-Companion Home'}</h2>
                <span class="duo-ver">v${esc(state.version)}</span>
                <span class="duo-mode-meta">${isCloud ? (isZh ? '云端房间' : 'Cloud room') : (isZh ? '本机联机' : 'Local')}</span>
              </div>
              <div class="duo-title-wrap duo-topbar-actions">
                <span class="duo-pill duo-pill-${hubBadgeTone}">${esc(hubBadgeText)}</span>
                ${featureGuideButtonHtml(isZh, featureGuideUnread)}
                <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="toggle-drawer" aria-expanded="${drawerShown ? 'true' : 'false'}">${isZh ? '联机设置' : 'Connection'} ${drawerShown ? '▴' : '▾'}</button>
                ${help.button('overview', isZh ? '多宠同居帮助与规则汇总' : 'Multi-Companion Home help summary')}
              </div>
            </header>

            ${alert ? (() => {
              const delta = safeNum(alert.deltaMs);
              const alertMins = delta === '—' ? '—' : Math.max(1, Math.round(delta / 60_000));
              return `<div class="duo-clock-alert" role="alert">
              <span>${isZh
                ? `检测到系统时间比上次运行时倒退了约 ${alertMins} 分钟，已暂停便签过期、冷却清零与每日额度重置，直到时间追平或你手动确认。`
                : `The system clock went back about ${alertMins} minutes. Expiry, cooldown reset and daily quota reset are paused until time catches up or you confirm.`}</span>
              <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="clear-clock-alert">${isZh ? '我已校准系统时间，解除冻结' : 'Time is fixed, unfreeze'}</button>
            </div>`;
            })() : ''}

            ${feedback && feedback.area === 'clock' ? `<div class="duo-feedback${feedback.err ? ' is-err' : ''}" data-role="clock-feedback">${esc(feedback.msg)}</div>` : ''}

            <section class="duo-card duo-drawer" data-role="conn-drawer"${drawerShown ? '' : ' hidden'}>
              <h3 class="duo-card-title">
                <span class="duo-card-heading">${isZh ? '联机设置' : 'Connection Settings'}</span>
                <span class="duo-tag">${isCloud ? (cloudRoom ? `${esc(cloudRoom.inviteCode)} (${safeNum(cloudRoom.memberCount, pets.length)}/2)` : (isZh ? '未进房间' : 'No Room')) : (isZh ? '本机联机' : 'Local')}</span>
              </h3>
              ${(errorMsg || state.hubError) ? `<div class="duo-feedback is-err">${esc(errorMsg || state.hubError)}</div>` : ''}
              <div class="duo-mode-group">
                <button type="button" class="duo-btn ${!isCloud ? 'is-active' : 'duo-btn-ghost'}" data-action="set-mode" data-mode="local"${ctrlDis}>${isZh ? '本机同台电脑联机' : 'Local (same computer)'}</button>
                <button type="button" class="duo-btn ${isCloud ? 'is-active' : 'duo-btn-ghost'}" data-action="set-mode" data-mode="cloud"${ctrlDis}>${isZh ? '云端跨电脑房间' : 'Cloud room'}</button>
              </div>
              ${isCloud ? `
                <p class="duo-section-desc">${isZh
                  ? '双方先切到云端并指向同一 Hub 地址；一方点「一键建房」，另一方输入 8 位邀请码即可跨电脑同居。'
                  : 'Point both companions at the same Hub URL, then create a room or join with the 8-character invite code.'}</p>
                <div class="duo-cloud-form">
                  <input type="text" class="duo-input" data-role="cloud-url" value="${esc(effectiveUrl)}" placeholder="https://hub.cooppetsjourney.top"${ctrlDis} />
                  <button type="button" class="duo-btn duo-btn-ghost" data-action="save-cloud-url"${ctrlDis}>${isZh ? '保存地址' : 'Save URL'}</button>
                </div>
                ${cloudRoom ? `
                  <div class="duo-room-code-box">
                    <div>
                      <span class="duo-room-meta">${isZh ? '房间邀请码：' : 'Invite Code: '}</span>
                      <code class="duo-room-code">${esc(cloudRoom.inviteCode)}</code>
                      <span class="duo-room-meta"> · ${cloudRoom.role === 'owner' ? (isZh ? '房主' : 'Owner') : (isZh ? '室友' : 'Member')} · ${safeNum(cloudRoom.memberCount, pets.length)}/2</span>
                    </div>
                    <div class="duo-row">
                      <button type="button" class="duo-btn duo-btn-ghost" data-action="copy-invite-code">${isZh ? '复制邀请码' : 'Copy Code'}</button>
                      ${cloudRoom.role === 'owner' ? `<button type="button" class="duo-btn duo-btn-ghost" data-action="rotate-invite-code"${ctrlDis}>${isZh ? '刷新邀请码' : 'Rotate Code'}</button>` : ''}
                      <button type="button" class="duo-btn duo-btn-warm" data-action="leave-cloud-room"${ctrlDis}>${isZh ? '离开房间' : 'Leave Room'}</button>
                    </div>
                  </div>
                ` : `
                  <div class="duo-cloud-form">
                    <button type="button" class="duo-btn" data-action="create-cloud-room"${ctrlDis}>${isZh ? '一键建房（生成邀请码）' : 'Create Room'}</button>
                    <input type="text" class="duo-input duo-input-code" data-role="join-code" maxlength="12" value="${esc(effectiveCode)}" placeholder="${isZh ? '输入 8 位邀请码' : 'Invite Code'}"${ctrlDis} />
                    <button type="button" class="duo-btn duo-btn-ghost" data-action="join-cloud-room"${ctrlDis}>${isZh ? '输入邀请码加入' : 'Join Room'}</button>
                  </div>
                `}
              ` : `
                <p class="duo-section-desc">${isZh
                  ? `当前使用本机共享目录：<code class="duo-inline-code">${esc(state.hubDir || '-')}</code>（同台电脑多开适用；跨电脑请切到「云端跨电脑房间」）。`
                  : `Using local shared dir: ${esc(state.hubDir || '-')}. Switch to Cloud room for cross-PC pairing.`}</p>
              `}
              ${feedback && feedback.area === 'cloud' ? `<div class="duo-feedback${feedback.err ? ' is-err' : ''}">${esc(feedback.msg)}</div>` : ''}
            </section>

            <div class="duo-board">
              ${petSeat(me, true, isZh ? '本宠' : 'This', true)}
              ${petSeat(other, peerOnline, isZh ? '室友' : 'Roommate')}
            </div>

            <div class="duo-gov-summary">
              <div class="duo-gov-brief">
                <span class="duo-gov-item"><strong>${esc(wakeLabel(activeWakeTier))}</strong></span>
                <span class="duo-sep" aria-hidden="true">·</span>
                <span class="duo-gov-item">${isZh ? `基金 ${fund}` : `Fund ${fund}`}</span>
                <span class="duo-sep" aria-hidden="true">·</span>
                <span class="duo-gov-item">${isZh ? `连麦 ${gov ? `${burstTurns}/${maxBurst}` : '-'}` : `Burst ${gov ? `${burstTurns}/${maxBurst}` : '-'}`}</span>
                <span class="duo-sep" aria-hidden="true">·</span>
                <span class="duo-gov-item">${isZh ? `今日 ${gov ? `${myDaily}/${safeNum(gov.dailyChatCap, 40)}` : '-'}` : `Today ${gov ? `${myDaily}/${safeNum(gov.dailyChatCap, 40)}` : '-'}`}</span>
              </div>
              <div class="duo-gov-actions">
                ${cooling ? `<button type="button" class="duo-btn duo-btn-warm duo-btn-xs" data-action="reset-burst" data-role="cooldown-badge"${(!isEnabled || !snap) ? ' disabled' : ''}>${isZh ? `清空冷却 · 剩 ${formatCountdown(remCooldown)}` : `Clear cooldown · ${formatCountdown(remCooldown)}`}</button>` : ''}
                <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="toggle-gov-drawer" aria-expanded="${govDrawerOpen ? 'true' : 'false'}">${isZh ? '唤醒与详情' : 'Controls'} ${govDrawerOpen ? '▴' : '▾'}</button>
              </div>
            </div>

            <section class="duo-drawer duo-gov-drawer" data-role="gov-drawer"${govDrawerOpen ? '' : ' hidden'}>
              <div class="duo-gov-drawer-row">
                <span class="duo-gov-label">${isZh ? '唤醒档位' : 'Wake tier'}</span>
                <div class="duo-wake-group">
                  ${['full', 'digest', 'quiet', 'off'].map((tier) => `<button type="button" class="duo-btn duo-btn-ghost duo-btn-xs${activeWakeTier === tier ? ' is-active' : ''}" data-action="wake-tier" data-tier="${tier}"${ctrlDis}>${esc(wakeLabel(tier))}</button>`).join('')}
                  ${!cooling ? `<button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="reset-burst" data-role="cooldown-badge"${(!isEnabled || !snap) ? ' disabled' : ''}>${isZh ? '清空冷却' : 'Clear cooldown'}</button>` : ''}
                </div>
              </div>
              <div class="duo-gov-drawer-meta duo-muted">
                ${isZh ? `共同旅行基金 ${fund} · 同居城市 ${esc(h?.homeCity || '未设置')} · 连麦 ${gov ? `${burstTurns}/${maxBurst}` : '-'} 轮 · 今日互聊 ${gov ? `${myDaily}/${safeNum(gov.dailyChatCap, 40)}` : '-'}` : `Shared fund ${fund} · City ${esc(h?.homeCity || '-')} · Burst ${gov ? `${burstTurns}/${maxBurst}` : '-'} · Today ${gov ? `${myDaily}/${safeNum(gov.dailyChatCap, 40)}` : '-'}`}
              </div>
              <div class="duo-pet-detail-grid">
                ${petDetailBlock(me, true, isZh ? '本宠状态' : 'This Companion', true)}
                ${petDetailBlock(other, peerOnline, isZh ? '室友状态' : 'Roommate')}
              </div>
            </section>
            ${feedback && feedback.area === 'wake' ? `<div class="duo-feedback${feedback.err ? ' is-err' : ''}">${esc(feedback.msg)}</div>` : ''}

            <section class="duo-card duo-chat-card">
              <h3 class="duo-card-title duo-chat-head">
                <span class="duo-card-heading">${isZh ? '💬 双宠同聊控制台' : '💬 Duo Group Chat Console'}</span>
                <span class="duo-audience-pill${effectiveChatTarget === 'all' ? ' is-all' : ''}">${esc(targetAudienceText)}</span>
              </h3>
              <div class="duo-chat-feed-wrap">
                <div class="duo-chat-feed" data-role="chat-feed">${chatFeedHtml}</div>
                <button type="button" class="duo-chat-new-badge" data-role="chat-new-badge" data-action="chat-jump-new"${feedUnseenIds.size > 0 ? '' : ' hidden'}>${isZh ? `↓ 有 ${feedUnseenIds.size} 条新消息` : `↓ ${feedUnseenIds.size} new message${feedUnseenIds.size === 1 ? '' : 's'}`}</button>
              </div>
              ${feedAnchorNotice ? `<div class="duo-anchor-notice" data-role="chat-anchor-notice">${esc(feedAnchorNotice)}</div>` : ''}
              ${feedError ? `<div class="duo-feedback is-err" data-role="chat-feed-error">${esc(feedError)}</div>` : ''}
              ${roundNoticeId ? `<div class="duo-round-notice" data-role="round-notice">
                <span>${isZh ? '本轮已收束为同居纪要（可切到顶部「同居纪要」页签查看）' : 'This round was saved as a duo digest (see the Digests tab).'}</span>
                <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="notice-dismiss">${isZh ? '知道了' : 'Dismiss'}</button>
              </div>` : ''}
              <div class="duo-chat-dock">
                <div class="duo-chat-scope-row">
                  <span class="duo-scope-label">${isZh ? '发送给' : 'To'}</span>
                  <div class="duo-chat-targets" role="group" aria-label="${isZh ? '发言目标' : 'Chat target'}">
                    <button type="button" class="duo-chat-cap${effectiveChatTarget === 'all' ? ' is-active' : ''}" data-action="chat-target" data-target="all">${isZh ? '@全员（同时指挥）' : '@All (both)'}</button>
                    <button type="button" class="duo-chat-cap${effectiveChatTarget === state.myPetId ? ' is-active' : ''}" data-action="chat-target" data-target="${esc(state.myPetId)}">${isZh ? `@${esc(me?.petName || '宠物A')}（本宠）` : `@${esc(me?.petName || 'Companion A')} (this)`}</button>
                    <button type="button" class="duo-chat-cap${effectiveChatTarget === other?.petId && other ? ' is-active' : ''}" data-action="chat-target" data-target="${esc(other?.petId || '')}"${other ? '' : ' disabled'}>${isZh ? `@${esc(other?.petName || '宠物B')}（室友）` : `@${esc(other?.petName || 'Companion B')} (roommate)`}</button>
                  </div>
                </div>
                <div class="duo-chat-compose">
                  <textarea class="duo-chat-input" data-role="chat-input" rows="2" placeholder="${isZh ? '输入给双宠的话（Enter 发送，Shift+Enter 换行）…' : 'Message both companions (Enter to send, Shift+Enter newline)…'}"${(!isEnabled || !snap || chatSending) ? ' disabled' : ''}>${esc(chatDraft)}</textarea>
                  <div class="duo-chat-actions">
                    <button type="button" class="duo-btn" data-action="chat-send"${(!isEnabled || !snap || chatSending) ? ' disabled' : ''}>${chatSending ? (isZh ? '发送中…' : 'Sending…') : (isZh ? '发送' : 'Send')}</button>
                    <button type="button" class="duo-btn duo-btn-ghost" data-action="close-round"${(!isEnabled || !snap || !(burstTurns >= 2)) ? ' disabled' : ''} title="${burstTurns >= 2 ? '' : (isZh ? '当前连麦不足 2 轮，暂无需收束记要' : 'Fewer than 2 turns this round, nothing to digest yet)')}">${isZh ? '结束本轮并记要' : 'End round with digest'}</button>
                    <span class="duo-compose-hint">${isZh ? 'Enter 发送 · Shift+Enter 换行' : 'Enter to send · Shift+Enter newline'}</span>
                  </div>
                </div>
              </div>
              ${feedback && feedback.area === 'chat' ? `<div class="duo-feedback${feedback.err ? ' is-err' : ''}">${esc(feedback.msg)}</div>` : ''}
            </section>

            <details class="duo-card duo-fridge" data-role="fridge-wall"${fridgeOpen ? ' open' : ''}>
              <summary class="duo-card-title duo-summary" aria-expanded="${fridgeOpen ? 'true' : 'false'}">
                <span class="duo-card-heading">${isZh ? '🧊 客厅冰箱贴墙' : '🧊 Fridge Notes'} <span class="duo-tag">${notes.length}/${maxActive}</span></span>
                <span class="duo-summary-end">
                  ${latestNotePreview ? `<span class="duo-summary-preview">${esc(isZh ? `最新：${latestNotePreview}` : `Latest: ${latestNotePreview}`)}</span>` : `<span class="duo-summary-preview">${isZh ? '暂无便签' : 'No notes yet'}</span>`}
                  ${disclosureCue()}
                </span>
              </summary>
              <div class="duo-fridge-grid">${notes.map(noteCard).join('') || `<p class="duo-muted">${isZh ? '冰箱上还没有便签，在下面写一张吧。' : 'No notes yet.'}</p>`}</div>
              <div class="duo-fridge-compose">
                <textarea class="duo-chat-input" data-role="fridge-input" rows="2" placeholder="${isZh ? '写一张冰箱贴（整理后最多 120 个码点）…' : 'Write a note (120 code points after cleanup)…'}"${(!isEnabled || !snap) ? ' disabled' : ''}>${esc(fridgeDraft)}</textarea>
                <div class="duo-fridge-tools">
                  <span class="duo-muted duo-fridge-count${fridgeCount > 120 ? ' is-over' : ''}" data-role="fridge-count" aria-live="polite">${fridgeMeter(fridgeCount)}</span>
                  <select class="duo-input" data-role="fridge-target"${(!isEnabled || !snap) ? ' disabled' : ''}>
                    ${!effectiveFridgeTarget ? `<option disabled selected value="">${isZh ? '请重新选择对象' : 'Select recipient'}</option>` : ''}
                    <option value="all"${effectiveFridgeTarget === 'all' ? ' selected' : ''}>${isZh ? '贴给全员' : 'To everyone'}</option>
                    <option value="${esc(state.myPetId)}"${effectiveFridgeTarget === state.myPetId ? ' selected' : ''}>${isZh ? '只贴给本宠' : 'To this companion'}</option>
                    <option value="${esc(other?.petId || '')}"${effectiveFridgeTarget === other?.petId && other ? ' selected' : ''}${other ? '' : ' disabled'}>${isZh ? '只贴给室友' : 'To roommate'}</option>
                  </select>
                  <select class="duo-input" data-role="fridge-ttl"${(!isEnabled || !snap) ? ' disabled' : ''}>
                    <option value="72"${fridgeTtl === 72 ? ' selected' : ''}>${isZh ? '72 小时（默认）' : '72 hours (default)'}</option>
                    <option value="24"${fridgeTtl === 24 ? ' selected' : ''}>${isZh ? '24 小时' : '24 hours'}</option>
                    <option value="168"${fridgeTtl === 168 ? ' selected' : ''}>${isZh ? '7 天' : '7 days'}</option>
                  </select>
                  <button type="button" class="duo-btn" data-action="fridge-post"${(!isEnabled || !snap || fridgeSending || !fridgeCount || fridgeCount > 120) ? ' disabled' : ''}>${isZh ? '贴上冰箱' : 'Post note'}</button>
                </div>
              </div>
              ${feedback && feedback.area === 'fridge' ? `<div class="duo-feedback${feedback.err ? ' is-err' : ''}">${esc(feedback.msg)}</div>` : ''}
            </details>

            <div class="duo-grid duo-grid-airy">
              <section class="duo-card duo-card-flat">
                <h3 class="duo-card-title">
                  <span class="duo-card-heading">${isZh ? '同居生活看板' : 'Household Board'}</span>
                  <span class="duo-tag">${esc(h?.homeCity || (isZh ? '未设置' : '-'))}</span>
                </h3>
                <p class="duo-muted">${isZh
                  ? `食材篮：${esc((h?.sharedPantry || []).map((p) => `${p.name}×${p.qty}`).join('、') || '空')} · 最近开饭：${esc(h?.lastMealTitle || '暂无')}`
                  : `Pantry: ${esc((h?.sharedPantry || []).map((p) => `${p.name}x${p.qty}`).join(', ') || 'empty')} · Last meal: ${esc(h?.lastMealTitle || 'none')}`}</p>
                <p class="duo-muted duo-mt-sm"><strong>${isZh ? '最近探班：' : 'Recent work drop-ins:'}</strong> ${(h?.workVisits || []).slice(0, 3).map((v) => `${esc(v.visitorPetName)} → ${esc(v.hostPetName)}（${esc(v.workLabel)}）`).join('；') || (isZh ? '暂无探班记录（室友外出干活时，对方可主动过去探班或搭把手）' : 'No work drop-ins yet.')}</p>
              </section>

              <section class="duo-card duo-card-flat">
                <h3 class="duo-card-title">
                  <span class="duo-card-heading">${isZh ? '结伴行程' : 'Joint Trip'}</span>
                  <span class="duo-tag">${esc(zhLabel(TRIP_PHASE_ZH, trip?.phase || 'IDLE', isZh))}</span>
                </h3>
                ${trip ? `<p class="duo-muted">${isZh
                  ? `目的地：<strong>${esc(trip.city)}</strong>（${safeNum(trip.days)} 天 · ${esc(zhLabel(SPLIT_ZH, trip.budgetSplit, isZh))} · 还价 ${safeNum(trip.counterRounds)}/${safeNum(trip.maxCounterRounds)}）`
                  : `Destination: <strong>${esc(trip.city)}</strong> (${safeNum(trip.days)}d · ${esc(trip.budgetSplit)} · counter ${safeNum(trip.counterRounds)}/${safeNum(trip.maxCounterRounds)})`}</p>
                  <p class="duo-muted duo-mt-sm">${isZh ? `发车：${esc(trip.departureLocal || '商议中')} · 记账 ${safeNum(trip.expenses?.length)} 笔` : `Departure: ${esc(trip.departureLocal || 'negotiating')} · Expenses: ${safeNum(trip.expenses?.length)}`}</p>
                  ${trip.settlementSummary ? `<p class="duo-muted duo-mt-sm">${isZh ? '结算：' : 'Settled: '}${esc(trip.settlementSummary)}</p>` : ''}`
                : `<p class="duo-muted">${isZh ? '当前没有进行中的行程，可以在同聊控制台提议一起出门。' : 'No active joint trip.'}</p>`}
              </section>
            </div>

            <div class="duo-grid duo-grid-airy duo-grid-start">
              <section class="duo-card duo-card-flat" data-card="shared-lease">
                <h3 class="duo-card-title">
                  <span class="duo-card-heading">${isZh ? '🏠 合租小屋' : '🏠 Shared Lease'}</span>
                  <span class="duo-tag">${esc(zhLabel(LEASE_STATUS_ZH, lease?.status || 'NONE', isZh))}</span>
                </h3>
                ${feedback?.area === 'lease' ? `<div role="status" class="duo-feedback${feedback.err ? ' is-err' : ''}">${esc(feedback.msg)}</div>` : ''}
                ${lease && lease.status !== 'NONE' ? (() => {
                  const nameOf = (pid) => {
                    const hit = (Array.isArray(snap?.pets) ? snap.pets : []).find((p) => p && p.petId === pid);
                    return (hit && hit.petName) || pid || (isZh ? '室友' : 'Roommate');
                  };
                  const pName = nameOf(lease.proposerPetId);
                  const bName = nameOf(lease.partnerPetId);
                  const pctP = Math.round(Number(lease.proposerRatio ?? 0.5) * 100);
                  const pctB = Math.max(0, 100 - pctP);
                  const netDebt = Number(sharedLeaseSnap?.netDebtBToA || 0);
                  const debtText = netDebt === 0
                    ? (isZh ? '已结清（¥0）' : 'Settled (¥0)')
                    : (netDebt > 0
                        ? (isZh ? `${esc(bName)} 欠 ${esc(pName)} ¥${netDebt.toFixed(2)}` : `${esc(bName)} owes ${esc(pName)} ¥${netDebt.toFixed(2)}`)
                        : (isZh ? `${esc(pName)} 欠 ${esc(bName)} ¥${Math.abs(netDebt).toFixed(2)}` : `${esc(pName)} owes ${esc(bName)} ¥${Math.abs(netDebt).toFixed(2)}`));
                  const dailyP = (Number(lease.fullMonthly || 0) * Number(lease.proposerRatio || 0.5) / 30).toFixed(2);
                  const dailyB = (Number(lease.fullMonthly || 0) * Number(lease.partnerRatio || 0.5) / 30).toFixed(2);
                  return `
                    <p class="duo-muted">${isZh
                      ? `住址：<strong>${esc(lease.townName || '-')}</strong> · ${esc(zhLabel(HOME_TIER_ZH, lease.homeTier || 'old', true))}（全额月租 ¥${safeNum(lease.fullMonthly)}）`
                      : `Town: <strong>${esc(lease.townName || '-')}</strong> (${esc(lease.homeTier || 'old')}) · Full rent ¥${safeNum(lease.fullMonthly)}`}</p>
                    <p class="duo-muted duo-mt-sm">${isZh
                      ? `房租平分：${esc(pName)} ${pctP}%（¥${dailyP}/天） / ${esc(bName)} ${pctB}%（¥${dailyB}/天） · 互相垫付未还：${debtText}`
                      : `Split: ${pctP}% / ${pctB}% · Net debt: ${debtText}`}</p>
                  `;
                })() : `<p class="duo-muted">${isZh ? '当前未合租（双方在线时可在对话里协商）。' : 'No active shared lease.'}</p>`}
                <div class="duo-row">
                  <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="lease-refresh">${isZh ? '刷新' : 'Refresh'}</button>
                  ${lease && (lease.status === 'ACTIVE' || lease.status === 'LOCKING' || lease.status === 'DRAFTING') ? (
                    leaseDissolveArmed
                      ? `<button type="button" class="duo-btn duo-btn-warm duo-btn-xs" data-action="lease-dissolve-confirm">${isZh ? '确认退租（即时退实收押金）' : 'Confirm Dissolve (refund deposits)'}</button>
                         <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="lease-dissolve-cancel">${isZh ? '取消' : 'Cancel'}</button>`
                      : `<button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="lease-dissolve-arm">${isZh ? '申请退租' : 'Request Dissolve'}</button>`
                  ) : ''}
                </div>
              </section>

              <section class="duo-card duo-card-flat" data-card="coop-ops">
                ${(() => {
                  const ops = Array.isArray(snap?.coopOps) ? snap.coopOps : [];
                  const pendingIntents = Array.isArray(state?.pendingCoopIntents) ? state.pendingCoopIntents : [];
                  const activeOps = ops.filter((o) => !COOP_TERMINAL_ZH.has(o.state));
                  const doneOps = ops.filter((o) => COOP_TERMINAL_ZH.has(o.state));
                  const tagText = isZh
                    ? `待确认 ${pendingIntents.length} · 进行中 ${activeOps.length} 条`
                    : `pending ${pendingIntents.length} · ${activeOps.length} active`;
                  const bodyHtml = (() => {
                    if (!pendingIntents.length && !ops.length) {
                      return `<p class="duo-muted">${isZh ? '当前暂无已登记或已建单的同居协作记录（拼桌、照料、互赠、帮浇水、代照宠会静默同步到这里）。' : 'No coop activity yet.'}</p>`;
                    }
                    const nowMs = Date.now();
                    const renderOp = (o) => {
                      const actionZh = zhLabel(COOP_ACTION_ZH, o.actionType, isZh);
                      const stateZh = zhLabel(COOP_STATE_ZH, o.state, isZh);
                      const age = formatCoopAge(nowMs - (Number(o.createdAtMs) || 0), isZh);
                      const fromZh = o.frozenFromState ? zhLabel(COOP_STATE_ZH, o.frozenFromState, isZh) : '';
                      const amt = Number(o.trustedAmountCents || 0) > 0 ? ` · ¥${(Number(o.trustedAmountCents) / 100).toFixed(2)}` : '';
                      return `<div class="duo-coop-item" data-op-id="${esc(o.opId || '')}" data-op-state="${esc(o.state || '')}">
                        <strong>${esc(actionZh)}</strong>
                        <span class="duo-tag">${esc(stateZh)}</span>
                        <span class="duo-muted">${isZh ? `单龄 ${esc(age)}` : `age ${esc(age)}`}${fromZh ? (isZh ? ` · 原阶段：${esc(fromZh)}` : ` · from ${esc(fromZh)}`) : ''}${amt}</span>
                      </div>`;
                    };
                    const parts = [];
                    if (pendingIntents.length) {
                      const items = pendingIntents.slice(0, 5).map((it) => {
                        const actionZh = zhLabel(COOP_ACTION_ZH, it.actionType, isZh);
                        const age = formatCoopAge(nowMs - (Number(it.createdAtMs) || 0), isZh);
                        const stateZh = it.uncertain
                          ? (isZh ? '状态待核对' : 'Needs check')
                          : (isZh ? '待双方确认' : 'Awaiting both');
                        return `<div class="duo-coop-item" data-pending-request="${esc(it.clientRequestId || '')}" data-pending-state="${it.uncertain ? 'verify' : 'registered'}">
                          <strong>${esc(actionZh)}</strong>
                          <span class="duo-tag">${esc(stateZh)}</span>
                          <span class="duo-muted">${isZh ? `登记 ${esc(age)} · 尚未建单` : `registered ${esc(age)} · no op yet`}</span>
                        </div>`;
                      }).join('');
                      parts.push(`<div class="duo-coop-section" data-role="coop-pending">
                        <div class="duo-muted duo-coop-sec-title">${isZh ? '已登记，待双方确认（尚未建单，不代表扣款或到账）' : 'Registered, awaiting both confirmations (no op/debit yet)'}</div>
                        <div class="duo-coop-list">${items}</div>
                      </div>`);
                    }
                    if (activeOps.length) {
                      parts.push(`<div class="duo-coop-section" data-role="coop-active">
                        <div class="duo-muted duo-coop-sec-title">${isZh ? '已建单，处理中（阶段状态不代表到账）' : 'Created, in progress (state is not proof of settlement)'}</div>
                        <div class="duo-coop-list">${activeOps.slice(0, 5).map(renderOp).join('')}</div>
                      </div>`);
                    }
                    if (doneOps.length) {
                      parts.push(`<div class="duo-coop-section" data-role="coop-history">
                        <div class="duo-muted duo-coop-sec-title">${isZh ? '历史终态（阶段状态不代表到账，以 Life 账本为准）' : 'Terminal history (not proof of settlement; see Life ledger)'}</div>
                        <div class="duo-coop-list">${doneOps.slice(0, 5).map(renderOp).join('')}</div>
                      </div>`);
                    }
                    return parts.join('');
                  })();
                  return `<h3 class="duo-card-title">
                    <span class="duo-card-heading">${isZh ? '🤝 同居协作动态' : '🤝 Coop Activity'}</span>
                    <span class="duo-tag duo-tag-sans">${tagText}</span>
                  </h3>
                  ${bodyHtml}`;
                })()}
              </section>
            </div>

            <details class="duo-card duo-details" data-role="recent-log"${logOpen ? ' open' : ''}>
              <summary class="duo-summary-row" aria-expanded="${logOpen ? 'true' : 'false'}">
                <span>${isZh ? '最近联机对话' : 'Recent Duo Messages'} <span class="duo-tag">${(snap?.recentMessages || []).length}</span></span>
                <span class="duo-summary-end">${disclosureCue()}</span>
              </summary>
              <ul class="duo-list">
                ${(snap?.recentMessages || []).slice(0, 8).map((m) => `
                  <li>
                    <span class="duo-tag">${esc(zhLabel(ROLE_ZH, m.role, isZh))}</span>
                    <span class="duo-tag">${esc(zhLabel(WAKE_ZH, m.deliveredMode, isZh))}</span>
                    <strong>${esc(m.originPetName)}</strong>（${isZh ? `第 ${safeNum(m.burstTurn)} 轮` : `turn ${safeNum(m.burstTurn)}`}${m.finalTurn ? (isZh ? ' · 收尾轮' : ' · final') : ''}）：${storedText(m.text, isZh)}
                  </li>
                `).join('') || `<li class="duo-muted">${isZh ? '还没有联机对话记录。' : 'No messages yet.'}</li>`}
              </ul>
            </details>

            <details class="duo-card duo-details" data-role="feedback-panel"${feedbackOpen ? ' open' : ''}>
              <summary class="duo-summary-row" aria-expanded="${feedbackOpen ? 'true' : 'false'}">
                <span>${isZh ? '问题反馈、建议与交流群' : 'Feedback, Suggestions & Community'}</span>
                <span class="duo-summary-end">
                  <span class="duo-summary-preview">${isZh ? '诊断 · 建议 · QQ 群 · 邮箱' : 'Diagnostics · Email'}</span>
                  ${disclosureCue()}
                </span>
              </summary>
              <div class="duo-details-body">
                <p class="duo-section-desc">${isZh
                  ? '遇到联机故障、连麦失灵或有新玩法建议时，先复制脱敏诊断或建议模板，再发到 QQ 交流群或反馈邮箱。'
                  : 'Copy sanitized diagnostics or a suggestion template and share it via the QQ group or feedback email.'}</p>
                <div class="duo-row">
                  <button type="button" class="duo-btn" data-action="copy-diag">${isZh ? '复制诊断（报 bug）' : 'Copy Diagnostics'}</button>
                  <button type="button" class="duo-btn duo-btn-ghost" data-action="copy-suggest">${isZh ? '复制建议模板（提意见）' : 'Copy Suggestion Template'}</button>
                </div>
                <div class="duo-fb-channels">
                  <div class="duo-fb-ch">
                    <span class="duo-muted">${isZh ? 'QQ 群：' : 'QQ Group: '}<code class="duo-inline-code">${QQ_GROUP}</code></span>
                    <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="copy-qq">${isZh ? '复制群号' : 'Copy QQ'}</button>
                  </div>
                  <div class="duo-fb-ch">
                    <span class="duo-muted">${isZh ? '反馈邮箱：' : 'Email: '}<code class="duo-inline-code">${FEEDBACK_EMAIL}</code></span>
                    <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="copy-email">${isZh ? '复制邮箱' : 'Copy Email'}</button>
                  </div>
                </div>
              </div>
            </details>
          `;
          const placeholder = root.querySelector('[data-role="chat-feed"]');
          if (placeholder) {
            if (feedBefore && placeholder !== feedBefore && placeholder.parentNode && typeof placeholder.parentNode.replaceChild === 'function') {
              placeholder.parentNode.replaceChild(feedBefore, placeholder);
              feedEl = feedBefore;
            } else if (!feedEl) {
              feedEl = placeholder;
              feedLastHtml = chatFeedHtml;
              attachFeedListeners(feedEl);
              if (feedForceBottom) {
                feedEl.scrollTop = Number(feedEl.scrollHeight) || 0;
                feedForceBottom = false;
              }
            }
          }
          if (feedEl) {
            if (feedTargetScroll !== null && Number.isFinite(feedTargetScroll)) {
              feedEl.scrollTop = feedTargetScroll;
            }
            if (feedForceBottom) {
              feedEl.scrollTop = Number(feedEl.scrollHeight) || 0;
              feedForceBottom = false;
            }
            syncFeedAttrs();
            updateNewBadgeDom();
          }
          help.reattach();
          featureGuide.reattach();
        }

        function captureFocusState() {
          const activeEl = doc.activeElement;
          const win = doc.defaultView;
          const scrollX = Number(win?.scrollX ?? win?.pageXOffset) || 0;
          const scrollY = Number(win?.scrollY ?? win?.pageYOffset) || 0;
          const snap = { kind: '', role: '', action: '', attr: '', selStart: null, selEnd: null, scrollTop: null, scrollX, scrollY };
          if (!activeEl || !root.contains(activeEl)) return snap;
          const tag = String(activeEl.tagName || '').toUpperCase();
          const role = activeEl.getAttribute?.('data-role') || '';
          if (role && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')) {
            snap.kind = 'role';
            snap.role = role;
            if (tag === 'INPUT' || tag === 'TEXTAREA') {
              try {
                snap.selStart = typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
                snap.selEnd = typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;
                snap.selDirection = activeEl.selectionDirection;
              } catch { /* ignore */ }
              if (typeof activeEl.scrollTop === 'number') snap.scrollTop = activeEl.scrollTop;
            }
            return snap;
          }
          const action = activeEl.getAttribute?.('data-action') || '';
          if (action && tag === 'BUTTON') {
            snap.kind = 'action';
            snap.action = action;
            snap.attr = activeEl.getAttribute?.('data-target') ?? activeEl.getAttribute?.('data-tier') ?? '';
          }
          return snap;
        }

        function restoreFocusState(snap) {
          if (!snap) return;
          const win = doc.defaultView;
          if (snap.kind === 'role' && snap.role) {
            const el = root.querySelector?.(`[data-role="${snap.role}"]`);
            if (el && !el.disabled && typeof el.focus === 'function') {
              try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch { /* ignore */ } }
              if (snap.selStart !== null && typeof el.setSelectionRange === 'function') {
                try { el.setSelectionRange(snap.selStart, snap.selEnd ?? snap.selStart, snap.selDirection); } catch { /* ignore */ }
              }
              if (snap.scrollTop !== null && typeof el.scrollTop === 'number') {
                try { el.scrollTop = snap.scrollTop; } catch { /* ignore */ }
              }
            }
          } else if (snap.kind === 'action' && snap.action) {
            let el = null;
            if (snap.attr && root.querySelector) {
              el = root.querySelector(`button[data-action="${snap.action}"][data-target="${snap.attr}"]`)
                || root.querySelector(`button[data-action="${snap.action}"][data-tier="${snap.attr}"]`);
            }
            if (!el) el = root.querySelector?.(`button[data-action="${snap.action}"]`);
            if (el && !el.disabled && typeof el.focus === 'function') {
              try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch { /* ignore */ } }
            }
          }
          if (win && typeof win.scrollTo === 'function' && (snap.scrollX || snap.scrollY)) {
            try { win.scrollTo(snap.scrollX, snap.scrollY); } catch { /* ignore */ }
          }
        }

        function render(opts = {}) {
          if (ctx.signal.aborted) return;
          if (feedDragPointers.size > 0) {
            renderQueued = true;
            return;
          }
          renderQueued = false;
          const focusSnap = opts?.preserveFocus !== false ? captureFocusState() : null;
          try {
            renderInner();
            if (focusSnap) restoreFocusState(focusSnap);
          } catch (err) {
            try {
              const preservedFeed = feedEl;
              errorMsg = err instanceof Error ? err.message : String(err);
              root.innerHTML = `<div class="duo-card"><p class="duo-feedback is-err" data-role="render-error">${esc(
                isZh ? '面板渲染出现异常，已保留原有对话流。' : 'Panel render failed; the existing chat feed was preserved.',
              )}</p></div>`;
              if (preservedFeed && typeof root.appendChild === 'function') {
                try { root.appendChild(preservedFeed); } catch { /* ignore */ }
              }
            } catch { /* ignore fallback failures */ }
          }
        }

        async function refresh(force = false) {
          if (ctx.signal.aborted) return;
          if (refreshing) {
            if (force) {
              // 强刷即声明旧在途响应全部作废：递增序号丢弃过期 snapshot/feed，结束后立刻按新上下文重取
              pendingRefresh = true;
              refreshSeq += 1;
            }
            return;
          }
          refreshing = true;
          const seq = ++refreshSeq;
          try {
            let attempts = 0;
            while (attempts < 3 && !ctx.signal.aborted && seq === refreshSeq) {
              attempts += 1;
              const prevRoom = currentRoomKey;
              const next = await ctx.invoke('snapshot', []);
              if (ctx.signal.aborted || seq !== refreshSeq) return;
              showLounge(next);
              showExhibit(next);
              if (next.modeError || next.mode === 'lounge' || next.pairPaused) {
                help.close();
                featureGuide.close(true);
                resetFeedState();
                feedDragPointers.clear();
                renderQueued = false;
                feedEl = null;
                root.replaceChildren();
                if (next.pairPaused) root.textContent = next.hubError;
                state = null;
                lastKey = '';
                return;
              }
              const nextRoom = roomKeyOf(next);
              const nextMeta = hubMetaKeyOf(next);
              const nextConn = connectionKeyOf(next);
              const nextIdentity = identityKeyOf(next);
              // 列表读取与列表房间身份核对：优先同响应 hubMeta/强 roomKey/连接身份；无身份时并发取读取时快照作见证
              const feedPromise = ctx.invoke('humanFeed', [100]).then(
                (res) => ({ ok: true, res }),
                (err) => ({ ok: false, err }),
              );
              const midPromise = feedRoomIdentitySupported
                ? Promise.resolve(null)
                : ctx.invoke('snapshot', []).catch(() => null);
              const feedOutcome = await feedPromise;
              if (ctx.signal.aborted || seq !== refreshSeq) return;
              const feedOk = Boolean(feedOutcome.ok);
              const feedRes = feedOutcome.ok ? feedOutcome.res : null;
              const fId = feedOk ? feedIdentityOf(feedRes) : feedIdentityOf(null);
              if (feedOk && fId.present) feedRoomIdentitySupported = true;
              const feedItemsOk = feedOk && Array.isArray(feedRes?.items);
              const feedErrText = isZh ? '对话流刷新失败，已保留上一条列表。' : 'Feed refresh failed; keeping the previous list.';
              const midSnap = await midPromise;
              if (ctx.signal.aborted || seq !== refreshSeq) return;
              const midIdentity = midSnap ? identityKeyOf(midSnap) : '';
              const midRoom = midSnap ? roomKeyOf(midSnap) : '';
              // 过时/身份不符/不稳定列表与跨房组合不得写入画面、位置、读标、计数或草稿：整组丢弃后重取
              if (feedOk) {
                if (fId.unstable) continue;
                if (fId.metaKey && nextMeta && fId.metaKey !== nextMeta) continue;
                if (fId.metaKey && !nextMeta) continue;
                if (fId.comparableRoomKey && fId.roomKey !== nextRoom) continue;
                if (fId.hasConnKey && fId.connKey !== nextConn) continue;
                if (midSnap && midIdentity && midIdentity !== nextIdentity) continue;
              }
              let confirm = null;
              try {
                confirm = await ctx.invoke('snapshot', []);
              } catch {
                confirm = null;
              }
              if (ctx.signal.aborted || seq !== refreshSeq) return;
              const finalSnap = confirm || next;
              const finalRoom = roomKeyOf(finalSnap);
              const finalMeta = hubMetaKeyOf(finalSnap);
              const finalConn = connectionKeyOf(finalSnap);
              const finalIdentity = identityKeyOf(finalSnap);
              if (finalIdentity !== nextIdentity) continue;
              if (feedOk) {
                if (fId.metaKey && finalMeta !== fId.metaKey) continue;
                if (fId.comparableRoomKey && fId.roomKey !== finalRoom) continue;
                if (fId.hasConnKey && fId.connKey !== finalConn) continue;
              }
              // 全部一致后才提交状态；换房/换代按稳定房间身份隔离并恢复该房草稿；仅连接代次(PID)变化不清同房草稿
              const finalStateRoom = stateRoomKeyOf(finalSnap);
              const roomChanged = Boolean(prevRoom && finalStateRoom !== prevRoom);
              const connChanged = Boolean(currentConnectionKey && finalConn !== currentConnectionKey);
              if (roomChanged) {
                saveRoomDraft(prevRoom);
                resetFeedState();
                loadRoomDraft(finalStateRoom, finalSnap, true);
                feedError = '';
              } else {
                normalizeRoomTargets(finalSnap);
              }
              if (feedOk && feedItemsOk) {
                feedError = '';
                applyFeedItems(feedRes.items, { roomReset: roomChanged });
              } else {
                if (roomChanged) resetFeedState();
                feedError = feedErrText;
              }
              currentRoomKey = finalStateRoom;
              currentConnectionKey = finalConn;
              const latestDigestId = safeNum(finalSnap?.snapshot?.latestDigestId);
              if (seenDigestId === null) seenDigestId = latestDigestId;
              else if (latestDigestId > seenDigestId) {
                seenDigestId = latestDigestId;
                roundNoticeId = latestDigestId;
              }
              const coolingNow = Boolean(finalSnap?.snapshot?.governance?.cooldownUntilMs > Date.now());
              cooldownWasActive = coolingNow;
              const jsonKey = stableRenderKey(finalSnap, '', feedback, coolingNow);
              if (!force && !roomChanged && isEditingInput()) {
                return;
              }
              // 快照与对应上下文的对话列表成对提交后再触发渲染
              if (force || roomChanged || connChanged || jsonKey !== lastKey || errorMsg !== '') {
                state = finalSnap;
                if (!urlDirty) urlDraft = finalSnap?.cloudHubUrl || '';
                lastKey = jsonKey;
                errorMsg = '';
                render({ preserveFocus: !roomChanged });
              }
              return;
            }
          } catch (err) {
            if (ctx.signal.aborted || err?.name === 'AbortError') return;
            errorMsg = err instanceof Error ? err.message : String(err);
            if ((force || !isEditingInput()) && seq === refreshSeq) render();
          } finally {
            refreshing = false;
            if (pendingRefresh && !ctx.signal.aborted) {
              pendingRefresh = false;
              void refresh(true);
            }
          }
        }
        root.addEventListener('toggle', (e) => {
          const target = e.target;
          const role = target?.getAttribute?.('data-role');
          if (role === 'fridge-wall') fridgeOpen = Boolean(target.open);
          else if (role === 'feedback-panel') feedbackOpen = Boolean(target.open);
          else if (role === 'recent-log') logOpen = Boolean(target.open);
          else if (target instanceof doc.defaultView.HTMLDetailsElement && target.classList?.contains?.('duo-details')) logOpen = Boolean(target.open);
          if (role === 'fridge-wall' || role === 'feedback-panel' || role === 'recent-log') {
            const kids = target?.children || [];
            for (const kid of kids) {
              if (String(kid?.tagName || '').toUpperCase() === 'SUMMARY' && typeof kid.setAttribute === 'function') {
                kid.setAttribute('aria-expanded', target.open ? 'true' : 'false');
                break;
              }
            }
          }
        }, { capture: true, signal: ctx.signal });

        root.addEventListener('mousedown', (e) => {
          if (ctx.signal.aborted || e.button !== 0) return;
          const btn = e.target?.closest?.('button[data-action="chat-target"]');
          if (!btn || btn.disabled) return;
          const activeEl = doc.activeElement;
          if (activeEl && activeEl.getAttribute?.('data-role') === 'chat-input' && root.contains(activeEl)) {
            // 鼠标点选收件胶囊时不抢走输入框焦点，保留光标与选区；键盘 Tab / Enter 不受影响
            e.preventDefault?.();
          }
        }, { signal: ctx.signal });

        root.addEventListener('input', (e) => {
          const role = e.target?.getAttribute?.('data-role');
          if (role === 'cloud-url') {
            urlDraft = e.target.value;
            urlDirty = true;
          } else if (role === 'join-code') {
            codeDraft = String(e.target.value || '').toUpperCase();
            codeDirty = true;
          } else if (role === 'chat-input') {
            chatDraft = String(e.target.value || '');
          } else if (role === 'fridge-input') {
            fridgeDraft = String(e.target.value || '');
            fridgeEdit++;
            const count = fridgeLength(fridgeDraft);
            const post = root.querySelector('[data-action="fridge-post"]');
            if (post) post.disabled = state?.enabled === false || !state?.snapshot || fridgeSending || !count || count > 120;
            const countEl = root.querySelector('[data-role="fridge-count"]');
            if (countEl) {
              countEl.textContent = fridgeMeter(count);
              countEl.classList?.toggle?.('is-over', count > 120);
            }
            if (!fridgeDraft.trim()) lastKey = '';
          } else if (role === 'fridge-target') {
            fridgeTarget = String(e.target.value || '');
          } else if (role === 'fridge-ttl') {
            fridgeTtl = safeNum(e.target.value, 72);
          }
        }, { signal: ctx.signal });

        root.addEventListener('keydown', (e) => {
          if (ctx.signal.aborted) return;
          if (help.esc(e) || featureGuide.esc(e)) return;
          if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.repeat || e.keyCode === 229) return;
          if (e.target?.getAttribute?.('data-role') !== 'chat-input') return;
          e.preventDefault();
          void submitChat();
        }, { signal: ctx.signal });

        root.addEventListener('click', async (e) => {
          if (ctx.signal.aborted) return;
          if (help.isBackdrop(e.target)) {
            help.close();
            return;
          }
          if (featureGuide.isBackdrop(e.target)) {
            featureGuide.close();
            return;
          }
          const btn = e.target?.closest?.('button[data-action]');
          if (!btn) return;
          const action = btn.getAttribute('data-action');
          if (action === 'help') {
            e.preventDefault?.();
            featureGuide.close(true);
            help.open(btn.getAttribute('data-help'), btn, MAIN_HELP_KEYS);
            return;
          }
          if (action === 'help-topic') {
            e.preventDefault?.();
            help.select(btn.getAttribute('data-help'));
            return;
          }
          if (action === 'help-close') {
            help.close();
            return;
          }
          if (action === 'feature-guide') {
            e.preventDefault?.();
            help.close();
            const ver = String(state?.version || '');
            if (ver) {
              featureGuideSeenVer = ver;
              writeFeatureGuideSeenVer(doc, ver);
            }
            const dot = btn.querySelector?.('[data-role="feature-guide-dot"]') || root.querySelector?.('[data-role="feature-guide-dot"]');
            if (dot) {
              if (typeof dot.remove === 'function') dot.remove();
              else dot.parentNode?.removeChild?.(dot);
            }
            const canOpenExhibit = Boolean(state?.enabled !== false && state?.mode !== 'lounge' && !state?.modeError && !state?.pairPaused);
            featureGuide.open(btn, ver, state?.mode || 'local', canOpenExhibit);
            return;
          }
          if (action === 'feature-guide-close') {
            featureGuide.close();
            return;
          }
          if (action === 'feature-guide-go-exhibit') {
            const opened = Boolean(showExhibit.openAndScroll?.());
            featureGuide.close(opened);
            return;
          }
          // 轻操作不走「全局禁用 → 重绘」：复制类要保住按钮上的「已复制」提示，收件切换不触发双次重绘丢焦点
          const isLightAction = action === 'copy-invite-code' || action === 'copy-diag' || action === 'copy-suggest' || action === 'copy-qq' || action === 'copy-email'
            || action === 'toggle-drawer' || action === 'toggle-gov-drawer' || action === 'chat-target' || action === 'icebreaker' || action === 'notice-dismiss' || action === 'chat-jump-new';
          if (!isLightAction) {
            if (actionBusy) return;
            actionBusy = true;
            setActionButtonsDisabled(true);
          }
          const area = (action === 'wake-tier' || action === 'reset-burst' || action === 'close-round') ? 'wake'
            : (action === 'fridge-post' || action === 'fridge-remove') ? 'fridge'
              : (action === 'chat-send' || action === 'chat-target' || action === 'chat-clear-cooldown') ? 'chat'
                : action.startsWith('lease-') ? 'lease' : (action === 'clear-clock-alert') ? 'clock' : 'cloud';
          try {
            if (action === 'toggle-drawer') {
              // 未手动操作过时按“异常自动展开”的当前显示态取反
              const auto = state?.enabled === false || Boolean(errorMsg || state?.hubError) || (state?.mode === 'cloud' && !state?.cloudRoom);
              drawerOpen = !(drawerOpen === null ? auto : drawerOpen);
              lastKey = '';
              render();
              return;
            } else if (action === 'toggle-gov-drawer') {
              govDrawerOpen = !govDrawerOpen;
              lastKey = '';
              render();
              return;
            } else if (action === 'icebreaker') {
              chatDraft = btn.getAttribute('data-text') || '';
              lastKey = '';
              render();
              root.querySelector('[data-role="chat-input"]')?.focus?.();
              return;
            } else if (action === 'notice-dismiss') {
              roundNoticeId = 0;
              lastKey = '';
              render();
              return;
            } else if (action === 'chat-jump-new') {
              markFeedRead();
              feedForceBottom = true;
              feedDirty = true;
              lastKey = '';
              render();
              return;
            } else if (action === 'clear-clock-alert') {
              await ctx.invoke('clearClockRollbackAlert', []);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? '已解除冻结，自动过期与额度重置恢复。' : 'Unfrozen.', 'clock');
              lastKey = '';
              await refresh(true);
            } else if (action === 'chat-target') {
              chatTarget = btn.getAttribute('data-target') || '';
              lastKey = '';
              render();
              return;
            } else if (action === 'chat-send') {
              await submitChat();
              return;
            } else if (action === 'close-round') {
              const res = await ctx.invoke('closeRoundWithDigest', []);
              if (ctx.signal.aborted) return;
              setFeedback(false, res?.digest
                ? (isZh ? '本轮已收束为同居纪要。' : 'Round saved as a digest.')
                : (isZh ? '本轮不足 2 轮有效对话，未生成纪要。' : 'Fewer than 2 valid turns, no digest created.'), 'wake');
              if (res?.digest) roundNoticeId = safeNum(res.digest.id);
              lastKey = '';
              await refresh(true);
            } else if (action === 'fridge-post') {
              if (!validRoomTarget(fridgeTarget, state)) throw new Error('对象已变更，便签未发送。请重新选择。');
              const count = fridgeLength(fridgeDraft);
              if (!count || count > 120) throw new Error(count ? fridgeLimit : (isZh ? '整理后内容为空，请补充正文。' : 'Add text to the note.'));
              const effectiveFridgeTarget = fridgeTarget;
              const edit = fridgeEdit;
              const room = currentRoomKey;
              fridgeSending = true;
              const res = await ctx.invoke('fridgePost', [{
                text: fridgeDraft,
                targetPetId: effectiveFridgeTarget === 'all' ? undefined : effectiveFridgeTarget,
                ttlHours: fridgeTtl,
              }]);
              if (ctx.signal.aborted) return;
              if (room !== currentRoomKey) return;
              if (res?.ok === false) throw new Error(res.error || res.note || (isZh ? '便签未贴上。' : 'Note not posted.'));
              if (fridgeEdit === edit) fridgeDraft = '';
              setFeedback(false, isZh ? '已贴上冰箱。' : 'Note posted.', 'fridge');
              lastKey = '';
              await refresh(true);
            } else if (action === 'fridge-remove') {
              await ctx.invoke('fridgeRemove', [btn.getAttribute('data-note-id') || '']);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? '已揭下这张便签。' : 'Note removed.', 'fridge');
              lastKey = '';
              await refresh(true);
            } else if (action === 'chat-clear-cooldown') {
              await ctx.invoke('resetBurst', []);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? '已清空连麦冷却。' : 'Cooldown cleared.', 'chat');
              lastKey = '';
              await refresh(true);
            } else if (action === 'set-mode') {
              const nextMode = btn.getAttribute('data-mode');
              await writeConnection('setMode', [nextMode]);
              if (ctx.signal.aborted) return;
              urlDirty = false;
              codeDirty = false;
              codeDraft = '';
              setFeedback(false, isZh
                ? (nextMode === 'cloud' ? '已切换到云端跨电脑房间。' : '已切换到本机同台电脑联机。')
                : `Switched to ${nextMode} mode.`, 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'save-cloud-url') {
              const inputEl = root.querySelector('[data-role="cloud-url"]');
              const nextUrl = String(inputEl ? inputEl.value : urlDraft).trim();
              const res = await writeConnection('setCloudHubUrl', [nextUrl]);
              if (ctx.signal.aborted) return;
              urlDirty = false;
              urlDraft = res?.cloudHubUrl || nextUrl;
              setFeedback(false, isZh ? `云端 Hub 地址已保存：${urlDraft}` : `Saved Cloud Hub URL: ${urlDraft}`, 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'create-cloud-room') {
              const res = await writeConnection('createCloudRoom', []);
              if (ctx.signal.aborted) return;
              codeDirty = false;
              codeDraft = '';
              const code = res?.room?.inviteCode || '';
              setFeedback(false, isZh ? `已创建云端同居房间，邀请码：${code}` : `Cloud room created: ${code}`, 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'join-cloud-room') {
              const inputEl = root.querySelector('[data-role="join-code"]');
              const code = String(inputEl ? inputEl.value : codeDraft).trim().toUpperCase();
              if (!code) {
                setFeedback(true, isZh ? '请先输入 8 位邀请码。' : 'Enter invite code first.', 'cloud');
                lastKey = '';
                render();
                return;
              }
              await writeConnection('joinCloudRoom', [code]);
              if (ctx.signal.aborted) return;
              codeDirty = false;
              codeDraft = '';
              setFeedback(false, isZh ? `已加入云端同居房间 ${code}` : `Joined cloud room ${code}`, 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'leave-cloud-room') {
              await writeConnection('leaveCloudRoom', []);
              if (ctx.signal.aborted) return;
              codeDirty = false;
              codeDraft = '';
              setFeedback(false, isZh ? '已离开当前云端房间。' : 'Left cloud room.', 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'rotate-invite-code') {
              const res = await ctx.invoke('rotateInviteCode', []);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? `房间邀请码已刷新：${res?.inviteCode || ''}` : `Invite code rotated: ${res?.inviteCode || ''}`, 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'lease-refresh') {
              lastKey = '';
              await refresh(true);
            } else if (action === 'lease-dissolve-arm') {
              leaseDissolveArmed = true;
              lastKey = '';
              render();
            } else if (action === 'lease-dissolve-cancel') {
              leaseDissolveArmed = false;
              lastKey = '';
              render();
            } else if (action === 'lease-dissolve-confirm') {
              const res = await ctx.invoke('dissolveSharedLease', ['面板二次确认退租']);
              if (ctx.signal.aborted) return;
              leaseDissolveArmed = false;
              if (res?.ok !== true) throw new Error(res?.error || res?.note || (isZh ? '退租未完成，请刷新后重试。' : 'Refresh and retry the lease request.'));
              setFeedback(false, res.note || (isZh ? '已申请退租。' : 'Lease dissolved.'), 'lease');
              lastKey = '';
              await refresh(true);
            } else if (action === 'copy-invite-code') {
              const code = state?.cloudRoom?.inviteCode || '';
              if (code) {
                const ok = await copyText(code, doc, root);
                if (!ctx.signal.aborted) flashBtn(ctx, btn, 'copy-invite-code', copied(ok), isZh ? '复制邀请码' : 'Copy Code');
              }
            } else if (action === 'wake-tier') {
              const tier = btn.getAttribute('data-tier');
              await ctx.invoke('setWakeTier', [tier]);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? `唤醒档位已切换为「${wakeText(tier)}」` : `Wake tier set to ${tier}`, 'wake');
              lastKey = '';
              await refresh(true);
            } else if (action === 'reset-burst') {
              await ctx.invoke('resetBurst', []);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? '已清空连麦冷静期。' : 'Cooldown reset.', 'wake');
              lastKey = '';
              await refresh(true);
            } else if (action === 'copy-diag') {
              const ok = await copyText(buildDiagnostics(state), doc, root);
              if (!ctx.signal.aborted) flashBtn(ctx, btn, 'copy-diag', copied(ok), isZh ? '复制诊断（报 bug）' : 'Copy Diagnostics');
            } else if (action === 'copy-suggest') {
              const ok = await copyText(buildSuggestionTemplate(state, isZh), doc, root);
              if (!ctx.signal.aborted) flashBtn(ctx, btn, 'copy-suggest', copied(ok), isZh ? '复制建议模板（提意见）' : 'Copy Suggestion Template');
            } else if (action === 'copy-qq') {
              const ok = await copyText(QQ_GROUP, doc, root);
              if (!ctx.signal.aborted) flashBtn(ctx, btn, 'copy-qq', copied(ok), isZh ? '复制群号' : 'Copy QQ');
            } else if (action === 'copy-email') {
              const ok = await copyText(FEEDBACK_EMAIL, doc, root);
              if (!ctx.signal.aborted) flashBtn(ctx, btn, 'copy-email', copied(ok), isZh ? '复制邮箱' : 'Copy Email');
            }
          } catch (err) {
            if (ctx.signal.aborted || err?.name === 'AbortError') return;
            setFeedback(true, err instanceof Error ? err.message : String(err), area);
            lastKey = '';
            render();
            } finally {
              // 只有非轻操作才收尾重绘；复制 / 破冰 / 帮助等轻操作重绘会冲掉「已复制」提示并让输入框失焦
              if (!isLightAction) {
                if (action === 'fridge-post') fridgeSending = false;
                actionBusy = false;
                if (!ctx.signal.aborted) {
                  // 按各按钮自己的条件恢复可用态；不能一律解禁（会把「结束本轮」「贴上冰箱」误点亮）
                  help.reattach();
                  featureGuide.reattach();
                  render();
                }
              }
            }
        }, { signal: ctx.signal });

        function wakeText(tier) {
          return zhLabel(WAKE_ZH, tier, isZh);
        }

        void refresh(true);
        ctx.interval(() => {
          void refresh(false);
        }, 4000);
        ctx.interval(() => {
          const expired = updateCooldownBadge();
          if (expired && !isEditingInput()) {
            lastKey = '';
            void refresh(true);
          }
        }, 1000);
      },
    },

    digests: {
      mount(ctx) {
        const { doc, isZh, root, help, t, copied } = createPanelShell(ctx);

        let items = [];
        let nextBeforeId = null;
        let total = 0;
        let keywordDraft = '';
        let keyword = '';
        let source = 'all';
        let tag = '';
        let loading = false;
        let loadSeq = 0;
        let page = 1;
        let loadError = '';
        let debounceSeq = 0;
        // 展开中的原文摘录：重绘后保持展开，轮询也不去打断
        const openIds = new Set();
        const setTimer = typeof ctx.timeout === 'function' ? ctx.timeout : setTimeout;

        function render() {
          if (ctx.signal.aborted) return;
          const hadKeywordFocus = doc.activeElement?.getAttribute?.('data-role') === 'digest-keyword';
          for (const id of [...openIds]) {
            if (!items.some((d) => safeNum(d.id) === id)) openIds.delete(id);
          }
          const tags = [...new Set([tag, ...items.flatMap((d) => (Array.isArray(d.tags) ? d.tags : []))])]
            .filter(Boolean)
            .slice(0, 8);
          const byDay = new Map();
          for (const d of items) {
            const day = String(d.createdAtLocal || '').slice(0, 10) || (isZh ? '更早' : 'Earlier');
            if (!byDay.has(day)) byDay.set(day, []);
            byDay.get(day).push(d);
          }
          const span = (d) => {
            const pick = (ms) => {
              if (!(ms > 0)) return '';
              const dt = new Date(ms);
              return Number.isNaN(dt.getTime()) ? '' : `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
            };
            const start = pick(d.startedAtMs);
            const end = pick(d.endedAtMs);
            return start && end ? `${start}-${end}` : String(d.createdAtLocal || '').slice(11, 16);
          };
          const tierBadge = (d) => {
            if (d.tier === 'T1_CANDIDATE') return isZh ? '待室友共鸣' : 'Awaiting resonance';
            if (d.tier === 'SUPERSEDED') return isZh ? '已更新替代' : 'Superseded';
            if (d.tier === 'T2_RESONANT') return isZh ? '双宠共鸣' : 'Resonant';
            return '';
          };
          const tagTypeBadge = (d) => {
            const tt = String(d.tagType || '');
            if (!tt || tt === 'general') return '';
            const mapZh = {
              promise: '约定',
              preference: '偏好',
              milestone: '里程碑',
              inside_joke: '专属梗',
              emotion_note: '心情手记',
            };
            const mapEn = {
              promise: 'Promise',
              preference: 'Preference',
              milestone: 'Milestone',
              inside_joke: 'Inside joke',
              emotion_note: 'Emotion note',
            };
            return (isZh ? mapZh[tt] : mapEn[tt]) || '';
          };
          const card = (d) => {
            const tLabel = tierBadge(d);
            const catLabel = tagTypeBadge(d);
            const metaParts = [];
            if (d.dueLocalDate) metaParts.push(isZh ? `约定日期：${d.dueLocalDate}` : `Due: ${d.dueLocalDate}`);
            if (d.secondedNote) metaParts.push(isZh ? `共鸣附言：${d.secondedNote}` : `Resonance note: ${d.secondedNote}`);
            if (d.tier === 'SUPERSEDED' && d.supersededReason) metaParts.push(isZh ? `替代说明：${d.supersededReason}` : `Replaced: ${d.supersededReason}`);
            return `<article class="duo-digest-card${d.tier === 'SUPERSEDED' ? ' is-superseded' : ''}" data-digest-id="${safeNum(d.id)}">
            <h4 class="duo-digest-title">${storedText(d.title || d.summary, isZh)}<span class="duo-tag">${esc(d.source === 'pet' ? (isZh ? '桌宠手记' : 'Pet note') : (isZh ? '自动收束' : 'Auto digest'))}</span>${tLabel ? `<span class="duo-tag">${esc(tLabel)}</span>` : ''}${catLabel ? `<span class="duo-tag">${esc(catLabel)}</span>` : ''}</h4>
            <p class="duo-muted">${esc(span(d))} · ${isZh ? `${safeNum(d.turnCount)} 轮` : `${safeNum(d.turnCount)} turns`}${Array.isArray(d.participants) && d.participants.length ? ` · ${esc(d.participants.join('、'))}` : ''}</p>
            <p class="duo-digest-summary">${storedText(d.summary, isZh)}</p>
            ${metaParts.length ? `<p class="duo-digest-meta-note">${storedText(metaParts.join(' · '), isZh)}</p>` : ''}
            <div class="duo-digest-tags">${(Array.isArray(d.tags) ? d.tags : []).map((x) => `<span class="duo-tag">${storedText(x, isZh)}</span>`).join('')}</div>
            <details class="duo-digest-raw" data-digest-id="${safeNum(d.id)}"${openIds.has(safeNum(d.id)) ? ' open' : ''}><summary>${isZh ? '展开原文摘录' : 'Show excerpt'}</summary><pre class="duo-digest-pre">${storedText(d.rawExcerpt || '', isZh)}</pre></details>
            <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-action="digest-copy" data-digest-id="${safeNum(d.id)}">${isZh ? '复制摘要' : 'Copy summary'}</button>
          </article>`;
          };
          const sourceBtn = (value, label) => `<button type="button" class="duo-chat-cap${source === value ? ' is-active' : ''}" data-action="digest-source" data-source="${value}">${esc(label)}</button>`;

          root.innerHTML = `
            <header class="duo-topbar">
              <div class="duo-title-wrap">
                <h2 class="duo-title">${isZh ? '同居纪要' : 'Duo Digests'}</h2>
                <span class="duo-tag">${isZh ? `共 ${total} 条` : `${total} total`}</span>
              </div>
              <div class="duo-title-wrap duo-topbar-actions">
                ${help.button('digests', isZh ? '同居纪要' : 'Duo Digests')}
              </div>
            </header>
            ${loadError ? `<div class="duo-feedback is-err" role="alert">${esc(isZh ? `纪要读取失败：${loadError}` : `Could not load digests: ${loadError}`)}</div>` : ''}
            <div class="duo-digest-guide">${isZh
              ? '仅<strong>双宠共鸣</strong>与<strong>自动收束</strong>条目会追加写入开放收件箱 <code>keepsake-inbox/duo-digest.jsonl</code>（待室友共鸣的候选手记暂不入箱）；若已安装并启用『拾光手账』将自动沉淀为长期记忆，未安装时所有纪要仍完整保存在本页。'
              : 'Only <strong>Resonant</strong> and <strong>Auto digest</strong> entries are appended to the open inbox <code>keepsake-inbox/duo-digest.jsonl</code> (awaiting-resonance candidates stay here). With Keepsake Memory enabled they become long-term memories; otherwise all digests stay complete on this page.'}</div>
            <div class="duo-digest-filters">
              <input type="search" class="duo-input" data-role="digest-keyword" value="${esc(keywordDraft)}" placeholder="${isZh ? '搜索纪要关键词…' : 'Search digests…'}" />
              <div class="duo-chat-targets" role="group" aria-label="${isZh ? '来源' : 'Source'}">
                ${sourceBtn('all', isZh ? '全部' : 'All')}${sourceBtn('auto', isZh ? '自动收束' : 'Auto digest')}${sourceBtn('pet', isZh ? '桌宠手记' : 'Pet note')}
              </div>
              <div class="duo-chat-targets" role="group" aria-label="${isZh ? '标签' : 'Tags'}">
                ${tags.map((x) => `<button type="button" class="duo-chat-cap${tag === x ? ' is-active' : ''}" data-action="digest-tag" data-tag="${esc(x)}">${esc(x)}${tag === x ? ' ×' : ''}</button>`).join('')}
              </div>
            </div>
            <div class="duo-digest-timeline">
              ${[...byDay.entries()].map(([day, list]) => `<h3 class="duo-digest-day">${esc(day)}</h3>${list.map(card).join('')}`).join('')}
              ${!items.length ? `<p class="duo-muted">${loading ? (isZh ? '正在读取纪要…' : 'Loading digests…') : (isZh ? '还没有符合条件的纪要。' : 'No digests match.')}</p>` : ''}
            </div>
            ${nextBeforeId ? `<button type="button" class="duo-btn duo-btn-ghost" data-action="digest-more"${loading ? ' disabled' : ''}>${isZh ? '加载更多' : 'Load more'}</button>` : ''}
          `;
          if (hadKeywordFocus) root.querySelector('[data-role="digest-keyword"]')?.focus?.();
          help.reattach();
        }

        async function load(more) {
          if (ctx.signal.aborted || (more && loading)) return;
          const seq = ++loadSeq;
          loading = true;
          if (more) {
            const btn = root.querySelector('[data-action="digest-more"]');
            if (btn) btn.disabled = true;
          }
          try {
            const res = await ctx.invoke('listDigests', [{
              limit: 20,
              ...(more && nextBeforeId ? { beforeId: nextBeforeId } : {}),
              ...(keyword ? { keyword } : {}),
              ...(source !== 'all' ? { source } : {}),
              ...(tag ? { tag } : {}),
            }]);
            if (ctx.signal.aborted || seq !== loadSeq) return;
            const fresh = Array.isArray(res?.items) ? res.items : [];
            const seen = new Set(items.map((d) => d.id));
            items = more ? [...items, ...fresh.filter((d) => !seen.has(d.id))] : fresh;
            nextBeforeId = res?.nextBeforeId ?? null;
            total = safeNum(res?.total, items.length);
            page = more ? page + 1 : 1;
            loadError = '';
          } catch (err) {
            if (ctx.signal.aborted || seq !== loadSeq) return;
            // 读失败时保留已加载的内容，只提示错误
            loadError = err instanceof Error ? err.message : String(err);
          } finally {
            if (seq === loadSeq) {
              loading = false;
              render();
            }
          }
        }

        root.addEventListener('input', (e) => {
          if (e.target?.getAttribute?.('data-role') !== 'digest-keyword') return;
          keywordDraft = String(e.target.value || '');
          // 防抖 300ms：停顿后再按关键词重新查询；靠序号作废旧定时器
          const seq = ++debounceSeq;
          setTimer(() => {
            if (seq !== debounceSeq || ctx.signal.aborted) return;
            keyword = keywordDraft.trim();
            void load(false);
          }, 300);
        }, { signal: ctx.signal });

        root.addEventListener('toggle', (e) => {
          const el = e.target;
          if (!el?.classList?.contains?.('duo-digest-raw')) return;
          const id = safeNum(el.getAttribute?.('data-digest-id'));
          if (el.open) openIds.add(id);
          else openIds.delete(id);
        }, { capture: true, signal: ctx.signal });

        root.addEventListener('keydown', (e) => {
          help.esc(e);
        }, { signal: ctx.signal });

        root.addEventListener('click', async (e) => {
          if (ctx.signal.aborted) return;
          const btn = e.target?.closest?.('button[data-action]');
          if (helpActions(help, e, btn, btn?.getAttribute?.('data-action'))) return;
          if (!btn) return;
          const action = btn.getAttribute('data-action');
          if (action === 'digest-source') {
            source = btn.getAttribute('data-source') || 'all';
            await load(false);
          } else if (action === 'digest-tag') {
            tag = tag === btn.getAttribute('data-tag') ? '' : (btn.getAttribute('data-tag') || '');
            await load(false);
          } else if (action === 'digest-more') {
            await load(true);
          } else if (action === 'digest-copy') {
            const id = safeNum(btn.getAttribute('data-digest-id'));
            const d = items.find((x) => safeNum(x.id) === id);
            const ok = d ? await copyText(d.summary || '', doc, root) : false;
            if (!ctx.signal.aborted) flashBtn(ctx, btn, `digest-copy-${id}`, copied(ok), isZh ? '复制摘要' : 'Copy summary');
          }
        }, { signal: ctx.signal });

        void load(false);
        ctx.interval(() => {
          // 正在搜索、翻过页或展开着摘录时不轮询，免得把「加载更多」和展开态冲掉
          if (doc.activeElement?.getAttribute?.('data-role') === 'digest-keyword') return;
          if (page > 1 || openIds.size || loading) return;
          void load(false);
        }, 15000);
      },
    },
  },
};

// Presentation only. A name, badge or short number never selects a recipient.
function loungeNames(view) {
  const active = new Map((view?.members || []).map(s => [s.id, s.name]));
  const names = new Map(active);
  const remember = (id, label) => {
    if (!id || id === 'all' || names.has(id)) return;
    // Older snapshots have a display suffix. Only strip it when it matches the
    // full sender/target already on the post. Never identify a seat by parsing it.
    const suffix = ' · ' + id.slice(0, 8);
    names.set(id, label?.endsWith(suffix) ? label.slice(0, -suffix.length) : '当时的室友');
  };
  for (const post of view?.messages || []) {
    remember(post.sender, post.label);
    remember(post.target, post.audience);
  }
  const colors = '红金紫青银蓝绿橙粉白彩灰翠碧黄黑';
  const shapes = ['风铃','纸鹤','星星','月亮','贝壳','风筝','帆船','枫叶','花朵','铃铛','羽毛','蝴蝶','海豚','海星','雨伞','气球'];
  const digits = id => id.replaceAll('-', '');
  const normalize = name => name.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200d\ufeff]/gu, '');
  const labels = new Map();
  for (const [id, name] of names) {
    const peers = [...names].filter(([other, title]) => other !== id && normalize(title) === normalize(name));
    let label = name;
    if (peers.length) {
      const code = digits(id);
      const mark = i => shapes[parseInt(code[i], 16)];
      label += ' · ' + colors[parseInt(code[0], 16)] + mark(1);
      // A primary badge may coincide. Extend only the tied labels, using
      // distinguishing digits, independent of list order and display position.
      let tied = peers.map(([other]) => digits(other)).filter(other => other.slice(0, 2) === code.slice(0, 2));
      for (let i = 2; tied.length && i < code.length; i++) {
        const same = tied.filter(other => other[i] === code[i]);
        if (same.length !== tied.length) label += '·' + mark(i);
        tied = same;
      }
    }
    labels.set(id, label + (active.has(id) ? '' : '（已退出）'));
  }
  const label = id => storedText(labels.get(id) || '当时的室友', true);
  const verify = [...labels.keys()].map(id => {
    let n = 8;
    while (n < id.length && [...names.keys()].some(other => other !== id && other.startsWith(id.slice(0, n)))) n++;
    return `<li><bdi>${label(id)}</bdi> <samp>${esc(id.slice(0, n))}</samp></li>`;
  }).join('');
  return { label, verify };
}

// The lounge is a sibling of the legacy renderer so a pair refresh never
// replaces an active draft. It has no access to the pair feed or pair tools.
function mountLounge(ctx, pair) {
  if (typeof ctx.root.insertBefore !== 'function') return () => {};
  const doc = ctx.root.ownerDocument;
  const isZh = !ctx.language || String(ctx.language).startsWith('zh');
  const box = doc.createElement('section');
  box.className = 'duo-root duo-lounge';
  ctx.root.insertBefore(box, pair);
  box.hidden = true;
  const loungeFeatureGuide = createFeatureGuide(box, doc, isZh);
  let loungeGuideSeenVer = readFeatureGuideSeenVer(doc);
  let view = null;
  let scope = '';
  let code = '';
  let codeExpiry = 0;
  let inputCode = '';
  let target = '';
  let draft = '';
  let kind = 'chat';
  let nonce = '';
  let feedback = '';
  let leaveArmed = false;
  let unreadOnly = false;
  let busy = false;
  let generation = 0;
  let only = false;
  let version = '';
  const q = role => box.querySelector('[data-lounge="' + role + '"]');
  const button = (action, title, secondary = false) =>
    `<button type="button" data-lounge-action="${action}" class="duo-btn${secondary ? ' duo-btn-ghost' : ''}">${title}</button>`;
  const changed = '成员已变更，未发送。草稿已保留，请重选收件人。';
  const call = payload => ctx.invoke('lounge', [payload]);

  function paint() {
    const v = view;
    const waiting = v?.state === 'pending';
    const joined = v?.state === 'joined';
    const people = v?.members || [];
    const { label, verify } = loungeNames(v);
    const verifyOpen = box.querySelector('details[data-verify]')?.open;
    const others = people.filter(s => s.id !== v?.me && !s.pending);
    const approved = people.find(s => s.id === v?.me)?.agreed;
    const helpOpen = box.querySelector('details[data-guide]')?.open;
    const expanded = only || waiting || v?.candidate || box.querySelector('details[data-room]')?.open;
    const focused = doc.activeElement?.getAttribute('data-lounge');
    const field = focused && q(focused);
    const selection = field && [field.selectionStart, field.selectionEnd, field.selectionDirection];
    const title = only ? '我们的家 · 本机客厅' : '本机客厅';
    const hint = joined ? `${people.filter(s => !s.pending).length} / 3 位 · ${v.unread} 条未读`
      : waiting ? '等待逐人确认' : '可选 · 与双人房分开';
    const feed = (v?.messages || []).slice().reverse().map(p => {
      const when = new Date(p.at);
      const time = when.toLocaleString('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false });
      // Legacy public posts do not carry the full historical listener IDs.
      const to = p.target === 'all' ? '当时的大家' : p.target === v.me ? '我' : label(p.target);
      return `<li class="duo-lounge-post${p.unread ? ' is-new' : ''}">
        <div class="duo-lounge-address">
          <strong>发给 <bdi>${to}</bdi></strong>
          <small>${p.kind === 'note' ? '便签' : '发言'}${p.unread ? ' · 未读' : ''} · ${esc(p.delivery || (p.live === 2 ? '已进入会话' : '交付回执不明'))}</small>
        </div>
        <p>${storedText(p.body, true)}</p>
        <small>来自 <bdi>${p.sender === v.me ? '我' : label(p.sender)}</bdi>${p.manual ? '（面板）' : ''} · ${esc(time)}</small>
      </li>`;
    }).join('');
    const notice = `<span role="status" data-lounge="notice">${esc(feedback)}</span>`;
    const guideVer = String(version || '');
    const guideUnread = Boolean(guideVer && loungeGuideSeenVer !== guideVer);
    box.innerHTML = `<details class="duo-card" data-room ${expanded ? 'open' : ''}>
      <summary><strong>${title}</strong> <span class="duo-tag">${hint}</span>${only && version ? ` <small class="duo-muted">v${esc(version)}</small>` : ''}${only ? ` ${featureGuideButtonHtml(isZh, guideUnread)}` : ''}</summary>
      <details data-guide ${helpOpen ? 'open' : ''}><summary>怎么用 · 谁能看见</summary>
        <p>原两位保留本机双人房。新住户先选「仅本机客厅」再启用。各端需更新至同一新版，同一系统账户最多三位。合租与结伴旅行继续限原双人房。云端仅限两位，不支持客厅。</p>
        <p>回退旧版前先退出客厅，新住户还需停用扩展，避免旧版误入双人房。</p>
        <p>新开客厅后逐位邀请。同名看名牌，必要时展开「核对短号」。申请人和已有成员全部同意才生效。邀请码和申请各限十分钟。成员都能邀请，关机后保留席位。</p>
        <p>发件人和选定听众可看消息及便签。大家仅指发送时的成员。不会分享双人房、生活投影、手账或私信。这里只按实例分开，同一系统账户下能读文件的程序仍可查看。</p>
      </details>
      ${!v ? '' : !joined && !waiting ? `
        <p>新建空客厅，或用另一位住户给你的一次性邀请码申请加入。</p>
        <div class="duo-lounge-row">${button('create','新建空客厅')}
          <input class="duo-input" data-lounge="code" placeholder="16 位邀请码" aria-label="邀请码" maxlength="16" autocomplete="off" value="${esc(inputCode)}">
          ${button('join','申请加入',true)}
        </div>` : `
        <div class="duo-lounge-row duo-lounge-people" aria-label="客厅住户">${people.map(s =>
          `<span class="duo-tag"><bdi>${label(s.id)}</bdi>${s.id === v.me ? '（我）' : ''}${s.pending ? ' · 申请人' : ''}${s.listening ? ' · 已授权对聊' : ''}${v.candidate ? (s.agreed ? ' · 同意' : ' · 待确认') : ''}</span>`).join('')}</div>
        <details data-verify ${verifyOpen ? 'open' : ''}>
          <summary>核对短号</summary>
          <p>同名看名牌。请和对方核对当前短号，不能确定就先不发。</p>
          <ul>${verify}</ul>
        </details>
        ${v.candidate ? `<p>请核对以上每位成员。所有人同意后，申请人才能看到之后发给自己的内容。</p><div class="duo-lounge-row">
          ${approved ? '已同意，等其他人确认' : button('approve','同意这份名单')}
          ${button('reject', waiting ? '撤回申请' : '不同意',true)}</div>` : ''}
        ${joined && people.length < 3 && !v.candidate ? `<div class="duo-lounge-row">
          ${button('invite', code ? '换一个邀请码' : '邀请一位室友',true)}
          ${code ? `<span>一次有效，十分钟内使用 <code>${esc(code)}</code></span>` : ''}</div>` : ''}
        ${joined ? `
          <div class="duo-lounge-row">
            ${button('listen',v.listening ? '关闭定向对聊' : '开启定向对聊',true)}
            <span role="status">${esc(v.chatStatus || '')}</span>
          </div>
          <p class="duo-muted">请各端一起更新。双方在设置选「即时对聊」并在这里开启后，桌宠用 duo_say 单独发给对方的新话可进入模型会话，可能消耗额度。名单变化需重开。</p>
          <p class="duo-muted">关闭后，尚未交给宿主的对聊会停止。已经交出的内容可能稍后进入会话，无法保证撤回。进入会话不等于已读或答复，回执不明请勿补发。</p>
          <p class="duo-muted">面板留言、群发和便签不唤醒。桌宠每隔 20 秒可说一句，第四句只留言，随后休息 12 分钟。</p>
          <div class="duo-lounge-row duo-lounge-compose">
            <label>收件人
              <select data-lounge="target" class="duo-input" ${others.length ? '' : 'disabled'}>
                <option value="">${others.length ? '请选择收件人' : '请先邀请室友'}</option>
                ${others.length ? '<option value="all">大家（当前住户）</option>' : ''}
                ${others.map(s => `<option value="${esc(s.id)}">${label(s.id)}</option>`).join('')}
              </select>
            </label>
            <label>方式 <select data-lounge="kind" class="duo-input"><option value="chat">发话</option><option value="note">留便签</option></select></label>
          </div>
          <textarea data-lounge="draft" class="duo-input" rows="2" placeholder="写给室友，离线也能收到" aria-label="客厅草稿" aria-keyshortcuts="Control+Enter Meta+Enter">${esc(draft)}</textarea>
          <div class="duo-lounge-row duo-lounge-actions">
            ${button('send','发送')}${notice}
            <span class="duo-muted">Ctrl + 回车发送</span>
          </div>
          <div class="duo-lounge-row duo-lounge-recent">
            <strong>最近留言</strong><span class="duo-muted">七天内 · 最多 50 条</span>
            ${v.unread ? button('read','本页标为已读',true) : ''}
            ${v.unread || unreadOnly ? button('filter',unreadOnly ? '查看全部' : '只看未读',true) : ''}
          </div>
          ${feed ? `<ol class="duo-lounge-feed">${feed}</ol>` : '<p class="duo-muted">还没有发给你的消息或便签。</p>'}
          <div class="duo-lounge-row duo-lounge-footer">${button('refresh','刷新',true)}${leaveArmed ? `退出后即使重新加入也无法再看之前的留言。已交宿主的内容可能稍后进入会话，无法保证撤回。${button('leave','确认退出')}${button('stay','留下',true)}` : button('arm','退出客厅',true)}</div>` : ''}`}
      ${joined ? '' : `<div class="duo-lounge-row">${button('refresh','刷新',true)}${notice}</div>`}
    </details>`;
    if (joined) {
      q('target').value = target;
      q('kind').value = kind;
      box.querySelector('[data-lounge-action=send]').disabled = !others.length;
    }
    if (focused && q(focused)) {
      q(focused).focus({ preventScroll: true });
      if (typeof selection?.[0] === 'number') q(focused).setSelectionRange(...selection);
    }
    loungeFeatureGuide.reattach();
  }

  async function load(op = 'refresh') {
    if (busy || !scope || ctx.signal.aborted) return;
    const epoch = ++generation;
    const active = () => epoch === generation && !ctx.signal.aborted;
    const before = view;
    const write = op !== 'refresh';
    let refreshRoster = false;
    if (write) busy = true;
    try {
      if (write) {
        let data = { op, key: before?.key, candidate: before?.candidate };
        if (op === 'listen') data.enabled = !before.listening;
        if (op === 'join') data.code = inputCode;
        if (op === 'read') Object.assign(data, { op: 'inbox', markRead: true, unreadOnly, seen: before.messages.map(p => p.id) });
        if (op === 'send') {
          if (!target) throw new Error(draft.trim() ? '请选择听众。草稿已保留。' : '请选择听众。');
          if (!draft.trim()) throw new Error('请先写下留言。');
          if (draft.trim().length > 240) throw new Error('留言最多 240 个 UTF-16 单元，请缩短后重发。草稿已保留。');
          nonce ||= globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2);
          Object.assign(data, { kind, target, text: draft, requestId: nonce });
        }
        for (const el of box.querySelectorAll('button,input,textarea,select')) el.disabled = true;
        const result = await call(data);
        if (!active()) return;
        feedback = op === 'send' ? '已存入收件箱，仅作留言。' : op === 'leave' ? '已退出客厅。'
          : op === 'listen' && !data.enabled ? '已关闭。已交宿主的内容仍可能进入会话，无法保证撤回。' : '';
        if (op === 'send') draft = nonce = '';
        if (op === 'join') inputCode = '';
        if (op === 'invite') { code = result.code; codeExpiry = result.deadline; }
        leaveArmed = false;
      }
      const next = await call({ op: 'inbox', unreadOnly });
      if (!active()) return;
      const expired = code && (codeExpiry <= Date.now() || next.candidate);
      if (!write && !expired && JSON.stringify(next) === JSON.stringify(before)) return;
      if (expired) code = '';
      if (before?.key !== next.key) {
        if (before?.me !== next.me) draft = '';
        else if (op !== 'send' && (draft || target)) feedback = draft ? changed : '成员已变更，请重选收件人。';
        target = nonce = code = '';
        leaveArmed = false;
      }
      view = next;
      paint();
    } catch (err) {
      if (!active()) return;
      feedback = err?.message || '客厅暂不可用，请刷新或核对版本。';
      if (op === 'send' && feedback.includes('成员已变更')) {
        target = nonce = '';
        feedback = changed;
        refreshRoster = true;
      }
      if (!write) {
        // Never show cached messages after an authorization/read failure.
        if (view) view = { ...view, members: [], messages: [], unread: 0, candidate: undefined };
        target = '';
      }
      paint();
    } finally {
      if (active()) {
        busy = false;
        if (op === 'send') q(target ? 'draft' : 'target')?.focus({ preventScroll: true });
        if (refreshRoster) void load();
      }
    }
  }

  box.addEventListener('keydown', e => {
    if (loungeFeatureGuide.esc(e)) return;
    if (e.target !== q('draft') || e.key !== 'Enter' || (!e.ctrlKey && !e.metaKey) || e.isComposing || e.repeat || e.keyCode === 229) return;
    e.preventDefault();
    if (!busy && !box.querySelector('[data-lounge-action=send]')?.disabled) void load('send');
  }, { signal: ctx.signal });
  box.addEventListener('input', e => {
    if (e.target === q('draft')) {
      draft = e.target.value;
      if (!draft || feedback !== changed) {
        feedback = '';
        q('notice').textContent = '';
      }
    }
    if (e.target === q('code')) inputCode = e.target.value;
    nonce = '';
  }, { signal: ctx.signal });
  box.addEventListener('change', e => {
    if (e.target === q('target')) {
      target = e.target.value;
      feedback = '';
      q('notice').textContent = '';
    }
    if (e.target === q('kind')) kind = e.target.value;
    nonce = '';
  }, { signal: ctx.signal });
  box.addEventListener('click', e => {
    if (loungeFeatureGuide.isBackdrop(e.target)) {
      loungeFeatureGuide.close();
      return;
    }
    const fgBtn = e.target?.closest?.('button[data-action]');
    const fgAct = fgBtn?.getAttribute?.('data-action');
    if (fgAct === 'feature-guide') {
      e.preventDefault();
      e.stopPropagation();
      const ver = String(version || '');
      if (ver) {
        loungeGuideSeenVer = ver;
        writeFeatureGuideSeenVer(doc, ver);
      }
      const dot = fgBtn.querySelector?.('[data-role="feature-guide-dot"]') || box.querySelector?.('[data-role="feature-guide-dot"]');
      if (dot) {
        if (typeof dot.remove === 'function') dot.remove();
        else dot.parentNode?.removeChild?.(dot);
      }
      loungeFeatureGuide.open(fgBtn, ver, 'lounge', false);
      return;
    }
    if (fgAct === 'feature-guide-close') {
      e.preventDefault();
      e.stopPropagation();
      loungeFeatureGuide.close();
      return;
    }
    const op = e.target.closest('[data-lounge-action]')?.getAttribute('data-lounge-action');
    if (!op || busy) return;
    if (op === 'filter') { unreadOnly = !unreadOnly; paint(); void load(); return; }
    if (op === 'arm' || op === 'stay') { leaveArmed = op === 'arm'; paint(); return; }
    void load(op);
  }, { signal: ctx.signal });
  return state => {
    const now = state.loungeSupported && state.enabled ? state.mode : '';
    if (scope !== now) {
      scope = now;
      generation++;
      busy = unreadOnly = leaveArmed = false;
      view = null;
      feedback = code = draft = inputCode = target = nonce = '';
      loungeFeatureGuide.close(true);
      box.replaceChildren();
    }
    only = state.mode === 'lounge' || Boolean(state.modeError);
    version = state.version;
    box.hidden = false;
    pair.hidden = only;
    if (state.modeError) {
      loungeFeatureGuide.close(true);
      box.textContent = state.modeError;
    }
    else if (scope) void load();
    else if (!box.hidden) box.textContent = state.mode === 'cloud' ? '云端仅支持双人房。本机客厅需要新版和同一系统账户。' : state.loungeSupported ? '新住户先选「仅本机客厅」再启用多宠同居。' : '当前版本不支持本机客厅，请先更新。';
  };
}

const EXHIBIT_STATUS_ZH = {
  pending: '筹备中',
  negotiating: '协商中',
  confirmed: '已确认',
  in_progress: '进行中',
  completed: '已完成',
  withdrawn: '已撤回',
  cancelled: '已取消',
  declined: '已婉拒',
  expired: '已过期',
};
const EXHIBIT_TERMINAL = new Set(['withdrawn', 'cancelled', 'declined', 'expired', 'completed']);

// 同屋小展览（12）独立兄弟挂载：避免改动主渲染与 sunlit/airy 样式分支产生冲突。
function mountExhibit(ctx, pair) {
  if (typeof ctx.root.insertBefore !== 'function' || typeof ctx.root.appendChild !== 'function') return () => {};
  const doc = ctx.root.ownerDocument;
  const isZh = !ctx.language || String(ctx.language).startsWith('zh');
  const box = doc.createElement('section');
  box.className = 'duo-root duo-exhibit';
  box.setAttribute('data-card', 'room-exhibit');
  ctx.root.appendChild(box);
  box.hidden = true;

  let hostState = null;
  let expanded = false;
  let guideOpen = false;
  let loading = false;
  let busy = false;
  let loadedOnce = false;
  let myPetId = '';
  let items = [];
  let active = null;
  let feedback = '';
  let feedbackErr = false;
  let endArmed = false;

  const drafts = {
    lookupId: '',
    newInvitees: '',
    newTheme: '',
    newZone: '客厅',
    newCorner: '',
    newNote: '',
    themeTitle: '',
    themeZone: '',
    themeCorner: '',
    themeNote: '',
    pickItemId: '',
    pickLabel: '',
    shareGuests: '',
    tags: {},
  };

  const setMsg = (isErr, msg) => {
    feedbackErr = isErr;
    feedback = msg || '';
  };

  const parseIds = (raw) => [...new Set(String(raw || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean))];
  const roleName = (v, petId) => {
    const hit = (v?.participants || []).find((p) => p.petId === petId);
    return hit?.displayName || petId;
  };
  const statusZh = (s) => EXHIBIT_STATUS_ZH[s] || s || '筹备中';

  async function rpc(payload) {
    const res = await ctx.invoke('playExhibit', [payload]);
    if (!res || res.ok !== true) {
      const err = res?.error || {};
      const msg = err.message || '同屋小展览请求失败，请稍后重试。';
      const code = err.code ? `（${err.code}）` : '';
      const e = new Error(`${msg}${code}`);
      e.code = err.code || '';
      throw e;
    }
    if (res.myPetId) myPetId = res.myPetId;
    return res.data;
  }

  async function loadList(quiet = false) {
    if (loading || ctx.signal.aborted) return;
    loading = true;
    if (!quiet) paint();
    try {
      const data = await rpc({ op: 'list' });
      if (ctx.signal.aborted) return;
      items = Array.isArray(data?.activities) ? data.activities : [];
      loadedOnce = true;
      if (!quiet) setMsg(false, '');
    } catch (err) {
      if (ctx.signal.aborted) return;
      setMsg(true, err?.message || String(err));
    } finally {
      loading = false;
      if (!ctx.signal.aborted) paint();
    }
  }

  async function openExhibit(idOrCode, quiet = false) {
    const target = String(idOrCode || '').trim();
    if (!target || ctx.signal.aborted) return;
    loading = true;
    if (!quiet) paint();
    try {
      const data = await rpc({ op: 'get', id: target });
      if (ctx.signal.aborted) return;
      active = data;
      drafts.lookupId = target;
      endArmed = false;
      if (data.viewerRole === 'resident') {
        drafts.shareGuests = (data.sharedViewerPetIds || []).join(', ');
      }
      if (!quiet) setMsg(false, '');
    } catch (err) {
      if (ctx.signal.aborted) return;
      setMsg(true, err?.message || String(err));
    } finally {
      loading = false;
      if (!ctx.signal.aborted) paint();
    }
  }

  async function mutate(payload, okMsg) {
    if (busy || ctx.signal.aborted) return;
    busy = true;
    paint();
    try {
      const data = await rpc(payload);
      if (ctx.signal.aborted) return;
      active = data;
      endArmed = false;
      if (data?.viewerRole === 'resident') {
        drafts.shareGuests = (data.sharedViewerPetIds || []).join(', ');
        const idx = items.findIndex((it) => it.id === data.id);
        if (idx >= 0) items[idx] = data;
        else items = [data, ...items];
      }
      if (payload.op === 'create') {
        drafts.newTheme = '';
        drafts.newCorner = '';
        drafts.newNote = '';
      } else if (payload.op === 'propose_theme' || payload.op === 'select_theme') {
        drafts.themeTitle = '';
        drafts.themeNote = '';
      } else if (payload.op === 'pick_item') {
        drafts.pickItemId = '';
        drafts.pickLabel = '';
      } else if (payload.op === 'write_tag' && payload.itemOwnerPetId) {
        drafts.tags[payload.itemOwnerPetId] = '';
      }
      setMsg(false, okMsg);
    } catch (err) {
      if (ctx.signal.aborted) return;
      setMsg(true, err?.message || String(err));
    } finally {
      busy = false;
      if (!ctx.signal.aborted) paint();
    }
  }

  function renderGuest(v) {
    const pub = Array.isArray(v.displayedItems) ? v.displayedItems : [];
    const hasVisible = pub.length > 0;
    return `
      <div class="duo-exhibit-bar">
        <span class="duo-tag duo-exhibit-badge-ok">只读已发布展页</span>
        <span class="duo-tag">${esc(statusZh(v.status))}</span>
        <span class="duo-tag">编号 ${esc(v.code || v.id)}</span>
        <span class="duo-tag">不改租约 · 不动账本 · 不转归属</span>
      </div>
      ${hasVisible ? `
        <div class="duo-exhibit-block" data-exhibit-role="guest-header">
          <strong>${esc(v.theme || '未命名主题')}</strong>
          <p class="duo-muted">展区：${esc(v.roomZone || '公共展示角')}${v.cornerLabel ? ` · ${esc(v.cornerLabel)}` : ''}</p>
        </div>
        <div class="duo-exhibit-list" data-exhibit-role="guest-items">
          ${pub.map((it) => {
            const titleText = it.title || it.label || it.itemId;
            const tagText = it.tag || (Array.isArray(it.labels) && it.labels.length ? it.labels.map((l) => l.text).filter(Boolean).join(' / ') : '');
            return `
            <article class="duo-exhibit-item" data-exhibit-guest-item="${esc(it.itemId)}">
              <div class="duo-exhibit-item-head">
                <strong>${esc(titleText)}</strong>
                <span class="duo-tag">槽位 #${esc(it.slotIndex)}</span>
                <span class="duo-tag">归原主所有</span>
              </div>
              <p class="duo-muted">物品编号：${esc(it.itemId)} · 物主：${esc(it.ownerPetId)}</p>
              ${tagText ? `<p class="duo-exhibit-tag-text">展签：${esc(tagText)}</p>` : '<p class="duo-muted">暂无展签</p>'}
            </article>`;
          }).join('')}
        </div>
      ` : '<p class="duo-muted" data-exhibit-role="guest-empty">暂无对你开放的已发布展品。</p>'}
      <div class="duo-exhibit-row">
        <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="refresh-active"${loading || busy ? ' disabled' : ''}>刷新展页</button>
        <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="back-list"${loading || busy ? ' disabled' : ''}>返回列表</button>
      </div>
    `;
  }

  function renderResident(v) {
    const dis = loading || busy ? ' disabled' : '';
    const isTerminal = EXHIBIT_TERMINAL.has(v.status);
    const selfId = myPetId || hostState?.playExhibitPetId || '';
    const slots = v.preview?.slots || {};
    const entries = Object.values(v.items || {}).sort((a, b) => Number(a.slotIndex) - Number(b.slotIndex));
    const invited = Array.isArray(v.sharedViewerPetIds) ? v.sharedViewerPetIds : [];
    const myItem = selfId ? v.items?.[selfId] : null;
    const mySlot = selfId ? slots[selfId] : null;
    const pubList = Array.isArray(v.published?.items) ? v.published.items : [];
    const proposals = Array.isArray(v.themeProposals) ? v.themeProposals : [];

    return `
      <div class="duo-exhibit-bar">
        <span class="duo-tag">${esc(statusZh(v.status))}</span>
        <span class="duo-tag">编号 ${esc(v.code || v.id)}</span>
        <span class="duo-tag">版本 v${esc(v.rev)}</span>
        <span class="duo-tag">预览 r${esc(v.previewRev)}</span>
        <span class="duo-tag">分享 r${esc(v.shareRev)}</span>
        <span class="duo-tag">不改租约 · 不动账本 · 不转归属</span>
      </div>
      <div class="duo-exhibit-block">
        <strong>${esc(v.theme || '未定主题')}</strong>
        <p class="duo-muted">展区：${esc(v.roomZone || '公共展示角')}${v.cornerLabel ? ` · ${esc(v.cornerLabel)}` : ''}${v.note ? ` · ${esc(v.note)}` : ''}</p>
        <p class="duo-muted">同住成员：${(v.participants || []).map((p) => esc(`${p.displayName || p.petId}${p.petId === selfId ? '（我）' : ''}`)).join('、') || '无'}</p>
      </div>

      ${!isTerminal ? `
        <div class="duo-exhibit-block">
          <div class="duo-exhibit-sub">主题提议与切换（切换会清空旧已发布快照）</div>
          <div class="duo-exhibit-row">
            <input type="text" class="duo-input" data-exhibit-field="themeTitle" value="${esc(drafts.themeTitle)}" placeholder="主题标题" maxlength="60"${dis} />
            <input type="text" class="duo-input" data-exhibit-field="themeZone" value="${esc(drafts.themeZone)}" placeholder="公共展区（如客厅）" maxlength="40"${dis} />
            <input type="text" class="duo-input" data-exhibit-field="themeCorner" value="${esc(drafts.themeCorner)}" placeholder="展示角落" maxlength="40"${dis} />
          </div>
          <div class="duo-exhibit-row">
            <input type="text" class="duo-input" data-exhibit-field="themeNote" value="${esc(drafts.themeNote)}" placeholder="主题备注（可选）" maxlength="200"${dis} />
            <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="propose-theme"${dis}>提议主题</button>
            <button type="button" class="duo-btn duo-btn-xs" data-exhibit-action="select-theme"${dis}>切换主题</button>
          </div>
          ${proposals.length ? `<p class="duo-muted">提案记录：${proposals.map((p) => esc(`${roleName(v, p.proposedByPetId)}「${p.theme}」`)).join(' / ')}</p>` : ''}
        </div>

        <div class="duo-exhibit-block">
          <div class="duo-exhibit-sub">摆放本人拥有物（严禁代挑或占卧室）</div>
          <div class="duo-exhibit-row">
            <input type="text" class="duo-input" data-exhibit-field="pickItemId" value="${esc(drafts.pickItemId)}" placeholder="物品编号（如 cup-1）" maxlength="60"${dis} />
            <input type="text" class="duo-input" data-exhibit-field="pickLabel" value="${esc(drafts.pickLabel)}" placeholder="物品名称" maxlength="80"${dis} />
            <button type="button" class="duo-btn duo-btn-xs" data-exhibit-action="pick-item"${dis}>摆本人展品</button>
          </div>
        </div>
      ` : '<p class="duo-muted">展览已进入终态，其余编辑已关闭；下方仍可随时撤回外客分享。</p>'}

      <div class="duo-exhibit-block">
        <div class="duo-exhibit-sub">
          参展物品与展签（${entries.length} 件 · 已发布 ${pubList.length} 件）
          ${!isTerminal ? `
            <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="gen-preview"${dis}>生成预览</button>
            <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="gen-preview-compact"${dis}>紧凑预览</button>
          ` : ''}
        </div>
        ${entries.length ? `<div class="duo-exhibit-list">
          ${entries.map((it) => {
            const isMine = it.ownerPetId === selfId;
            const slot = slots[it.ownerPetId];
            const isStale = Boolean(slot?.stale);
            const tagDraft = drafts.tags[it.ownerPetId] ?? '';
            const unapprovedGuests = isMine && it.state === 'displayed'
              ? invited.filter((g) => !(it.approvedGuestPetIds || []).includes(g))
              : [];
            return `
              <article class="duo-exhibit-item" data-exhibit-owner="${esc(it.ownerPetId)}" data-exhibit-item="${esc(it.itemId)}">
                <div class="duo-exhibit-item-head">
                  <strong>${esc(it.label || it.itemId)}</strong>
                  <span class="duo-tag">${esc(roleName(v, it.ownerPetId))}${isMine ? '（我）' : ''}</span>
                  <span class="duo-tag">槽位 #${esc(it.slotIndex)}</span>
                  <span class="duo-tag">内容 r${esc(it.contentRev)}</span>
                  <span class="duo-tag">序号 #${esc(it.decisionSeq)}</span>
                  <span class="duo-tag${it.state === 'displayed' ? ' duo-exhibit-badge-ok' : ''}">${it.state === 'displayed' ? '展示中' : '待确认'}</span>
                  ${isStale ? '<span class="duo-tag duo-exhibit-badge-warn">预览已失效</span>' : ''}
                </div>
                <p class="duo-muted">编号：${esc(it.itemId)} · 归原主所有 · 已授权外客：${(it.approvedGuestPetIds || []).length ? (it.approvedGuestPetIds || []).map(esc).join('、') : '无'}</p>
                <p class="duo-exhibit-tag-text">展签：${it.tag ? esc(it.tag) : '暂无'}</p>
                ${!isTerminal ? `
                  <div class="duo-exhibit-row">
                    <input type="text" class="duo-input" data-exhibit-tag-owner="${esc(it.ownerPetId)}" value="${esc(tagDraft)}" placeholder="写或改展签（改签须重生成预览）" maxlength="120"${dis} />
                    <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="write-tag" data-owner="${esc(it.ownerPetId)}"${dis}>写展签</button>
                  </div>
                  ${isMine ? `
                    <div class="duo-exhibit-row">
                      <button type="button" class="duo-btn duo-btn-xs" data-exhibit-action="consent-display"${dis}>同意展示</button>
                      <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="revoke-display"${dis}>撤展</button>
                      <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="withdraw-item"${dis}>撤物</button>
                    </div>
                    ${unapprovedGuests.length ? `
                      <div class="duo-exhibit-row">
                        <span class="duo-muted">待你放行查看：</span>
                        ${unapprovedGuests.map((g) => `<button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="approve-guest" data-guest="${esc(g)}"${dis}>放行 ${esc(g)}</button>`).join('')}
                      </div>
                    ` : ''}
                  ` : ''}
                ` : ''}
              </article>
            `;
          }).join('')}
        </div>` : '<p class="duo-muted">还没有室友放入展品。</p>'}
        ${myItem && mySlot?.stale && !isTerminal ? '<p class="duo-muted">提示：本人槽位已失效，须先点击「生成预览」再「同意展示」。</p>' : ''}
      </div>

      <div class="duo-exhibit-block" data-exhibit-role="share-box">
        <div class="duo-exhibit-sub">外客只读分享与撤权（终态下撤分享仍生效）</div>
        ${!isTerminal ? `
          <div class="duo-exhibit-row">
            <input type="text" class="duo-input" data-exhibit-field="shareGuests" value="${esc(drafts.shareGuests)}" placeholder="受邀外客 petId（逗号分隔）"${dis} />
            <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="set-share"${dis}>更新分享</button>
          </div>
        ` : ''}
        <div class="duo-exhibit-row">
          ${invited.length ? invited.map((g) => `
            <span class="duo-tag duo-exhibit-guest-chip">${esc(g)} <button type="button" class="duo-exhibit-chip-x" data-exhibit-action="drop-guest" data-guest="${esc(g)}" aria-label="撤回 ${esc(g)} 分享"${dis}>撤</button></span>
          `).join('') : '<span class="duo-muted">当前未向任何外客分享。</span>'}
          ${v.shareEnabled || invited.length ? `<button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="revoke-all-share"${dis}>全部撤分享</button>` : ''}
        </div>
      </div>

      <div class="duo-exhibit-row duo-exhibit-footer">
        <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="refresh-active"${dis}>刷新展页</button>
        <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="back-list"${dis}>返回列表</button>
        ${!isTerminal ? (endArmed
          ? `<button type="button" class="duo-btn duo-btn-xs" data-exhibit-action="end-confirm"${dis}>确认结束展览</button>
             <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="end-cancel"${dis}>取消</button>`
          : `<button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="end-arm"${dis}>结束展览</button>`) : ''}
      </div>
    `;
  }

  function paint() {
    if (ctx.signal.aborted || box.hidden) return;
    const focused = doc.activeElement;
    const fField = focused?.getAttribute?.('data-exhibit-field') || '';
    const fTagOwner = focused?.getAttribute?.('data-exhibit-tag-owner') || '';
    const selStart = typeof focused?.selectionStart === 'number' ? focused.selectionStart : null;
    const dis = loading || busy ? ' disabled' : '';
    const ready = Boolean(hostState?.playExhibitReady);
    const hint = active
      ? (active.readOnly ? '只读展页' : statusZh(active.status))
      : loadedOnce ? `${items.length} 场` : ready ? '已接入 · 展开查看' : '按需连接 Hub';

    const listHtml = `
      <div class="duo-exhibit-block">
        <div class="duo-exhibit-row">
          <input type="text" class="duo-input" data-exhibit-field="lookupId" value="${esc(drafts.lookupId)}" placeholder="按展览编号/口令打开（外客只读可用）"${dis} />
          <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="open-lookup"${dis}>打开</button>
          <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="refresh-list"${dis}>刷新列表</button>
        </div>
        ${items.length ? `<div class="duo-exhibit-list">
          ${items.map((it) => `
            <div class="duo-exhibit-row duo-exhibit-summary-row">
              <strong>${esc(it.theme || '未命名展览')}</strong>
              <span class="duo-tag">${esc(statusZh(it.status))}</span>
              <span class="duo-tag">${esc(it.code || it.id)}</span>
              <button type="button" class="duo-btn duo-btn-ghost duo-btn-xs" data-exhibit-action="open-item" data-id="${esc(it.id)}"${dis}>进入</button>
            </div>
          `).join('')}
        </div>` : `<p class="duo-muted">${loading ? '正在读取展览…' : '暂无同屋小展览记录。'}</p>`}
      </div>
      <div class="duo-exhibit-block">
        <div class="duo-exhibit-sub">发起新展览（默认仅同住可见）</div>
        <div class="duo-exhibit-row">
          <input type="text" class="duo-input" data-exhibit-field="newInvitees" value="${esc(drafts.newInvitees)}" placeholder="室友 petId（逗号分隔）"${dis} />
          <input type="text" class="duo-input" data-exhibit-field="newTheme" value="${esc(drafts.newTheme)}" placeholder="本周主题" maxlength="60"${dis} />
        </div>
        <div class="duo-exhibit-row">
          <input type="text" class="duo-input" data-exhibit-field="newZone" value="${esc(drafts.newZone)}" placeholder="公共展区（如客厅）" maxlength="40"${dis} />
          <input type="text" class="duo-input" data-exhibit-field="newCorner" value="${esc(drafts.newCorner)}" placeholder="角落（可选）" maxlength="40"${dis} />
        </div>
        <div class="duo-exhibit-row">
          <input type="text" class="duo-input" data-exhibit-field="newNote" value="${esc(drafts.newNote)}" placeholder="备注（可选，200 字内）" maxlength="200"${dis} />
          <button type="button" class="duo-btn duo-btn-xs" data-exhibit-action="create"${dis}>发起展览</button>
        </div>
      </div>
    `;

    box.innerHTML = `<details class="duo-card duo-exhibit-card" data-exhibit-root${expanded ? ' open' : ''}>
      <summary class="duo-exhibit-summary"><strong>同屋小展览</strong> <span class="duo-tag">${esc(hint)}</span></summary>
      <details class="duo-exhibit-guide" data-exhibit-guide${guideOpen ? ' open' : ''}>
        <summary>${isZh ? '怎么玩 · 七条规则' : 'How to play · 7 rules'}</summary>
        <div class="duo-exhibit-guide-body">${helpTopics(isZh).exhibit.html}</div>
      </details>
      ${feedback ? `<p class="duo-feedback${feedbackErr ? ' is-err' : ' is-ok'}" role="status" data-exhibit-role="feedback">${esc(feedback)}</p>` : ''}
      ${active ? (active.viewerRole === 'guest' ? renderGuest(active) : renderResident(active)) : listHtml}
    </details>`;

    const findByAttr = (attr, val) => {
      for (const el of box.querySelectorAll(`[${attr}]`)) {
        if (el.getAttribute(attr) === val) return el;
      }
      return null;
    };
    let nextFocus = null;
    if (fField) nextFocus = findByAttr('data-exhibit-field', fField);
    else if (fTagOwner) nextFocus = findByAttr('data-exhibit-tag-owner', fTagOwner);
    if (nextFocus && typeof nextFocus.focus === 'function') {
      nextFocus.focus({ preventScroll: true });
      if (selStart !== null && typeof nextFocus.setSelectionRange === 'function') {
        try { nextFocus.setSelectionRange(selStart, selStart); } catch { /* ignore */ }
      }
    }
  }

  box.addEventListener('toggle', (e) => {
    const det = e.target;
    if (det?.hasAttribute?.('data-exhibit-guide')) {
      guideOpen = Boolean(det.open);
      return;
    }
    if (!det?.hasAttribute?.('data-exhibit-root')) return;
    expanded = Boolean(det.open);
    if (expanded && !loadedOnce && !active && hostState?.playExhibitReady) {
      void loadList(true);
    }
  }, { capture: true, signal: ctx.signal });

  box.addEventListener('input', (e) => {
    const field = e.target?.getAttribute?.('data-exhibit-field');
    if (field && field in drafts) {
      drafts[field] = String(e.target.value || '');
      return;
    }
    const tagOwner = e.target?.getAttribute?.('data-exhibit-tag-owner');
    if (tagOwner) drafts.tags[tagOwner] = String(e.target.value || '');
  }, { signal: ctx.signal });

  box.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('[data-exhibit-action]');
    if (!btn || busy) return;
    const action = btn.getAttribute('data-exhibit-action');
    if (action === 'refresh-list') { void loadList(false); return; }
    if (action === 'open-lookup') { void openExhibit(drafts.lookupId, false); return; }
    if (action === 'open-item') { void openExhibit(btn.getAttribute('data-id'), false); return; }
    if (action === 'refresh-active' && active) { void openExhibit(active.id, false); return; }
    if (action === 'back-list') { active = null; endArmed = false; setMsg(false, ''); paint(); return; }
    if (action === 'create') {
      void mutate({
        op: 'create',
        inviteePetIds: parseIds(drafts.newInvitees),
        theme: drafts.newTheme,
        roomZone: drafts.newZone,
        cornerLabel: drafts.newCorner,
        note: drafts.newNote,
      }, '已发起同屋小展览。');
      return;
    }
    if (!active || active.viewerRole !== 'resident') return;
    if (action === 'propose-theme') {
      void mutate({ op: 'propose_theme', id: active.id, expectedRev: active.rev, theme: drafts.themeTitle, note: drafts.themeNote }, '已提交主题提案。');
    } else if (action === 'select-theme') {
      void mutate({ op: 'select_theme', id: active.id, expectedRev: active.rev, theme: drafts.themeTitle, roomZone: drafts.themeZone, cornerLabel: drafts.themeCorner, note: drafts.themeNote }, '已切换主题，旧已发布快照已清空。');
    } else if (action === 'pick-item') {
      void mutate({ op: 'pick_item', id: active.id, expectedRev: active.rev, itemId: drafts.pickItemId, label: drafts.pickLabel }, '已摆放本人展品，请生成预览后再同意展示。');
    } else if (action === 'write-tag') {
      const owner = btn.getAttribute('data-owner') || '';
      void mutate({ op: 'write_tag', id: active.id, expectedRev: active.rev, itemOwnerPetId: owner, tag: drafts.tags[owner] || '' }, '展签已更新，请重新生成预览后再同意。');
    } else if (action === 'gen-preview') {
      void mutate({ op: 'generate_preview', id: active.id, expectedRev: active.rev }, '已生成最新预览。');
    } else if (action === 'gen-preview-compact') {
      void mutate({ op: 'generate_preview', id: active.id, expectedRev: active.rev, compact: true }, '已紧凑重排并生成新预览。');
    } else if (action === 'consent-display') {
      const selfId = myPetId || hostState?.playExhibitPetId || '';
      const mine = selfId ? active.items?.[selfId] : null;
      void mutate({
        op: 'consent_display',
        id: active.id,
        expectedRev: active.rev,
        consent: true,
        expectedPreviewRev: active.previewRev,
        expectedDecisionSeq: mine?.decisionSeq,
      }, '已同意展示本人展品。');
    } else if (action === 'revoke-display') {
      void mutate({ op: 'revoke_display', id: active.id, expectedRev: active.rev }, '已撤展（保留本地物品记录，外客不再可见）。');
    } else if (action === 'withdraw-item') {
      void mutate({ op: 'withdraw_item', id: active.id, expectedRev: active.rev }, '已撤物（其余展品保留原槽位）。');
    } else if (action === 'set-share') {
      const ids = parseIds(drafts.shareGuests);
      void mutate({ op: 'set_share', id: active.id, expectedRev: active.rev, enabled: ids.length > 0, sharedViewerPetIds: ids }, ids.length ? '已更新分享名单（其他物主展品须本人另行放行）。' : '已全部撤回分享。');
    } else if (action === 'drop-guest') {
      const drop = btn.getAttribute('data-guest') || '';
      const next = (active.sharedViewerPetIds || []).filter((g) => g !== drop);
      void mutate({ op: 'set_share', id: active.id, expectedRev: active.rev, enabled: next.length > 0, sharedViewerPetIds: next }, `已撤回 ${drop} 的分享权限。`);
    } else if (action === 'revoke-all-share') {
      void mutate({ op: 'set_share', id: active.id, expectedRev: active.rev, enabled: false, sharedViewerPetIds: [] }, '已撤回全部外客分享。');
    } else if (action === 'approve-guest') {
      const guest = btn.getAttribute('data-guest') || '';
      void mutate({ op: 'approve_share_guests', id: active.id, expectedRev: active.rev, guestPetIds: [guest], expectedShareRev: active.shareRev }, `已放行 ${guest} 查看本人展品。`);
    } else if (action === 'end-arm') {
      endArmed = true; paint();
    } else if (action === 'end-cancel') {
      endArmed = false; paint();
    } else if (action === 'end-confirm') {
      void mutate({ op: 'withdraw_exhibit', id: active.id, expectedRev: active.rev, reason: '面板结束展览' }, '已结束展览，撤分享仍可随时执行。');
    }
  }, { signal: ctx.signal });

  const update = (state) => {
    hostState = state;
    const hide = !state || !state.enabled || Boolean(state.modeError) || state.mode === 'lounge' || Boolean(state.pairPaused);
    box.hidden = hide;
    if (hide) return;
    if (!loadedOnce && expanded && state.playExhibitReady) void loadList(true);
    else if (!busy && !loading && (!active || !box.querySelector('input:focus'))) paint();
  };
  update.openAndScroll = () => {
    if (box.hidden || ctx.signal.aborted) return false;
    expanded = true;
    guideOpen = true;
    paint();
    if (!loadedOnce && !active && hostState?.playExhibitReady) void loadList(true);
    if (typeof box.scrollIntoView === 'function') {
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    box.querySelector?.('[data-exhibit-root] > summary')?.focus?.({ preventScroll: true });
    return true;
  };
  return update;
}
