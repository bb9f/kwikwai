/**
 * web/js/app.js —— 启动器与渲染循环。
 *
 * 数据流：任何模块改 state 后调用 emit() → 这里统一重绘所有视图。
 * 视图模块各自负责「重绘会不会打断用户操作」这件事（见 viewer.js 的编辑态保护、
 * chat.js 的流式保护）。
 */
import {
  state,
  subscribe,
  emit,
  loadHealth,
  loadConfig,
  loadCourses,
  openDeck,
  goToPage,
  toast,
} from './state.js';
import { renderSidebar } from './sidebar.js';
import { renderViewer } from './viewer.js';
import { renderPageNav } from './pagenav.js';
import { renderAnalysis } from './analysis.js';
import { renderChat, fillQuestion, flushPendingQuestion, abortStream } from './chat.js';
import { openSettingsDialog } from './settings.js';
import { initSplitters, applyLayout } from './splitters.js';
import { api } from './api.js';
import { $, escapeHtml } from './dom.js';
import { bindViewControls, initViewControls, viewControlsHtml } from './view-controls.js';
import { bindThemeToggle, initTheme, themeButtonHtml } from './theme.js';

// ═══════════════════════════════════════════════════════ 顶栏

function renderTopbar() {
  const bar = $('topbar');
  if (!bar) return;

  const health = state.health;
  const loaded = Boolean(health);
  const engineOk = health?.engine?.available === true;
  const keyOk = health?.api?.hasApiKey === true;
  const engineTitle = engineOk
    ? `渲染引擎可用：${health.engine.backend} ${health.engine.engineVersion ?? ''}\n（页面图由服务端原生引擎生成）`
    : `渲染引擎不可用：${health?.engine?.code ?? '未知'}\n${health?.engine?.hint ?? ''}`;
  const keyTitle = keyOk
    ? 'API Key 已配置，点击可修改'
    : '还没有配置 API Key，导入课件后无法自动分析。点击去配置。';

  // 健康时安静，异常才提醒：本地工具不需要用两枚绿色胶囊一直报告“我没事”。
  const alerts = [];
  if (loaded && !engineOk) {
    alerts.push(`<span class="status-chip bad" title="${escapeHtml(engineTitle)}">渲染引擎不可用</span>`);
  }
  if (loaded && !keyOk) {
    alerts.push(`<button type="button" class="status-chip warn clickable" id="chip-key" title="${escapeHtml(keyTitle)}">API Key 未配置</button>`);
  }
  bar.innerHTML = `
    <div class="topbar-left">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true"></span>
        <span class="brand-text">
          <span class="brand-name">Kwikwai</span>
          <span class="brand-sub">快学</span>
        </span>
      </div>
    </div>
    <div class="topbar-right">
      ${viewControlsHtml()}
      ${alerts.join('')}
      ${themeButtonHtml()}
      <button type="button" class="btn sm ghost" id="btn-settings" title="API Key、模型与界面布局">设置</button>
    </div>`;

  bindViewControls();
  bindThemeToggle();
  bar.querySelector('#chip-key')?.addEventListener('click', openSettingsDialog);
  bar.querySelector('#btn-settings')?.addEventListener('click', openSettingsDialog);
}

// ═══════════════════════════════════════════════════════ 提示条

let renderedToastAt = null;

function renderToast() {
  const host = $('toast-host');
  if (!host) return;
  const t = state.toast;
  if (!t) {
    host.innerHTML = '';
    renderedToastAt = null;
    return;
  }
  if (t.at === renderedToastAt) return; // 同一条不要重复插入
  renderedToastAt = t.at;
  host.innerHTML = `<div class="toast ${t.kind === 'error' ? 'error' : t.kind === 'ok' ? 'ok' : ''}">${escapeHtml(t.message)}</div>`;
}

// ═══════════════════════════════════════════════════════ 渲染循环

function renderAll() {
  renderTopbar();
  renderSidebar();
  renderPageNav();
  renderViewer();
  renderAnalysis();
  renderChat();
  renderToast();
  flushPendingQuestion();
}

// ═══════════════════════════════════════════════════════ 快捷键

function bindShortcuts() {
  document.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName ?? '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || e.target?.isContentEditable;
    if (typing) return;
    if (!state.pages.length) return;

    if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      goToPage(state.currentPageIndex - 1);
    } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      e.preventDefault();
      goToPage(state.currentPageIndex + 1);
    }
  });
}

// ═══════════════════════════════════════════════════════ 批量分析进度轮询

/**
 * 批量分析跑在服务端，这里只负责把进度取回来显示。
 *
 * 轮询节奏是自适应的：有任务在跑时 3 秒一次，空闲时 20 秒一次 ——
 * 固定高频轮询会导致无谓的整页重绘（每次 emit 都会重绘三栏）。
 *
 * 另外，只有进度**真的变了**才 emit，避免每 3 秒无意义地重建一次 DOM。
 */
let analyzeIdleTicks = 0;

