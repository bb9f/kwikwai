/**
 * web/js/chat.js —— 追问区（查看器列的下半部分）。
 *
 * 三条约定，都很容易被写错：
 *
 * 1. **流式期间不能整块重绘**。状态每次变化都会触发 renderChat()，若它重建了整个对话区，
 *    正在逐字写入的节点就被换掉了，表现为「回答闪一下就没了」。
 *    所以用 streaming 标记，流式期间跳过日志区重建。
 *
 * 2. **粘底，但不抢用户的视口**。用户在向上翻历史时，新来的流式内容绝不能把他拽回底部。
 *    做法：贴底（距底 < 60px）才自动跟随，否则把视口留住并浮出「↓ 有新内容」。
 *
 * 3. **Markdown 渲染要节流**。一次回答有 900+ 个分片，每片都重排整段 Markdown 会卡；
 *    但完全等到结束才渲染，用户又会先看到一堆原始 `**`。折中是 80ms 节流 + 结束时补一次。
 *
 * 另外：Enter 发送必须判断 `isComposing` —— 中文输入法选词时按回车是"确认候选词"，
 * 不排除掉就会把半成品发出去。
 */
import { state, toast, goToPage } from './state.js';
import { api } from './api.js';
import { $, escapeAttr, escapeHtml, renderMarkdown } from './dom.js';
import { renderMathIn } from './math.js';
import { openDigestDialog } from './digest.js';
import { confirmDialog } from './dialogs.js';
import { refreshSeparatorAria } from './splitters.js';

/** 当前已渲染的 scope 标识，用来判断是否需要重建对话区。 */
let renderedScope = null;
/** 正在流式生成中。 */
let streaming = false;

/**
 * 用户是否手动把有内容的对话「收起」了。
 * 收起规则：**没有对话时自动收成一行**（只剩输入框），有对话时默认展开，可手动收起；
 * 一提问就自动展开。换页（scope 变化）时复位。
 */
let userCollapsed = false;
/** 用户是否主动把有内容的对话区放大；换页或手动收起时复位。 */
let userZoomed = false;
/** @type {AbortController|null} */
let abortController = null;
/** 待填入输入框的内容。 */
let pendingQuestion = null;
/**
 * 用户在范围面板里选定的页 id。
 * null 表示"没有覆盖"，此时用线程上存着的 contextPageIds，再退回 scope 默认范围。
 * 一旦用户取消只留当前页，就把它设回 null —— 不往线程上留无意义的覆盖值。
 */
let chatContext = null;
/** 视口是否贴着底部（决定流式内容要不要自动跟随）。 */
let stickToBottom = true;
/** Markdown 节流用的定时器。 */
let mdTimer = null;

const NEAR_BOTTOM_PX = 60;

/**
 * 「就这一部分提问」模式：当前选中的 part（联动组）id。null = 普通的按页提问。
 * 翻到这个 part 以外的页时自动退回按页提问。
 */
let chatPartId = null;
/** 最近一次拿到的线程。goToPage 换页会把 state.thread 清空，part 模式下翻页时用它恢复，不必重新请求。 */
let cachedThread = null;

/** 当前生效的 part；不在 part 模式或当前页已不在这个 part 里时返回 null（并顺手退出 part 模式）。 */
function currentPart() {
  if (!chatPartId) return null;
  const page = state.pages[state.currentPageIndex];
  const part = (state.deck?.sections ?? []).find((s) => s.id === chatPartId);
  if (!part || !page || !part.pageIds.includes(page.id)) {
    chatPartId = null;
    return null;
  }
  return part;
}

/** part 的页码范围文字，如 P12–P24。 */
function partRange(part) {
  const labels = part.pageIds.map((id) => state.pages.find((p) => p.id === id)?.label).filter(Boolean);
  return labels.length ? `${labels[0]}–${labels[labels.length - 1]}` : '';
}

