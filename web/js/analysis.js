/**
 * web/js/analysis.js —— 右侧的逐页分析面板。
 *
 * 结果按字段分 Tab 展示，而不是把一段散文丢出来 —— 因为分析结果在数据层就是
 * 结构化字段（translation / explanation / summary / keyPoints / terms / formulas），
 * 分开显示既能各取所需，也为以后聚合学习笔记留好了接口。
 *
 * 这里没有输入控件，所以状态一变整块重绘是安全的。
 */
import { state, emit, replacePage, setBusy, toast } from './state.js';
import { api } from './api.js';
import { $, escapeHtml, renderInline, renderMarkdown } from './dom.js';
import { renderMathIn } from './math.js';
import { confirmDialog } from './dialogs.js';

let activeTab = 'explanation';

/**
 * 正在流式生成的讲解：pageId → { text, reasonChars, structured, startedAt }。
 * 不放进 state：每个分片都 emit 会让三栏整体重绘；这里只局部刷新讲解区（paintLive）。
 * 切到别的页再切回来，renderAnalysis 会从这里接着画。
 */
const live = new Map();
let liveTimer = null;
/** 同一页同一标签发生无关重绘时，用于恢复正文阅读位置。 */
let renderedViewKey = null;
/** 目录浮层是否展开、属于哪个页面视图；换页或切标签时自动收起。 */
let outlineOpen = false;
let outlineKey = null;
let outlineCleanup = null;

const TABS = [
  { key: 'explanation', label: '讲解' },
  { key: 'translation', label: '翻译' },
  { key: 'summary', label: '要点' },
  { key: 'terms', label: '术语' },
  { key: 'formulas', label: '公式' },
];

const STATUS_TEXT = {
  pending: '未分析',
  queued: '排队中',
  running: '分析中',
  done: '已完成',
  failed: '失败',
  skipped: '已跳过',
};

/**
 * 分析当前页。
 * @param {boolean} force 已有结果时是否强制重跑
 */
export async function analyzeCurrentPage(force = false) {
  const page = state.pages[state.currentPageIndex];
  if (!page) {
    toast('请先选择一个页面', 'error');
    return;
  }
  if (!state.deckId) return;
  if (state.busy.analyzing) return;

  const hadResult = page.analysis?.status === 'done';
  if (
    hadResult &&
    !force &&
    !(await confirmDialog({
      title: '重新分析这一页？',
      message: '本页已有分析结果，重新分析会覆盖它。原来的讲解、翻译与要点会被新结果替换。',
      confirmText: '重新分析',
      danger: true,
    }))
  )
    return;

  setBusy('analyzing', true);
  // 乐观地把状态改成本地"分析中"，让界面立刻有反馈
  page.analysis = { ...(page.analysis ?? {}), status: 'running', error: null };
  emit();

  // 立刻给出一句明确反馈。请求要 3~10 秒，静默期太长会让人以为按钮没生效。
  toast(`已开始分析 ${page.label}…`, 'info');
  const startedAt = Date.now();

  const deckId = state.deckId;
  const pageId = page.id;
  live.set(pageId, { text: '', reasonChars: 0, structured: false, startedAt });
  activeTab = 'explanation'; // 流式内容显示在讲解标签里
  emit();

  try {
    let updated = null;
    let streamError = null;
    await api.analyzePageStream(deckId, pageId, force || hadResult, (event, data) => {
      const cur = live.get(pageId);
      if (!cur) return;
      if (event === 'delta') cur.text += data?.text ?? '';
      else if (event === 'reason') cur.reasonChars += Number(data?.chars) || 0;
      else if (event === 'reset') cur.text = '';
      else if (event === 'structured') cur.structured = true;
      else if (event === 'done') updated = data?.page ?? null;
      else if (event === 'error') streamError = data?.message ?? '未知错误';
      scheduleLivePaint(pageId);
    });
    live.delete(pageId);
    if (streamError) throw new Error(streamError);
    if (!updated) throw new Error('连接中断，没有收到分析结果（结果可能仍在后台生成，稍后刷新看看）');
    // 用户可能已经切到别的课件：只在仍是同一本时回填
    if (state.deckId !== deckId) return;
    replacePage(updated);
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (updated.analysis?.status === 'failed') {
      toast(`${page.label} 分析失败：${updated.analysis.error ?? '未知原因'}`, 'error');
    } else {
      const usage = updated.analysis?.usage;
      toast(
        `${page.label} 分析完成 · ${seconds}s${usage?.cacheHit ? ` · 缓存命中 ${usage.cacheHit} tokens` : ''}`,
        'ok',
      );
    }
  } catch (err) {
    live.delete(pageId);
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    page.analysis = { ...(page.analysis ?? {}), status: 'failed', error: err.message };
    emit();
    toast(`${page.label} 分析失败（${seconds}s）：${err.message}`, 'error');
  } finally {
    setBusy('analyzing', false);
  }
}

