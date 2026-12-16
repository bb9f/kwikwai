/**
 * web/js/state.js —— 前端状态容器。
 *
 * 刻意做得极简：一个普通对象 + 订阅通知。不引入任何状态库，
 * 因为这个应用的视图切换很有限（课程树 / 阅读器 / 笔记 / 设置），
 * 手写的订阅足够，而且没有构建步骤也能跑。
 *
 * 约定：改状态一律通过 state.xxx = ... 然后调用 emit()，
 * 或者用下面提供的语义化方法（它们内部会 emit）。
 */
import { api } from './api.js';

/** @type {Set<Function>} */
const listeners = new Set();

/** 打开课件的请求序号；快速切换时只允许最后一次选择提交状态。 */
let openDeckRequestId = 0;

export const state = {
  /** 后端 /api/health 的结果，用于在界面上提示引擎与 Key 状态 */
  health: null,
  /** 前端可见的配置（API Key 已脱敏） */
  config: null,

  /** 课程列表（含课件摘要） */
  courses: [],
  currentCourseId: null,

  /** 当前课件 */
  deckId: null,
  deck: null,
  ingestStatus: null,

  /** 页面数组与当前页下标 */
  pages: [],
  currentPageIndex: 0,

  /** 当前页对应的对话线程（惰性创建） */
  thread: null,
  /** 正在流式生成中，用于禁用输入框 */
  streaming: false,

  /**
   * 批量分析任务的服务端快照：
   * { running, total, done, failed, currentPage, startedAt }
   * 由 app.js 的轮询器刷新。跑在服务端，所以关掉浏览器也不会中断。
   */
  analyzeJob: null,

  /** 刚在导入时触发了后台分 part、还没看到结果的课件 id（用于轮询刷新） */
  partsPendingDeckId: null,
  partsPendingSince: 0,

  /** 多选（创建联动组用）：pageId 集合 */
  selectedPageIds: new Set(),

  /** 全局忙碌标记，键为自定义名字 */
  busy: {},
  /** 全局提示条 */
  toast: null,
};

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emit() {
  for (const fn of listeners) {
    try {
      fn(state);
    } catch (err) {
      console.error('状态订阅回调出错：', err);
    }
  }
}

// ═══════════════════════════════════════════════════════ 语义化操作

export function currentCourse() {
  return state.courses.find((c) => c.id === state.currentCourseId) ?? null;
}

export function currentPage() {
  return state.pages[state.currentPageIndex] ?? null;
}

export function setBusy(key, value) {
  if (value) state.busy[key] = true;
  else delete state.busy[key];
  emit();
}

export function toast(message, kind = 'info') {
  state.toast = { message, kind, at: Date.now() };
  emit();
  // 提示条自动消失；用时间戳判断，避免前一条的定时器把后一条也关掉
  const at = state.toast.at;
  setTimeout(() => {
    if (state.toast?.at === at) {
      state.toast = null;
      emit();
    }
  }, kind === 'error' ? 8000 : 3500);
}

export async function loadHealth() {
  state.health = await api.health();
  emit();
  return state.health;
}

export async function loadConfig() {
  state.config = await api.getConfig();
  emit();
  return state.config;
}

export async function loadCourses() {
  const data = await api.listCourses();
  state.courses = data.courses ?? [];
  if (state.currentCourseId && !state.courses.some((c) => c.id === state.currentCourseId)) {
    state.currentCourseId = null;
  }
  if (!state.currentCourseId && state.courses.length) {
    state.currentCourseId = state.courses[0].id;
  }
  emit();
  return state.courses;
}

export async function selectCourse(courseId) {
  state.currentCourseId = courseId;
  emit();
}

export async function openDeck(deckId) {
  const requestId = ++openDeckRequestId;
  let deck;
  let data;
  try {
    [deck, data] = await Promise.all([api.getDeck(deckId), api.getPages(deckId)]);
  } catch (err) {
    // 用户已经选择了别的课件时，旧请求的结果（包括错误）都不再影响当前界面。
    if (requestId !== openDeckRequestId) return null;
    throw err;
  }
  if (requestId !== openDeckRequestId) return null;

  state.deckId = deckId;
  state.deck = deck;
  state.currentCourseId = deck.courseId;
  state.pages = data.pages ?? [];
  state.currentPageIndex = 0;
  state.selectedPageIds = new Set();
  state.thread = null;
  try {
    localStorage.setItem('kwikwai.lastDeckId', deckId);
  } catch {
    /* 存储不可用时只是不能“继续上次”，不影响打开课件 */
  }
  emit();
  return state.deck;
}

export function closeDeck() {
  openDeckRequestId += 1;
  state.deckId = null;
  state.deck = null;
  state.pages = [];
  state.currentPageIndex = 0;
  state.thread = null;
  state.selectedPageIds = new Set();
  emit();
}

export function goToPage(index) {
  const next = Math.max(0, Math.min(index, state.pages.length - 1));
  if (next === state.currentPageIndex) return;
  state.currentPageIndex = next;
  state.thread = null; // 换页后对话线程也要换
  emit();
}

/** 用最新的页数据替换某一页（分析完成后局部刷新，避免整本重载）。 */
export function replacePage(page) {
  const idx = state.pages.findIndex((p) => p.id === page.id);
  if (idx >= 0) state.pages[idx] = page;
  emit();
}

export function togglePageSelection(pageId) {
  if (state.selectedPageIds.has(pageId)) state.selectedPageIds.delete(pageId);
  else state.selectedPageIds.add(pageId);
  emit();
}

export function clearPageSelection() {
  state.selectedPageIds = new Set();
  emit();
}

/** 把选中的页按课件顺序整理成数组（创建联动组时要按顺序传）。 */
export function selectedPagesInOrder() {
  return state.pages.filter((p) => state.selectedPageIds.has(p.id));
}