async function pollAnalyzeJob() {
  if (!state.deckId) return;
  try {
    const job = await api.analyzeStatus(state.deckId);
    const before = JSON.stringify(state.analyzeJob);
    const after = JSON.stringify(job);
    const wasRunning = Boolean(state.analyzeJob?.running);
    const prevFinished = (state.analyzeJob?.done ?? 0) + (state.analyzeJob?.failed ?? 0);
    state.analyzeJob = job;

    // 进行中**每完成一页**就重新拉取页面数据与课件统计。
    // 之前只在整本结束时才刷新 —— 66 页要跑十几分钟，期间已完成的页一直显示"分析中"、
    // 点进去也看不到结果，看起来像卡死。现在只在完成数变化时拉取，不会每 3 秒都拉。
    const nowFinished = (job.done ?? 0) + (job.failed ?? 0);
    if (job.running && nowFinished !== prevFinished && state.deckId) {
      const deckId = state.deckId;
      const data = await api.getPages(deckId);
      // 拉取期间用户可能切换了课件：只在仍是同一本时才替换
      if (state.deckId === deckId) state.pages = data.pages ?? [];
      await loadCourses().catch(() => {});
      emit();
    } else if (after !== before) {
      emit();
    }

    // 刚刚结束：刷新页面数据（结果已落盘），并刷新课件统计
    if (wasRunning && !job.running) {
      toast(
        `整本分析结束：成功 ${job.done} 页${job.failed ? `，失败 ${job.failed} 页` : ''}`,
        job.failed ? 'error' : 'ok',
      );
      if (state.deckId) {
        const data = await api.getPages(state.deckId);
        state.pages = data.pages ?? [];
        await loadCourses().catch(() => {});
        emit();
      }
      analyzeIdleTicks = 0;
    }
  } catch {
    /* 服务重启或瞬时网络错误：静默跳过，下一轮再试 */
  }
}

/** 当前课件是否正在分 part（服务端标记 running，或导入时刚触发、还没看到结果）。 */
function partsBusy() {
  if (!state.deck) return false;
  if (state.deck.partsMeta?.status === 'running') return true;
  if (state.partsPendingDeckId !== state.deckId) return false;
  // 兜底：触发后 5 分钟还没结果就不再等
  return Date.now() - (state.partsPendingSince || 0) < 5 * 60 * 1000;
}

/** 分 part 期间刷新课件元信息（sections、partsMeta），完成后导航栏立刻显示分组。 */
async function pollParts() {
  if (!partsBusy()) return;
  try {
    const deckId = state.deckId;
    const fresh = await api.getDeck(deckId);
    if (state.deckId !== deckId) return;
    const st = fresh.partsMeta?.status;
    const startedAfterTrigger = Date.parse(fresh.partsMeta?.startedAt ?? fresh.partsMeta?.at ?? 0) >= (state.partsPendingSince || 0) - 5000;
    if (st && st !== 'running' && startedAfterTrigger) {
      state.partsPendingDeckId = null;
      if (st === 'done') toast(`已按内容分成 ${(fresh.sections ?? []).filter((s) => s.source === 'auto').length} 个部分`, 'ok');
    }
    const changed = JSON.stringify([fresh.sections, fresh.partsMeta]) !== JSON.stringify([state.deck?.sections, state.deck?.partsMeta]);
    state.deck = { ...state.deck, ...fresh };
    if (changed) emit();
  } catch {
    /* 下一轮再试 */
  }
}

function scheduleAnalyzePoll() {
  const running = Boolean(state.analyzeJob?.running) || partsBusy();
  if (running) {
    analyzeIdleTicks = 0;
    setTimeout(async () => {
      await pollAnalyzeJob();
      await pollParts();
      scheduleAnalyzePoll();
    }, 3000);
    return;
  }
  // 空闲时降低频率，但仍在跑 —— 这样在别处（比如另一个标签页）启动的任务也能被发现
  analyzeIdleTicks += 1;
  setTimeout(
    async () => {
      await pollAnalyzeJob();
      scheduleAnalyzePoll();
    },
    analyzeIdleTicks <= 3 ? 5000 : 20000,
  );
}

window.addEventListener('forlecture:analyze-started', () => {
  analyzeIdleTicks = 0;
  pollAnalyzeJob().catch(() => {});
  pollParts().catch(() => {});
});

// ═══════════════════════════════════════════════════════ 全局事件

window.addEventListener('forlecture:ask', (e) => {
  fillQuestion(e.detail ?? '');
});

// 关闭页面前中断进行中的流式请求
window.addEventListener('beforeunload', () => abortStream());

/**
 * 把未捕获的错误显示到界面上。
 *
 * 两个理由：一是用户遇到问题不该只看到"界面卡住"；二是在没有控制台可看的环境里
 * （例如无头浏览器排查），这是唯一能看到真实错误的途径。
 * 同时把最后一条错误记到 <html data-last-error>，方便外部检查。
 */
