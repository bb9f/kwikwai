/**
 * scripts/test-markdown-render.mjs —— 讲解 Markdown 渲染回归（2026-12-17 阅读优先改版）。
 *
 * 保护两类修复，避免下次改渲染顺序时静默回归：
 *   1. 粗体以全角标点收尾、后面紧跟中文时（**弱平稳性（weak stationarity）**的……），
 *      CommonMark 不再把它当合法收尾 —— 前端必须在交给 markdown-it 前保护这段粗体；
 *   2. 宽表格在自己的 .md-table-wrap 里滚动，不再把讲解栏整体撑出横向滚动条。
 *
 * 不读写 user data、不启动服务、不调用模型。用法：node scripts/test-markdown-render.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

// dom.js 是浏览器 ES 模块；这里只注入它需要的 window.markdownit，不伪造 DOM。
const sandbox = {};
sandbox.window = sandbox;
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/vendor/markdown-it/markdown-it.min.js'), 'utf8'), sandbox);
globalThis.window = { markdownit: sandbox.markdownit ?? sandbox.window.markdownit };

const { renderMarkdown, renderInline } = await import(pathToFileURL(path.join(ROOT, 'web/js/dom.js')).href);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

console.log('');
console.log('═'.repeat(62));
console.log('  Markdown 渲染回归（CJK 粗体 + 宽表格）');
console.log('═'.repeat(62));
console.log('');

// 1. 报告里实际出现的 P13 句子
{
  const html = renderMarkdown('这一页给出**弱平稳性（weak stationarity）**的正式定义。');
  check(
    '全角括号粗体后紧跟中文 → strong，无原始星号',
    html.includes('<strong>弱平稳性（weak stationarity）</strong>') && !html.includes('**'),
    html.trim(),
  );
}

// 2. 本来就是合法 CommonMark 的粗体不能坏
{
  const html = renderMarkdown('正常 **bold** 和中文。');
  check('普通粗体保持原样', html.includes('<strong>bold</strong>') && !html.includes('**'), html.trim());
}

// 3. 引号 / 全角括号收尾的多个变体
{
  const html = renderMarkdown('**“无罪推定”的审判**、**自注意力（self-attention）**、**（括号）**后面');
  const count = (html.match(/<strong>/g) ?? []).length;
  check('三类中文标点收尾粗体都能还原', count === 3 && !html.includes('**'), `strong=${count}`);
}

// 4. 行内代码中的星号是字面内容
{
  const html = renderMarkdown('`**code**` 与 **真的粗体**');
  check(
    '不误伤行内代码，同时保留真正的粗体',
    html.includes('<code>**code**</code>') && html.includes('<strong>真的粗体</strong>'),
    html.trim(),
  );
}

// 5. 围栏代码块中的星号也不能动
{
  const html = renderMarkdown('```\n**不是粗体**\n```');
  check('不误伤围栏代码块', !html.includes('<strong>') && html.includes('**不是粗体**'), html.trim().replace(/\n/g, ' '));
}

// 6. 粗体里可以包含数学；只保护粗体，不碰公式原文
{
  const html = renderMarkdown('**当 $x>0$ 时**结论成立。');
  check(
    '粗体内部数学原文完整保留，交给后续 KaTeX 渲染',
    html.includes('<strong>当 $x&gt;0$ 时</strong>结论成立。'),
    html.trim(),
  );
}

// 7. 不得引入 HTML 注入
{
  const html = renderMarkdown('<img src=x onerror=alert(1)> **<b>安全</b>**');
  check(
    'HTML 按文本转义，不产生真实 img / b 标签',
    !html.includes('<img') && !html.includes('<b>') && html.includes('&lt;img src=x onerror=alert(1)&gt;') && html.includes('<strong>'),
    html.trim(),
  );
}

// 8. 表格有独立横向滚动容器
{
  const html = renderMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |');
  check(
    'Markdown 表格包在 .md-table-wrap 中',
    html.includes('<div class="md-table-wrap"><table class="md-table">') && html.includes('</table></div>'),
    html.trim().replace(/\n/g, ' ').slice(0, 120),
  );
}

// 9. 行内渲染入口同样修复（要点、术语说明、连续提问会用到）
{
  const html = renderInline('讲解给出**弱平稳性（weak stationarity）**的正式定义');
  check('renderInline 同样修复中文标点粗体边界', html.includes('<strong>弱平稳性（weak stationarity）</strong>') && !html.includes('**'));
}

const failed = results.filter((r) => !r.ok).length;
console.log('');
console.log(`通过 ${results.length - failed} / 失败 ${failed} / 总计 ${results.length}`);
process.exit(failed ? 1 : 0);
