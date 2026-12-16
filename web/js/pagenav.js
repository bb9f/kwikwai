/**
 * web/js/pagenav.js —— 当前页面**左侧**的竖向页面导航。
 *
 * 从 viewer.js 迁出来独立成模块的原因：它现在渲染到另一个容器，而且是竖向列表。
 * 留在 viewer.js 里会导致"阅读器重绘顺带重建导航"，两者刷新时机不同、没有必要耦合。
 *
 * 两个性能/体验上的处理：
 *   1. 只渲染当前页附近的窗口（几百页时不一次性建几百个 img 元素）。
 *   2. 保留用户当前浏览位置；只有当前项越过上下边缘时才做最小距离滚动。
 *      不用 scrollIntoView，因为它有可能连带滚动外层容器甚至整个窗口。
 */
import { state, goToPage } from './state.js';
import { api } from './api.js';
import { $, escapeAttr, escapeHtml } from './dom.js';
import { getParts, partRangeText, openPartMenu, runAutoParts } from './parts.js';

/** 当前页前后各渲染多少页。 */
const WINDOW = 40;

/** 上一次渲染所属课件；同一本课件重绘时才恢复滚动位置。 */
let renderedDeckId = null;

/** 导航栏顶部的 part 状态：正在分 / 失败可重试 / 还没分时的按钮。已经分好时不占位置。 */
function partsStatusHtml(pageCount) {
  const meta = state.deck?.partsMeta ?? {};
  const pending = state.partsPendingDeckId === state.deckId;
  if (meta.status === 'running' || pending) {
    return '<div class="nav-parts-status"><span class="spinner sm"></span>正在分 part…</div>';
  }
  if (getParts().length || pageCount < 2) return '';
  const failed = meta.status === 'failed';
  return `<button class="nav-parts-btn" id="nav-auto-parts" type="button"
      title="${escapeAttr(failed ? `上次失败：${meta.error ?? ''}` : '按内容关联程度把课件分成几个部分')}">
      ${failed ? '分 part 失败 · 重试' : '自动分 part'}</button>`;
}

export function renderPageNav() {
  const root = $('pagenav');
  if (!root) return;

  const oldList = root.querySelector('#nav-list');
  const previousScrollTop = renderedDeckId === state.deckId ? oldList?.scrollTop : null;

  if (!state.deckId || !state.pages.length) {
    root.innerHTML = `<div class="nav-empty">${
      state.deckId ? '这个课件还没有页面' : '选择课件后<br>这里显示页面导航'
    }</div>`;
    renderedDeckId = state.deckId;
    return;
  }

  const pages = state.pages;
  const current = state.currentPageIndex;
  const from = Math.max(0, current - WINDOW);
  const to = Math.min(pages.length, current + WINDOW);

  // 整本分析进度：直接数页面上已有的 analysis.status，不额外请求
  const doneCount = pages.filter((p) => (p.analysis?.status ?? p.analysisStatus) === 'done').length;
  const donePct = pages.length ? Math.round((doneCount / pages.length) * 100) : 0;

  let html = `<div class="nav-head">
      <div class="nav-head-row">
        <span>共 ${pages.length} 页</span>
        <span class="nav-done" title="已分析 ${doneCount} 页">${doneCount}/${pages.length}</span>
      </div>
      ${to - from < pages.length ? `<div class="nav-window">当前显示 ${from + 1}–${to}</div>` : ''}
      <div class="nav-progress" role="progressbar" aria-label="已分析页数"
           aria-valuemin="0" aria-valuemax="${pages.length}" aria-valuenow="${doneCount}">
        <span style="width:${donePct}%"></span>
      </div>
      ${partsStatusHtml(pages.length)}
    </div><div class="nav-list" id="nav-list">`;

  // part 分组：每个 part 的第一页前面插一条标题；窗口从某个 part 中间开始时也补一条
  const parts = getParts();
  const partOfPage = new Map();
  for (const part of parts) for (const id of part.pageIds) partOfPage.set(id, part);
  const currentPart = partOfPage.get(pages[current]?.id);

  for (let i = from; i < to; i += 1) {
    const page = pages[i];
    const status = page.analysis?.status ?? page.analysisStatus ?? 'pending';
    // 四种状态都画点：绿 = 已分析，橙 = 分析中，红 = 失败，空心 = 未分析
    const dotClass =
      status === 'done' ? 'done' : status === 'failed' ? 'failed' : status === 'running' ? 'running' : 'pending';
    const statusText =
      status === 'done' ? ' · 已分析' : status === 'failed' ? ' · 分析失败' : status === 'running' ? ' · 分析中' : ' · 未分析';

    const part = partOfPage.get(page.id);
    if (part && (part.pageIds[0] === page.id || i === from)) {
      html += `
      <div class="nav-part ${part === currentPart ? 'current' : ''}" data-part="${escapeAttr(part.id)}"
           role="button" tabindex="0" aria-haspopup="menu"
           title="${escapeAttr(`${part.title}（${partRangeText(part)}）${part.summaryLine ? `\n${part.summaryLine}` : ''}\n点击：提问、整段总结、改名、合并、拆分`)}">
        <span class="nav-part-title">${escapeHtml(part.title)}</span>
        <span class="nav-part-range">${escapeHtml(partRangeText(part))}</span>
      </div>`;
    }
    html += `
      <button type="button" class="nav-item ${i === current ? 'current' : ''}" data-index="${i}"
           ${i === current ? 'aria-current="page"' : ''}
           aria-label="${escapeAttr(`${page.label ?? `P${i + 1}`}${statusText}`)}"
           title="${escapeAttr(`${page.label ?? `P${i + 1}`}${statusText}`)}">
        <img loading="lazy" src="${escapeAttr(api.pageImageUrl(state.deckId, page.id))}"
             alt="">
        <span class="nav-dot ${dotClass}" aria-hidden="true"></span>
        <span class="nav-label" aria-hidden="true">${escapeHtml(String(i + 1))}</span>
      </button>`;
  }
  html += `</div>`;
  root.innerHTML = html;
  renderedDeckId = state.deckId;

  for (const item of root.querySelectorAll('[data-index]')) {
    item.addEventListener('click', () => goToPage(Number(item.dataset.index)));
  }
  for (const head of root.querySelectorAll('[data-part]')) {
    head.addEventListener('click', () => openPartMenu(head, head.dataset.part));
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openPartMenu(head, head.dataset.part);
      }
    });
  }
  root.querySelector('#nav-auto-parts')?.addEventListener('click', () => runAutoParts({ confirmReplace: false }));

  // 先恢复原位置。当前项仍可见就完全不动；越界时只移动到最近边缘。
  const list = root.querySelector('#nav-list');
  const active = root.querySelector('.nav-item.current');
  if (list && active) {
    if (previousScrollTop !== null && previousScrollTop !== undefined) {
      list.scrollTop = previousScrollTop;
    }
    const margin = 8;
    const listRect = list.getBoundingClientRect();
    const activeRect = active.getBoundingClientRect();
    if (activeRect.top < listRect.top + margin) {
      list.scrollTop -= listRect.top + margin - activeRect.top;
    } else if (activeRect.bottom > listRect.bottom - margin) {
      list.scrollTop += activeRect.bottom - (listRect.bottom - margin);
    }
  }
}