const scopeKeyOf = () => {
  const page = state.pages[state.currentPageIndex];
  if (!state.deckId || !page) return null;
  const part = currentPart();
  if (part) return `section:${state.deckId}:${part.id}`;
  return `page:${state.deckId}:${page.id}`;
};

/**
 * 进入「就这一部分提问」：问题会结合这一部分的全部页回答，对话在这一部分内共享。
 * 当前页不在这个部分里时，先跳到它的第一页。
 */
export function askAboutPart(sectionId) {
  const part = (state.deck?.sections ?? []).find((s) => s.id === sectionId);
  if (!part) return;
  chatPartId = sectionId;
  const page = state.pages[state.currentPageIndex];
  if (!page || !part.pageIds.includes(page.id)) {
    const idx = state.pages.findIndex((p) => p.id === part.pageIds[0]);
    if (idx >= 0) goToPage(idx); // 会 emit → renderChat
  } else {
    renderChat();
  }
  setTimeout(() => $('chat-input')?.focus(), 0);
}

const isNearBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;

function scrollToBottom(el, smooth = false) {
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function setJumpVisible(visible) {
  const btn = $('chat-jump');
  if (btn) btn.hidden = !visible;
}

/** 输入框随内容长高，最高约 8 行。 */
function autoGrow(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 170)}px`;
}

// ═══════════════════════════════════════════════════════ 渲染

export function renderChat() {
  const root = $('chat');
  if (!root) return;

  if (!state.deck) {
    root.innerHTML = `<div class="faint" style="padding:8px 2px">打开一个课件后，这里可以就当前页提问。</div>`;
    root.classList.add('is-collapsed');
    renderedScope = null;
    return;
  }

  const page = state.pages[state.currentPageIndex];
  if (!page) {
    root.innerHTML = `<div class="faint" style="padding:8px 2px">这个课件还没有页面。</div>`;
    root.classList.add('is-collapsed');
    renderedScope = null;
    return;
  }

  const key = scopeKeyOf();
  if (key !== renderedScope && !streaming) {
    renderedScope = key;
    root.innerHTML = chatShell();
    bind(root);
    stickToBottom = true; // 换页后总是跳到最新
    // 换页/换课件后，之前选的范围不再适用；线程上存着的那份由 ensureThread 读回来
    chatContext = null;
    userCollapsed = false;
    userZoomed = false;
    ensureThread().catch((err) => toast(`加载对话失败：${err.message}`, 'error'));
  }

  // goToPage 换页会清空 state.thread；同一个 part 内翻页时 key 不变，用缓存恢复
  if (!state.thread && cachedThread && cachedThread.__scopeKey === key) state.thread = cachedThread;

  if (!streaming) renderLog();
  renderScopeLabel(page);
  syncCollapse();
}

/** 按"有没有对话 / 用户是否收起 / 是否正在生成"决定追问区收成一行还是展开。 */
function syncCollapse() {
  const root = $('chat');
  if (!root) return;
  const rounds = (state.thread?.messages ?? []).filter((m) => m.role === 'user').length;
  const collapsed = !streaming && (rounds === 0 || userCollapsed);
  root.classList.toggle('is-collapsed', collapsed);
  const zoomed = userZoomed && !collapsed && rounds > 0;
  root.classList.toggle('is-zoomed', zoomed);
  const toggle = $('chat-toggle');
  if (toggle) {
    toggle.hidden = rounds === 0;
    toggle.textContent = collapsed ? `展开对话（${rounds}）` : '收起';
    toggle.setAttribute('aria-expanded', String(!collapsed));
  }
  const zoom = $('chat-zoom');
  if (zoom) {
    zoom.hidden = collapsed || rounds === 0;
    zoom.textContent = zoomed ? '还原大小' : '放大对话';
    zoom.setAttribute('aria-pressed', String(zoomed));
    zoom.title = zoomed ? '把追问区恢复到默认高度' : '把追问区放大，方便连续阅读多轮对话';
  }
  refreshSeparatorAria();
}

function chatShell() {
  return `
    <div class="chat-head">
      <strong class="chat-title">追问</strong>
      <button class="chat-scope" id="chat-scope" title="点击选择本次提问要包含哪些页"></button>
      <button class="btn sm ghost" id="chat-exit-part" type="button" hidden>回到本页</button>
      <span class="spacer"></span>
      <span class="chat-hint"><kbd>Enter</kbd> 发送 · <kbd>Shift</kbd>+<kbd>Enter</kbd> 换行</span>
      <button class="btn sm ghost" id="chat-toggle" type="button" hidden aria-expanded="true" aria-controls="chat-log">收起</button>
      <button class="btn sm ghost" id="chat-zoom" type="button" hidden aria-pressed="false" aria-controls="chat-log">放大对话</button>
      <button class="btn sm" id="chat-digest" title="把这段对话整理成可复习的卡片">整理</button>
      <button class="btn sm ghost danger-text" id="chat-clear" title="清空本页对话">清空</button>
    </div>
    <div class="chat-panel" id="chat-panel" hidden></div>
    <div class="chat-log-wrap">
      <div class="chat-log" id="chat-log"></div>
      <button class="chat-jump" id="chat-jump" hidden>↓ 有新内容</button>
    </div>
    <div class="chat-form">
      <textarea class="textarea" id="chat-input" rows="1" aria-label="就本页内容提问"
        placeholder="就本页内容提问…"></textarea>
      <button class="btn primary is-empty" id="chat-send" type="button">发送</button>
    </div>`;
}

/**
 * 本次提问实际会包含哪些页：用户选定 > 线程上存着的 > scope 默认（返回 null）。
 */
function effectiveContext() {
  if (currentPart()) return null; // part 模式：范围就是整个部分，由服务端按 scope 取页
  if (chatContext) return chatContext;
  const stored = state.thread?.contextPageIds;
  return Array.isArray(stored) && stored.length ? stored : null;
}

/**
 * 头部那行范围。它回答的是"模型这次拿到了哪几页" ——
 * 这正是"模型说材料里没有"被误读成"模型很笨"的根因：范围不可见。
 */
function renderScopeLabel(page) {
  const el = $('chat-scope');
  if (!el) return;
  const count = state.thread?.messages?.length ?? 0;
  const part = currentPart();
  const exitBtn = $('chat-exit-part');
  if (exitBtn) exitBtn.hidden = !part;
  el.classList.toggle('is-part', Boolean(part));
  if (part) {
    el.textContent = `范围：部分「${part.title}」${partRange(part)}${count ? `（${count} 条）` : ''}`;
    el.title = '正在就整个部分提问；点「回到本页」切回只问这一页';
    syncButtons();
    return;
  }
  el.title = '点击选择本次提问要包含哪些页';
  const sel = effectiveContext();

  let base;
  if (!sel) base = page?.label ?? '';
  else if (sel.length === 1 && sel[0] === page?.id) base = page?.label ?? '';
  else base = `选定 ${sel.length} 页`;

  // 用括号而不是中点连接：中点是 audit 点名的"模板化装饰"
  el.textContent = `范围：${base}${count ? `（${count} 条）` : ''} ▾`;

  syncButtons();
}

function syncButtons() {
  // 还没有提问时没什么可整理的，直接禁用比点了再弹错误更清楚
  const digestBtn = $('chat-digest');
  if (digestBtn) {
    digestBtn.disabled = !(state.thread?.messages ?? []).some((m) => m.role === 'user');
  }
  // 没有线程记录就没什么可清空的
  const clearBtn = $('chat-clear');
  if (clearBtn) clearBtn.disabled = !state.thread;
}

function renderPanel() {
  const panel = $('chat-panel');
  if (!panel) return;
  const page = state.pages[state.currentPageIndex];
  const sel = new Set(effectiveContext() ?? (page ? [page.id] : []));

  let html = `
    <div class="chat-panel-head">
      <strong>本次提问包含哪些页</strong>
      <span class="spacer"></span>
      <span class="faint" id="chat-panel-count">已选 ${sel.size} 页</span>
    </div>
    <div class="chat-panel-list">`;

  for (const p of state.pages) {
    const preview = (p.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 44);
    html += `
      <label class="chat-panel-item">
        <input type="checkbox" value="${escapeAttr(p.id)}" ${sel.has(p.id) ? 'checked' : ''}>
        <span class="pl-label">${escapeHtml(p.label)}</span>
        <span class="pl-preview">${escapeHtml(preview || '（本页无抽取文字）')}</span>
      </label>`;
  }

  html += `</div>
    <div class="chat-panel-foot">
      <button class="btn sm" id="chat-panel-only">仅当前页</button>
      <button class="btn sm primary" id="chat-panel-ok" ${sel.size ? '' : 'disabled'}>完成</button>
    </div>`;
  panel.innerHTML = html;

  const syncSelection = () => {
    const count = panel.querySelectorAll('input:checked').length;
    const countEl = panel.querySelector('#chat-panel-count');
    const ok = panel.querySelector('#chat-panel-ok');
    if (countEl) countEl.textContent = `已选 ${count} 页`;
    if (ok) ok.disabled = count === 0;
  };
  for (const checkbox of panel.querySelectorAll('input[type="checkbox"]')) {
    checkbox.addEventListener('change', syncSelection);
  }

  panel.querySelector('#chat-panel-only')?.addEventListener('click', () => {
    chatContext = page ? [page.id] : null;
    closePanel();
  });

  panel.querySelector('#chat-panel-ok')?.addEventListener('click', () => {
    const ids = Array.from(panel.querySelectorAll('input:checked')).map((el) => el.value);
    if (!ids.length) return;
    // 只勾了当前页 = 与默认范围等价，清掉覆盖，别在线程上留一个没意义的字段
    chatContext = ids.length === 1 && ids[0] === page?.id ? null : ids;
    closePanel();
  });
}

function closePanel() {
  const panel = $('chat-panel');
  if (panel) panel.hidden = true;
  renderScopeLabel(state.pages[state.currentPageIndex]);
}

function onTogglePanel(e) {
  e?.stopPropagation();
  if (currentPart()) return; // part 模式下范围固定为整个部分
  const panel = $('chat-panel');
  if (!panel) return;
  if (panel.hidden) {
    renderPanel();
    panel.hidden = false;
  } else {
    panel.hidden = true;
  }
}

function renderLog() {
  const log = $('chat-log');
  if (!log) return;

  const messages = state.thread?.messages ?? [];
  if (!messages.length) {
    // 快捷键提示已常驻在标题行，这里只留一句话，不再重复
    const part = currentPart();
    log.innerHTML = part
      ? `<div class="chat-empty">还没有就这一部分提问。问题会结合「${escapeHtml(part.title)}」的全部 ${part.pageIds.length} 页来回答，这段对话在这一部分的各页之间共享。</div>`
      : `<div class="chat-empty">还没有提问。对这一页哪里没看懂，就在下面直接问。</div>`;
    setJumpVisible(false);
    syncCollapse();
    return;
  }
  syncCollapse();

  log.innerHTML = messages.map(renderMessage).join('');
  // 必须在 innerHTML 之后：math.js 是遍历文本节点把 $...$ 换掉的，顺序反了就找不到
  renderMathIn(log);
  if (stickToBottom) scrollToBottom(log);
  setJumpVisible(!stickToBottom && log.scrollHeight - log.clientHeight > 40);
}

function renderMessage(m) {
  if (m.role === 'user') {
    // 用户输入是纯文本：转义 + 保留换行，不做 Markdown（否则他写的 * 会被当标记）
    return `
      <div class="msg user">
        <div class="msg-role">我</div>
        <div class="msg-body">${escapeHtml(m.content)}</div>
      </div>`;
  }

  const meta = [];
  if (m.usage?.completionTokens) meta.push(`输出 ${m.usage.completionTokens} tokens`);
  if (m.usage?.cacheHit) meta.push(`缓存命中 ${m.usage.cacheHit}`);
  if (m.model) meta.push(m.model);

  return `
    <div class="msg assistant">
      <div class="msg-role">助教</div>
      <div class="msg-body md">${renderMarkdown(m.content)}</div>
      ${meta.length ? `<div class="msg-meta">${escapeHtml(meta.join(' · '))}</div>` : ''}
    </div>`;
}

// ═══════════════════════════════════════════════════════ 事件绑定

function bind(root) {
  // 发送按钮一枚键承担两种动作：生成中它是「停止」。
  // 不另加按钮 —— 位置不变、肌肉记忆不变，而且那个位置本来就该反映"当前能做的下一步"。
  root.querySelector('#chat-send')?.addEventListener('click', () => {
    if (streaming) {
      abortStream();
      return;
    }
    submit();
  });

  root.querySelector('#chat-scope')?.addEventListener('click', onTogglePanel);
  root.querySelector('#chat-exit-part')?.addEventListener('click', () => {
    chatPartId = null;
    renderChat();
  });
  root.querySelector('#chat-toggle')?.addEventListener('click', () => {
    if (!$('chat')?.classList.contains('is-collapsed')) userZoomed = false;
    userCollapsed = !$('chat')?.classList.contains('is-collapsed');
    syncCollapse();
    if (!userCollapsed) {
      stickToBottom = true;
      scrollToBottom($('chat-log'), true);
    }
  });
  root.querySelector('#chat-zoom')?.addEventListener('click', () => {
    userZoomed = !userZoomed;
    syncCollapse();
    if (userZoomed) {
      stickToBottom = true;
      scrollToBottom($('chat-log'));
    }
  });
  root.querySelector('#chat-digest')?.addEventListener('click', openDigestDialog);

  const input = root.querySelector('#chat-input');
  input?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.shiftKey) return; // Shift+Enter 换行
    // 中文输入法正在选词时按回车是"确认候选词"，绝不能当发送
    if (e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    submit();
  });
  input?.addEventListener('input', () => {
    autoGrow(input);
    syncSendState();
  });
  autoGrow(input);
  syncSendState();

  root.querySelector('#chat-clear')?.addEventListener('click', onClear);

  const log = root.querySelector('#chat-log');
  log?.addEventListener('scroll', () => {
    stickToBottom = isNearBottom(log);
    setJumpVisible(!stickToBottom && log.scrollHeight - log.clientHeight > 40);
  });

  root.querySelector('#chat-jump')?.addEventListener('click', () => {
    stickToBottom = true;
    scrollToBottom($('chat-log'), true);
    setJumpVisible(false);
  });
}

async function onClear() {
  if (!state.thread || !state.deckId) {
    toast('这一页还没有对话记录', 'info');
    return;
  }
  const message = currentPart()
    ? '清空这一部分的对话记录？此操作不可撤销。'
    : '清空本页的对话记录？此操作不可撤销。';
  if (
    !(await confirmDialog({
      title: '清空对话记录？',
      message,
      confirmText: '清空对话',
      danger: true,
    }))
  )
    return;
  try {
    await api.deleteThread(state.deckId, state.thread.id);
    state.thread = null;
    cachedThread = null;
    renderedScope = null;
    renderChat();
    toast('对话已清空', 'ok');
  } catch (err) {
    toast(`清空失败：${err.message}`, 'error');
  }
}

// ═══════════════════════════════════════════════════════ 线程

/**
 * 解析当前页对应的线程。
 *
 * `create` 缺省 false —— **浏览页面不建线程**，只有真的要发消息时才传 true。
 * 否则光翻页就会在服务端留下一堆空线程文件（实测某本 30 页课件留下 28 个）。
 * 没有线程时返回 null，这是正常状态（"这一页还没提过问"），不是错误。
 */
async function ensureThread(create = false) {
  const key = scopeKeyOf();
  if (state.thread && state.thread.__scopeKey === key) return state.thread;
  const page = state.pages[state.currentPageIndex];
  if (!page || !state.deckId) return null;

  const part = currentPart();
  const scope = part ? { type: 'section', sectionId: part.id } : { type: 'page', pageId: page.id };
  const thread = await api.resolveThread(state.deckId, scope, create);
  state.thread = thread ? { ...thread, __scopeKey: key } : null;
  cachedThread = state.thread;
  renderLog();
  renderScopeLabel(page);
  return state.thread;
}

async function reloadThread(threadId) {
  try {
    const fresh = await api.getThread(state.deckId, threadId);
    fresh.__scopeKey = renderedScope;
    state.thread = fresh;
    cachedThread = fresh;
  } catch {
    /* 拉取失败就保留本地拼的状态，不影响使用 */
  }
}

// ═══════════════════════════════════════════════════════ 提问

/**
 * 输入为空时让发送键**看起来**禁用（加 is-empty 类）。
 * 不设 disabled：同一枚键在生成中是「停止」，必须能点；submit() 对空输入本来就是空操作。
 */
function syncSendState() {
  const btn = $('chat-send');
  const input = $('chat-input');
  if (!btn) return;
  const empty = !(input?.value ?? '').trim();
  btn.classList.toggle('is-empty', empty && !streaming);
  btn.setAttribute('aria-disabled', empty && !streaming ? 'true' : 'false');
}

async function submit() {
  if (streaming) return;
  const input = $('chat-input');
  const question = (input?.value ?? '').trim();
  if (!question) return;

  const log = $('chat-log');
  if (!log) return;

  streaming = true;
  abortController = new AbortController();
  const sendBtn = $('chat-send');
  // 刻意**不** disable：生成中它要能点（点一下就是停止）
  if (sendBtn) {
    sendBtn.textContent = '停止';
    sendBtn.classList.add('stop');
  }
  input.value = '';
  autoGrow(input);
  syncSendState();
  userCollapsed = false;
  syncCollapse(); // 一提问就展开
  log.querySelector('.chat-empty')?.remove();

  stickToBottom = true; // 刚发问，总是跟到底部
  setJumpVisible(false);

  let streamNode = null;

  try {
    // create = true：提问是**唯一**应该产生线程记录的动作
    const thread = await ensureThread(true);
    if (!thread) throw new Error('没能建立对话线程');

    await api.streamMessage(
      state.deckId,
      thread.id,
      question,
      (event, data) => {
        if (event === 'user') {
          appendMessage(log, 'user', data.content);
          // 必须同时同步进本地状态。中止或出错时**不会**走 reloadThread，
          // 若只插 DOM，之后任何一次重绘（比如"已停止生成"的 toast 触发渲染）
          // 都会按 state.thread.messages 重建日志，把刚问的问题直接抹掉。
          state.thread.messages = state.thread.messages ?? [];
          if (!state.thread.messages.some((m) => m.id === data.id)) state.thread.messages.push(data);
          scrollToBottom(log);
        } else if (event === 'delta') {
          if (!streamNode) streamNode = appendStreaming(log);
          streamNode.raw += data.text ?? '';
          scheduleMarkdown(streamNode, log);
        } else if (event === 'reason') {
          if (!streamNode) streamNode = appendStreaming(log);
          streamNode.reason.hidden = false;
          streamNode.reasonText += data.text ?? '';
          streamNode.reason.textContent = streamNode.reasonText;
          if (stickToBottom) scrollToBottom(log);
        } else if (event === 'done') {
          finishStreaming(streamNode, log);
          if (data?.message) {
            state.thread.messages = state.thread.messages ?? [];
            state.thread.messages.push(data.message);
          }
          streamNode = null;
        } else if (event === 'error') {
          finishStreaming(streamNode, log);
          streamNode = null;
          throw new Error(data?.message ?? '模型返回错误');
        }
      },
      abortController.signal,
      effectiveContext(),
    );

    await reloadThread(thread.id);
  } catch (err) {
    if (err.name === 'AbortError') toast('已停止生成', 'info');
    else {
      appendError(log, err.message);
      toast(`提问失败：${err.message}`, 'error');
    }
  } finally {
    if (mdTimer) {
      clearTimeout(mdTimer);
      mdTimer = null;
    }
    // 收尾时补一次 Markdown 渲染，避免最后几个分片没被渲染
    if (streamNode) finishStreaming(streamNode, log);
    streaming = false;
    abortController = null;
    if (sendBtn) {
      sendBtn.textContent = '发送';
      sendBtn.classList.remove('stop');
    }
    syncSendState();
    syncCollapse();
    renderScopeLabel(state.pages[state.currentPageIndex] ?? { label: '' });
  }
}

/** 80ms 节流地重排 Markdown，兼顾流畅与"不要一直看到原始 **"。 */
function scheduleMarkdown(node, log) {
  if (mdTimer) return;
  mdTimer = setTimeout(() => {
    mdTimer = null;
    applyMarkdown(node, log);
  }, 80);
}

function applyMarkdown(node, log) {
  const stick = stickToBottom;
  node.body.innerHTML = renderMarkdown(node.raw);
  renderMathIn(node.body); // 同上：必须在 innerHTML 之后
  if (stick) scrollToBottom(log);
  else setJumpVisible(true);
}

function finishStreaming(node, log) {
  if (!node) return;
  applyMarkdown(node, log);
  node.wrap.classList.remove('streaming');
}

function appendMessage(log, role, content) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;
  wrap.innerHTML = `<div class="msg-role">${role === 'user' ? '我' : '助教'}</div>
    <div class="msg-body">${escapeHtml(content)}</div>`;
  log.append(wrap);
  log.scrollTop = log.scrollHeight;
  return wrap;
}

function appendStreaming(log) {
  const wrap = document.createElement('div');
  wrap.className = 'msg assistant streaming';
  wrap.innerHTML = `
    <div class="msg-role">助教</div>
    <div class="msg-reason" hidden></div>
    <div class="msg-body md"></div>`;
  log.append(wrap);
  log.scrollTop = log.scrollHeight;
  return {
    wrap,
    body: wrap.querySelector('.msg-body'),
    reason: wrap.querySelector('.msg-reason'),
    raw: '',
    reasonText: '',
  };
}

/**
 * 错误块**不写入 thread.messages** —— 错误不是对话内容。
 * 刷新后错误块自然消失，对话保持干净。这也修掉了"错误伪装成助手消息、
 * 之后分不清哪句是模型说的"这个问题。
 */
function appendError(log, message) {
  const wrap = document.createElement('div');
  wrap.className = 'msg-error';
  wrap.innerHTML = `<span class="msg-error-icon">!</span>
    <span>${escapeHtml(message)}</span>
    <button class="btn sm" data-retry>重试</button>`;
  wrap.querySelector('[data-retry]')?.addEventListener('click', () => {
    wrap.remove();
    const input = $('chat-input');
    if (input && !input.value.trim()) {
      // 把上一次的问题放回输入框，用户按 Enter 即可重发
      const lastUser = [...(state.thread?.messages ?? [])].reverse().find((m) => m.role === 'user');
      if (lastUser) {
        input.value = lastUser.content;
        autoGrow(input);
      }
    }
    input?.focus();
  });
  log.append(wrap);
  scrollToBottom(log);
}

// ═══════════════════════════════════════════════════════ 对外

/** 中断正在进行的流式请求。 */
export function abortStream() {
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
  streaming = false;
}

export function fillQuestion(text) {
  const input = $('chat-input');
  if (!input) {
    pendingQuestion = text;
    return;
  }
  input.value = text;
  autoGrow(input);
  input.focus();
  input.setSelectionRange(text.length, text.length);
}

export function flushPendingQuestion() {
  if (!pendingQuestion) return;
  const input = $('chat-input');
  if (input) {
    input.value = pendingQuestion;
    autoGrow(input);
    pendingQuestion = null;
  }
}
