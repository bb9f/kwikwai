/**
 * web/js/viewer.js —— 中间的页阅读器。
 *
 * 现在只负责两块：**页头**（标题 / 翻页 / 分析 / 重新渲染）与**页面图 + 分析中遮罩**。
 *
 * 原来还在它里面的两块已经不在这个模块里了：
 *   - 页面导航 → web/js/pagenav.js（左侧独立面板）
 *   - 本页文本 → **该功能已整体移除**（不设界面；抽取出的文本仍作为上下文送给模型）
 * 搬走的原因：这三者的刷新时机并不相同（导航只在换页/分析状态变时变，
 * 文本只在换页/编辑时变），耦合在一个模块里会互相触发没必要的重绘。
 */
import { state, goToPage, openDeck, toast } from './state.js';
import { api } from './api.js';
import { $, escapeAttr, escapeHtml } from './dom.js';
import { openExportDialog } from './export.js';
import { confirmDialog } from './dialogs.js';

/** 找一个空状态里可以“直接打开”的课件：优先上次打开过的，其次最近更新的。 */
function suggestedDeck() {
  const all = state.courses.flatMap((course) => course.decks ?? []);
  if (!all.length) return null;
  let lastId = null;
  try {
    lastId = localStorage.getItem('kwikwai.lastDeckId');
  } catch {
    /* 隐私模式 / 禁用存储时退回“最近更新” */
  }
  const inCurrentCourse = state.courses.find((c) => c.id === state.currentCourseId)?.decks ?? [];
  return all.find((d) => d.id === lastId) ?? inCurrentCourse[0] ?? all[0];
}

/** 这一页当前是否正在分析（单页分析中，或批量分析正轮到它）。 */
function analyzingThisPage(page) {
  if (!page) return false;
  if (page.analysis?.status === 'running') return true;
  const job = state.analyzeJob;
  return Boolean(job?.running && job.currentPage && job.currentPage === page.label);
}

// 翻页与"重新渲染"的线性图标（stroke 跟随 currentColor，颜色由 CSS 决定）
const ICON_PREV = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>';
const ICON_NEXT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
const ICON_EXPORT =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 19h14"/></svg>';
const ICON_RERENDER =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>';

