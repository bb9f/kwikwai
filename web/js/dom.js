/**
 * web/js/dom.js —— 极小的 DOM 工具。
 *
 * 没有框架，所以转义必须手工做：所有拼接进 innerHTML 的用户数据
 * （课程名、课件名、页面文本、模型输出）都要过 escapeHtml，否则课件标题里
 * 一个 `<` 就能把界面结构搞坏 —— 而课件标题恰恰是用户可控的。
 */

export const $ = (id) => document.getElementById(id);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** 转义为 HTML 文本。 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 转义为 HTML 属性值（比 escapeHtml 更严格，只留下真正安全的字符用途）。 */
export function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

/** 创建元素并可选地设置属性与子节点。 */
export function h(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'dataset') {
      Object.assign(node.dataset, value);
    } else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** 触发一次文件选择。返回选中的 File（取消则 resolve(null)）。 */
export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.display = 'none';
    // 用 change 而不是 input，取消选择时不会触发 change
    input.addEventListener('change', () => {
      const file = input.files?.[0] ?? null;
      input.remove();
      resolve(file);
    });
    document.body.append(input);
    input.click();
  });
}

/** 把字节数格式化成人看的大小。 */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 行内标记替换。**输入必须是已经 escapeHtml 过的文本** —— 否则会二次转义。
 * 这也是它不导出的原因：外部只该用 renderInline()。
 */
function applyInlineMarkup(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
}

// ═══════════════════════════════════════════════════════ 公式保护
//
// 为什么要在 Markdown 之前先把公式"藏起来"：
//   1. renderMarkdown 是**逐行**处理的，每行一个 <p>。跨行的 $$…$$ 会被拆进几个段落，
//      开头和结尾的 $$ 落在不同的文本节点里，math.js 永远配不上对 —— 公式原样露出。
//   2. 公式里的 * 会被当成斜体、| 会被当成表格分隔符，公式被拆坏。
// 做法：先把每段公式换成一个不含任何 Markdown 符号的占位符，Markdown 处理完再把**原文**放回去。
// 放回去的公式原文落在同一个文本节点里，math.js 就能正常渲染。

const MATH_SRC_RE = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$\n]+?\$/g;
// 占位符用 Unicode 私用区字符：markdown-it 会把 \u0000 替换成 \uFFFD（CommonMark 的安全规定），私用区字符则原样保留
const TOKEN = (i) => `\uE000${i}\uE001`;
const TOKEN_RE = /\uE000(\d+)\uE001/g;

/** 行间公式末尾误带的句末标点直接去掉：行间公式自成一块，标点在公式里排得很怪，挪出来又会孤零零占一行。 */
function tidyMath(src) {
  const m = src.match(/^(\$\$|\\\[)([\s\S]*?)[。，、；：！？,.;:]*\s*(\$\$|\\\])$/);
  if (!m) return { src, tail: '' };
  return { src: `${m[1]}${m[2].trimEnd()}${m[3]}`, tail: '' };
}

/**
 * 把公式换成占位符。返回替换后的文本，以及把占位符还原成"已转义的公式原文"的函数。
 * 代码块（```…```）里的内容不动。
 */
function protectMath(text) {
  const saved = [];
  const parts = String(text ?? '').split(/(```[\s\S]*?(?:```|$))/);
  const replaced = parts
    .map((part, i) => {
      if (i % 2 === 1) return part; // 代码块原样
      return part.replace(MATH_SRC_RE, (m) => {
        const { src, tail } = tidyMath(m);
        saved.push(src);
        return TOKEN(saved.length - 1) + tail;
      });
    })
    .join('');
  const restore = (html) => html.replace(TOKEN_RE, (_, i) => escapeHtml(saved[Number(i)] ?? ''));
  return { text: replaced, restore };
}

// ───────────────────────────────────────────── 粗体保护（CJK 标点边界）
//
// CommonMark 对 ** 的收尾有“左右侧翼”判断：当粗体以全角括号、引号等标点结尾，
// 后面又直接跟中文时，例如 **弱平稳性（weak stationarity）**的正式定义，
// markdown-it 会认为后面的 ** 不是合法收尾，于是把星号原样吐出来。
// 模型讲解里这种写法非常常见。这里只在 Markdown 之前把已配对的粗体片段收成占位符，
// 渲染完再用同一套转义 / inline 规则还原成 <strong>。围栏和行内代码不参与。
const STRONG_TOKEN = (i) => `\uE100${i}\uE101`;
const STRONG_TOKEN_RE = /\uE100(\d+)\uE101/g;

