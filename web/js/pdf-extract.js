/**
 * pdf-extract.js —— 基于 pdf.js (pdfjs-dist) 的 PDF 文本提取与页面渲染封装，零 npm 依赖。
 *
 * 加载策略：本地 vendor 副本优先，CDN 兜底
 *   1. `../vendor/pdfjs/pdf.min.mjs` —— 随项目分发的本地副本，即 `web/vendor/pdfjs/`。
 *      内网、离线、CDN 不可达时都能用，且无需改代码。
 *   2. `https://cdn.jsdelivr.net/npm/pdfjs-dist/<版本>/build/pdf.min.mjs`
 *   3. `https://unpkg.com/pdfjs-dist/<版本>/build/pdf.min.mjs`
 *   哪个来源先加载成功，`GlobalWorkerOptions.workerSrc` 就指向同一来源的 worker，保证版本一致。
 *
 * 离线内置（vendor）方法（文件名必须保持原名）：
 *   mkdir -p web/vendor/pdfjs
 *   curl -L -o web/vendor/pdfjs/pdf.min.mjs \
 *     https://cdn.jsdelivr.net/npm/pdfjs-dist/4.8.69/build/pdf.min.mjs
 *   curl -L -o web/vendor/pdfjs/pdf.worker.min.mjs \
 *     https://cdn.jsdelivr.net/npm/pdfjs-dist/4.8.69/build/pdf.worker.min.mjs
 *   注意：本地副本必须由 Web 服务器静态托管（server.js 需暴露 web/ 目录）；
 *   用 file:// 直接打开页面时，浏览器会因模块跨源策略拒绝加载本地 .mjs。
 */

/**
 * 使用的 pdfjs-dist 版本号；本地 vendor 路径与 CDN 地址都按它拼装。
 * @type {string}
 */
export const PDFJS_VERSION = '4.8.69';

