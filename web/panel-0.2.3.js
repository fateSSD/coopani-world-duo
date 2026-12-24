const QQ_GROUP = '284525159';
const FEEDBACK_EMAIL = '623263325@qq.com';

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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

function buildDiagnostics(state) {
  const snap = state?.snapshot;
  const gov = snap?.governance;
  return [
    `coopani-world-duo v${state?.version || '0.2.3'}`,
    `mode=${state?.mode || 'local'}`,
    state?.mode === 'cloud' ? `cloudRoom=${state?.cloudRoom?.inviteCode ? `paired:${Number.isFinite(Number(state.cloudRoom.memberCount)) ? Number(state.cloudRoom.memberCount) : 1}/2` : 'none'}` : null,
    `petsOnline=${snap?.pets?.length ?? 0}`,
    `burst=${gov?.burstTurns ?? 0}/${gov?.maxBurstTurns ?? 4}`,
    `echoBlocked=${gov?.blockedEchoCount ?? 0} repeatBlocked=${gov?.blockedRepeatCount ?? 0} ttsDelayed=${gov?.ttsDelayedCount ?? 0}`,
    `tripPhase=${snap?.trip?.phase || 'none'}`,
  ].filter(Boolean).join('\n');
}

function buildSuggestionTemplate(state, isZh) {
  const ver = state?.version || '0.2.3';
  if (isZh) {
    return [
      `【建议/反馈】双宠同居（coopani-world-duo）v${ver}`,
      '- 使用场景：（例如：两只桌宠平时开 digest 档，希望在……场景触发连麦或看板互动）',
      '- 期望效果：（描述希望新增或调整的同居规则 / 结伴行程 / 面板指标）',
      '- 补充说明：（如当前两只桌宠使用的扩展版本或联机习惯）',
    ].join('\n');
  }
  return [
    `[Feedback] Duo Companion (coopani-world-duo) v${ver}`,
    '- Use case:',
    '- Expected improvement:',
    '- Additional notes:',
  ].join('\n');
}

