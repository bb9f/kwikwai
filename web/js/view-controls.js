/**
 * web/js/view-controls.js —— 阅读工作台的窄屏抽屉与“重新打开”入口。
 *
 * 2026-12-17 修订：去掉左上角常驻的「课程 / 缩略图 / 讲解」三连开关。
 * 宽屏四区全显时顶栏不放任何视图按钮；只有当某栏因窗口变窄被收起、或正打开抽屉时，
 * 才在顶栏右侧出现对应的“显示课程 / 显示缩略图”小按钮。讲解始终显示。
 *
 * 默认可见性：
 *   - ≥1600：课程、缩略图、讲解都显示；
 *   - 1280–1599：课程 + 阅读 + 讲解，缩略图按需从左侧抽屉打开；
 *   - <1280：阅读 + 讲解，课程与缩略图按需打开为左侧浮层抽屉，不再挤压课件。
 * 开合只由窗口档位与抽屉动作决定；跨档 resize 时回到新档默认值。
 */

const THRESHOLDS = { courses: 1280, pages: 1600 };
const DRAWERS = ['courses', 'pages'];

const shown = { courses: true, pages: true };
let drawer = null;
let lastRegime = '';
let started = false;
let lastControlsSignature = '';

function regimeOf(width) {
  if (width >= 1600) return 'wide';
  if (width >= 1280) return 'medium';
  return 'compact';
}

function defaultsFor(width) {
  return { courses: width >= 1280, pages: width >= 1600 };
}

function appRoot() {
  return document.querySelector('.app');
}

/** 当前顶栏应出现哪些“显示…/收起…”按钮；变化时才需要让顶栏重绘。 */
function controlsSignature() {
  return DRAWERS.filter((key) => !shown[key] || drawer === key).join(',');
}

function paint() {
  const app = appRoot();
  if (!app) return;
  app.classList.toggle('hide-courses', !shown.courses);
  app.classList.toggle('hide-pages', !shown.pages);
  // 讲解始终显示：清掉旧版可能留下的隐藏类。
  app.classList.remove('hide-analysis');
  app.classList.toggle('drawer-courses', drawer === 'courses');
  app.classList.toggle('drawer-pages', drawer === 'pages');
  const scrim = document.getElementById('nav-scrim');
  if (scrim) scrim.hidden = !drawer;
  // resize 跨档会改变“哪些栏被收起”：这些按钮是 renderTopbar 时输出的，
  // 只更新已有按钮不够，必须在集合变化时请 app.js 重建顶栏右侧。
  const signature = controlsSignature();
  if (signature !== lastControlsSignature) {
    lastControlsSignature = signature;
    document.dispatchEvent(new CustomEvent('forlecture:view-controls-change'));
  }
  for (const btn of document.querySelectorAll('[data-view-toggle]')) {
    const key = btn.dataset.viewToggle;
    if (!DRAWERS.includes(key)) continue;
    const expanded = drawer === key;
    btn.classList.toggle('is-on', expanded);
    btn.setAttribute('aria-expanded', String(expanded));
    btn.textContent = expanded
      ? (key === 'courses' ? '收起课程' : '收起缩略图')
      : (key === 'courses' ? '显示课程' : '显示缩略图');
    btn.title = expanded
      ? `收起${key === 'courses' ? '课程列表' : '页面缩略图'}`
      : `显示${key === 'courses' ? '课程列表' : '页面缩略图'}`;
  }
}

function closeDrawer() {
  if (!drawer) return;
  shown[drawer] = false;
  drawer = null;
  paint();
}

function toggleDrawer(key) {
  if (!DRAWERS.includes(key)) return;
  // 再点同一个按钮 = 收起。
  if (drawer === key) {
    shown[key] = false;
    drawer = null;
    paint();
    return;
  }
  if (drawer) shown[drawer] = false;
  shown[key] = true;
  // 正常不会在宽档调用（那时该栏已经默认显示，没有按钮）；保险起见仍按阈值判定。
  drawer = window.innerWidth < THRESHOLDS[key] ? key : null;
  paint();
}

/**
 * 顶栏每次重绘时输出需要出现的“重新打开”入口（放在右侧，不再占左上角）。
 * 无隐藏栏、无抽屉时返回空字符串，不再常驻任何视图开关。
 */
export function viewControlsHtml() {
  const keys = DRAWERS.filter((key) => !shown[key] || drawer === key);
  if (!keys.length) return '';
  return `<div class="view-controls" role="group" aria-label="打开侧栏">
    ${keys
      .map((key) => {
        const expanded = drawer === key;
        const label = expanded
          ? (key === 'courses' ? '收起课程' : '收起缩略图')
          : (key === 'courses' ? '显示课程' : '显示缩略图');
        return `<button type="button" class="btn sm ghost view-toggle ${expanded ? 'is-on' : ''}"
          data-view-toggle="${key}" aria-expanded="${expanded ? 'true' : 'false'}"
          aria-controls="${key === 'courses' ? 'sidebar' : 'pagenav'}"
          title="${expanded ? `收起${key === 'courses' ? '课程列表' : '页面缩略图'}` : `显示${key === 'courses' ? '课程列表' : '页面缩略图'}`}">${label}</button>`;
      })
      .join('')}
  </div>`;
}

/** 顶栏 innerHTML 换新后重新绑事件；状态在模块里，不随 DOM 丢失。 */
export function bindViewControls() {
  for (const btn of document.querySelectorAll('[data-view-toggle]')) {
    btn.addEventListener('click', () => toggleDrawer(btn.dataset.viewToggle));
  }
}

/** 启动时调用一次：应用默认可见性，并监听 resize / 抽屉关闭。 */
export function initViewControls() {
  if (started) return;
  started = true;
  lastRegime = regimeOf(window.innerWidth);
  Object.assign(shown, defaultsFor(window.innerWidth));
  drawer = null;

  document.getElementById('nav-scrim')?.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawer && !document.querySelector('dialog[open]')) {
      const key = drawer;
      closeDrawer();
      document.querySelector(`[data-view-toggle="${key}"]`)?.focus();
    }
  });
  // 在抽屉里点课件或页面后，应该把空间还给阅读区，而不是让抽屉继续盖着。
  document.addEventListener('click', (e) => {
    if (drawer && e.target.closest('.deck-item, .nav-item')) closeDrawer();
  });
  window.addEventListener('resize', () => {
    const regime = regimeOf(window.innerWidth);
    if (regime !== lastRegime) {
      lastRegime = regime;
      Object.assign(shown, defaultsFor(window.innerWidth));
      drawer = null;
    } else if (drawer && window.innerWidth >= THRESHOLDS[drawer]) {
      // 窄抽屉拉宽后自然回到普通分栏，不再遮挡。
      drawer = null;
    }
    paint();
  });
  paint();
}
