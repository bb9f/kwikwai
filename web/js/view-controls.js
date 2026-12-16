/**
 * web/js/view-controls.js —— 阅读工作台的视图开关（课程 / 缩略图 / 讲解）。
 *
 * 改版前的四条常驻栏在 1024–1440 宽会把课件图挤得很小。这里按宽度给“默认可见性”，
 * 同时保留顶栏开关：
 *   - ≥1600：课程、缩略图、讲解都默认显示；
 *   - 1280–1599：默认只显示课程 + 阅读 + 讲解，缩略图可点开；
 *   - <1280：默认只显示阅读 + 讲解，课程与缩略图点开时以抽屉覆盖在左侧，不再挤压课件。
 * 用户的开关只在当前宽度档内保持；跨档 resize 时应用新的默认值，避免从大屏缩回来又挤坏。
 */

const THRESHOLDS = { courses: 1280, pages: 1600 };
const KEYS = ['courses', 'pages', 'analysis'];

const shown = { courses: true, pages: true, analysis: true };
let drawer = null;
let lastRegime = '';
let started = false;

function regimeOf(width) {
  if (width >= 1600) return 'wide';
  if (width >= 1280) return 'medium';
  return 'compact';
}

function defaultsFor(width) {
  return { courses: width >= 1280, pages: width >= 1600, analysis: true };
}

function appRoot() {
  return document.querySelector('.app');
}

function paint() {
  const app = appRoot();
  if (!app) return;
  app.classList.toggle('hide-courses', !shown.courses);
  app.classList.toggle('hide-pages', !shown.pages);
  app.classList.toggle('hide-analysis', !shown.analysis);
  app.classList.toggle('drawer-courses', drawer === 'courses');
  app.classList.toggle('drawer-pages', drawer === 'pages');
  const scrim = document.getElementById('nav-scrim');
  if (scrim) scrim.hidden = !drawer;
  for (const btn of document.querySelectorAll('[data-view-toggle]')) {
    const key = btn.dataset.viewToggle;
    if (!KEYS.includes(key)) continue;
    btn.classList.toggle('is-on', Boolean(shown[key]));
    btn.setAttribute('aria-pressed', String(Boolean(shown[key])));
  }
}

function closeDrawer() {
  if (!drawer) return;
  shown[drawer] = false;
  drawer = null;
  paint();
}

function toggle(key) {
  if (!KEYS.includes(key)) return;
  if (key === 'analysis') {
    shown.analysis = !shown.analysis;
    // 隐藏讲解时如果焦点在右侧，收回顶栏，避免焦点留在 display:none 里。
    if (!shown.analysis && document.getElementById('analysis')?.contains(document.activeElement)) {
      document.querySelector('[data-view-toggle="analysis"]')?.focus();
    }
    paint();
    return;
  }
  const threshold = THRESHOLDS[key];
  // 抽屉 A 打开时点另一个原本就可见的面板 B：应该收起 A、回到正常分栏，
  // 而不是把被遮住的 B 也一起关掉。
  if (drawer && drawer !== key && shown[key]) {
    shown[drawer] = false;
    drawer = null;
    paint();
    return;
  }
  if (shown[key]) {
    shown[key] = false;
    if (drawer === key) drawer = null;
  } else {
    if (drawer && drawer !== key) shown[drawer] = false;
    shown[key] = true;
    drawer = window.innerWidth < threshold ? key : null;
  }
  paint();
}

/** 顶栏每次重绘时输出当前按态。 */
export function viewControlsHtml() {
  const meta = {
    courses: ['课程', '显示或隐藏左侧课程列表'],
    pages: ['缩略图', '显示或隐藏页面缩略图'],
    analysis: ['讲解', '显示或隐藏右侧讲解'],
  };
  return `<div class="view-controls" role="group" aria-label="阅读区域显示">
    ${KEYS.map(
      (key) => `<button type="button" class="btn sm ghost view-toggle ${shown[key] ? 'is-on' : ''}"
        data-view-toggle="${key}" aria-pressed="${shown[key] ? 'true' : 'false'}"
        aria-controls="${key === 'courses' ? 'sidebar' : key === 'pages' ? 'pagenav' : 'analysis'}"
        title="${meta[key][1]}">${meta[key][0]}</button>`,
    ).join('')}
  </div>`;
}

/** 顶栏 innerHTML 换新后重新绑事件；状态在模块里，不随 DOM 丢失。 */
export function bindViewControls() {
  for (const btn of document.querySelectorAll('[data-view-toggle]')) {
    btn.addEventListener('click', () => toggle(btn.dataset.viewToggle));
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