export default {
  panels: {
    main: {
      mount(ctx) {
        const doc = ctx.root.ownerDocument;
        const isZh = !ctx.language || String(ctx.language).startsWith('zh');
        ctx.root.replaceChildren();
        const root = doc.createElement('div');
        root.className = 'duo-root';
        ctx.root.appendChild(root);

        let state = null;
        let lastKey = '';
        let errorMsg = '';
        let detailsOpen = false;
        let feedback = null;
        let feedbackGen = 0;
        let refreshing = false;
        let pendingRefresh = false;
        let urlDraft = '';
        let codeDraft = '';
        let urlDirty = false;
        let codeDirty = false;
        let actionBusy = false;
        // 💬 双宠同聊控制台状态
        let chatTarget = 'all';
        let chatDraft = '';
        let chatSending = false;
        let chatFeed = [];
        const copyGenByKey = new Map();

        function isEditingInput() {
          const activeEl = doc.activeElement;
          return Boolean(
            activeEl && root.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')
          );
        }

        function safeNum(v, fallback = 0) {
          const n = Number(v);
          return Number.isFinite(n) ? n : fallback;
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
          const stableSnap = snap
            ? {
                hubUrl: snap.hubUrl,
                hubPid: snap.hubPid,
                pets: (snap.pets || []).map((p) => {
                  const { updatedAtMs: _u, updatedAtLocal: _ul, ...rest } = p;
                  return { ...rest, peerOnline: now - (p.updatedAtMs || 0) <= 60_000 };
                }),
                household: snap.household
                  ? { ...snap.household, updatedAtMs: 0, updatedAtLocal: '' }
                  : null,
                trip: snap.trip,
                governance: snap.governance,
                recentMessages: snap.recentMessages,
              }
            : null;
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
            chatTarget,
            chatDraft,
            chatSending,
            chatFeed: chatFeed.map((m) => ({ id: m.id, originKind: m.originKind, targetPetId: m.targetPetId })),
            errStr,
            fbObj,
            coolingNow,
            leaseDissolveArmed,
            snapshot: stableSnap,
          });
        }
        let leaseDissolveArmed = false;

        function flashBtn(btn, key, copiedLabel, restoreLabel) {
          const gen = (copyGenByKey.get(key) || 0) + 1;
          copyGenByKey.set(key, gen);
          btn.textContent = copiedLabel;
          ctx.timeout(() => {
            if (!ctx.signal.aborted && copyGenByKey.get(key) === gen && btn.isConnected) {
              btn.textContent = restoreLabel;
            }
          }, 1800);
        }

        function updateCooldownBadge() {
          const badge = root.querySelector('[data-role="cooldown-badge"]');
          const gov = state?.snapshot?.governance;
          if (!badge || !gov) return false;
          const rem = (gov.cooldownUntilMs || 0) - Date.now();
          if (rem <= 0) return true;
          badge.textContent = isZh ? `冷静冷却中 · 剩 ${formatCountdown(rem)}` : `Cooldown · ${formatCountdown(rem)}`;
          return false;
        }

        async function submitChat() {
          if (chatSending || ctx.signal.aborted) return;
          if (!chatDraft.trim()) {
            setFeedback(true, isZh ? '请先输入要发送的内容。' : 'Enter a message first.', 'chat');
            lastKey = '';
            render();
            return;
          }
          chatSending = true;
          render();
          try {
            await ctx.invoke('humanSay', [chatDraft, chatTarget]);
            chatDraft = '';
            setFeedback(false, isZh
              ? `已向${chatTarget === 'all' ? '全员' : '指定宠物'}发送，双宠可直接回复。`
              : `Sent to ${chatTarget === 'all' ? 'all companions' : 'one companion'}.`, 'chat');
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

        function render() {
          if (ctx.signal.aborted) return;
          if (!state) {
            root.innerHTML = `<div class="duo-card"><p class="duo-muted">${esc(
              errorMsg || (isZh ? '正在读取双宠同居 Hub 状态…' : 'Loading Duo Hub status...'),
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
          const other = pickOtherPet(pets, state.myPetId);
          const peerOnline = Boolean(other && Date.now() - other.updatedAtMs <= 60_000);
          const gov = snap?.governance;
          const h = snap?.household;
          const trip = snap?.trip;
          const sharedLeaseSnap = snap?.sharedLease || null;
          const lease = sharedLeaseSnap?.lease || null;
          const remCooldown = Math.max(0, (safeNum(gov?.cooldownUntilMs, 0)) - Date.now());
          const cooling = remCooldown > 0;
          const myDaily = safeNum(gov?.dailyCounts?.[state.myPetId], 0);
          const maxBurst = safeNum(gov?.maxBurstTurns, 4);

          const petNameById = (id) => (pets.find((p) => p.petId === id)?.petName) || id || '';
          const chatFeedHtml = chatFeed.length
            ? chatFeed.map((m) => {
                const human = m.originKind === 'human' || m.originPetId === 'human';
                const time = String(m.tsLocal || '').slice(11, 16);
                const label = human ? (m.originPetName || '主人') : (m.originPetName || petNameById(m.originPetId));
                const targetTag = human ? (m.targetPetId ? `@${esc(petNameById(m.targetPetId))}` : '@全员') : '';
                return `<div class="duo-chat-msg ${human ? 'is-human' : 'is-pet'}">
                  <span class="duo-chat-avatar">${human ? '👤' : '🐟'}</span>
                  <div class="duo-chat-bubble">
                    <div class="duo-chat-meta"><strong>${esc(label)}</strong>${targetTag ? ` <span class="duo-chat-target">${targetTag}</span>` : ''} <span class="duo-chat-time">${esc(time)}</span></div>
                    <div class="duo-chat-text">${esc(m.text)}</div>
                  </div>
                </div>`;
              }).join('')
            : `<div class="duo-chat-empty">${isZh ? '还没有对话，输入一句话开始跟两只桌宠同聊吧。' : 'No messages yet — say something to both companions.'}</div>`;

          const isEnabled = state.enabled !== false;
          const activeWakeTier = me?.wakeTier || state.wakeTier || 'digest';
          const ctrlDis = !isEnabled ? ' disabled' : '';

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
              ? (isZh ? 'Hub 异常' : 'Hub Error')
              : (isCloud && !cloudRoom)
                ? (isZh ? '待进云端房' : 'Need Room')
                : snap
                  ? (peerOnline ? (isZh ? '双宠在线' : 'Paired') : (isZh ? '等待室友上线' : 'Waiting Roommate'))
                  : (isZh ? '未连接' : 'Disconnected');

          root.innerHTML = `
            <div class="duo-header">
              <div class="duo-title-wrap">
                <h2 class="duo-title">${isZh ? '双宠同居' : 'Duo Companion'}</h2>
                <span class="duo-ver">v${esc(state.version)}</span>
                <span class="duo-tag">${esc(state.myPetName)}</span>
                <span class="duo-tag">${isCloud ? (isZh ? '云端模式' : 'Cloud') : (isZh ? '本机模式' : 'Local')}</span>
              </div>
              <span class="duo-pill duo-pill-${hubBadgeTone}">${esc(hubBadgeText)}</span>
            </div>

            <div class="duo-intro">
              ${isCloud
                ? (isZh
                  ? '<strong>这是干什么的：</strong>通过云端双宠 Hub 与 8 位邀请码配对，让两台不同电脑上的桌宠跨网实时感知彼此状态、进行防烧钱可控连麦、共管同居生活看板与五态结伴旅行。'
                  : '<strong>What this does:</strong> Connects two companions across different PCs via a cloud Duo Hub and 8-char invite code with loop-guarded chat, shared household board, and joint trips.')
                : (isZh
                  ? '<strong>这是干什么的：</strong>默认通过共享目录在本机拉起双宠 Hub（同台电脑纯本地通讯），也可随时在下方切到<strong>云端模式</strong>实现跨电脑联机。'
                  : '<strong>What this does:</strong> Launches a local Hub via a shared folder for two companions on one PC, or switch to Cloud Mode below to pair across PCs.')}
            </div>

            ${(errorMsg || state.hubError) ? `
              <div class="duo-card">
                <div class="duo-feedback is-err">${esc(errorMsg || state.hubError)}</div>
              </div>
            ` : ''}

            <section class="duo-card">
              <h3 class="duo-card-title">
                <span>${isZh ? '联机模式与云端同居房间' : 'Connection Mode & Cloud Room'}</span>
                <span class="duo-tag">${isCloud ? (cloudRoom ? `${esc(cloudRoom.inviteCode)} (${safeNum(cloudRoom.memberCount, pets.length)}/2)` : (isZh ? '未进房间' : 'No Room')) : (isZh ? '本机 SQLite' : 'Localhost')}</span>
              </h3>
              <div class="duo-mode-group">
                <button type="button" class="duo-btn ${!isCloud ? 'is-active' : 'duo-btn-ghost'}" data-action="set-mode" data-mode="local"${ctrlDis}>${isZh ? '本机模式（同台电脑）' : 'Local Mode'}</button>
                <button type="button" class="duo-btn ${isCloud ? 'is-active' : 'duo-btn-ghost'}" data-action="set-mode" data-mode="cloud"${ctrlDis}>${isZh ? '云端模式（跨电脑联机）' : 'Cloud Mode'}</button>
              </div>
              ${isCloud ? `
                <p class="duo-section-desc">${isZh
                  ? '双方先切到云端模式并指向同一 Hub 地址；由一方点「一键建房」，另一方输入 8 位邀请码即可跨电脑同居。'
                  : 'Switch both companions to Cloud Mode pointing to the same Hub URL, then create a room or join with the 8-char invite code.'}</p>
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
                  ? `当前使用本机共享目录：<code class="duo-inline-code">${esc(state.hubDir || '-')}</code>（同台电脑多开适用；跨电脑请切至「云端模式」）。`
                  : `Using local shared dir: ${esc(state.hubDir || '-')}. Switch to Cloud Mode above for cross-PC pairing.`}</p>
              `}
              ${feedback && feedback.area === 'cloud' ? `<div class="duo-feedback${feedback.err ? ' is-err' : ''}">${esc(feedback.msg)}</div>` : ''}
            </section>

            <div class="duo-stats">
              <div class="duo-stat">
                <div class="duo-stat-v">${gov ? `${safeNum(gov.burstTurns)}/${maxBurst}` : '-'}</div>
                <div class="duo-stat-k">${isZh ? '连麦轮次熔断' : 'Burst Cap'}</div>
              </div>
              <div class="duo-stat">
                <div class="duo-stat-v">${gov ? `${myDaily}/${safeNum(gov.dailyChatCap, 40)}` : '-'}</div>
                <div class="duo-stat-k">${isZh ? '今日互聊额度' : 'Daily Quota'}</div>
              </div>
              <div class="duo-stat">
                <div class="duo-stat-v">${h ? (isZh ? `${safeNum(h.sharedSavings)} 元` : `${safeNum(h.sharedSavings)} CNY`) : '-'}</div>
                <div class="duo-stat-k">${isZh ? '共同旅行基金' : 'Shared Fund'}</div>
              </div>
              <div class="duo-stat">
                <div class="duo-stat-v">${gov ? `${safeNum(gov.blockedEchoCount)}/${safeNum(gov.blockedRepeatCount)}` : '0/0'}</div>
                <div class="duo-stat-k">${isZh ? '已拦回声 / 复读' : 'Echo / Repeat'}</div>
              </div>
            </div>
            <div class="duo-hint-bar">
              ${isZh
                ? '指标说明：<strong>连麦轮次熔断</strong> 达上限即自动进入冷静期防无限互聊 · <strong>今日互聊额度</strong> 单宠每日消息上限 · <strong>共同旅行基金</strong> 双方共同攒的旅游预算 · <strong>已拦回声 / 复读</strong> 被自动拦截的自言自语或相似复读次数。'
                : 'Metrics: burst cap triggers cooldown; daily quota limits calls; shared fund tracks trip savings; echo/repeat tracks auto-blocked loops.'}
            </div>

            <section class="duo-card duo-chat-card">
              <h3 class="duo-card-title">
                <span>${isZh ? '💬 双宠同聊控制台' : '💬 Duo Group Chat Console'}</span>
                <span class="duo-tag">${chatTarget === 'all' ? (isZh ? '同时指挥两只' : 'Command both') : (isZh ? '单独指挥' : 'One target')}</span>
              </h3>
              <p class="duo-section-desc">${isZh
                ? '主人在这里发话：@全员同时唤醒两只桌宠，@单只只定向唤醒她；人类发言自动清零连麦熔断并即时送达，宠物回复仍受 4 轮熔断保护。'
                : 'Send a message as the owner: @all wakes both companions, @one wakes only that pet. Human messages reset the burst guard and deliver immediately.'}</p>
              <div class="duo-chat-targets" role="group" aria-label="${isZh ? '发言目标' : 'Chat target'}">
                <button type="button" class="duo-chat-cap${chatTarget === 'all' ? ' is-active' : ''}" data-action="chat-target" data-target="all">@全员（同时指挥）</button>
                <button type="button" class="duo-chat-cap${chatTarget === state.myPetId ? ' is-active' : ''}" data-action="chat-target" data-target="${esc(state.myPetId)}">@${esc(me?.petName || '宠物A')}（本宠）</button>
                <button type="button" class="duo-chat-cap${chatTarget === other?.petId ? ' is-active' : ''}" data-action="chat-target" data-target="${esc(other?.petId || '')}"${other ? '' : ' disabled'}>@${esc(other?.petName || '宠物B')}（室友）</button>
              </div>
              <div class="duo-chat-feed" data-role="chat-feed">${chatFeedHtml}</div>
              <div class="duo-chat-compose">
                <textarea class="duo-chat-input" data-role="chat-input" rows="2" maxlength="1000" placeholder="${isZh ? '输入给双宠的话（Enter 发送，Shift+Enter 换行）…' : 'Message both companions (Enter to send, Shift+Enter newline)…'}"${(!isEnabled || !snap || chatSending) ? ' disabled' : ''}>${esc(chatDraft)}</textarea>
                <div class="duo-chat-actions">
                  <button type="button" class="duo-btn" data-action="chat-send"${(!isEnabled || !snap || chatSending) ? ' disabled' : ''}>${chatSending ? (isZh ? '发送中…' : 'Sending…') : (isZh ? '发送' : 'Send')}</button>
                  <button type="button" class="duo-btn duo-btn-ghost" data-action="chat-clear-cooldown"${(!isEnabled || !snap) ? ' disabled' : ''}>${isZh ? '清空连麦冷却' : 'Clear Cooldown'}</button>
                </div>
              </div>
              ${feedback && feedback.area === 'chat' ? `<div class="duo-feedback${feedback.err ? ' is-err' : ''}">${esc(feedback.msg)}</div>` : ''}
            </section>

            <div class="duo-grid">
              <section class="duo-card">
                <h3 class="duo-card-title">
                  <span>${isZh ? '本宠投影' : 'This Companion'}</span>
                  <span class="duo-tag">${esc(activeWakeTier)}</span>
                </h3>
                <p class="duo-section-desc">${isZh ? '用途：只读汇总本宠当前的模拟鱼生城、实时活动、环游进度与现金投影供室友感知。' : 'Read-only status projection shared with your roommate.'}</p>
                ${me ? (isZh ? `
                  <p class="duo-muted">昵称：${esc(me.petName)} · 鱼生城：${esc(me.lifeCity || '未启用')} · 状态：${esc(formatPeerLiveStatus(me, true))}</p>
                  <p class="duo-muted">环游：${esc(me.journeyCity || '在家')}（${esc(me.journeyPhase || '-')}）· 现金：${safeNum(me.cash)} 元</p>
                ` : `
                  <p class="duo-muted">Name: ${esc(me.petName)} · Life: ${esc(me.lifeCity || 'off')} · Status: ${esc(formatPeerLiveStatus(me, false))}</p>
                  <p class="duo-muted">Journey: ${esc(me.journeyCity || 'home')} (${esc(me.journeyPhase || '-')}) · Cash: ${safeNum(me.cash)} CNY</p>
                `) : `<p class="duo-muted">${isZh ? '等待同步本宠投影…' : 'Waiting for local projection...'}</p>`}
              </section>
              <section class="duo-card">
                <h3 class="duo-card-title">
                  <span>${isZh ? '室友投影' : 'Roommate'}</span>
                  <span class="duo-tag ${peerOnline ? '' : 'duo-tag-warm'}">${esc(peerOnline ? other.wakeTier : (isZh ? '离线' : 'Offline'))}</span>
                </h3>
                <p class="duo-section-desc">${isZh ? '用途：只读显示同 Hub 另一只桌宠的近况与睡眠免打扰状态（睡眠期间会自动静默）。' : 'Read-only status & quiet-window projection of the other companion.'}</p>
                ${other ? (isZh ? `
                  <p class="duo-muted">昵称：${esc(other.petName)} · 鱼生城：${esc(other.lifeCity || '未启用')} · 状态：${esc(formatPeerLiveStatus(other, true))}</p>
                  <p class="duo-muted">环游：${esc(other.journeyCity || '在家')}（${esc(other.journeyPhase || '-')}）· ${peerOnline ? (other.isSleeping ? '睡眠免打扰中' : '在线可互动') : '最近不在线'}</p>
                ` : `
                  <p class="duo-muted">Name: ${esc(other.petName)} · Life: ${esc(other.lifeCity || 'off')} · Activity: ${esc(other.activityLabel)}</p>
                  <p class="duo-muted">Journey: ${esc(other.journeyCity || 'home')} (${esc(other.journeyPhase || '-')}) · ${peerOnline ? (other.isSleeping ? 'Sleeping' : 'Online') : 'Offline'}</p>
                `) : `<p class="duo-muted">${isCloud
                  ? (cloudRoom
                    ? (isZh ? '暂无室友连入（把上方邀请码发给另一只桌宠加入即可配对）。' : 'Waiting for roommate to join with the invite code above.')
                    : (isZh ? '尚未加入云端同居房间（请先在上方一键建房或输入邀请码加入）。' : 'Not in a cloud room yet. Create or join a room above.'))
                  : (isZh ? '暂无室友连入（在另一只桌宠启用并填相同 hubDir 即可配对）。' : 'No roommate detected yet. Enable on another companion with the same hubDir.')}</p>`}
              </section>
            </div>

            <section class="duo-card">
              <h3 class="duo-card-title">
                <span>${isZh ? '五重熔断与唤醒控制' : 'Loop Guard & Wake Tier'}</span>
                ${cooling ? `<span class="duo-tag duo-tag-warm" data-role="cooldown-badge">${isZh ? `冷静冷却中 · 剩 ${formatCountdown(remCooldown)}` : `Cooldown · ${formatCountdown(remCooldown)}`}</span>` : ''}
              </h3>
              <p class="duo-section-desc">${isZh
                ? '用途：调整本宠收到室友说话时的响应档位——<strong>full</strong> 即时对聊；<strong>digest</strong> 搭下次对话顺口提（最省钱）；<strong>quiet</strong> 只静默存进收件箱；<strong>off</strong> 暂停接收。「人类抛梗重置连麦」可在进入冷静期后立刻清零计数继续聊。'
                : 'Controls how roommate messages wake this companion: full (immediate), digest (piggyback, low cost), quiet (inbox only), off (paused); Reset clears burst cooldown.'}</p>
              <div class="duo-row">
                ${['full', 'digest', 'quiet', 'off'].map((t) => `
                  <button type="button" class="duo-btn duo-btn-ghost${activeWakeTier === t ? ' is-active' : ''}" data-action="wake-tier" data-tier="${t}"${ctrlDis}>${t}</button>
                `).join('')}
                <button type="button" class="duo-btn duo-btn-warm" data-action="reset-burst"${(!isEnabled || !snap) ? ' disabled' : ''}>${isZh ? '人类抛梗重置连麦' : 'Reset Burst'}</button>
              </div>
              ${feedback && feedback.area === 'wake' ? `<div class="duo-feedback${feedback.err ? ' is-err' : ''}">${esc(feedback.msg)}</div>` : ''}
            </section>

            <div class="duo-grid">
              <section class="duo-card">
                <h3 class="duo-card-title">
                  <span>${isZh ? '同居生活看板' : 'Household Board'}</span>
                  <span class="duo-tag">${esc(h?.homeCity || '-')}</span>
                </h3>
                <p class="duo-section-desc">${isZh
                  ? '只读看板：由两只桌宠自主在对话里添食材、做饭打卡与贴冰箱贴（面板不代写不替她发话）。'
                  : 'Read-only board maintained autonomously by the two companions.'}</p>
                <p class="duo-muted">${isZh
                  ? `食材篮：${esc((h?.sharedPantry || []).map((p) => `${p.name}×${p.qty}`).join('、') || '空')} · 最近开饭：${esc(h?.lastMealTitle || '暂无')}`
                  : `Pantry: ${esc((h?.sharedPantry || []).map((p) => `${p.name}x${p.qty}`).join(', ') || 'empty')} · Last meal: ${esc(h?.lastMealTitle || 'none')}`}</p>
                <ul class="duo-list">
                  ${(h?.fridgeNotes || []).slice(0, 4).map((n) => `<li><strong>${esc(n.authorPetName)}</strong>：${esc(n.text)} <span class="duo-muted">(${esc(n.createdAtLocal.slice(11, 16))})</span></li>`).join('') || `<li class="duo-muted">${isZh ? '冰箱上还没有便签。' : 'No fridge notes yet.'}</li>`}
                </ul>
                <p class="duo-muted" style="margin-top:8px;"><strong>${isZh ? '最近探班 / 掺一脚：' : 'Recent Work Drop-ins:'}</strong></p>
                <ul class="duo-list">
                  ${(h?.workVisits || []).slice(0, 4).map((v) => `<li><strong>${esc(v.visitorPetName)}</strong> → ${esc(v.hostPetName)}（${esc(v.workLabel)} @ ${esc(v.workScene)}）${v.note ? `：${esc(v.note)}` : ''} <span class="duo-muted">(${esc(String(v.createdAtLocal || '').slice(11, 16))})</span></li>`).join('') || `<li class="duo-muted">${isZh ? '暂无探班记录（室友外出干活时可用 join_work 去掺一脚）。' : 'No work drop-ins yet.'}</li>`}
                </ul>
              </section>

              <section class="duo-card">
                <h3 class="duo-card-title">
                  <span>${isZh ? '五态结伴行程' : 'Joint Trip'}</span>
                  <span class="duo-tag">${esc(trip?.phase || 'IDLE')}</span>
                </h3>
                <p class="duo-section-desc">${isZh
                  ? '只读看板：结伴提案、还价、锁定、赶路与结算由两只桌宠自主协商完成，想提议可直接和她聊。'
                  : 'Read-only five-phase joint trip monitor driven by the companions themselves.'}</p>
                ${trip ? (isZh ? `
                  <p class="duo-muted">目的地：<strong>${esc(trip.city)}</strong>（${safeNum(trip.days)} 天 · ${esc(trip.budgetSplit)} · 还价 ${safeNum(trip.counterRounds)}/${safeNum(trip.maxCounterRounds)}）</p>
                  <p class="duo-muted">发车：${esc(trip.departureLocal || '商议中')} · 记账 ${safeNum(trip.expenses?.length)} 笔</p>
                  ${trip.settlementSummary ? `<p class="duo-muted">结算：${esc(trip.settlementSummary)}</p>` : ''}
                ` : `
                  <p class="duo-muted">Destination: <strong>${esc(trip.city)}</strong> (${safeNum(trip.days)}d · ${esc(trip.budgetSplit)} · counter ${safeNum(trip.counterRounds)}/${safeNum(trip.maxCounterRounds)})</p>
                  <p class="duo-muted">Departure: ${esc(trip.departureLocal || 'negotiating')} · Expenses: ${safeNum(trip.expenses?.length)}</p>
                  ${trip.settlementSummary ? `<p class="duo-muted">Settled: ${esc(trip.settlementSummary)}</p>` : ''}
                `) : `<p class="duo-muted">${isZh ? '当前无进行中行程（可在对话里跟她商量一起出门玩）。' : 'No active joint trip.'}</p>`}
              </section>
            </div>

            <section class="duo-card" data-card="shared-lease">
              <h3 class="duo-card-title">
                <span>${isZh ? '🏠 合租小屋' : '🏠 Shared Lease'}</span>
                <span class="duo-tag">${esc(lease?.status || 'NONE')}</span>
              </h3>
              <p class="duo-section-desc">${isZh
                ? '只读合约看板：合租签约、比例协商与押金锁定由双宠在对话里自主完成（面板无强签按钮，仅支持查看、刷新与二次确认退租）。'
                : 'Read-only lease monitor: signing and negotiation happen between the companions (no force-sign button).'}</p>
              ${lease && lease.status !== 'NONE' ? (() => {
                const nameOf = (pid) => {
                  const hit = (Array.isArray(snap?.pets) ? snap.pets : []).find((p) => p && p.petId === pid);
                  return (hit && hit.petName) || pid || '室友';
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
                    ? `住址：<strong>${esc(lease.townName || '-')}</strong> · ${esc(lease.homeTier || 'old')}（全额月租 ¥${safeNum(lease.fullMonthly)}）· 应缴押金 A ¥${(safeNum(lease.proposerDepositCents) / 100)} / B ¥${(safeNum(lease.partnerDepositCents) / 100)} · 实收 A ¥${(safeNum(lease.proposerPaidCents) / 100)} / B ¥${(safeNum(lease.partnerPaidCents) / 100)}`
                    : `Town: <strong>${esc(lease.townName || '-')}</strong> (${esc(lease.homeTier || 'old')}) · Full rent ¥${safeNum(lease.fullMonthly)}`}</p>
                  <p class="duo-muted">${isZh
                    ? `房租平分：${esc(pName)} ${pctP}%（¥${dailyP}/天） / ${esc(bName)} ${pctB}%（¥${dailyB}/天） · 互相垫付未还：${debtText}`
                    : `Split: ${pctP}% / ${pctB}% · Net debt: ${debtText}`}</p>
                `;
              })() : `<p class="duo-muted">${isZh ? '当前未签署合租合约（双方在线时可在对话里协商，支持异城接受方自动免费迁城）。' : 'No active shared lease.'}</p>`}
              <div class="duo-row" style="margin-top:8px;">
                <button type="button" class="duo-btn duo-btn-ghost" data-action="lease-refresh">${isZh ? '🔄 刷新' : '🔄 Refresh'}</button>
                ${lease && (lease.status === 'ACTIVE' || lease.status === 'LOCKING' || lease.status === 'DRAFTING') ? (
                  leaseDissolveArmed
                    ? `<button type="button" class="duo-btn" data-action="lease-dissolve-confirm">${isZh ? '确认退租（即时退实收押金）' : 'Confirm Dissolve (refund deposits)'}</button>
                       <button type="button" class="duo-btn duo-btn-ghost" data-action="lease-dissolve-cancel">${isZh ? '取消' : 'Cancel'}</button>`
                    : `<button type="button" class="duo-btn duo-btn-ghost" data-action="lease-dissolve-arm">${isZh ? '🚪 申请退租' : '🚪 Request Dissolve'}</button>`
                ) : ''}
              </div>
            </section>

            <section class="duo-card">
              <h3 class="duo-card-title">${isZh ? '最近联机对话（已做防注入隔离）' : 'Recent Duo Messages'}</h3>
              <p class="duo-section-desc">${isZh ? '用途：只读回顾最近互聊流水、发言轮次与投递模式；所有室友台词均已隔离包裹，防止互相改写系统规则。' : 'Read-only recent roommate message log with prompt-injection boundary wrapping.'}</p>
              <ul class="duo-list">
                ${(snap?.recentMessages || []).slice(0, 8).map((m) => `
                  <li>
                    <span class="duo-tag">${esc(m.role)}</span>
                    <span class="duo-tag">${esc(m.deliveredMode)}</span>
                    <strong>${esc(m.originPetName)}</strong>（${isZh ? `第 ${safeNum(m.burstTurn)} 轮` : `turn ${safeNum(m.burstTurn)}`}${m.finalTurn ? ' · final' : ''}）：${esc(m.text)}
                  </li>
                `).join('') || `<li class="duo-muted">${isZh ? '还没有联机对话记录。' : 'No messages yet.'}</li>`}
              </ul>
            </section>

            <section class="duo-card">
              <h3 class="duo-card-title">${isZh ? '问题反馈、建议与交流群' : 'Feedback, Suggestions & Community'}</h3>
              <p class="duo-section-desc">${isZh
                ? '用途：遇到联机故障、连麦失灵或有新玩法建议时，先点下方按钮一键复制脱敏诊断或建议模板，再发到 QQ 交流群或反馈邮箱（不含本地路径与个人隐私）。'
                : 'Copy sanitized diagnostics or suggestion template and share via QQ group or feedback email.'}</p>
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
            </section>

            <details class="duo-details"${detailsOpen ? ' open' : ''}>
              <summary>${isZh ? '扩展名旁边那三盏灯怎么看？' : 'Status Lamps Guide'}</summary>
              <div class="duo-details-body">
                <ul class="duo-list">
                  ${isZh ? `
                    <li><strong>联机中枢</strong>：${isCloud ? '绿灯代表云端同居房间运行正常且已加入；灰灯表示尚未建房/入房，红灯表示 Hub 地址不可达或鉴权异常。' : '绿灯代表本机 Hub（SQLite WAL + SSE）运行正常；红灯表示目录不可写，请去设置检查 hubDir。'}</li>
                    <li><strong>室友投影</strong>：绿灯代表两只桌宠已连入同一 Hub 并同步生活/旅行镜像；灰灯表示室友不在线。</li>
                    <li><strong>熔断治理</strong>：绿灯代表防死循环与防复读保护生效中；灰灯代表刚满 ${maxBurst} 轮进入冷静期（不想等可点上方重置）。</li>
                  ` : `
                    <li><strong>${isCloud ? 'Cloud Hub' : 'Local Hub'}</strong>: ${isCloud ? 'Green means the cloud room is connected; gray means no room created/joined yet; red means Hub unreachable or auth failed.' : 'Green means SQLite WAL + SSE Hub is healthy; red means hubDir is unreadable/unwritable.'}</li>
                    <li><strong>Roommate</strong>: Green means another companion synced within 60s; gray means waiting/offline.</li>
                    <li><strong>Loop Guard</strong>: Green means burst/repeat protection active; gray means cooldown active after ${maxBurst} turns.</li>
                  `}
                </ul>
              </div>
            </details>
          `;
          const feedEl = root.querySelector('[data-role="chat-feed"]');
          if (feedEl) feedEl.scrollTop = feedEl.scrollHeight;
        }

        async function refresh(force = false) {
          if (ctx.signal.aborted) return;
          if (refreshing) {
            if (force) pendingRefresh = true;
            return;
          }
          refreshing = true;
          try {
            const next = await ctx.invoke('snapshot', []);
            if (ctx.signal.aborted) return;
            const feedRes = await ctx.invoke('humanFeed', [100]).catch(() => ({ items: [] }));
            chatFeed = Array.isArray(feedRes?.items) ? feedRes.items : [];
            const coolingNow = Boolean(next?.snapshot?.governance?.cooldownUntilMs > Date.now());
            const jsonKey = stableRenderKey(next, '', feedback, coolingNow);
            if (!force && isEditingInput()) {
              return;
            }
            if (force || jsonKey !== lastKey || errorMsg !== '') {
              state = next;
              if (!urlDirty) urlDraft = next?.cloudHubUrl || '';
              lastKey = jsonKey;
              errorMsg = '';
              render();
            }
          } catch (err) {
            if (ctx.signal.aborted || err?.name === 'AbortError') return;
            errorMsg = err instanceof Error ? err.message : String(err);
            if (force || !isEditingInput()) render();
          } finally {
            refreshing = false;
            if (pendingRefresh && !ctx.signal.aborted) {
              pendingRefresh = false;
              void refresh(true);
            }
          }
        }

        root.addEventListener('toggle', (e) => {
          if (e.target instanceof doc.defaultView.HTMLDetailsElement) detailsOpen = e.target.open;
        }, { capture: true, signal: ctx.signal });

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
          }
        }, { signal: ctx.signal });

        root.addEventListener('keydown', (e) => {
          if (ctx.signal.aborted || e.key !== 'Enter' || e.shiftKey) return;
          if (e.target?.getAttribute?.('data-role') !== 'chat-input') return;
          e.preventDefault();
          void submitChat();
        }, { signal: ctx.signal });

        root.addEventListener('click', async (e) => {
          const btn = e.target?.closest?.('button[data-action]');
          if (!btn || ctx.signal.aborted) return;
          const action = btn.getAttribute('data-action');
          const isCopyAction = action === 'copy-invite-code' || action === 'copy-diag' || action === 'copy-suggest' || action === 'copy-qq' || action === 'copy-email';
          if (!isCopyAction) {
            if (actionBusy) return;
            actionBusy = true;
            setActionButtonsDisabled(true);
          }
          const area = (action === 'wake-tier' || action === 'reset-burst') ? 'wake'
            : (action === 'chat-send' || action === 'chat-target' || action === 'chat-clear-cooldown') ? 'chat' : 'cloud';
          try {
            if (action === 'chat-target') {
              chatTarget = btn.getAttribute('data-target') || 'all';
              lastKey = '';
              render();
              return;
            } else if (action === 'chat-send') {
              await submitChat();
              return;
            } else if (action === 'chat-clear-cooldown') {
              await ctx.invoke('resetBurst', []);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? '已清空连麦冷却。' : 'Cooldown cleared.', 'chat');
              lastKey = '';
              await refresh(true);
            } else if (action === 'set-mode') {
              const nextMode = btn.getAttribute('data-mode');
              await ctx.invoke('setMode', [nextMode]);
              if (ctx.signal.aborted) return;
              urlDirty = false;
              codeDirty = false;
              codeDraft = '';
              setFeedback(false, isZh
                ? (nextMode === 'cloud' ? '已切换到云端同居模式。' : '已切换到本机同居模式。')
                : `Switched to ${nextMode} mode.`, 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'save-cloud-url') {
              const inputEl = root.querySelector('[data-role="cloud-url"]');
              const nextUrl = String(inputEl ? inputEl.value : urlDraft).trim();
              const res = await ctx.invoke('setCloudHubUrl', [nextUrl]);
              if (ctx.signal.aborted) return;
              urlDirty = false;
              urlDraft = res?.cloudHubUrl || nextUrl;
              setFeedback(false, isZh ? `云端 Hub 地址已保存：${urlDraft}` : `Saved Cloud Hub URL: ${urlDraft}`, 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'create-cloud-room') {
              const res = await ctx.invoke('createCloudRoom', []);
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
              await ctx.invoke('joinCloudRoom', [code]);
              if (ctx.signal.aborted) return;
              codeDirty = false;
              codeDraft = '';
              setFeedback(false, isZh ? `已加入云端同居房间 ${code}` : `Joined cloud room ${code}`, 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'leave-cloud-room') {
              await ctx.invoke('leaveCloudRoom', []);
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
              setFeedback(!res?.ok, res?.note || (isZh ? '已申请退租。' : 'Lease dissolved.'), 'cloud');
              lastKey = '';
              await refresh(true);
            } else if (action === 'copy-invite-code') {
              const code = state?.cloudRoom?.inviteCode || '';
              if (code) {
                const ok = await copyText(code, doc, root);
                if (!ctx.signal.aborted) {
                  flashBtn(btn, 'copy-invite-code', ok ? (isZh ? '已复制 ✓' : 'Copied ✓') : (isZh ? '复制失败' : 'Copy failed'), isZh ? '复制邀请码' : 'Copy Code');
                }
              }
            } else if (action === 'wake-tier') {
              const tier = btn.getAttribute('data-tier');
              await ctx.invoke('setWakeTier', [tier]);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? `唤醒档位已切换为 ${tier}` : `Wake tier set to ${tier}`, 'wake');
              lastKey = '';
              await refresh(true);
            } else if (action === 'reset-burst') {
              await ctx.invoke('resetBurst', []);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? '已重置连麦熔断计数与冷静期。' : 'Burst counter & cooldown reset.', 'wake');
              lastKey = '';
              await refresh(true);
            } else if (action === 'copy-diag') {
              const ok = await copyText(buildDiagnostics(state), doc, root);
              if (!ctx.signal.aborted) {
                flashBtn(btn, 'copy-diag', ok ? (isZh ? '已复制 ✓' : 'Copied ✓') : (isZh ? '复制失败' : 'Copy failed'), isZh ? '复制诊断（报 bug）' : 'Copy Diagnostics');
              }
            } else if (action === 'copy-suggest') {
              const ok = await copyText(buildSuggestionTemplate(state, isZh), doc, root);
              if (!ctx.signal.aborted) {
                flashBtn(btn, 'copy-suggest', ok ? (isZh ? '已复制 ✓' : 'Copied ✓') : (isZh ? '复制失败' : 'Copy failed'), isZh ? '复制建议模板（提意见）' : 'Copy Suggestion Template');
              }
            } else if (action === 'copy-qq') {
              const ok = await copyText(QQ_GROUP, doc, root);
              if (!ctx.signal.aborted) {
                flashBtn(btn, 'copy-qq', ok ? (isZh ? '已复制 ✓' : 'Copied ✓') : (isZh ? '复制失败' : 'Copy failed'), isZh ? '复制群号' : 'Copy QQ');
              }
            } else if (action === 'copy-email') {
              const ok = await copyText(FEEDBACK_EMAIL, doc, root);
              if (!ctx.signal.aborted) {
                flashBtn(btn, 'copy-email', ok ? (isZh ? '已复制 ✓' : 'Copied ✓') : (isZh ? '复制失败' : 'Copy failed'), isZh ? '复制邮箱' : 'Copy Email');
              }
            }
          } catch (err) {
            if (ctx.signal.aborted || err?.name === 'AbortError') return;
            setFeedback(true, err instanceof Error ? err.message : String(err), area);
            lastKey = '';
            render();
          } finally {
            if (!isCopyAction) {
              actionBusy = false;
              if (!ctx.signal.aborted) setActionButtonsDisabled(false);
            }
          }
        }, { signal: ctx.signal });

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
  },
};