export function renderAnalysis() {
  const root = $('analysis');
  if (!root) return;

  // 每次重绘前清理上一份目录绑在 document / 滚动容器上的监听，避免残留闭包。
  outlineCleanup?.();
  outlineCleanup = null;
  const oldScrollTop = root.querySelector('.analysis-scroll')?.scrollTop ?? 0;

  if (!state.deck) {
    root.innerHTML = `<div class="faint">选择一个课件后，这里会显示逐页分析结果。</div>`;
    renderedViewKey = null;
    return;
  }

  const page = state.pages[state.currentPageIndex];
  if (!page) {
    root.innerHTML = `<div class="faint">这个课件还没有页面。</div>`;
    renderedViewKey = null;
    return;
  }

  const viewKey = `${state.deckId}:${page.id}:${activeTab}`;
  const restoreScroll = renderedViewKey === viewKey;

  const analysis = page.analysis ?? { status: 'pending' };
  const status = analysis.status ?? 'pending';
  const result = analysis.result;
  const busy = Boolean(state.busy.analyzing) || status === 'running';

  // 分析面板分两层：**固定区**（页面标识 + 结果标题 + 标签页）与**滚动区**（正文 + 用量）。
  // 用户明确要求标题与标签页不随滚轮滑动。这里刻意不用 position:sticky 硬撑 ——
  // 两个 sticky 元素需要手算彼此的偏移量，而标题行一旦折行高度就变，必然错位；
  // 从结构上把滚动限制在 .analysis-scroll 里才是稳的。
  let fixed = `
    <div class="analysis-head">
      <strong>${escapeHtml(page.label)}</strong>
      <span class="badge ${status}">${STATUS_TEXT[status] ?? status}</span>
      <span class="spacer"></span>
      <button class="btn sm ${busy ? '' : result ? 'subtle-action' : 'primary'}" id="a-run" ${busy ? 'disabled' : ''}
        ${result && !busy ? 'title="重新调用模型，会覆盖本页现有结果"' : ''}>
        ${busy ? '分析中…' : result ? '重新分析' : status === 'failed' ? '重试分析' : '分析本页'}
      </button>
    </div>`;

  let body = '';

  /* 统一出口：插 DOM → 绑事件 → 渲染公式。
     走一个出口是为了避免以后新增分支时漏掉某一步（公式渲染尤其容易漏，
     因为它必须在 innerHTML 之后才有效）。 */
  const paint = () => {
    root.innerHTML = `<div class="analysis-fixed">${fixed}</div>
      <div class="analysis-scroll">${body}</div>`;
    bind(root);
    renderMathIn(root);
    if (restoreScroll) root.querySelector('.analysis-scroll').scrollTop = oldScrollTop;
    if (activeTab === 'explanation') setupExplanationDirectory(root, viewKey);
    renderedViewKey = viewKey;
  };

  if (status === 'failed' && analysis.error) {
    body += `<div class="error-box">${escapeHtml(analysis.error)}</div>`;
  }

  // 进行中：给明确的动效占位，而不是一句静态文字 ——
  // 用户需要看得出「确实开始跑了」，而不是「界面卡住了」。
  const streaming = live.get(page.id);
  if (busy && streaming) {
    body += `<div class="live-status" id="live-status">${liveStatusHtml(streaming)}</div>
      <div class="analysis-body live-expl" id="live-expl">${streaming.text ? renderMarkdown(streaming.text) : ''}</div>`;
    paint();
    return;
  }

  if (busy) {
    body += `
      <div class="row" style="gap:10px;margin-bottom:12px">
        <div class="spinner" style="width:18px;height:18px;border-width:2px"></div>
        <span class="muted" style="font-size:13px">正在调用 ${escapeHtml(state.config?.model ?? 'deepseek-flash')}…</span>
      </div>
      <div class="skeleton" style="width:70%"></div>
      <div class="skeleton" style="width:92%"></div>
      <div class="skeleton" style="width:84%"></div>
      <div class="skeleton" style="width:60%"></div>`;
    paint();
    return;
  }

  if (!result) {
    body += `<div class="empty">还没有分析结果。点上面的「分析本页」开始，或导入时选择「立即分析整本」。</div>`;
    paint();
    return;
  }

  // ── 结果标题与难度（固定区）
  fixed += `<div class="analysis-title-row">
      <strong>${escapeHtml(result.title || '（无标题）')}</strong>
      ${result.difficulty ? `<span class="badge diff">${escapeHtml(result.difficulty)}</span>` : ''}
      ${analysis.visionUsed ? '<span class="badge">已读截图</span>' : '<span class="badge">仅文字</span>'}
    </div>`;

  // ── Tab 条（固定区）。空标签变淡，让"内容在哪"一眼可见。
  fixed += `<div class="tabs" role="tablist" aria-label="本页分析">`;
  for (const tab of TABS) {
    const empty = isTabEmpty(tab.key, result);
    const count = empty ? 0 : tabCount(tab.key, result);
    fixed += `<button type="button" role="tab" aria-selected="${tab.key === activeTab ? 'true' : 'false'}"
      class="tab ${tab.key === activeTab ? 'active' : ''} ${empty ? 'is-empty' : ''}"
      data-tab="${tab.key}">${tab.label}${count ? `<span class="tab-count">${count}</span>` : ''}</button>`;
  }
  fixed += `</div>`;

  body += `<div class="analysis-body" role="tabpanel">${renderTab(activeTab, result, analysis)}</div>`;

  // ── 用量
  const usage = analysis.usage;
  if (usage) {
    body += `<div class="usage-line">`;
    body += `输入 ${usage.promptTokens ?? '?'}（缓存命中 ${usage.cacheHit ?? 0}）· 输出 ${usage.completionTokens ?? '?'} · ${escapeHtml(analysis.model ?? '')}`;
    body += `</div>`;
  }
  paint();
}

