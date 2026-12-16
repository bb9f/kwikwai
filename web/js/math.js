/**
 * web/js/math.js —— LaTeX 公式渲染（KaTeX）。
 *
 * ══════════════════════════════════════════════════════════════════
 * 为什么这里破例引入了 KaTeX
 * ══════════════════════════════════════════════════════════════════
 * 早先的计划里明确否掉了 KaTeX，理由是"中文字体与体积问题，收益不成比例"。
 * 那是错的：模型在讲解与公式字段里输出的就是 LaTeX（`$H\times W$`、
 * `$k^2 C_{in} C_{out}$`），当纯文本显示等于**用户看到一堆美元符号**。
 * 对一个讲公式的课件工具来说，这是硬伤，不是"锦上添花"。
 *
 * 加载策略与 web/js/pdf-extract.js 保持一致：**本地 vendor 优先，CDN 兜底**。
 *   - 离线内置：把 katex.min.js / katex.min.css / fonts/ 放到 web/vendor/katex/
 *   - 否则依次尝试 jsDelivr、unpkg
 * 两者都失败时**不报错、不阻塞**：公式保持原始 LaTeX 文本（也就是现在这样），
 * 其余功能完全不受影响。
 *
 * 渲染时机：本模块在 DOM 已经插入之后才工作 —— 它遍历文本节点，
 * 把 `$...$` / `$$...$$` 替换成 KaTeX 生成的节点。所以调用方必须在
 * innerHTML 赋值**之后**调用 renderMathIn(el)。
 */
export const KATEX_VERSION = '0.16.11';

/** 本地 vendor 目录（与 pdf.js 同样的约定）。 */
const LOCAL_BASE = new URL('../vendor/katex/', import.meta.url).href;

const SOURCES = [
  { id: 'local', base: LOCAL_BASE },
  { id: 'jsdelivr', base: `https://cdn.jsdelivr.net/npm/katex@${KATEX_VERSION}/dist/` },
  { id: 'unpkg', base: `https://unpkg.com/katex@${KATEX_VERSION}/dist/` },
];

/** @type {any|null} 已加载的 katex 命名空间 */
let katex = null;
/** @type {Promise<any>|null} 进行中的加载，避免并发重复加载 */
let loading = null;
/** 加载最终失败的标记，失败后不再反复重试 */
let failed = false;

/** 等 KaTeX 就绪但还没渲染的容器。 */
const pending = new Set();

function injectCss(href) {
  if (document.querySelector('link[data-katex-css]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.dataset.katexCss = '1';
  document.head.append(link);
}

function injectScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error(`无法加载 ${src}`));
    document.head.append(el);
  });
}

async function loadFrom(source) {
  injectCss(`${source.base}katex.min.css`);
  // 用 UMD 构建（挂到 window.katex）而不是 ESM：UMD 在所有浏览器上都稳，
  // 且不需要关心不同版本的模块文件名差异。
  await injectScript(`${source.base}katex.min.js`);
  if (!window.katex || typeof window.katex.renderToString !== 'function') {
    throw new Error('脚本已加载但未导出 katex');
  }
  return window.katex;
}

/** 加载 KaTeX（记忆化）。失败时返回 null，调用方据此保持原文。 */
export function ensureKatex() {
  if (katex) return Promise.resolve(katex);
  if (failed) return Promise.resolve(null);
  if (loading) return loading;

  loading = (async () => {
    for (const source of SOURCES) {
      try {
        katex = await loadFrom(source);
        return katex;
      } catch {
        /* 换下一个来源 */
      }
    }
    failed = true;
    console.warn('[math] KaTeX 未能加载（本地 vendor 与两处 CDN 都失败），公式将按原始 LaTeX 文本显示。');
    return null;
  })();

  return loading;
}

/**
 * 数学定界符。四种都要认：
 *   $$...$$  行间（Markdown 惯用）
 *   \[...\]  行间（LaTeX 惯用）
 *   $...$    行内（Markdown 惯用）
 *   \(...\)  行内（LaTeX 惯用）
 *
 * 为什么四种都认：提示词只规定了 `formulas[].latex` **不带**定界符，却没规定
 * explanation 正文里用哪种。模型完全可能按 LaTeX 习惯输出 `\(...\)`，
 * 那时若只认 `$`，公式就一点都渲染不出来 —— 整套公式支持等于白做。
 *
 * 行间形式排在前面，避免 `$$x$$` 被 `$...$` 抢先匹配成空内容。
 * 注意 `$` 的行内形式不跨行，否则一段话里的两个美元符号会把整段吃掉。
 */
const MATH_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)/g;

const KATEX_OPTS = { errorColor: 'inherit', output: 'html', strict: false };