/** 本地 vendor 入口（相对本模块解析 → `web/vendor/pdfjs/`）。 */
const LOCAL_MODULE_URL = new URL('../vendor/pdfjs/pdf.min.mjs', import.meta.url).href;
/** 本地 vendor 的 worker。 */
const LOCAL_WORKER_URL = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
/** jsDelivr 构建目录。 */
const JSDELIVR_BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/`;
/** unpkg 构建目录。 */
const UNPKG_BASE = `https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build/`;

/**
 * 依次尝试的来源；`id` 仅用于日志与错误提示。
 * @type {Array<{ id: string, module: string, worker: string }>}
 */
const PDFJS_SOURCES = [
  { id: 'local', module: LOCAL_MODULE_URL, worker: LOCAL_WORKER_URL },
  { id: 'jsdelivr', module: `${JSDELIVR_BASE}pdf.min.mjs`, worker: `${JSDELIVR_BASE}pdf.worker.min.mjs` },
  { id: 'unpkg', module: `${UNPKG_BASE}pdf.min.mjs`, worker: `${UNPKG_BASE}pdf.worker.min.mjs` },
];

/** @type {any | null} 已解析成功的 pdfjsLib 命名空间（记忆化）。 */
let pdfjsLib = null;
/** @type {{ id: string, module: string, worker: string } | null} 主库命中的来源，worker 与它保持一致。 */
let pdfjsSource = null;
/** @type {Promise<any> | null} 进行中的加载流程，避免并发重复加载。 */
let pdfjsLoading = null;

const Y_TOLERANCE = 2; // 换行阈值：基线 Y 差超过它即视为新行（PDF 用户空间单位）
const SPACE_GAP_RATIO = 0.25; // 词间距阈值：水平间隙超过 0.25 × 字号时补一个空格
const SPACE_RUN_RE = /[ \t\u00a0\u3000]+/g; // 连续空格/制表/NBSP/全角空格 → 单个半角空格

/**
 * 加载 pdf.js 主库（本地 vendor 副本优先，CDN 兜底）并配置 worker。结果被记忆化，
 * 重复调用不会重复发起请求。
 *
 * @returns {Promise<any>} pdfjsLib 命名空间（含 `getDocument`、`GlobalWorkerOptions`）。
 * @throws {Error} 三个来源全部失败时抛出，message 为中文排障提示。
 */
export async function getPdfjs() {
  if (pdfjsLib) return pdfjsLib;
  if (!pdfjsLoading) {
    pdfjsLoading = loadFirstAvailableSource().catch((error) => {
      pdfjsLoading = null; // 允许用户修好网络 / 放好 vendor 文件后重试
      throw error;
    });
  }
  return pdfjsLoading;
}

/** 依次尝试各来源，返回第一个成功的 pdfjsLib 命名空间。 */
async function loadFirstAvailableSource() {
  const failures = [];
  for (const source of PDFJS_SOURCES) {
    try {
      const lib = pickNamespace(await import(source.module));
      configureWorker(lib, source);
      pdfjsLib = lib;
      pdfjsSource = source;
      console.info(`[pdf-extract] pdf.js ${PDFJS_VERSION} 已从 ${pdfjsSource.id} 加载：${source.module}`);
      return lib;
    } catch (error) {
      failures.push({ source: source.id, message: describeError(error) });
      console.warn(`[pdf-extract] pdf.js 从 ${source.id} 加载失败，尝试下一个来源：`, error);
    }
  }
  throw new Error(buildLoadErrorMessage(failures));
}

/** 兼容不同构建的导出形态：优先命名空间本身，其次 default。 */
function pickNamespace(mod) {
  if (mod && typeof mod.getDocument === 'function') return mod;
  const fallback = mod && mod.default;
  if (fallback && typeof fallback.getDocument === 'function') return fallback;
  throw new Error('模块已加载，但没有导出 getDocument（可能不是 pdfjs-dist 的 build/pdf.min.mjs）');
}

/** 把 workerSrc 指向与命中的主库同源的 worker；失败不影响文本提取（pdf.js 会退回 fake worker）。 */
function configureWorker(lib, source) {
  try {
    if (lib && lib.GlobalWorkerOptions) {
      lib.GlobalWorkerOptions.workerSrc = source.worker;
    }
  } catch (error) {
    console.warn('[pdf-extract] 设置 pdf.js worker 失败，将回退到主线程 fake worker：', error);
  }
}

/** 组装中文的加载失败提示（含各来源的具体失败原因）。 */
function buildLoadErrorMessage(failures) {
  const detail = failures.map((f) => `  - ${f.source}: ${f.message}`).join('\n');
  return [
    `无法加载 pdf.js（pdfjs-dist@${PDFJS_VERSION}）：本地 vendor 副本与 CDN 来源全部失败。`,
    '请检查网络连接（确认能否访问 cdn.jsdelivr.net 或 unpkg.com，必要时配置代理），',
    '或手动下载 pdf.min.mjs 与 pdf.worker.min.mjs 放进本地 vendor 目录后刷新重试：',
    `  ${LOCAL_MODULE_URL}`,
    `  ${LOCAL_WORKER_URL}`,
    '（该目录即 web/vendor/pdfjs/ 的预期位置：与 web/ 同级的 vendor/pdfjs/。）',
    '失败详情：',
    detail,
  ].join('\n');
}

/** 把任意异常转成一行可读文本。 */
function describeError(error) {
  if (!error) return '未知错误';
  const name = error && error.name ? `${error.name}: ` : '';
  return `${name}${(error && error.message) || String(error)}`;
}

/**
 * 打开一个 PDF 文档。
 *
 * @param {string} url PDF 地址（同源相对路径或允许 CORS 的绝对地址）。
 * @returns {Promise<{ doc: object, pageCount: number }>} 文档代理对象与总页数。
 */
export async function loadPdf(url) {
  const pdfjsLib = await getPdfjs();
  const doc = await pdfjsLib.getDocument({ url }).promise;
  return { doc, pageCount: doc.numPages };
}

/** 读取 item.transform 的第 index 个分量（4 = X，5 = Y，2/3 = 字体缩放分量）。 */
function transformValue(item, index) {
  const t = item && item.transform;
  if (!t || t.length <= index) return 0;
  const value = Number(t[index]);
  return Number.isFinite(value) ? value : 0;
}

/** 由变换矩阵近似字号：`hypot(transform[2], transform[3])`，无法判断时为 0。 */
function fontSizeOf(item) {
  const size = Math.hypot(transformValue(item, 2), transformValue(item, 3));
  return Number.isFinite(size) && size > 0 ? size : 0;
}

/**
 * 估算行内条目的右端 X：优先用 pdf.js 的 width，缺失时按字符宽度粗算
 * （CJK 按 1 个字号宽，其余按 0.5 个字号宽）。
 */
function estimatedEndX(item) {
  if (item.width > 0) return item.x + item.width;
  const size = item.size > 0 ? item.size : 8;
  let wide = 0;
  for (const ch of item.str) {
    if ((ch.codePointAt(0) || 0) > 0x2e80) wide += 1;
  }
  const narrow = Math.max(0, item.str.length - wide);
  return item.x + size * (wide + narrow * 0.5);
}

/**
 * 同一行相邻两项是否需要补空格。仅在三种情况下补：前一项以空白结尾、
 * 当前项以空白开头、水平间隙 > 0.25 倍字号；否则直接拼接，避免把 CJK 拆成逐字空格。
 */
function needsSpaceBetween(prev, cur) {
  if (/\s$/.test(prev.str)) return true;
  if (/^\s/.test(cur.str)) return true;
  const size = cur.size > 0 ? cur.size : prev.size;
  const gap = cur.x - estimatedEndX(prev);
  if (size > 0) return gap > SPACE_GAP_RATIO * size;
  return gap > 1; // 字号未知时的保守兜底（PDF 用户空间单位）
}

/** 把同一行条目按 X 升序（稳定排序）拼接；只在本行内排序，不影响跨行阅读顺序。 */
function joinLineItems(items) {
  if (items.length === 0) return '';
  const ordered = items.slice().sort((a, b) => a.x - b.x);
  let out = ordered[0].str;
  let prev = ordered[0];
  for (let i = 1; i < ordered.length; i += 1) {
    const cur = ordered[i];
    if (needsSpaceBetween(prev, cur)) out += ' ';
    out += cur.str;
    prev = cur;
  }
  return out;
}

/**
 * 把一页的 TextContent 还原成可读文本：按 Y 坐标（及上一项的 hasEOL）分行，
 * 行内按 X 排序并按“词间隙”规则决定是否补空格，最后去空行、归一化空格。
 * @param {any} textContent `page.getTextContent()` 的结果
 * @returns {string} 该页文本
 */
function buildPageText(textContent) {
  const items = Array.isArray(textContent && textContent.items) ? textContent.items : [];
  const lines = [];
  let line = [];
  let prevRaw = null; // 上一个被处理的原始 item（用于 hasEOL）
  let prevMeta = null; // 当前行最后一个可见 item 的坐标（用于换行判断）

  const flushLine = () => {
    if (line.length > 0) {
      lines.push(line);
      line = [];
    }
  };

  for (const raw of items) {
    if (!raw) continue;
    const str = typeof raw.str === 'string' ? raw.str : '';
    const x = transformValue(raw, 4);
    const y = transformValue(raw, 5);

    // 换行：Y 跳动超过容差，或上一项自带 hasEOL
    const yChanged = prevMeta !== null && Math.abs(y - prevMeta.y) > Y_TOLERANCE;
    const eolBefore = prevRaw !== null && prevRaw.hasEOL === true;
    if (prevMeta !== null && (yChanged || eolBefore)) {
      flushLine();
      prevMeta = null;
    }

    if (str.length > 0) {
      const width = Number(raw.width);
      line.push({
        str,
        x,
        size: fontSizeOf(raw),
        width: Number.isFinite(width) && width > 0 ? width : 0,
      });
      prevMeta = { x, y };
    }
    prevRaw = raw; // 空字符串 item 也要传递 hasEOL 信号
  }
  flushLine();

  return lines
    .map(joinLineItems)
    .map((text) => text.replace(SPACE_RUN_RE, ' ').trim())
    .filter((text) => text.length > 0)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

/**
 * 提取整份 PDF 每一页的文本。单页失败只告警不抛出，该页文本留空，
 * 保证一页损坏不会中断整份课件导入。
 *
 * @param {object} doc `loadPdf()` 返回的 doc（pdf.js PDFDocumentProxy）。
 * @param {(done: number, total: number) => void} [onProgress] 每完成一页回调一次。
 * @returns {Promise<Array<{ index: number, label: string, text: string, width: number, height: number }>>}
 *          按页顺序排列；`index` 从 0 开始，`label` 形如 `Page 3`，`width`/`height` 为 scale=1 的 CSS 像素。
 */
export async function extractAllPages(doc, onProgress) {
  const total = Math.max(0, Number(doc && doc.numPages) || 0);
  const pages = [];

  for (let n = 1; n <= total; n += 1) {
    const entry = { index: n - 1, label: `Page ${n}`, text: '', width: 0, height: 0 };
    let page = null;
    try {
      page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      entry.width = Math.round(viewport.width);
      entry.height = Math.round(viewport.height);
      entry.text = buildPageText(await page.getTextContent());
    } catch (error) {
      // 单页失败不中断整份导入：告警 + 空文本继续
      console.warn(`[pdf-extract] 第 ${n} 页文本提取失败，已按空文本继续：`, error);
    } finally {
      try {
        await page?.cleanup?.(); // 及时释放页面资源，控制内存占用
      } catch (error) {
        /* 清理失败无关紧要 */
      }
    }

    pages.push(entry);
    try {
      onProgress?.(n, total);
    } catch (error) {
      console.warn('[pdf-extract] onProgress 回调抛错，已忽略：', error);
    }
  }

  return pages;
}

/** @type {WeakMap<HTMLCanvasElement, any>} canvas → 最近一次渲染任务，供重入时取消。 */
const renderTasks = new WeakMap();

/** 取消同一 canvas 上仍在进行的渲染并等它真正结束，避免 pdf.js 报“同一 canvas 并发 render”。 */
async function cancelPreviousRender(canvas) {
  const task = renderTasks.get(canvas);
  if (!task) return;
  renderTasks.delete(canvas);
  try {
    task.cancel();
  } catch (error) {
    // 已完成的渲染任务再取消会抛错，属预期情况，忽略
  }
  try {
    await task.promise;
  } catch (error) {
    // RenderingCancelledException：正常的取消流程
  }
}

/**
 * 把第 `pageIndex` 页（0 基）渲染到 canvas，并按 devicePixelRatio 适配高分屏：
 * backing store 用 `scale × dpr`，CSS 尺寸用 `scale`，因此既不模糊也不会被放大。
 *
 * @param {object} doc `loadPdf()` 返回的 doc。
 * @param {number} pageIndex 页下标，从 0 开始。
 * @param {HTMLCanvasElement} canvas 目标画布。
 * @param {number} [scale] 缩放倍率；非正数或非法时取默认值 1.5。
 * @returns {Promise<{ width: number, height: number }>} CSS 像素尺寸（已取整）。
 */
export async function renderPage(doc, pageIndex, canvas, scale) {
  if (!doc) throw new Error('renderPage: 缺少已加载的 PDF 文档');
  if (!canvas) throw new Error('renderPage: 缺少目标 canvas 元素');

  const requested = Number(scale);
  const effectiveScale = Number.isFinite(requested) && requested > 0 ? requested : 1.5;

  await cancelPreviousRender(canvas);

  const page = await doc.getPage(pageIndex + 1);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssViewport = page.getViewport({ scale: effectiveScale });
  const scaledViewport = page.getViewport({ scale: effectiveScale * dpr });
  const cssWidth = Math.round(cssViewport.width);
  const cssHeight = Math.round(cssViewport.height);

  canvas.width = Math.round(scaledViewport.width);
  canvas.height = Math.round(scaledViewport.height);
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('renderPage: 无法获取 canvas 的 2D 上下文');

  // 这里不调用 page.cleanup()：同一页可能因缩放被反复渲染，
  // 页面资源由 extractAllPages 的逐页 cleanup 与收尾的 closePdf 统一释放。
  const task = page.render({ canvasContext: ctx, viewport: scaledViewport });
  renderTasks.set(canvas, task);
  await task.promise;

  return { width: cssWidth, height: cssHeight };
}

/**
 * 释放已加载的文档（含 worker 侧资源）。可安全重复调用。
 *
 * @param {object} doc `loadPdf()` 返回的 doc。
 * @returns {Promise<void>}
 */
export async function closePdf(doc) {
  try {
    await doc?.destroy?.();
  } catch (error) {
    console.warn('[pdf-extract] 销毁 PDF 文档时出错，已忽略：', error);
  }
}