export function renderViewer() {
  const root = $('viewer');
  if (!root) return;

  if (!state.deck) {
    const pick = suggestedDeck();
    const hasCourses = state.courses.length > 0;
    root.classList.add('is-start');
    root.innerHTML = `
      <div class="start-state">
        <div class="start-inscription" aria-hidden="true"><span></span></div>
        <h2 class="start-title">${hasCourses ? '选一页，<br>开始精读。' : '先把你的课件，<br>放上讲义桌。'}</h2>
        <p class="start-lead">${
          hasCourses
            ? '原页、讲解和追问会围绕同一页展开。可以从左侧选课件，也可以先导入一份新的。'
            : '新建一门课程，再导入 PDF、PPTX 或 ODP；接下来每一页都会有翻译、讲解和可追问的助教。'
        }</p>
        <div class="start-actions">
          ${
            pick
              ? `<button class="btn primary start-main" id="start-open" type="button">打开《${escapeHtml(pick.title)}》</button>`
              : ''
          }
          ${
            hasCourses
              ? `<button class="btn ${pick ? '' : 'primary'}" id="start-import" type="button">导入课件</button>`
              : `<button class="btn primary" id="start-new-course" type="button">新建课程</button>`
          }
          ${hasCourses ? `<button class="btn ghost" id="start-new-course" type="button">新建课程</button>` : ''}
        </div>
        <p class="start-foot">${hasCourses ? '也可以在左侧切换课程，或打开其他课件。' : '课件与密钥只保存在这台电脑上。'}</p>
      </div>`;
    root.querySelector('#start-open')?.addEventListener('click', async () => {
      if (!pick) return;
      try {
        await openDeck(pick.id);
      } catch (err) {
        toast(`打开课件失败：${err.message}`, 'error');
      }
    });
    root.querySelector('#start-import')?.addEventListener('click', () => $('#btn-import-deck')?.click());
    root.querySelector('#start-new-course')?.addEventListener('click', () => $('#btn-new-course')?.click());
    return;
  }
  root.classList.remove('is-start');

  const deck = state.deck;
  const pages = state.pages;
  const page = pages[state.currentPageIndex] ?? null;

  let html = `
    <div class="viewer-head">
      <span class="viewer-title" title="${escapeAttr(deck.title)}">${escapeHtml(deck.title)}</span>
      <span class="faint">${pages.length} 页</span>
      ${page?.notes ? '<span class="badge" title="本页有演讲者备注">有备注</span>' : ''}
      <span class="spacer"></span>
      <span class="key-hint" aria-hidden="true"><kbd>←</kbd><kbd>→</kbd> 翻页</span>
      <div class="pager">
        <button class="btn" id="v-prev" aria-label="上一页" title="上一页（←）" ${state.currentPageIndex <= 0 ? 'disabled' : ''}>${ICON_PREV}</button>
        <span class="pager-pos">${page ? `${state.currentPageIndex + 1} / ${pages.length}` : '—'}</span>
        <button class="btn" id="v-next" aria-label="下一页" title="下一页（→）" ${state.currentPageIndex >= pages.length - 1 ? 'disabled' : ''}>${ICON_NEXT}</button>
      </div>
      <button class="btn" id="v-export" title="把课件原页和讲解导出成一个可离线打开的 HTML 文件" ${pages.length ? '' : 'disabled'}>${ICON_EXPORT}<span>导出讲义</span></button>
      <button class="btn icon" id="v-render" aria-label="重新渲染页面图" title="重新渲染页面图">${ICON_RERENDER}</button>
    </div>
    ${renderIngestNote(deck)}`;

  if (!pages.length) {
    html += `<div class="empty">这个课件还没有页面。<br>如果导入刚完成，稍等片刻后刷新。</div>`;
    root.innerHTML = html;
    bindHeader(root, page);
    return;
  }

  // ── 页面图。分析期间盖一层遮罩：请求要 3~10 秒，没有反馈用户会以为按钮没生效。
  html += `<div class="page-stage" id="v-stage">`;
  if (page?.image?.file) {
    html += `<img class="page-image" id="v-image"
        src="${escapeAttr(api.pageImageUrl(deck.id, page.id))}"
        alt="${escapeAttr(page.label)}"
        title="双击在新标签页打开原尺寸">`;
  } else {
    html += `<div class="empty">本页没有页面图。${
      deck.ingest?.stage === 'failed' ? '（渲染失败，见上方提示）' : ''
    }</div>`;
  }
  // 分析进行中**不再**给页面图盖遮罩：讲解是流式出来的，读者要能一边看课件一边读讲解。
  // 进度由右侧讲解栏顶部的状态条和缩略图上的状态点表达。
  html += `</div>`;

  root.innerHTML = html;
  bindHeader(root, page);
}

function renderIngestNote(deck) {
  const stage = deck.ingest?.stage;
  if (stage === 'ready' || !stage) return '';
  if (stage === 'failed') {
    return `<div class="error-box">服务端处理失败：${escapeHtml(deck.ingest?.error ?? '未知原因')}
可点右上角的重新渲染按钮（↻）重试。</div>`;
  }
  return `<div class="faint" style="margin-bottom:10px">服务端正在处理（${escapeHtml(
    stage,
  )}）…页面图会陆续出现，可稍后刷新。</div>`;
}

function bindHeader(root, page) {
  root.querySelector('#v-prev')?.addEventListener('click', () => goToPage(state.currentPageIndex - 1));
  root.querySelector('#v-next')?.addEventListener('click', () => goToPage(state.currentPageIndex + 1));
  root.querySelector('#v-render')?.addEventListener('click', onRerender);
  root.querySelector('#v-export')?.addEventListener('click', openExportDialog);
  // 只响应**双击**。原先绑的是单击，导致"只是想点一下页面"就弹出新标签页，
  // 在实际阅读里误触太频繁（用户反馈）。双击仍有"看公式细节"的价值，所以保留。
  root.querySelector('#v-image')?.addEventListener('dblclick', (e) => {
    e.preventDefault();
    window.open(e.currentTarget.src, '_blank');
  });
}

async function onRerender() {
  if (!state.deckId) return;
  if (
    !(await confirmDialog({
      title: '重新渲染这个课件？',
      message: '重新渲染会覆盖现有页面图，并重建页面记录，已有的分析和对话会丢失。',
      confirmText: '重新渲染',
      danger: true,
    }))
  ) {
    return;
  }
  try {
    await api.startRender(state.deckId);
    toast('已提交重新渲染，请稍后刷新查看进度', 'ok');
  } catch (err) {
    toast(`提交失败：${err.message}`, 'error');
  }
}
