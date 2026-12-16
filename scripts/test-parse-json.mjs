/**
 * scripts/test-parse-json.mjs —— LaTeX 反斜杠转义的回归测试。
 *
 * ══════════════════════════════════════════════════════════════════
 * 模型漏转义 LaTeX 反斜杠时，有两类性质完全不同的失败
 * ══════════════════════════════════════════════════════════════════
 *
 *   1. **非法转义**：`\alpha` 里的 `\a` 不是合法 JSON 转义
 *      → JSON.parse **直接抛错**，容易发现。由 `escapeInvalidBackslashes` 修。
 *
 *   2. **合法但错误的转义**：`\frac` 的 `\f` 是换页符、`\beta` 的 `\b` 是退格、
 *      `\nabla` 的 `\n` 是换行、`\times` 的 `\t` 是制表符、`\rho` 的 `\r` 是回车
 *      → **解析成功，公式被静默毁掉**。
 *      日志干净、没有异常，用户只看到公式渲染成乱码，
 *      根本联想不到是 JSON 转义问题。**这一类必须有测试盯住。**
 *
 * ══════════════════════════════════════════════════════════════════
 * 修复是**两段式**的，测试也必须按两段来写，否则会误判
 * ══════════════════════════════════════════════════════════════════
 *
 *   第一段 `parseJsonLoose`（deepseek.js）
 *     让 JSON 能解析出来；对**文本字段**里 `$...$` / `$$...$$` 区间内的被吃掉转义就地还原。
 *     它**不知道** `latex` 字段的存在（这是 schema 知识，不该塞进通用解析器），
 *     所以 `latex` 出来后仍是控制字符。
 *
 *   第二段 `fixLatexString`（由 api.js 的 normalizeAnalysis 对 latex 字段调用）
 *     把控制字符还原成反斜杠。因为 latex 字段内不可能出现真正的控制字符，这里可以无条件还原。
 *
 * 单独测 `parseJsonLoose` 是**测不到 latex 还原的** —— 这一点本身就是本文件的重点。
 *
 * 运行：node scripts/test-parse-json.mjs
 */
import { parseJsonLoose, fixLatexString } from '../src/deepseek.js';

let pass = 0;
let fail = 0;

function check(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}\n      期望 ${e}\n      实际 ${a}`);
  }
}

console.log('── 基础解析');
check('干净 JSON', parseJsonLoose('{"a":1,"b":"x"}'), { a: 1, b: 'x' });
check('代码块围栏', parseJsonLoose('```json\n{"a":2}\n```'), { a: 2 });
check('截断 JSON 可抢救', parseJsonLoose('{"title":"半截","keyPoints":["一","二"')?.title, '半截');

console.log('\n── 第一类：非法转义（不修就抛错）');
{
  const raw = String.raw`{"explanation":"向量 \alpha 表示学习率"}`;
  check('\\alpha 能解析出来', parseJsonLoose(raw)?.explanation, String.raw`向量 \alpha 表示学习率`);
}
{
  const raw = String.raw`{"note":"符号 \circ 与 \cdot"}`;
  check('\\circ / \\cdot 能解析出来', parseJsonLoose(raw)?.note, String.raw`符号 \circ 与 \cdot`);
}

console.log('\n── 第二类：静默损坏，两段式还原（这是最容易被漏掉的一类）');
const SWALLOWED = [
  ['\\frac （\\f 换页符）', String.raw`{"formulas":[{"latex":"\frac{a}{b}"}]}`, String.raw`\frac{a}{b}`],
  ['\\beta （\\b 退格）', String.raw`{"formulas":[{"latex":"\beta_1"}]}`, String.raw`\beta_1`],
  ['\\nabla （\\n 换行）', String.raw`{"formulas":[{"latex":"\nabla f"}]}`, String.raw`\nabla f`],
  ['\\times （\\t 制表符）', String.raw`{"formulas":[{"latex":"a \times b"}]}`, String.raw`a \times b`],
  ['\\rho （\\r 回车）', String.raw`{"formulas":[{"latex":"\rho v"}]}`, String.raw`\rho v`],
];
for (const [name, raw, want] of SWALLOWED) {
  const parsed = parseJsonLoose(raw);
  const latex = fixLatexString(parsed?.formulas?.[0]?.latex ?? '');
  check(`${name} 两段式还原`, latex, want);
}

console.log('\n── parseJsonLoose 自己会处理文本字段里的数学区间');
{
  const raw = String.raw`{"explanation":"梯度写作 $$\nabla f(x)$$ ，很重要"}`;
  check('$$ 区间内的 \\nabla', parseJsonLoose(raw)?.explanation, String.raw`梯度写作 $$\nabla f(x)$$ ，很重要`);
}
{
  const raw = String.raw`{"explanation":"记作 $\alpha$ 即可"}`;
  check('$ 区间内的 \\alpha', parseJsonLoose(raw)?.explanation, String.raw`记作 $\alpha$ 即可`);
}

console.log('\n── 不能误伤：正常正文里的合法转义必须原样保留');
{
  const raw = String.raw`{"explanation":"第一行\nnext line here"}`;
  check('正文里合法的 \\n 仍是换行', parseJsonLoose(raw)?.explanation, '第一行\nnext line here');
}
{
  const raw = String.raw`{"note":"见下方\nand then"}`;
  check('数学区间**之外**的 \\n 不动', parseJsonLoose(raw)?.note, '见下方\nand then');
}
{
  const raw = '{"formulas":[{"latex":"\\\\frac{a}{b}"}]}';
  check('已正确转义的 \\\\frac 不被重复转义', parseJsonLoose(raw)?.formulas?.[0]?.latex, String.raw`\frac{a}{b}`);
}

console.log('\n── fixLatexString 单元行为');
check('还原 \\frac', fixLatexString('\frac{a}{b}'), String.raw`\frac{a}{b}`);
check('不动正常文本', fixLatexString('普通文本 abc'), '普通文本 abc');
check('非字符串输入返回空串', fixLatexString(null), '');

console.log(`\n通过 ${pass}　失败 ${fail}`);
if (fail > 0) process.exit(1);
