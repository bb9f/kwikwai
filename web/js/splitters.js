/**
 * web/js/splitters.js —— 分隔线拖拽调宽 / 调高，并把尺寸持久化。
 *
 * ══════════════════════════════════════════════════════════════════
 * 职责划分（这一版结构的关键）：**CSS 管默认值，JS 只管用户改过的值**
 * ══════════════════════════════════════════════════════════════════
 * 踩过两个坑，都源于"谁说了算"没定清楚：
 *
 * 坑 1：把尺寸写成内联变量后，**内联样式优先级高于媒体查询** ——
 *       窄屏的降级规则被永久盖掉，换小窗口后布局直接溢出。
 * 坑 2：更隐蔽 —— 如果**每个**尺寸都写成内联变量，那么
 *       `@media (max-width:1500px)` / `(max-width:1180px)` 里那些"把分栏改小"
 *       的规则就**全是死代码**。实测：1366 宽下课程树仍是 300、分析仍是 560，
 *       再加上导航 132，一共吃掉 992px，只剩 374px 给页面图。
 *
 * 所以约定：
 *   - `saved` 里**只存用户真正拖过/设过的项**；没存过的项一律**移除内联变量**，
 *     让样式表（含媒体查询）决定它的值。默认值只写在 app.css 一处。
 *   - 窄屏（≤980）时清空**全部**内联变量，整体交给媒体查询的堆叠布局。
 *   - 任何改变窗口尺寸的路径都必须经过 applyLayout()，这样降级永远可靠。
 *
 * 另一个必须做的事：拖出来的值要**按视口夹紧**。用户先在 2560 宽下把分析栏拖到 700px，
 * 之后换到 1200 宽的窗口，若不夹紧就会把查看器压到不可用。
 */
/**
 * 存储键**带版本号**。尺寸项的含义一变就必须换键，否则旧值会被套到新位置上
 * （例如把 560px 的栏宽当成横条高度），布局直接坏掉。
 *   v3 → v4（2026-11-25）：讲解与追问互换位置，尺寸项改为位置名 right / bottom。
 */
const STORAGE_KEY = 'forlecture.layout.v4';

/** 低于这个宽度就放弃拖拽、改用媒体查询定义的堆叠布局。 */
const NARROW_BREAKPOINT = 980;

/**
 * sign 的含义：拖动分隔线时，位移与该项尺寸的方向关系。
 *   +1 = 向右/下拖，该项变大（分隔线在它后面）
 *   -1 = 向右/下拖，该项变小（分隔线在它前面）
 *
 * min / max 由 JS 负责（拖拽时夹紧用）；**默认值不在这里，在 app.css 的 :root**。
 */
const SPECS = {
  courses: {
    varName: '--w-courses',
    measure: '#sidebar',
    axis: 'x',
    sign: 1,
    min: 150,
    max: (vw) => Math.round(vw * 0.34),
    label: '课程树',
  },
  pagenav: {
    varName: '--w-pagenav',
    measure: '#pagenav',
    axis: 'x',
    sign: 1,
    min: 90,
    max: () => 280,
    label: '页面导航',
  },
  right: {
    // 右侧通高竖栏（现在放讲解）
    varName: '--w-right',
    measure: '#analysis',
    axis: 'x',
    sign: -1,
    // 下限 340：再窄，讲解里的表格与公式就挤得没法读了。
    /*
     * 上限 0.45vw：讲解需要比追问更宽的栏，但仍要给课程树与页面导航留出余量，
     * 1280 宽的窗口里上限约 576px，查看器列仍有约 330px 可用。
     */
    min: 340,
    max: (vw) => Math.round(vw * 0.45),
    label: '讲解',
  },
  bottom: {
    // 课件下方横条（现在放追问）
    varName: '--h-bottom',
    measure: '#chat',
    axis: 'y',
    sign: -1,
    min: 140,
    /*
     * 上限 0.55vh —— **为了保证页面图始终完整可见**：查看器列要同时容纳
     * 「页头 + 页面区 + 内边距」，横条再高，页面区会被挤到冒出滚动条。
     */
    max: (vw, vh) => Math.round(vh * 0.55),
    label: '追问',
  },
};

/** @type {Record<string, number>} 只存用户显式设过的项 */
let saved = load();

function load() {
  const out = {};
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    for (const key of Object.keys(SPECS)) {
      const v = Number(raw?.[key]);
      if (Number.isFinite(v) && v > 0) out[key] = v;
    }
  } catch {
    /* 存储损坏就当没有覆盖过，不要因此让整个应用起不来 */
  }
  return out;
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {
    /* 隐私模式下写不了，忽略即可，本次会话内仍然生效 */
  }
}

function clampValue(key, value) {
  const spec = SPECS[key];
  const max = Math.max(spec.min, spec.max(window.innerWidth, window.innerHeight));
  return Math.round(Math.min(Math.max(Number(value) || spec.min, spec.min), max));
}

/**
 * 读样式表里该变量的当前计算值（会带上媒体查询的效果）。
 *
 * 变量值是 clamp(…) 这类表达式时 parseFloat 得到 NaN —— 以前这里返回 0，
 * 于是第一次拖下方横条时起点被当成 0，横条瞬间缩到最小值。
 * 现在退回去**量元素的实际尺寸**，起点就是用户眼前看到的大小。
 */
function cssSize(key) {
  const spec = SPECS[key];
  const raw = getComputedStyle(document.documentElement).getPropertyValue(spec.varName);
  const n = Number.parseFloat(raw);
  if (Number.isFinite(n)) return n;
  const el = spec.measure ? document.querySelector(spec.measure) : null;
  if (!el) return 0;
  const rect = el.getBoundingClientRect();
  return spec.axis === 'x' ? rect.width : rect.height;
}