/** 标签上的条目数（讲解是一整段文字，不计数）。 */
function tabCount(key, result) {
  switch (key) {
    case 'translation':
      return translationPairs(result.translation).length;
    case 'summary':
      return (result.keyPoints ?? []).length;
    case 'terms':
      return (result.terms ?? []).length;
    case 'formulas':
      return (result.formulas ?? []).length;
    default:
      return 0;
  }
}

function isTabEmpty(key, result) {
  switch (key) {
    case 'translation':
      // v0.3 起是数组，旧数据是字符串 —— 走同一个归一化函数判断
      return !translationPairs(result.translation).length;
    case 'explanation':
      return !(result.explanation ?? '').trim();
    case 'summary':
      return !(result.summary ?? '').trim() && !(result.keyPoints ?? []).length;
    case 'terms':
      return !(result.terms ?? []).length;
    case 'formulas':
      return !(result.formulas ?? []).length;
    default:
      return false;
  }
}

/**
 * 把 translation 字段统一成 `[{source, translated}]`。
 *
 * v0.3 起模型返回的就是这个形状；但**旧数据（v0.2 及更早）存的是字符串**。
 * 这里就地兼容，旧结果不需要重新生成 —— 代价只有这几行，
 * 而重跑一本 30 页的课件要花真实的时间与调用费。
 */
