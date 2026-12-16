/**
 * web/js/sidebar.js —— 左侧课程树。
 *
 * 结构：课程 → 课件（课件带一个状态点，反映摄取阶段）。
 * 每次状态变化整块重绘 —— 这里没有输入控件，重绘不会打断用户操作。
 */
import { state, emit, selectCourse, openDeck, closeDeck, loadCourses, toast } from './state.js';
import { api } from './api.js';
import { $, escapeAttr, escapeHtml } from './dom.js';
import { openImportDialog } from './import.js';
import { confirmDialog, promptDialog } from './dialogs.js';

/** 左侧课程抽屉：每门课独立展开/收起，可同时展开多门；状态只属于导航，不影响当前打开的课件。 */
const EXPANDED_KEY = 'kwikwai.expandedCourses.v1';
let expandedCourses = null;
let lastDeckId = null;
/** 拖动中的课件；非空时延迟侧栏重绘，避免后台轮询把正在拖的 DOM 换掉。 */
let draggingDeck = null;
let pendingSidebarRender = false;
let orderingDecks = false;
let suppressDeckClickUntil = 0;

function loadExpanded(courses) {
  if (expandedCourses) return expandedCourses;
  // 首屏 renderAll 时课程还没加载完：此时不能把“空集合”记成用户偏好，否则当前课程不会默认展开。
  if (!courses.length) return new Set();
  try {
    const raw = localStorage.getItem(EXPANDED_KEY);
    if (raw !== null) {
      const saved = JSON.parse(raw);
      if (Array.isArray(saved)) {
        expandedCourses = new Set(saved.filter((id) => courses.some((c) => c.id === id)));
      }
    }
  } catch {
    /* 隐私模式 / 存储损坏时退回默认展开当前课程 */
  }
  if (!expandedCourses) {
    expandedCourses = new Set();
    const initial = state.currentCourseId ?? courses[0]?.id;
    if (initial) expandedCourses.add(initial);
  }
  return expandedCourses;
}

function saveExpanded() {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...(expandedCourses ?? [])]));
  } catch {
    /* 存储不可用时只在本次会话内保留展开状态 */
  }
}

/** 摄取阶段 → 状态点样式与提示文字。 */
const STAGE_INFO = {
  uploaded: { cls: 'uploaded', text: '已上传，等待处理' },
  converting: { cls: 'converting', text: '正在转换格式…' },
  rendering: { cls: 'rendering', text: '正在渲染页面图…' },
  ready: { cls: 'ready', text: '就绪' },
  failed: { cls: 'failed', text: '处理失败' },
  unknown: { cls: '', text: '状态未知' },
};