function surfaceError(label, detail) {
  const text = detail?.stack || detail?.message || String(detail ?? '未知错误');
  console.error(label, detail);
  const host = document.getElementById('toast-host');
  if (host) {
    host.innerHTML = `<div class="toast error" style="max-width:680px;white-space:pre-wrap">${escapeHtml(
      label,
    )}：${escapeHtml(text)}</div>`;
  }
  document.documentElement.dataset.lastError = `${label}: ${text}`.slice(0, 500);
}

window.addEventListener('error', (e) => surfaceError('脚本错误', e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => surfaceError('未处理的 Promise 拒绝', e.reason));

// ═══════════════════════════════════════════════════════ 地址栏路由

/**
 * 极简 hash 路由：#deck=<deckId> 与 #page=<n>（页码从 1 开始）。
 * 好处是刷新后还停在原处，也能把某一页直接分享给自己。
 * 用 replaceState 写入，避免每次翻页都往历史里塞一条记录（否则"后退"会很难用）。
 */
function readRoute() {
  const hash = location.hash.replace(/^#/, '');
  const params = new URLSearchParams(hash);
  const deck = params.get('deck');
  const page = Number(params.get('page'));
  return { deck: deck || null, page: Number.isFinite(page) && page > 0 ? page - 1 : null };
}

let suppressHashSync = false;

/**
 * 在初始路由被应用之前，绝不能把地址栏里的 hash 写掉。
 *
 * 这里踩过一个坑：bootstrap 里 loadCourses() 会 emit → 触发 syncHash()，
 * 而此时 deckId 还是 null → syncHash 认为"应该没有 hash"，
 * 于是把用户地址栏里的 #deck=xxx 擦掉；随后 applyRoute() 再读 hash 就已经是空的了，
 * 表现为"带 #deck= 的链接打不开课件"。
 */
let routingReady = false;

function syncHash() {
  if (suppressHashSync || !routingReady) return;
  const parts = [];
  if (state.deckId) {
    parts.push(`deck=${encodeURIComponent(state.deckId)}`);
    parts.push(`page=${state.currentPageIndex + 1}`);
  }
  const want = parts.length ? `#${parts.join('&')}` : '';
  if (location.hash !== want) {
    history.replaceState(null, '', `${location.pathname}${location.search}${want}`);
  }
}

async function applyRoute({ initial = false } = {}) {
  const route = readRoute();
  if (!route.deck) return;

  if (state.deckId !== route.deck) {
    suppressHashSync = true;
    try {
      await openDeck(route.deck);
    } catch (err) {
      if (!initial) toast(`打开课件失败：${err.message}`, 'error');
      return;
    } finally {
      suppressHashSync = false;
    }
  }
  if (route.page !== null && route.page !== state.currentPageIndex) {
    suppressHashSync = true;
    goToPage(route.page);
    suppressHashSync = false;
  }
}

window.addEventListener('hashchange', () => {
  applyRoute().catch(() => {});
});

// ═══════════════════════════════════════════════════════ 启动

async function bootstrap() {
  subscribe(() => {
    renderAll();
    syncHash();
  });
  bindShortcuts();
  initTheme();
  // 窗口跨响应式档位时，view-controls 会发事件请这里重建“显示课程/缩略图”按钮。
  document.addEventListener('forlecture:view-controls-change', renderTopbar);

  // 布局先于第一次渲染恢复，避免"先按默认排一次、再跳到用户尺寸"的闪动
  applyLayout();
  initViewControls();
  initSplitters();

  renderAll(); // 先画一个空壳，避免白屏

  try {
    await Promise.all([loadHealth(), loadConfig(), loadCourses()]);
  } catch (err) {
    // 后端连不上是最常见的启动问题，给一句人话而不是让它静默空白
    document.body.innerHTML = `
      <div style="max-width:560px;margin:80px auto;font-family:sans-serif;line-height:1.8">
        <h2>连不上后端服务</h2>
        <p>${escapeHtml(err.message)}</p>
        <p style="color:#888">请确认已经在项目目录里运行了 <code>node server.js</code>，
        然后刷新本页。</p>
      </div>`;
    return;
  }

  // 地址栏里指定了课件就直接打开（刷新不丢位置）
  // 注意不要把这里的错误吞掉 —— 之前写成 .catch(() => {}) 导致打开失败时界面毫无提示
  try {
    await applyRoute({ initial: true });
  } catch (err) {
    surfaceError('打开课件失败', err);
  } finally {
    // 初始路由处理完之后，才允许 syncHash 去改写地址栏
    routingReady = true;
    syncHash();
  }

  if (!state.health?.api?.hasApiKey) {
    toast('还没有配置 DeepSeek API Key，导入课件后无法自动分析。点右上角「设置」配置。', 'error');
  }

  // 启动批量分析进度轮询（自适应频率，见 scheduleAnalyzePoll）
  scheduleAnalyzePoll();
}

bootstrap();