function translationPairs(value) {
  if (Array.isArray(value)) {
    return value
      .map((p) => ({ source: String(p?.source ?? ''), translated: String(p?.translated ?? '') }))
      .filter((p) => p.source || p.translated);
  }
  const text = String(value ?? '').trim();
  return text ? [{ source: '', translated: text }] : [];
}

function renderTab(key, result, analysis = {}) {
  switch (key) {
    case 'translation': {
      const pairs = translationPairs(result.translation);
      if (!pairs.length) return '<div class="empty">本页原文与输出语言一致，无需翻译。</div>';

      // 旧数据只有译文、没有原文。此时两栏对照表的左栏会整列空白，
      // 不如退回单栏段落 —— 这也是 v0.2 的呈现方式。
      if (!pairs.some((p) => p.source)) {
        return pairs.map((p) => `<div class="md-block">${renderMarkdown(p.translated)}</div>`).join('');
      }

      // 原文 / 译文两栏对照。分析横条有 1453px 宽（实测），
      // 对照阅读正是这块宽度最该派上的用场。
      // 单元格保留换行：表格类的文本块是靠换行表达行列结构的。
      let html = '<table class="pair-table"><thead><tr><th>原文</th><th>译文</th></tr></thead><tbody>';
      for (const p of pairs) {
        html += `<tr><td class="pair-src">${escapeHtml(p.source)}</td><td class="md-cell">${renderMarkdown(p.translated)}</td></tr>`;
      }
      return `${html}</tbody></table>`;
    }
    case 'explanation': {
      // v0.9 起讲解是单独一次调用，可能单独失败或被截断：把原因直接告诉用户
      const text = (result.explanation ?? '').trim();
      const err = analysis.explanationError;
      const note = err
        ? `<div class="error-box">讲解生成有问题：${escapeHtml(err)}。可点「重新分析」重试。</div>`
        : '';
      if (!text) return note || '<div class="empty">没有讲解内容。</div>';
      return note + renderMarkdown(text);
    }
    case 'summary': {
      const parts = [];
      if ((result.summary ?? '').trim()) {
        parts.push(`<h4>一句话总结</h4><div class="md-block">${renderMarkdown(result.summary)}</div>`);
      }
      if ((result.keyPoints ?? []).length) {
        parts.push('<h4>要点</h4><ul>');
        for (const k of result.keyPoints) parts.push(`<li>${renderMarkdown(k)}</li>`);
        parts.push('</ul>');
      }
      return parts.join('') || '<div class="empty">没有要点。</div>';
    }
    case 'terms': {
      const terms = result.terms ?? [];
      if (!terms.length) return '<div class="empty">本页没有需要记录的专业术语。</div>';
      let html = `<table class="terms-table"><thead><tr><th>原文</th><th>中文</th><th>说明</th></tr></thead><tbody>`;
      for (const t of terms) {
        // translation 是 v0.3 的名字，zh 是旧数据里的名字
        html += `<tr><td>${renderInline(t.term)}</td><td>${renderInline(t.translation ?? t.zh ?? '')}</td><td>${renderInline(t.note)}</td></tr>`;
      }
      return `${html}</tbody></table>`;
    }
    case 'formulas': {
      const formulas = result.formulas ?? [];
      if (!formulas.length) return '<div class="empty">本页没有实质性公式。</div>';
      let html = '';
      for (const f of formulas) {
        // data-latex 交给 math.js 按 display 模式渲染；没它就只显示原始 LaTeX 文本
        html += `<div class="formula" data-latex="${escapeHtml(f.latex)}">${escapeHtml(f.latex)}</div>`;
        if (f.explain) html += `<div class="md-block">${renderMarkdown(f.explain)}</div>`;
      }
      return html;
    }
    default:
      return '';
  }
}