export function renderSidebar() {
  const root = $('sidebar');
  if (!root) return;
  if (draggingDeck) {
    pendingSidebarRender = true;
    return;
  }

  const courses = state.courses;

  let html = `
    <div class="side-actions">
      <button class="btn sm" id="btn-new-course">+ 新建课程</button>
      <button class="btn sm" id="btn-import-deck" ${courses.length ? '' : 'disabled'}>+ 导入课件</button>
    </div>`;

  if (!courses.length) {
    html += `<div class="empty">还没有课程。<br>先新建一个课程，再导入课件。</div>`;
  }

  const expanded = loadExpanded(courses);
  // 清理已被删除课程留下的记录；新打开课件时自动展开它所属课程（即使之前被手动收起）。
  let changed = false;
  for (const id of [...expanded]) {
    if (!courses.some((c) => c.id === id)) {
      expanded.delete(id);
      changed = true;
    }
  }
  if (state.deckId && state.deck && state.deckId !== lastDeckId) {
    if (!expanded.has(state.deck.courseId)) {
      expanded.add(state.deck.courseId);
      changed = true;
    }
  }
  lastDeckId = state.deckId ?? null;
  if (changed) saveExpanded();

  for (const course of courses) {
    const active = course.id === state.currentCourseId;
    const open = expanded.has(course.id);
    const drawerId = `decks-${course.id}`;
    const decks = course.decks ?? [];
    let deckItems = '';
    if (!decks.length) deckItems = `<div class="faint" style="padding:4px 7px 4px 30px">还没有课件</div>`;
    for (const deck of decks) {
      const info = STAGE_INFO[deck.ingestStage] ?? STAGE_INFO.unknown;
      const stats = deck.stats ?? {};
      // 已分析页数比页数少时，在右侧提示进度
      const progress =
        stats.total > 0 && stats.analysisDone > 0 ? `${stats.analysisDone}/${stats.total}` : '';
      const current = deck.id === state.deckId;
      deckItems += `
          <div class="deck-row ${current ? 'current' : ''}" data-deck-row="${escapeAttr(deck.id)}">
            <button type="button" class="deck-grip" draggable="true" data-grip="${escapeAttr(deck.id)}"
                    aria-label="调整课件「${escapeAttr(deck.title)}」在本课程内的顺序"
                    title="拖动调整顺序；聚焦后可用 Alt+↑ / Alt+↓ 移动">
              <svg viewBox="0 0 12 16" aria-hidden="true">
                <circle cx="3.5" cy="3" r="1.25"/><circle cx="8.5" cy="3" r="1.25"/>
                <circle cx="3.5" cy="8" r="1.25"/><circle cx="8.5" cy="8" r="1.25"/>
                <circle cx="3.5" cy="13" r="1.25"/><circle cx="8.5" cy="13" r="1.25"/>
              </svg>
            </button>
            <button type="button" class="deck-item ${current ? 'active' : ''}"
                    data-deck="${escapeAttr(deck.id)}" ${current ? 'aria-current="page"' : ''}
                    title="${escapeAttr(`${deck.title} — ${info.text}`)}">
              <span class="stage-dot ${info.cls}" aria-hidden="true"></span>
              <span class="deck-title">${escapeHtml(deck.title)}</span>
              <span class="deck-meta">${progress || (deck.pageCount ? `${deck.pageCount} 页` : '')}</span>
            </button>
            <button type="button" class="mini-del" data-del-deck="${escapeAttr(deck.id)}"
                    data-del-deck-name="${escapeAttr(deck.title)}"
                    data-del-deck-pages="${deck.pageCount ?? 0}"
                    aria-label="删除课件 ${escapeAttr(deck.title)}"
                    title="删除课件">×</button>
          </div>`;
    }
    html += `
      <div class="course ${open ? 'is-open' : ''}">
        <div class="course-row">
          <button type="button" class="course-head ${active ? 'active' : ''}" data-course="${escapeAttr(course.id)}"
                  aria-expanded="${open ? 'true' : 'false'}" aria-controls="${escapeAttr(drawerId)}"
                  title="${open ? '收起课件' : '展开课件'}">
            <span class="course-caret" aria-hidden="true"><svg viewBox="0 0 12 12"><path d="M2.5 4.5 6 8l3.5-3.5"/></svg></span>
            <span class="course-dot" style="background:${escapeAttr(course.color || '#4f8cff')}"></span>
            <span class="course-name">${escapeHtml(course.name)}</span>
            <span class="course-count">${decks.length}</span>
          </button>
          <button type="button" class="mini-del" data-del-course="${escapeAttr(course.id)}"
                  aria-label="删除课程 ${escapeAttr(course.name)}${decks.length ? `（连同其中 ${decks.length} 个课件）` : ''}"
                  title="删除课程${decks.length ? `（连同其中 ${decks.length} 个课件）` : ''}">×</button>
        </div>
        <div class="deck-drawer ${open ? 'is-open' : ''}" id="${escapeAttr(drawerId)}" data-drawer="${escapeAttr(course.id)}" ${open ? '' : 'inert'}>
          <div class="deck-drawer-inner">
            <div class="deck-list">${deckItems}</div>
          </div>
        </div>
      </div>`;
  }
  root.innerHTML = html;

  // ── 事件绑定（整块重绘后重新绑，成本可忽略）
  $('btn-new-course')?.addEventListener('click', onCreateCourse);
  $('btn-import-deck')?.addEventListener('click', onImportDeck);

  for (const head of root.querySelectorAll('[data-course]')) {
    head.addEventListener('click', () => {
      const id = head.dataset.course;
      const open = !expanded.has(id);
      if (open) expanded.add(id);
      else expanded.delete(id);
      saveExpanded();
      // 直接切换 DOM，让打开/收起都有 grid 过渡；不需要重绘整棵课程树，也不会丢滚动位置。
      head.setAttribute('aria-expanded', String(open));
      head.title = open ? '收起课件' : '展开课件';
      const drawer = [...root.querySelectorAll('[data-drawer]')].find((el) => el.dataset.drawer === id);
      if (drawer) {
        drawer.classList.toggle('is-open', open);
        drawer.toggleAttribute('inert', !open);
      }
    });
  }
  for (const item of root.querySelectorAll('[data-deck]')) {
    item.addEventListener('click', () => {
      // 刚拖完松手时浏览器可能补发一次 click，不能把它当成“打开课件”。
      if (performance.now() < suppressDeckClickUntil) return;
      if (item.dataset.deck === state.deckId) return;
      onOpenDeck(item.dataset.deck);
    });
  }
  bindDeckReorder(root);

  // 删除按钮嵌在课程行／课件行内部，必须阻止冒泡，
  // 否则点删除会同时触发"选中课程"或"打开课件"。
  for (const btn of root.querySelectorAll('[data-del-course]')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onDeleteCourse(btn.dataset.delCourse);
    });
  }
  for (const btn of root.querySelectorAll('[data-del-deck]')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onDeleteDeck(btn.dataset.delDeck, btn.dataset.delDeckName, Number(btn.dataset.delDeckPages) || 0);
    });
  }
}

