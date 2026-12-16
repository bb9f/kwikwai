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

  const courses = state.courses;

  let html = `
    <div class="side-actions">
      <button class="btn sm" id="btn-new-course">+ 新建课程</button>
      <button class="btn sm" id="btn-import-deck" ${courses.length ? '' : 'disabled'}>+ 导入课件</button>
    </div>`;

  if (!courses.length) {
    html += `<div class="empty">还没有课程。<br>先新建一个课程，再导入课件。</div>`;
  }

  for (const course of courses) {
    const active = course.id === state.currentCourseId;
    const decks = course.decks ?? [];
    html += `
      <div class="course">
        <div class="course-row">
          <button type="button" class="course-head ${active ? 'active' : ''}" data-course="${escapeAttr(course.id)}"
                  aria-expanded="${active ? 'true' : 'false'}" title="${active ? '收起课程' : '展开课程'}">
            <span class="course-dot" style="background:${escapeAttr(course.color || '#4f8cff')}"></span>
            <span class="course-name">${escapeHtml(course.name)}</span>
            <span class="course-count">${decks.length}</span>
          </button>
          <button type="button" class="mini-del" data-del-course="${escapeAttr(course.id)}"
                  aria-label="删除课程 ${escapeAttr(course.name)}${decks.length ? `（连同其中 ${decks.length} 个课件）` : ''}"
                  title="删除课程${decks.length ? `（连同其中 ${decks.length} 个课件）` : ''}">×</button>
        </div>`;

    if (active) {
      html += `<div class="deck-list">`;
      if (!decks.length) html += `<div class="faint" style="padding:4px 7px">还没有课件</div>`;
      for (const deck of decks) {
        const info = STAGE_INFO[deck.ingestStage] ?? STAGE_INFO.unknown;
        const stats = deck.stats ?? {};
        // 已分析页数比页数少时，在右侧提示进度
        const progress =
          stats.total > 0 && stats.analysisDone > 0 ? `${stats.analysisDone}/${stats.total}` : '';
        const current = deck.id === state.deckId;
        html += `
          <div class="deck-row ${current ? 'current' : ''}">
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
      html += `</div>`;
    }
    html += `</div>`;
  }
  root.innerHTML = html;

  // ── 事件绑定（整块重绘后重新绑，成本可忽略）
  $('btn-new-course')?.addEventListener('click', onCreateCourse);
  $('btn-import-deck')?.addEventListener('click', onImportDeck);

  for (const head of root.querySelectorAll('[data-course]')) {
    head.addEventListener('click', async () => {
      if (head.dataset.course === state.currentCourseId) return;
      await selectCourse(head.dataset.course);
      if (state.deckId) closeDeck();
    });
  }
  for (const item of root.querySelectorAll('[data-deck]')) {
    item.addEventListener('click', () => {
      if (item.dataset.deck === state.deckId) return;
      onOpenDeck(item.dataset.deck);
    });
  }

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
    await api.createCourse({ name: name.trim() });
    await loadCourses();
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
