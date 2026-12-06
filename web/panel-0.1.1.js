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

function buildDiagnostics(state) {
  const snap = state?.snapshot;
  const gov = snap?.governance;
  return [
    `coopani-world-duo v${state?.version || '0.1.1'}`,
    `petsOnline=${snap?.pets?.length ?? 0}`,
    `burst=${gov?.burstTurns ?? 0}/${gov?.maxBurstTurns ?? 4}`,
    `echoBlocked=${gov?.blockedEchoCount ?? 0} repeatBlocked=${gov?.blockedRepeatCount ?? 0} ttsDelayed=${gov?.ttsDelayedCount ?? 0}`,
    `tripPhase=${snap?.trip?.phase || 'none'}`,
  ].join('\n');
}

function buildSuggestionTemplate(state, isZh) {
  const ver = state?.version || '0.1.1';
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
        const copyGenByKey = new Map();

        function setFeedback(err, msg) {
          const gen = ++feedbackGen;
          feedback = { err, msg };
          ctx.timeout(() => {
            if (!ctx.signal.aborted && feedbackGen === gen && feedback) {
              feedback = null;
              lastKey = '';
              render();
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
            myPetId: next?.myPetId,
            myPetName: next?.myPetName,
            hubDir: next?.hubDir,
            ownedByMe: next?.ownedByMe,
            hubError: next?.hubError,
            errStr,
            fbObj,
            coolingNow,
            snapshot: stableSnap,
          });
        }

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

        function render() {
          if (ctx.signal.aborted) return;
          if (!state) {
            root.innerHTML = `<div class="duo-card"><p class="duo-muted">${esc(
              errorMsg || (isZh ? '正在读取双宠同居 Hub 状态…' : 'Loading Duo Hub status...'),
            )}</p></div>`;
            return;
          }

          const snap = state.snapshot;
          const pets = snap?.pets || [];
          const me = pets.find((p) => p.petId === state.myPetId) || null;
          const other = pickOtherPet(pets, state.myPetId);
          const peerOnline = Boolean(other && Date.now() - other.updatedAtMs <= 60_000);
          const gov = snap?.governance;
          const h = snap?.household;
          const trip = snap?.trip;
          const remCooldown = Math.max(0, (gov?.cooldownUntilMs || 0) - Date.now());
          const cooling = remCooldown > 0;
          const myDaily = gov?.dailyCounts?.[state.myPetId] ?? 0;
          const maxBurst = gov?.maxBurstTurns ?? 4;

          const hubBadgeTone = errorMsg || state.hubError ? 'err' : snap ? 'ok' : 'off';
          const hubBadgeText = errorMsg || state.hubError
            ? (isZh ? 'Hub 异常' : 'Hub Error')
            : snap
              ? (peerOnline ? (isZh ? '双宠在线' : 'Paired') : (isZh ? '等待室友上线' : 'Waiting Roommate'))
              : (isZh ? '未连接' : 'Disconnected');

          root.innerHTML = `
            <div class="duo-header">
              <div class="duo-title-wrap">
                <h2 class="duo-title">${isZh ? '双宠同居' : 'Duo Companion'}</h2>
                <span class="duo-ver">v${esc(state.version)}</span>
                <span class="duo-tag">${esc(state.myPetName)}</span>
              </div>
              <span class="duo-pill duo-pill-${hubBadgeTone}">${esc(hubBadgeText)}</span>
            </div>

            <div class="duo-intro">
              ${isZh
                ? '<strong>这是干什么的：</strong>通过共享目录自动在本机拉起双宠 Hub（纯本地通讯，不联网），让同一台电脑上的两只桌宠实时感知彼此状态、进行防烧钱可控连麦、共管同居生活看板与五态结伴旅行。'
                : '<strong>What this does:</strong> Launches a local-only Hub via a shared folder so two companions on this PC can sync status, chat under loop guards, inspect their shared household board, and track joint trips.'}
            </div>

            ${(errorMsg || state.hubError) ? `
              <div class="duo-card">
                <div class="duo-feedback is-err">${esc(errorMsg || state.hubError)}</div>
              </div>
            ` : ''}

            <div class="duo-stats">
              <div class="duo-stat">
                <div class="duo-stat-v">${gov ? `${gov.burstTurns}/${maxBurst}` : '-'}</div>
                <div class="duo-stat-k">${isZh ? '连麦轮次熔断' : 'Burst Cap'}</div>
              </div>
              <div class="duo-stat">
                <div class="duo-stat-v">${gov ? `${myDaily}/${gov.dailyChatCap}` : '-'}</div>
                <div class="duo-stat-k">${isZh ? '今日互聊额度' : 'Daily Quota'}</div>
              </div>
              <div class="duo-stat">
                <div class="duo-stat-v">${h ? `${h.sharedSavings} 元` : '-'}</div>
                <div class="duo-stat-k">${isZh ? '共同旅行基金' : 'Shared Fund'}</div>
              </div>
              <div class="duo-stat">
                <div class="duo-stat-v">${gov ? `${gov.blockedEchoCount}/${gov.blockedRepeatCount}` : '0/0'}</div>
                <div class="duo-stat-k">${isZh ? '已拦回声 / 复读' : 'Echo / Repeat'}</div>
              </div>
            </div>
            <div class="duo-hint-bar">
              ${isZh
                ? '指标说明：<strong>连麦轮次熔断</strong> 达上限即自动进入冷静期防无限互聊 · <strong>今日互聊额度</strong> 单宠每日消息上限 · <strong>共同旅行基金</strong> 双方共同攒的旅游预算 · <strong>已拦回声 / 复读</strong> 被自动拦截的自言自语或相似复读次数。'
                : 'Metrics: burst cap triggers cooldown; daily quota limits calls; shared fund tracks trip savings; echo/repeat tracks auto-blocked loops.'}
            </div>

            <div class="duo-grid">
              <section class="duo-card">
                <h3 class="duo-card-title">
                  <span>${isZh ? '本宠投影' : 'This Companion'}</span>
                  <span class="duo-tag">${esc(me?.wakeTier || 'digest')}</span>
                </h3>
                <p class="duo-section-desc">${isZh ? '用途：只读汇总本宠当前的模拟鱼生城、实时活动、环游进度与现金投影供室友感知。' : 'Read-only status projection shared with your roommate.'}</p>
                ${me ? (isZh ? `
                  <p class="duo-muted">昵称：${esc(me.petName)} · 鱼生城：${esc(me.lifeCity || '未启用')} · 状态：${esc(me.activityLabel)}</p>
                  <p class="duo-muted">环游：${esc(me.journeyCity || '在家')}（${esc(me.journeyPhase || '-')}）· 现金：${me.cash} 元</p>
                ` : `
                  <p class="duo-muted">Name: ${esc(me.petName)} · Life: ${esc(me.lifeCity || 'off')} · Activity: ${esc(me.activityLabel)}</p>
                  <p class="duo-muted">Journey: ${esc(me.journeyCity || 'home')} (${esc(me.journeyPhase || '-')}) · Cash: ${me.cash}</p>
                `) : `<p class="duo-muted">${isZh ? '等待同步本宠投影…' : 'Waiting for local projection...'}</p>`}
              </section>
              <section class="duo-card">
                <h3 class="duo-card-title">
                  <span>${isZh ? '室友投影' : 'Roommate'}</span>
                  <span class="duo-tag ${peerOnline ? '' : 'duo-tag-warm'}">${esc(peerOnline ? other.wakeTier : (isZh ? '离线' : 'Offline'))}</span>
                </h3>
                <p class="duo-section-desc">${isZh ? '用途：只读显示同 Hub 另一只桌宠的近况与睡眠免打扰状态（睡眠期间会自动静默）。' : 'Read-only status & quiet-window projection of the other companion.'}</p>
                ${other ? (isZh ? `
                  <p class="duo-muted">昵称：${esc(other.petName)} · 鱼生城：${esc(other.lifeCity || '未启用')} · 状态：${esc(other.activityLabel)}</p>
                  <p class="duo-muted">环游：${esc(other.journeyCity || '在家')}（${esc(other.journeyPhase || '-')}）· ${peerOnline ? (other.isSleeping ? '睡眠免打扰中' : '在线可互动') : '最近不在线'}</p>
                ` : `
                  <p class="duo-muted">Name: ${esc(other.petName)} · Life: ${esc(other.lifeCity || 'off')} · Activity: ${esc(other.activityLabel)}</p>
                  <p class="duo-muted">Journey: ${esc(other.journeyCity || 'home')} (${esc(other.journeyPhase || '-')}) · ${peerOnline ? (other.isSleeping ? 'Sleeping' : 'Online') : 'Offline'}</p>
                `) : `<p class="duo-muted">${isZh ? '暂无室友连入（在另一只桌宠启用并填相同 hubDir 即可配对）。' : 'No roommate detected yet. Enable on another companion with the same hubDir.'}</p>`}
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
                  <button type="button" class="duo-btn duo-btn-ghost${me?.wakeTier === t ? ' is-active' : ''}" data-action="wake-tier" data-tier="${t}">${t}</button>
                `).join('')}
                <button type="button" class="duo-btn duo-btn-warm" data-action="reset-burst">${isZh ? '人类抛梗重置连麦' : 'Reset Burst'}</button>
              </div>
              ${feedback ? `<div class="duo-feedback${feedback.err ? ' is-err' : ''}">${esc(feedback.msg)}</div>` : ''}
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
                  <p class="duo-muted">目的地：<strong>${esc(trip.city)}</strong>（${trip.days} 天 · ${esc(trip.budgetSplit)} · 还价 ${trip.counterRounds}/${trip.maxCounterRounds}）</p>
                  <p class="duo-muted">发车：${esc(trip.departureLocal || '商议中')} · 记账 ${trip.expenses.length} 笔</p>
                  ${trip.settlementSummary ? `<p class="duo-muted">结算：${esc(trip.settlementSummary)}</p>` : ''}
                ` : `
                  <p class="duo-muted">Destination: <strong>${esc(trip.city)}</strong> (${trip.days}d · ${esc(trip.budgetSplit)} · counter ${trip.counterRounds}/${trip.maxCounterRounds})</p>
                  <p class="duo-muted">Departure: ${esc(trip.departureLocal || 'negotiating')} · Expenses: ${trip.expenses.length}</p>
                  ${trip.settlementSummary ? `<p class="duo-muted">Settled: ${esc(trip.settlementSummary)}</p>` : ''}
                `) : `<p class="duo-muted">${isZh ? '当前无进行中行程（可在对话里跟她商量一起出门玩）。' : 'No active joint trip.'}</p>`}
              </section>
            </div>

            <section class="duo-card">
              <h3 class="duo-card-title">${isZh ? '最近联机对话（已做防注入隔离）' : 'Recent Duo Messages'}</h3>
              <p class="duo-section-desc">${isZh ? '用途：只读回顾最近互聊流水、发言轮次与投递模式；所有室友台词均已隔离包裹，防止互相改写系统规则。' : 'Read-only recent roommate message log with prompt-injection boundary wrapping.'}</p>
              <ul class="duo-list">
                ${(snap?.recentMessages || []).slice(0, 8).map((m) => `
                  <li>
                    <span class="duo-tag">${esc(m.role)}</span>
                    <span class="duo-tag">${esc(m.deliveredMode)}</span>
                    <strong>${esc(m.originPetName)}</strong>（${isZh ? `第 ${m.burstTurn} 轮` : `turn ${m.burstTurn}`}${m.finalTurn ? ' · final' : ''}）：${esc(m.text)}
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
                    <li><strong>联机中枢</strong>：绿灯代表本机 Hub（SQLite WAL + SSE）运行正常；红灯表示目录不可写，请去设置检查 hubDir。</li>
                    <li><strong>室友投影</strong>：绿灯代表两只桌宠已连入同一 Hub 并同步生活/旅行镜像；灰灯表示室友不在线。</li>
                    <li><strong>熔断治理</strong>：绿灯代表防死循环与防复读保护生效中；灰灯代表刚满 ${maxBurst} 轮进入冷静期（不想等可点上方重置）。</li>
                  ` : `
                    <li><strong>Local Hub</strong>: Green means SQLite WAL + SSE Hub is healthy; red means hubDir is unreadable/unwritable.</li>
                    <li><strong>Roommate</strong>: Green means another companion synced within 60s; gray means waiting/offline.</li>
                    <li><strong>Loop Guard</strong>: Green means burst/repeat protection active; gray means cooldown active after ${maxBurst} turns.</li>
                  `}
                </ul>
              </div>
            </details>
          `;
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
            const coolingNow = Boolean(next?.snapshot?.governance?.cooldownUntilMs > Date.now());
            const jsonKey = stableRenderKey(next, '', feedback, coolingNow);
            if (force || jsonKey !== lastKey || errorMsg !== '') {
              state = next;
              lastKey = jsonKey;
              errorMsg = '';
              render();
            }
          } catch (err) {
            if (ctx.signal.aborted || err?.name === 'AbortError') return;
            errorMsg = err instanceof Error ? err.message : String(err);
            render();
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

        root.addEventListener('click', async (e) => {
          const btn = e.target?.closest?.('button[data-action]');
          if (!btn || ctx.signal.aborted) return;
          const action = btn.getAttribute('data-action');
          try {
            if (action === 'wake-tier') {
              const tier = btn.getAttribute('data-tier');
              await ctx.invoke('setWakeTier', [tier]);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? `唤醒档位已切换为 ${tier}` : `Wake tier set to ${tier}`);
              lastKey = '';
              await refresh(true);
            } else if (action === 'reset-burst') {
              await ctx.invoke('resetBurst', []);
              if (ctx.signal.aborted) return;
              setFeedback(false, isZh ? '已重置连麦熔断计数与冷静期。' : 'Burst counter & cooldown reset.');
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
            setFeedback(true, err instanceof Error ? err.message : String(err));
            lastKey = '';
            render();
          }
        }, { signal: ctx.signal });

        void refresh(true);
        ctx.interval(() => {
          void refresh(false);
        }, 4000);
        ctx.interval(() => {
          const expired = updateCooldownBadge();
          if (expired) {
            lastKey = '';
            void refresh(true);
          }
        }, 1000);
      },
    },
  },
};