function bind(root) {
  root.querySelector('#a-run')?.addEventListener('click', () => analyzeCurrentPage(true));
  for (const tab of root.querySelectorAll('[data-tab]')) {
    tab.addEventListener('click', () => {
      activeTab = tab.dataset.tab;
      outlineOpen = false;
      renderAnalysis();
    });
  }
}

/**
 * 讲解目录：只在右上角放一个安静的「目录」小按钮，点开才浮出列表。
 *
 * 标题直接取自已渲染的 Markdown 小节，不依赖后端新增字段。和上一版“本页导读”相比：
 *   - 默认收起，不占正文高度，不常驻任何横幅或粘性条；
 *   - 展开时浮在正文上方，不推动正在读的段落；
 *   - 支持再次点按钮、点目录外、按 Esc 收起；选完小节自动收起并平滑滚动；
 *   - 仍在滚动时更新当前小节高亮，下次打开目录能接着定位。
 */
function setupExplanationDirectory(root, viewKey) {
  const scroller = root.querySelector('.analysis-scroll');
  const body = root.querySelector('.analysis-body');
  const fixed = root.querySelector('.analysis-fixed');
  if (!scroller || !body || !fixed) return;
  if (outlineKey !== viewKey) {
    outlineKey = viewKey;
    outlineOpen = false;
  }
  const allHeadings = [...body.querySelectorAll('h3, h4, h5')].filter((h) => h.textContent.trim());
  if (allHeadings.length < 3) {
    outlineOpen = false;
    return;
  }
  const headings = allHeadings.slice(0, 16);

  // 按钮放进讲解内容的顶部右侧（卡片内部），而不是外面的分析头部。
  const toolbar = document.createElement('div');
  toolbar.className = 'explanation-toolbar';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.id = 'outline-toggle';
  toggle.className = 'outline-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'outline-popover');
  toggle.setAttribute('title', '展开本页讲解目录');
  toggle.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M5.5 4h7M5.5 8h7M5.5 12h7"/><circle cx="2.5" cy="4" r=".8"/><circle cx="2.5" cy="8" r=".8"/><circle cx="2.5" cy="12" r=".8"/>
    </svg><span>目录</span>`;
  toolbar.append(toggle);
  scroller.prepend(toolbar);

  const popover = document.createElement('div');
  popover.className = 'outline-popover';
  popover.id = 'outline-popover';
  popover.setAttribute('role', 'navigation');
  popover.setAttribute('aria-label', '本页目录');
  popover.hidden = true;
  popover.innerHTML = `<div class="outline-pop-head">
      <span class="outline-pop-title">目录</span>
      <span class="outline-count">${headings.length} 节</span>
    </div>
    <ol class="outline-list"></ol>`;
  const list = popover.querySelector('.outline-list');
  const links = [];
  headings.forEach((heading, i) => {
    heading.id = `explain-section-${i}`;
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'outline-link';
    btn.innerHTML = `<span class="outline-num" aria-hidden="true">${String(i + 1).padStart(2, '0')}</span><span>${escapeHtml(
      heading.textContent.trim(),
    )}</span>`;
    btn.addEventListener('click', () => {
      outlineOpen = false;
      syncOpen();
      // 先把焦点从即将隐藏的浮层交还给目录按钮，再开始平滑滚动；
      // 反过来做时，焦点切换会打断浏览器正在进行的 smooth scroll，落点会差 200 多 px。
      toggle.focus({ preventScroll: true });
      const top = heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 16;
      // 目录定位用即时锚点跳转：不依赖动画时钟，也不会被后台轮询触发的重绘打断，
      // 对“点一下就想到哪一节”的目录来说更可预测，也天然符合减少动效偏好。
      scroller.scrollTop = Math.max(0, top);
      update();
    });
    li.append(btn);
    list.append(li);
    links.push(btn);
  });
  fixed.append(popover);

  const syncOpen = () => {
    popover.hidden = !outlineOpen;
    toggle.setAttribute('aria-expanded', String(outlineOpen));
    toggle.title = outlineOpen ? '收起本页讲解目录' : '展开本页讲解目录';
  };
  toggle.addEventListener('click', () => {
    outlineOpen = !outlineOpen;
    syncOpen();
  });
  const onPointerDown = (e) => {
    if (!outlineOpen) return;
    if (popover.contains(e.target) || toggle.contains(e.target)) return;
    outlineOpen = false;
    syncOpen();
  };
  const onKeyDown = (e) => {
    if (!outlineOpen) return;
    if (e.key === 'Escape') {
      outlineOpen = false;
      syncOpen();
      toggle.focus({ preventScroll: true });
      return;
    }
    // 浮层 DOM 位于滚动区之前，原生 Tab 顺序从按钮出发会跳过目录条目。
    // 打开时把 Tab/Shift+Tab 在这组按钮与条目之间显式收拢，键盘可直接进入目录。
    if (e.key === 'Tab') {
      if (document.activeElement === toggle) {
        if (!e.shiftKey) {
          e.preventDefault();
          (links[active >= 0 ? active : 0] ?? links[0])?.focus({ preventScroll: true });
        }
        return;
      }
      const index = links.indexOf(document.activeElement);
      if (index < 0) return;
      if (e.shiftKey && index === 0) {
        e.preventDefault();
        toggle.focus({ preventScroll: true });
      } else if (!e.shiftKey && index === links.length - 1) {
        e.preventDefault();
        toggle.focus({ preventScroll: true });
      }
    }
  };
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown);

  let active = -1;
  let ticking = false;
  const update = () => {
    ticking = false;
    const top = scroller.getBoundingClientRect().top + 72;
    let next = 0;
    for (let i = 0; i < headings.length; i += 1) {
      if (headings[i].getBoundingClientRect().top <= top) next = i;
    }
    if (next === active) return;
    active = next;
    links.forEach((link, i) => {
      link.classList.toggle('is-current', i === active);
      if (i === active) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });
  };
  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(update);
  };
  scroller.addEventListener('scroll', onScroll, { passive: true });
  outlineCleanup = () => {
    scroller.removeEventListener('scroll', onScroll);
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeyDown);
  };
  syncOpen();
  update();
}

// ═══════════════════════════════════════════════════════ 流式讲解的局部刷新

function liveStatusHtml(cur) {
  const secs = Math.round((Date.now() - cur.startedAt) / 1000);
  let text;
  if (cur.text) text = `正在写讲解… 已写 ${cur.text.length} 字`;
  else if (cur.reasonChars) text = `模型正在思考… 已思考 ${cur.reasonChars} 字`;
  else text = '正在请求模型…';
  const extra = cur.structured ? ' · 翻译、术语、公式已完成' : '';
  return `<span class="spinner sm"></span><span>${text}${extra}</span><span class="faint">${secs}s</span>`;
}

/** 节流刷新：最多每 150ms 重画一次，只动讲解区，不触发全局重绘。 */
function scheduleLivePaint(pageId) {
  if (liveTimer) return;
  liveTimer = setTimeout(() => {
    liveTimer = null;
    paintLive(pageId);
  }, 150);
}

function paintLive(pageId) {
  const cur = live.get(pageId);
  const page = state.pages[state.currentPageIndex];
  if (!cur || !page || page.id !== pageId) return; // 用户在看别的页：不画，切回来时 renderAnalysis 会接上
  const statusEl = document.getElementById('live-status');
  const bodyEl = document.getElementById('live-expl');
  if (!statusEl || !bodyEl) {
    renderAnalysis(); // 面板还没切到流式视图（例如刚切回这一页）
    return;
  }
  statusEl.innerHTML = liveStatusHtml(cur);
  const scroller = bodyEl.closest('.analysis-scroll');
  // 读者停在底部附近时自动跟随；往上翻着看时不打扰
  const follow = scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  bodyEl.innerHTML = cur.text ? renderMarkdown(cur.text) : '';
  renderMathIn(bodyEl);
  if (follow) scroller.scrollTop = scroller.scrollHeight;
}