function protectStrong(text) {
  const saved = [];
  let inFence = false;
  const lines = String(text ?? '').split('\n').map((line) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    // 行内代码里的星号是代码内容，不能被当成粗体标记。
    return line
      .split(/(`+[^`]*?`+)/g)
      .map((segment, i) =>
        i % 2 === 1
          ? segment
          : segment.replace(/\*\*([^\n]*?\S)\*\*/g, (_m, inner) => {
              saved.push(inner);
              return STRONG_TOKEN(saved.length - 1);
            }),
      )
      .join('');
  });
  return { text: lines.join('\n'), saved };
}

function restoreStrong(html, saved, restoreMath) {
  if (!saved.length) return html;
  const md = getMarkdownIt();
  return html.replace(STRONG_TOKEN_RE, (_m, index) => {
    const inner = saved[Number(index)] ?? '';
    // 内部仍交给 markdown-it 做行内解析：HTML 会被转义，数学占位符随后还原。
    const innerHtml = md ? md.renderInline(inner) : applyInlineMarkup(escapeHtml(inner));
    return `<strong>${restoreMath(innerHtml)}</strong>`;
  });
}

/**
 * 单段行内 Markdown：粗体、斜体、行内代码。会先转义。
 *
 * 用于**不适合包块元素**的地方：表格单元格、一句话总结、要点条目。
 * 这些位置如果用 renderMarkdown，会塞进 <p> 造成额外的块间距，
 * 表格里尤其难看。
 *
 * 公式不在这里处理 —— `$...$` 原样留给 math.js 的 renderMathIn()，
 * 它在 DOM 插入之后遍历文本节点做替换。
 */
export function renderInline(text) {
  const { text: safe, restore } = protectMath(text);
  const strong = protectStrong(safe);
  const md = getMarkdownIt();
  const html = md ? md.renderInline(strong.text) : applyInlineMarkup(escapeHtml(strong.text));
  return restoreStrong(restore(html), strong.saved, restore);
}

// ═══════════════════════════════════════════════════════ markdown-it
//
// 2026-11-25 起 Markdown 交给 markdown-it（web/vendor/markdown-it/，本地文件，不走网络）。
// 原来的手写渲染器逐行处理，编号列表被打断就从 1 重新开始、嵌套列表被压平、
// 不认分隔线、单个换行会拆成两段 —— v0.9 讲解结构一复杂，这些问题全都暴露出来。
// 手写版保留为 renderMarkdownCore()，只在 markdown-it 没加载成功时兜底。
//
// 安全：html:false —— 模型输出里的任何 HTML 都按文本转义，不会被当成标签执行；
// markdown-it 自带的 validateLink 会拦掉 javascript: 之类的链接。

let mdInstance;

function getMarkdownIt() {
  if (mdInstance !== undefined) return mdInstance;
  const factory = typeof window !== 'undefined' ? window.markdownit : undefined;
  if (typeof factory !== 'function') {
    console.warn('[markdown] markdown-it 未加载，退回内置的简易渲染器。');
    mdInstance = null;
    return null;
  }
  const md = factory({ html: false, linkify: false, typographer: false, breaks: true });
  // 缩进 4 格的段落不当成代码块：模型常用缩进做续行，被当成代码会整段变等宽字
  md.disable('code');

  // 标题整体下移两级（# → h3），和原渲染器一致，避免和页面标题抢层级；样式表按此设计
  const shift = (tag) => `h${Math.min(Number(tag.slice(1)) + 2, 6)}`;
  md.renderer.rules.heading_open = (tokens, idx) => `<${shift(tokens[idx].tag)}>`;
  md.renderer.rules.heading_close = (tokens, idx) => `</${shift(tokens[idx].tag)}>\n`;
  // 沿用原有的样式类名
  // 宽表在自己的滚动容器里横向滚动，不能把讲解栏 / 对话气泡整体撑出横向滚动条。
  md.renderer.rules.table_open = () => '<div class="md-table-wrap"><table class="md-table">\n';
  md.renderer.rules.table_close = () => '</table></div>\n';
  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (...args) => defaultFence(...args).replace(/^<pre>/, '<pre class="md-code">');
  // 链接在新标签页打开，不把当前学习页面换掉
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    tokens[idx].attrSet('target', '_blank');
    tokens[idx].attrSet('rel', 'noopener noreferrer');
    return self.renderToken(tokens, idx, options);
  };
  mdInstance = md;
  return md;
}

/**
 * 极简 Markdown 渲染：只处理标题、粗体、行内代码、无序列表、段落。
 * 刻意不引第三方库 —— 模型输出的 Markdown 能力有限，够用就好，
 * 而且这样可以保证不引入 XSS 风险（先转义再替换标记）。
 */
export function renderMarkdown(text) {
  const { text: safe, restore } = protectMath(text);
  const strong = protectStrong(safe);
  const md = getMarkdownIt();
  const html = md ? md.render(strong.text) : renderMarkdownCore(strong.text);
  return restoreStrong(restore(html), strong.saved, restore);
}

function renderMarkdownCore(text) {
  const escaped = escapeHtml(text ?? '');
  const lines = escaped.split('\n');
  const out = [];

  /** @type {'ul'|'ol'|null} */
  let listType = null;
  let inCode = false;
  let codeLang = '';
  let codeBuf = [];
  let tableBuf = [];

  const inline = applyInlineMarkup;

  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };

  const openList = (type) => {
    if (listType === type) return;
    closeList();
    out.push(`<${type}>`);
    listType = type;
  };

  const flushCode = () => {
    const body = codeBuf.join('\n');
    out.push(
      `<pre class="md-code"${codeLang ? ` data-lang="${escapeAttr(codeLang)}"` : ''}><code>${body}</code></pre>`,
    );
    codeBuf = [];
    codeLang = '';
  };

  // 表格行：必须以 | 开头并以 | 结尾
  const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const splitRow = (l) =>
    l
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim());

  const flushTable = () => {
    if (!tableBuf.length) return;
    const rows = tableBuf.map(splitRow);
    tableBuf = [];
    // 少于两行（没有分隔行）不成表 —— 退回普通段落，绝不能把内容吞掉
    if (rows.length < 2) {
      for (const r of rows) out.push(`<p>${inline(r.join(' | '))}</p>`);
      return;
    }
    const header = rows[0];
    const body = rows.slice(2); // 第 2 行是 |---|---| 分隔行
    let html = '<table class="md-table"><thead><tr>';
    for (const cell of header) html += `<th>${inline(cell)}</th>`;
    html += '</tr></thead><tbody>';
    for (const row of body) {
      html += '<tr>';
      // 以表头列数为准：缺列补空、多列截断，保证表格结构不塌
      for (let i = 0; i < header.length; i += 1) html += `<td>${inline(row[i] ?? '')}</td>`;
      html += '</tr>';
    }
    html += '</tbody></table>';
    out.push(html);
  };

  for (const raw of lines) {
    const line = raw.trimEnd();

    // ── 围栏代码块
    if (line.trimStart().startsWith('```')) {
      if (inCode) {
        flushCode();
        inCode = false;
      } else {
        closeList();
        flushTable();
        inCode = true;
        codeLang = line.trim().slice(3).trim();
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }

    // ── 表格（连续的行先攒起来，遇到非表格行再一起输出）
    if (isTableRow(line)) {
      closeList();
      tableBuf.push(line);
      continue;
    }
    flushTable();

    if (!line.trim()) {
      closeList();
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = Math.min(heading[1].length + 2, 6); // # → h3，避免和页面标题抢层级
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }

    // 引用块。注意源码里的 > 已被 escapeHtml 转成 &gt;
    const quote = line.match(/^&gt;\s?(.*)$/);
    if (quote) {
      closeList();
      out.push(`<blockquote>${inline(quote[1])}</blockquote>`);
      continue;
    }

    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    if (bullet) {
      openList('ul');
      out.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }

    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ordered) {
      openList('ol');
      out.push(`<li>${inline(ordered[1])}</li>`);
      continue;
    }

    closeList();
    out.push(`<p>${inline(line)}</p>`);
  }

  if (inCode) flushCode(); // 代码块没闭合（被截断）也要把已收到的内容吐出来
  flushTable();
  closeList();
  return out.join('');
}