export function isNarrow() {
  return window.innerWidth <= NARROW_BREAKPOINT;
}

/** 把当前尺寸同步到 role="separator" 的 ARIA 值上，读屏和键盘用户能知道现在多宽/多高。 */
function updateSeparatorAria() {
  for (const el of document.querySelectorAll('[data-resize]')) {
    const key = el.dataset.resize;
    const spec = SPECS[key];
    if (!spec) continue;
    const min = spec.min;
    const max = Math.max(min, spec.max(window.innerWidth, window.innerHeight));
    const now = getLayoutSize(key);
    el.setAttribute('aria-valuemin', String(min));
    el.setAttribute('aria-valuemax', String(max));
    el.setAttribute('aria-valuenow', String(Math.min(max, Math.max(min, now))));
  }
}

/** 追问展开/收起等改变实际高度但不经过 applyLayout 时，由调用方触发刷新。 */
export function refreshSeparatorAria() {
  updateSeparatorAria();
}

/** 把用户覆盖过的尺寸写成内联变量；其余项一律清空，交回给样式表。 */
export function applyLayout() {
  const root = document.documentElement;
  if (isNarrow()) {
    // 窄屏用堆叠布局，任何固定像素宽度都会溢出
    for (const spec of Object.values(SPECS)) root.style.removeProperty(spec.varName);
    document.body.dataset.layout = 'stacked';
    updateSeparatorAria();
    return;
  }
  document.body.dataset.layout = 'wide';
  for (const [key, spec] of Object.entries(SPECS)) {
    if (saved[key] === undefined) {
      root.style.removeProperty(spec.varName); // 没拖过 → 让 CSS / 媒体查询说了算
      continue;
    }
    root.style.setProperty(spec.varName, `${clampValue(key, saved[key])}px`);
  }
  updateSeparatorAria();
}

/** 当前生效的尺寸（用户覆盖过的取覆盖值，其余取样式表计算值）。 */
export function getLayoutSize(key) {
  if (!SPECS[key]) return 0;
  return saved[key] === undefined ? Math.round(cssSize(key)) : clampValue(key, saved[key]);
}

export function layoutSnapshot() {
  const out = {};
  for (const key of Object.keys(SPECS)) out[key] = getLayoutSize(key);
  return out;
}

/**
 * 直接设置某一项的尺寸 —— 供界面上的「加高 / 还原」这类按钮使用。
 * 刻意与拖拽走同一条通道（夹紧 → 写内联变量 → 持久化）。
 */
export function setLayoutSize(key, value) {
  if (!SPECS[key]) return 0;
  saved[key] = clampValue(key, value);
  save();
  applyLayout();
  return saved[key];
}

/** 清除所有用户覆盖，回到样式表定义的（响应式）默认值。 */
export function resetLayout() {
  saved = {};
  save();
  applyLayout();
  return layoutSnapshot();
}

/**
 * 接上所有 [data-resize] 把手。把手是静态 DOM，调用一次即可。
 */
export function initSplitters() {
  for (const el of document.querySelectorAll('[data-resize]')) {
    const key = el.dataset.resize;
    const spec = SPECS[key];
    if (!spec) continue;

    el.addEventListener('pointerdown', (e) => {
      if (isNarrow()) return; // 窄屏禁用拖拽
      e.preventDefault();
      // 捕获指针：拖到元素外甚至窗口外也不会丢事件
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* 某些环境不支持，退化为普通事件流 */
      }
      el.classList.add('dragging');
      document.body.classList.add('dragging', spec.axis === 'x' ? 'dragging-col' : 'dragging-row');

      const startPos = spec.axis === 'x' ? e.clientX : e.clientY;
      const startValue = getLayoutSize(key); // 没覆盖过时从样式表取值，滑动不会跳变

      const onMove = (ev) => {
        const now = spec.axis === 'x' ? ev.clientX : ev.clientY;
        const next = clampValue(key, startValue + (now - startPos) * spec.sign);
        saved[key] = next;
        document.documentElement.style.setProperty(spec.varName, `${next}px`);
        updateSeparatorAria();
      };

      const onUp = () => {
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
        el.classList.remove('dragging');
        document.body.classList.remove('dragging', 'dragging-col', 'dragging-row');
        save();
      };

      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    });

    // 双击复位该项：清除覆盖即回到样式表的响应式默认值
    el.addEventListener('dblclick', () => {
      delete saved[key];
      save();
      applyLayout();
    });

    // 键盘：聚焦把手后用方向键微调，Shift 加速；Home/End 到最小/最大。
    el.addEventListener('keydown', (e) => {
      if (isNarrow()) return;
      const vertical = spec.axis === 'x';
      const forward = vertical ? 'ArrowRight' : 'ArrowDown';
      const backward = vertical ? 'ArrowLeft' : 'ArrowUp';
      let delta = 0;
      const step = e.shiftKey ? 40 : 16;
      if (e.key === forward) delta = 1;
      else if (e.key === backward) delta = -1;
      else if (e.key === 'Home') delta = -Infinity;
      else if (e.key === 'End') delta = Infinity;
      else return;
      e.preventDefault();
      const max = Math.max(spec.min, spec.max(window.innerWidth, window.innerHeight));
      const next =
        delta === -Infinity
          ? spec.min
          : delta === Infinity
            ? max
            : getLayoutSize(key) + spec.sign * delta * step;
      setLayoutSize(key, next);
    });
  }

  // 换窗口尺寸时重新夹紧与降级。加一点防抖，避免拖动窗口过程中反复重排。
  let timer = null;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => applyLayout(), 120);
  });

  applyLayout();
}