/** 某个 \\xxx 是否是 KaTeX 认识的命令（结果缓存）。 */
const knownCmd = new Map();
function isKnownCommand(cmd) {
  if (knownCmd.has(cmd)) return knownCmd.get(cmd);
  let ok = true;
  try {
    katex.renderToString(`${cmd}{x}{x}`, { ...KATEX_OPTS, throwOnError: true });
  } catch (err) {
    ok = !/Undefined control sequence/i.test(String(err?.message ?? err));
  }
  knownCmd.set(cmd, ok);
  return ok;
}

/**
 * 修复模型输出里**字面的 \\n**（本该是换行，却写成了反斜杠 + n）。
 * 不能一刀切地删：\\nu、\\neq、\\nabla 都是合法命令。只替换 KaTeX 不认识的 \\n…。
 */
function fixLiteralNewlines(latex) {
  return latex.replace(/(?<!\\)\\n([a-zA-Z]*)/g, (m, letters) =>
    letters && isKnownCommand(`\\n${letters}`) ? m : ` ${letters}`,
  );
}

function render(latex, displayMode) {
  try {
    // 先严格渲染一次；失败再修常见毛病重试；仍失败才退回"显示带红色标记的原文"
    try {
      return katex.renderToString(latex, { ...KATEX_OPTS, displayMode, throwOnError: true });
    } catch {
      const fixed = fixLiteralNewlines(latex).replace(/\s+/g, ' ').trim();
      return katex.renderToString(fixed, { ...KATEX_OPTS, displayMode, throwOnError: false });
    }
  } catch {
    return null;
  }
}

/**
 * 把一段 LaTeX（不含定界符）渲染成 HTML 字符串，供导出讲义等需要静态 HTML 的地方用。
 * 必须先 await ensureKatex()；KaTeX 没加载或渲染失败时返回 null。
 */
export function renderTex(latex, displayMode = false) {
  return katex ? render(latex, displayMode) : null;
}

/** 把一个文本节点里的公式就地替换掉。 */
function replaceInTextNode(node) {
  const text = node.nodeValue ?? '';
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) return;

  MATH_RE.lastIndex = 0;
  if (!MATH_RE.test(text)) return;
  MATH_RE.lastIndex = 0;

  const frag = document.createDocumentFragment();
  let last = 0;
  let match;
  while ((match = MATH_RE.exec(text)) !== null) {
    // 四个捕获组里只有一个会有值；前两个是行间形式
    const display = match[1] !== undefined || match[2] !== undefined;
    const latex = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? '').trim();
    if (!latex) continue; // 空的定界符对，跳过

    const html = render(latex, display);
    if (html === null) continue; // 渲染失败就保留原样

    if (match.index > last) frag.append(document.createTextNode(text.slice(last, match.index)));
    const span = document.createElement('span');
    span.className = display ? 'math math-display' : 'math math-inline';
    span.innerHTML = html;
    frag.append(span);
    last = match.index + match[0].length;
  }
  if (last === 0) return; // 一个都没换成
  if (last < text.length) frag.append(document.createTextNode(text.slice(last)));
  node.parentNode?.replaceChild(frag, node);
}

/** 真正的渲染动作：先处理显式标了 data-latex 的块，再扫文本节点。 */
function applyTo(root) {
  if (!katex || !root) return;

  // 公式区块（分析面板的「公式」Tab 用 data-latex 标记，保证整块按 display 模式渲染）
  for (const el of root.querySelectorAll('[data-latex]')) {
    if (el.dataset.mathDone === '1') continue;
    const html = render(el.dataset.latex, true);
    if (html) {
      el.innerHTML = html;
      el.dataset.mathDone = '1';
    }
  }

  // 正文里行内/行间的 $...$。用 TreeWalker 逐文本节点处理 ——
  // 只在一个文本节点内部匹配，天然不会跨元素边界吃掉标签。
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const targets = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    // \\[…\\] 与 \\(…\\) 不含 $，以前这里只找 $，这两种写法永远不会被渲染
    const v = n.nodeValue;
    if (v && (v.includes('$') || v.includes('\\[') || v.includes('\\('))) targets.push(n);
  }
  for (const node of targets) {
    // 已经在 KaTeX 输出内部的文本不要动
    if (node.parentElement?.closest('.katex, .math')) continue;
    replaceInTextNode(node);
  }
}

/**
 * 渲染某个容器内的全部公式。
 * 若 KaTeX 尚未就绪，会把容器记下来，加载完成后补渲染 —— 调用方不必 await。
 */
export function renderMathIn(root) {
  if (!root) return;
  if (katex) {
    applyTo(root);
    return;
  }
  pending.add(root);
  if (failed) {
    pending.clear();
    return;
  }
  ensureKatex().then((lib) => {
    if (!lib) {
      pending.clear();
      return;
    }
    for (const el of pending) {
      if (el.isConnected) applyTo(el);
    }
    pending.clear();
  });
}
