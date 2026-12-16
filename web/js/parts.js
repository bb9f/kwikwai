/**
 * web/js/parts.js —— 自动分 part 的前端：part 菜单、整段总结弹窗、触发（重新）自动分 part。
 *
 * part 就是服务端 deck.sections 里 source === 'auto' 的联动组。
 * 这里所有修改都走服务端接口，接口返回最新的 deck，直接替换 state.deck 后 emit 即可，
 * 不在前端自己拼数据 —— 避免和服务端的切分结果对不上。
 */
import { state, emit, toast, goToPage } from './state.js';
import { api } from './api.js';
import { $, escapeHtml, renderMarkdown, renderInline } from './dom.js';
import { renderMathIn } from './math.js';
import { askAboutPart } from './chat.js';
import { confirmDialog, promptDialog } from './dialogs.js';

/** 当前课件按页序排好的 part 列表。 */
export function getParts() {
  const order = new Map(state.pages.map((p, i) => [p.id, i]));
  return (state.deck?.sections ?? [])
    .filter((s) => s.source === 'auto' && (s.pageIds ?? []).length)
    .sort((a, b) => (order.get(a.pageIds[0]) ?? 0) - (order.get(b.pageIds[0]) ?? 0));
}

/** part 的页码范围文字，如 P12–P24。 */
export function partRangeText(part) {
  const labels = part.pageIds.map((id) => state.pages.find((p) => p.id === id)?.label).filter(Boolean);
  if (!labels.length) return '';
  return labels.length === 1 ? labels[0] : `${labels[0]}–${labels[labels.length - 1]}`;
}

function applyDeck(deck) {
  if (deck && deck.id === state.deckId) {
    state.deck = { ...state.deck, ...deck };
    emit();
  }
}

// ═══════════════════════════════════════════════════════ 触发自动分 part

let splitting = false;

/** 重新自动分 part（覆盖全部自动分组；手动联动组不受影响）。同步等待结果。 */
export async function runAutoParts({ confirmReplace = true } = {}) {
  if (!state.deckId || splitting) return;
  if (confirmReplace && getParts().length) {
    if (
      !(await confirmDialog({
        title: '重新自动分 part？',
        message: '现有的自动分组（包括你手动改过的名字、合并和拆分）会被替换；旧的非 auto 联动组会保留。',
        confirmText: '重新自动分',
        danger: true,
      }))
    )
      return;
  }
  splitting = true;
  const deckId = state.deckId;
  // 先在界面上标成"正在分"，导航栏立刻显示进度
  state.deck = { ...state.deck, partsMeta: { ...(state.deck?.partsMeta ?? {}), status: 'running' } };
  emit();
  try {
    const res = await api.autoParts(deckId, { force: true });
    applyDeck(res.deck);
    toast(`已按内容分成 ${res.parts?.length ?? 0} 个部分`, 'ok');
  } catch (err) {
    toast(`自动分 part 失败：${err.message}`, 'error');
    try {
      applyDeck(await api.getDeck(deckId));
    } catch {
      /* 忽略 */
    }
  } finally {
    splitting = false;
  }
}

// ═══════════════════════════════════════════════════════ part 菜单

let openMenuEl = null;

function closeMenu() {
  openMenuEl?.remove();
  openMenuEl = null;
  document.removeEventListener('pointerdown', onOutside, true);
  document.removeEventListener('keydown', onKey, true);
}
function onOutside(e) {
  if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu();
}
function onKey(e) {
  if (e.key === 'Escape') closeMenu();
}

/**
 * 在 anchor（导航栏里的 part 标题条）旁边弹出菜单。
 */