/** 根据指针 Y 找到同课程抽屉内应插入的位置；跳过正在拖的那一行。 */
function findDeckDrop(root, drag, clientY) {
  const drawer = [...root.querySelectorAll('.deck-drawer')].find((d) => d.dataset.drawer === drag.courseId);
  if (!drawer) return null;
  const rows = [...drawer.querySelectorAll('.deck-row')].filter((row) => row.dataset.deckRow !== drag.deckId);
  if (!rows.length) return null;
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) return { row, place: 'drop-before' };
  }
  return { row: rows[rows.length - 1], place: 'drop-after' };
}

function clearDropMarks(root) {
  for (const row of root.querySelectorAll('.deck-row.drop-before, .deck-row.drop-after')) {
    row.classList.remove('drop-before', 'drop-after');
  }
}

function autoScrollCourses(root, clientY) {
  const pane = root.closest('.pane-courses');
  if (!pane) return;
  const rect = pane.getBoundingClientRect();
  if (clientY < rect.top + 40) pane.scrollTop -= 14;
  else if (clientY > rect.bottom - 40) pane.scrollTop += 14;
}

/**
 * 保存新的课件顺序：先乐观重排（立即看到结果），接口失败则回滚并提示。
 * 服务端是最终真相：成功后用返回的 course 覆盖本地摘要（也兼容服务端补到末尾的新课件）。
 */
async function commitDeckOrder(courseId, nextIds) {
  if (orderingDecks) return false;
  const course = state.courses.find((c) => c.id === courseId);
  if (!course) return false;
  const oldDecks = course.decks ?? [];
  const oldIds = oldDecks.map((d) => d.id);
  if (nextIds.length !== oldIds.length || oldIds.every((id, i) => id === nextIds[i])) return false;
  const byId = new Map(oldDecks.map((d) => [d.id, d]));
  const nextDecks = nextIds.map((id) => byId.get(id)).filter(Boolean);
  if (nextDecks.length !== oldDecks.length) return false;
  orderingDecks = true;
  course.decks = nextDecks;
  emit();
  try {
    const updated = await api.reorderDecks(courseId, nextIds);
    if (!updated?.id || !Array.isArray(updated.decks)) throw new Error('服务器没有返回排序结果');
    const index = state.courses.findIndex((c) => c.id === courseId);
    if (index >= 0) state.courses[index] = updated;
    emit();
    toast('课件顺序已保存', 'ok');
    return true;
  } catch (err) {
    // 失败回滚到拖动前顺序，避免界面顺序与磁盘不一致。
    course.decks = oldDecks;
    emit();
    toast(`排序保存失败：${err.message}`, 'error');
    return false;
  } finally {
    orderingDecks = false;
  }
}

/**
 * 绑定课件拖拽排序（原生 HTML5 DnD，不引库）与键盘替代 Alt+↑/↓。
 * 根节点 #sidebar 会被重绘但本身不替换，因此每次 renderSidebar 后覆盖 on* 处理即可，不会叠加监听。
 */
function bindDeckReorder(root) {
  root.ondragstart = (e) => {
    const grip = e.target.closest?.('.deck-grip');
    if (!grip) return;
    if (orderingDecks) {
      e.preventDefault();
      return;
    }
    const row = grip.closest('.deck-row');
    const drawer = row?.closest('.deck-drawer');
    if (!row || !drawer) return;
    draggingDeck = { deckId: row.dataset.deckRow, courseId: drawer.dataset.drawer, row };
    row.classList.add('dragging');
    document.body.classList.add('dragging-deck');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', draggingDeck.deckId);
  };

  root.ondragover = (e) => {
    if (!draggingDeck) return;
    const target = e.target instanceof Element ? e.target : e.target.parentElement;
    const drawer = target?.closest('.deck-drawer');
    // 只接受同一门课程的抽屉；拖到其他课程上不 preventDefault，浏览器显示“不可放置”。
    if (!drawer || drawer.dataset.drawer !== draggingDeck.courseId) {
      clearDropMarks(root);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    autoScrollCourses(root, e.clientY);
    const spot = findDeckDrop(root, draggingDeck, e.clientY);
    clearDropMarks(root);
    if (spot) spot.row.classList.add(spot.place);
  };

  root.ondrop = (e) => {
    if (!draggingDeck) return;
    const target = e.target instanceof Element ? e.target : e.target.parentElement;
    const drawer = target?.closest('.deck-drawer');
    if (!drawer || drawer.dataset.drawer !== draggingDeck.courseId) return;
    e.preventDefault();
    const drag = draggingDeck;
    const spot = findDeckDrop(root, drag, e.clientY);
    clearDropMarks(root);
    suppressDeckClickUntil = performance.now() + 400;
    if (!spot) return;
    const course = state.courses.find((c) => c.id === drag.courseId);
    if (!course) return;
    const ids = (course.decks ?? []).map((d) => d.id).filter((id) => id !== drag.deckId);
    const targetIndex = ids.indexOf(spot.row.dataset.deckRow);
    if (targetIndex < 0) return;
    ids.splice(targetIndex + (spot.place === 'drop-after' ? 1 : 0), 0, drag.deckId);
    commitDeckOrder(drag.courseId, ids);
  };

  root.ondragend = () => {
    if (!draggingDeck) return;
    draggingDeck.row.classList.remove('dragging');
    clearDropMarks(root);
    document.body.classList.remove('dragging-deck');
    draggingDeck = null;
    suppressDeckClickUntil = performance.now() + 400;
    if (pendingSidebarRender) {
      pendingSidebarRender = false;
      renderSidebar();
    }
  };

  root.onkeydown = (e) => {
    const grip = e.target.closest?.('.deck-grip');
    if (!grip || !e.altKey || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    if (orderingDecks || draggingDeck) return;
    const row = grip.closest('.deck-row');
    const drawer = row?.closest('.deck-drawer');
    if (!row || !drawer) return;
    const deckId = row.dataset.deckRow;
    const courseId = drawer.dataset.drawer;
    const course = state.courses.find((c) => c.id === courseId);
    const ids = (course?.decks ?? []).map((d) => d.id);
    const index = ids.indexOf(deckId);
    const swapWith = index + (e.key === 'ArrowUp' ? -1 : 1);
    if (index < 0 || swapWith < 0 || swapWith >= ids.length) return;
    [ids[index], ids[swapWith]] = [ids[swapWith], ids[index]];
    commitDeckOrder(courseId, ids).then(() => {
      const fresh = root.querySelector(`.deck-grip[data-grip="${deckId}"]`);
      fresh?.focus({ preventScroll: false });
    });
  };
}

async function onDeleteCourse(courseId) {
  const course = state.courses.find((c) => c.id === courseId);
  if (!course) return;
  const n = (course.decks ?? []).length;
  const warn = n
    ? `课程「${course.name}」里还有 ${n} 个课件。\n\n将同时删除这些课件的页面图、全部分析结果与对话记录。此操作不可撤销。`
    : `课程「${course.name}」将被删除。此操作不可撤销。`;
  if (!(await confirmDialog({
    title: '删除这个课程？',
    message: warn,
    confirmText: n ? `删除课程及 ${n} 个课件` : '删除课程',
    danger: true,
  }))) return;

  try {
    await api.deleteCourse(courseId);
    // 删掉的若是当前课程，先把打开状态清干净，避免留下指向已删数据的残影
    if (state.currentCourseId === courseId) closeDeck();
    await loadCourses();
    toast('课程已删除', 'ok');
  } catch (err) {
    toast(`删除课程失败：${err.message}`, 'error');
  }
}

async function onDeleteDeck(deckId, name, pageCount) {
  const warn =
    `课件「${name}」的 ${pageCount} 页页面图、全部分析结果与对话记录都会被删除。\n\n此操作不可撤销。`;
  if (!(await confirmDialog({
    title: '删除这个课件？',
    message: warn,
    confirmText: '删除课件',
    danger: true,
  }))) return;

  try {
    await api.deleteDeck(deckId);
    // 删的正是当前打开的课件：必须清空查看器 / 分析 / 追问三处状态
    if (state.deckId === deckId) closeDeck();
    await loadCourses();
    toast('课件已删除', 'ok');
  } catch (err) {
    toast(`删除课件失败：${err.message}`, 'error');
  }
}

async function onCreateCourse() {
  const name = await promptDialog({
    title: '新建课程',
    label: '课程名称',
    placeholder: '例如：数据结构与算法',
    confirmText: '创建课程',
  });
  if (!name) return;
  try {
    const created = await api.createCourse({ name: name.trim() });
    // 新课程默认展开，避免用户看到刚建好的课程却是收起状态。
    if (created?.id) {
      // 首门课程创建时还没有任何已加载课程，expandedCourses 可能仍是 null：
      // 这里必须落到真正的模块状态，否则 saveExpanded 会写回空数组。
      expandedCourses ??= new Set();
      expandedCourses.add(created.id);
      saveExpanded();
    }
    await loadCourses();
    if (created?.id) {
      // 课程头现在只负责展开/收起，不再兼任“选中课程”；新建后必须显式选中，
      // 这样紧接着点“导入课件”时默认目标才是新课程，而不是之前那门课。
      await selectCourse(created.id);
      if (state.deckId) closeDeck();
    }
    toast('课程已创建', 'ok');
  } catch (err) {
    toast(`创建课程失败：${err.message}`, 'error');
  }
}

async function onImportDeck() {
  if (!state.courses.length) {
    toast('请先新建一个课程', 'error');
    return;
  }
  const courseId = state.currentCourseId ?? state.courses[0].id;
  await selectCourse(courseId);
  openImportDialog(courseId);
}

async function onOpenDeck(deckId) {
  try {
    await openDeck(deckId);
  } catch (err) {
    toast(`打开课件失败：${err.message}`, 'error');
  }
}