export function openPartMenu(anchor, sectionId) {
  closeMenu();
  const parts = getParts();
  const idx = parts.findIndex((p) => p.id === sectionId);
  const part = parts[idx];
  if (!part) return;

  const page = state.pages[state.currentPageIndex];
  const canSplit = page && part.pageIds.indexOf(page.id) > 0;
  const isLast = idx === parts.length - 1;

  const menu = document.createElement('div');
  menu.className = 'part-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = `
    <div class="part-menu-head">
      <div class="part-menu-title">${escapeHtml(part.title)}</div>
      <div class="part-menu-range">${escapeHtml(partRangeText(part))} · ${part.pageIds.length} 页</div>
      ${part.summaryLine ? `<div class="part-menu-sum">${renderInline(part.summaryLine)}</div>` : ''}
    </div>
    <button role="menuitem" data-act="ask">就这一部分提问</button>
    <button role="menuitem" data-act="summary">整段总结${part.summary?.status === 'done' ? '（已生成）' : ''}</button>
    <div class="part-menu-sep"></div>
    <button role="menuitem" data-act="rename">改名</button>
    ${canSplit ? `<button role="menuitem" data-act="split">从当前页（${escapeHtml(page.label)}）拆成新的一部分</button>` : ''}
    ${isLast ? '' : '<button role="menuitem" data-act="merge">和下一部分合并</button>'}
    <button role="menuitem" data-act="delete" class="danger">删除这个分组</button>
    <div class="part-menu-sep"></div>
    <button role="menuitem" data-act="resplit">重新自动分 part（整本）</button>`;
  document.body.append(menu);
  renderMathIn(menu);

  // 定位：标题条右侧；放不下就往左、往上挪
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let left = r.right + 6;
  if (left + mw > window.innerWidth - 8) left = Math.max(8, r.left - mw - 6);
  let top = r.top;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, window.innerHeight - mh - 8);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  menu.addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    closeMenu();
    onAction(act, part, page).catch((err) => toast(`操作失败：${err.message}`, 'error'));
  });

  openMenuEl = menu;
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('keydown', onKey, true);
  menu.querySelector('button')?.focus();
}

async function onAction(act, part, page) {
  const deckId = state.deckId;
  switch (act) {
    case 'ask':
      askAboutPart(part.id);
      return;
    case 'summary':
      openPartSummary(part.id);
      return;
    case 'rename': {
      const title = await promptDialog({
        title: '给这一部分改名',
        label: '部分名称',
        value: part.title,
        confirmText: '保存名称',
      });
      if (title === null || !title || title === part.title) return;
      const res = await api.renameSection(deckId, part.id, title);
      applyDeck(res.deck);
      return;
    }
    case 'split': {
      const res = await api.splitSection(deckId, part.id, page.id);
      applyDeck(res.deck);
      toast(`已从 ${page.label} 拆成新的一部分，可以点它改名`, 'ok');
      return;
    }
    case 'merge': {
      const res = await api.mergeSectionNext(deckId, part.id);
      applyDeck(res.deck);
      return;
    }
    case 'delete': {
      if (
        !(await confirmDialog({
          title: `删除分组「${part.title}」？`,
          message: '页面和讲解都不受影响，只是这些页不再归入这个部分。',
          confirmText: '删除分组',
          danger: true,
        }))
      )
        return;
      const res = await api.deleteSection(deckId, part.id);
      applyDeck(res.deck);
      return;
    }
    case 'resplit':
      await runAutoParts();
      return;
    default:
  }
}

// ═══════════════════════════════════════════════════════ 整段总结

/** 打开某个 part 的整段总结；还没生成就先生成。 */
export function openPartSummary(sectionId) {
  const host = $('dialog-host') ?? document.body;
  const dlg = document.createElement('dialog');
  dlg.className = 'digest-dlg part-dlg';
  host.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());

  const paint = (busy = false) => {
    const part = getParts().find((p) => p.id === sectionId) ?? (state.deck?.sections ?? []).find((s) => s.id === sectionId);
    if (!part) {
      dlg.close();
      return;
    }
    const sum = part.summary ?? {};
    let body = '';
    if (busy || sum.status === 'running') {
      body = `<div class="row" style="gap:10px"><div class="spinner"></div><span class="muted">正在综合这一部分的 ${part.pageIds.length} 页，通常需要半分钟到一分钟…</span></div>`;
    } else if (sum.status === 'done' && sum.result) {
      body = renderSummary(sum.result);
    } else {
      body = `${sum.status === 'failed' ? `<div class="error-box">上次生成失败：${escapeHtml(sum.error ?? '未知原因')}</div>` : ''}
        <div class="empty">还没有生成这一部分的整段总结。<br>它会综合这 ${part.pageIds.length} 页，整理出知识框架、概念关系、易错点和考点。</div>`;
    }
    dlg.innerHTML = `
      <div class="dialog-head">${escapeHtml(part.title)} <span class="faint">${escapeHtml(partRangeText(part))}</span></div>
      <div class="dialog-body">${body}</div>
      <div class="dialog-actions">
        <button class="btn" data-act="goto">跳到这一部分</button>
        <span class="spacer"></span>
        <button class="btn ${sum.status === 'done' ? '' : 'primary'}" data-act="gen" ${busy ? 'disabled' : ''}>
          ${sum.status === 'done' ? '重新生成' : '生成整段总结'}</button>
        <button class="btn" data-act="close">关闭</button>
      </div>`;
    renderMathIn(dlg);
    dlg.querySelector('[data-act="close"]').addEventListener('click', () => dlg.close());
    dlg.querySelector('[data-act="goto"]').addEventListener('click', () => {
      const i = state.pages.findIndex((p) => p.id === part.pageIds[0]);
      if (i >= 0) goToPage(i);
      dlg.close();
    });
    dlg.querySelector('[data-act="gen"]').addEventListener('click', () => generate());
  };

  const generate = async () => {
    paint(true);
    try {
      const res = await api.summarizeSection(state.deckId, sectionId);
      applyDeck(res.deck);
    } catch (err) {
      toast(`整段总结失败：${err.message}`, 'error');
      try {
        applyDeck(await api.getDeck(state.deckId));
      } catch {
        /* 忽略 */
      }
    }
    if (dlg.open) paint(false);
  };

  paint(false);
  dlg.showModal();
  const part = (state.deck?.sections ?? []).find((s) => s.id === sectionId);
  if (part && part.summary?.status !== 'done' && part.summary?.status !== 'running') generate();
}

function renderSummary(r) {
  const sec = (title, inner, cls = '') => (inner ? `<div class="digest-sec ${cls}"><h5>${title}</h5>${inner}</div>` : '');
  const list = (items) => (items?.length ? `<ul>${items.map((x) => `<li>${renderInline(x)}</li>`).join('')}</ul>` : '');
  let html = '';
  if (r.overview) html += `<div class="digest-summary">${renderMarkdown(r.overview)}</div>`;
  if (r.outline?.length) {
    html += sec(
      '逐页脉络',
      `<ul class="part-outline">${r.outline
        .map((o) => `<li><span class="part-outline-page">${escapeHtml(o.page)}</span>${renderInline(o.point)}</li>`)
        .join('')}</ul>`,
    );
  }
  if (r.concepts?.length) {
    html += sec(
      '核心概念',
      `<table class="terms-table"><thead><tr><th>概念</th><th>定义</th><th>出现页</th></tr></thead><tbody>${r.concepts
        .map((c) => `<tr><td>${renderInline(c.name)}</td><td>${renderInline(c.def)}</td><td>${escapeHtml((c.pages ?? []).join(', '))}</td></tr>`)
        .join('')}</tbody></table>`,
    );
  }
  html += sec('概念之间的关系', list(r.relations));
  html += sec('最容易搞错的地方', list(r.pitfalls), 'digest-key');
  html += sec('可能怎么考', list(r.examPoints));
  html += sec('这几页没讲清、值得再查的问题', list(r.openQuestions));
  return html || '<div class="empty">模型没有返回可显示的内容，可以点「重新生成」。</div>';
}
