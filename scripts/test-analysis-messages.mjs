/**
 * scripts/test-analysis-messages.mjs —— 逐页分析消息布局的回归测试（v1.0 口径）
 *
 * ══════════════════════════════════════════════════════════════════
 * 为什么这个测试值得单独存在
 * ══════════════════════════════════════════════════════════════════
 * 这个消息布局是**纯字符串拼接**：拼错了不会抛异常、不会报错，
 * 只会让模型看到错误的东西 —— 而**每一次调用都花钱**。
 *
 * 尤其 v0.4 加了相邻页之后，最坏的失败模式是"串页"：
 * 模型把上一页的内容也翻译进 translation。这种退化在界面上看起来
 * 完全正常（就是一页合理的中文译文），只有逐字段核对才能发现。
 *
 * ══════════════════════════════════════════════════════════════════
 * v1.0 起的两个新增约束（本测试的主要价值）
 * ══════════════════════════════════════════════════════════════════
 * 1. **逐页分析是两次调用**：JSON 那次（PAGE_ANALYSIS_SYSTEM）与讲解那次
 *    （EXPLANATION_SYSTEM）**必须共用完全相同的 user 段**。
 *    一旦两边拼出不同的 user 段，DeepSeek 的上下文缓存前缀就命中不了 ——
 *    不会报错，只会默默按 50 倍的价格计费。
 * 2. **两块新上下文有严格位置**：「所属部分」与「概念进度」必须排在
 *    参考页之前、目标页分隔线之前。位置错了模型会把它们当成目标页内容。
 *
 * ⚠️ 维护纪律（见 AGENTS.md §9）：改 prompts.js 里任何 system 提示词的字符串，
 *    必须同时改这个文件里对应的断言。断言过期 = 这个测试白写。
 *
 * 运行：node scripts/test-analysis-messages.mjs
 */
import { pageAnalysisMessages, explanationMessages } from '../src/prompts.js';
import { PROMPT_VERSION } from '../src/prompts-version.js';

let pass = 0;
let fail = 0;

function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

// ═══════════════════════════════════════════════════════ 夹具

const makePage = (i, text, extra = {}) => ({
  id: `p${i + 1}`,
  label: `P${i + 1}`,
  index: i,
  text,
  vision: { providerFileId: `file_p${i + 1}` },
  ...extra,
});

const pages = [
  makePage(0, '第一页正文：这里定义 alpha 为学习率。'),
  makePage(1, '第二页正文：用 alpha 做梯度下降。'),
  makePage(2, '第三页正文：收敛性分析。'),
  makePage(3, '第四页正文：学习率调度。'),
  makePage(4, '第五页正文：总结与展望。'),
];
const deck = { title: '测试课件', pageCount: pages.length };
const course = { name: '测试课程' };

/** 默认上下文：不带相邻页、不带 part、不带概念。 */
const baseCtx = (over = {}) => ({
  course,
  deck,
  pages,
  neighborPages: 0,
  targetLanguage: 'zh-CN',
  sourceLanguage: 'auto',
  ...over,
});

const msgsJson = (over) => pageAnalysisMessages(baseCtx(over));
const msgsExp = (over) => explanationMessages(baseCtx(over));

const userMsg = (msgs) => msgs.find((m) => m.role === 'user');
const userText = (msgs) => userMsg(msgs).content.find((b) => b.type === 'text').text;
const userImages = (msgs) => userMsg(msgs).content.filter((b) => b.type !== 'text');
const sysText = (msgs) => msgs.find((m) => m.role === 'system').content;

// ═══════════════════════════════════════════════════════ 1. 版本

console.log(`── 提示词版本：${PROMPT_VERSION}`);
// 这条断言的作用就是"改提示词就必须改版本号"，所以每次升版本都要同步改这里。
const EXPECTED_VERSION = 'v1.0';
check(`版本已提到 ${EXPECTED_VERSION}`, PROMPT_VERSION === EXPECTED_VERSION, `实际 ${PROMPT_VERSION}`);

// ═══════════════════════════════════════════════════════ 2. 两次调用的分工

console.log('\n── v0.9 两次调用：JSON 与讲解共用同一 user 段');
{
  const ctx = { page: pages[1], neighborPages: 1 };
  const json = msgsJson(ctx);
  const exp = msgsExp(ctx);

  check(
    '两次调用的 user 消息逐字节相同（缓存前缀的前提）',
    JSON.stringify(userMsg(json)) === JSON.stringify(userMsg(exp)),
  );
  check('两次调用的 system 不同', sysText(json) !== sysText(exp));
  check('恰好一条 system + 一条 user', json.length === 2 && exp.length === 2);

  const jsonSys = sysText(json);
  check('JSON 系统提示词有「十一、JSON 输出要求」', jsonSys.includes('十一、JSON 输出要求'));
  check('JSON 系统提示词不再包含 explanation 字段', !jsonSys.includes('explanation'), 'v0.9 起讲解已拆出');
  check('JSON 系统提示词仍要求 translation 分段落', jsonSys.includes('translation'));

  const expSys = sysText(exp);
  check('讲解系统提示词明确「不要输出 JSON」', expSys.includes('不要输出 JSON'));
  check('讲解系统提示词要求直接输出 Markdown', expSys.includes('Markdown'));
}

// ═══════════════════════════════════════════════════════ 3. v0.8 讲解结构

console.log('\n── v0.8 讲解：九节结构仍在（不是 v0.6 的四节）');
{
  const expSys = sysText(msgsExp({ page: pages[1] }));
  const sections = [
    '一句话',
    '这页想解决什么问题',
    '先认识几个词',
    '先抓直觉',
    '对照课件逐块讲',
    '跟着算一遍',
    '常见误解',
    '本页要带走的几件事',
    '自测',
  ];
  for (const s of sections) {
    check(`讲解结构含「${s}」`, expSys.includes(s));
  }
  check('每块要求「✅ 到这里你应该明白」小结', expSys.includes('到这里你应该明白'));
  check('公式四步讲法（念出来/符号表/代入/大白话）', expSys.includes('把公式念出来') || expSys.includes('念出来'));
  check('课程管理类页面只写 2–4 句', /2[–-]4\s*句/.test(expSys));
}

console.log('\n── 已删除的旧规则不应回来（v0.6 → v0.8 的反向约束）');
{
  const expSys = sysText(msgsExp({ page: pages[1] }));
  check('不再有「不超过 500 字」', !expSys.includes('不超过 500 字'));
  check('不再有「2000 字以上」', !expSys.includes('2000 字以上'));
  check('不再要求每页强制「考试重点」小节', !expSys.includes('考试重点'));
  check('公式仍必须放进定界符', expSys.includes('$...$'));
}

// ═══════════════════════════════════════════════════════ 4. 基础布局

console.log('\n── 基础布局：背景 → 目标页 → 截图');
{
  const msgs = msgsJson({ page: pages[1] });
  const text = userText(msgs);

  check('以课件背景开头', text.startsWith('课程：测试课程'));
  check('含课件名', text.includes('课件：测试课件'));
  check('含输出语言', text.includes('输出语言：简体中文'));
  check('含目标页分隔线', text.includes('══════ 目标页（只分析这一页）══════'));
  check('含页码行', text.includes('页码：P2（第 2 页）'));
  check('含抽取文本标题', text.includes('【本页抽取文本】'));
  check('抽取文本在分隔线之后', text.indexOf('第二页正文') > text.indexOf('目标页'));
  check('以截图说明结尾', text.trimEnd().endsWith('【本页截图】见下方图片。'));

  const imgs = userImages(msgs);
  check('恰好一个图片块', imgs.length === 1, `实际 ${imgs.length}`);
  check('图片属于目标页 P2', imgs[0]?.file_id === 'file_p2', `实际 ${imgs[0]?.file_id}`);
  check('图片是 Files API 的 file 块', imgs[0]?.type === 'file');
}

// ═══════════════════════════════════════════════════════ 5. 相邻页

console.log('\n── 相邻页参考：位置、顺序、边界');
{
  const off = userText(msgsJson({ page: pages[1], neighborPages: 0 }));
  check('neighborPages=0 时没有参考页', !off.includes('参考：'));

  const on = userText(msgsJson({ page: pages[1], neighborPages: 1 }));
  check('中间页同时带上一页与下一页', on.includes('参考：上一页 P1') && on.includes('参考：下一页 P3'));
  check('上一页排在下一页之前', on.indexOf('参考：上一页') < on.indexOf('参考：下一页'));
  check('参考页排在目标页分隔线之前', on.indexOf('参考：上一页') < on.indexOf('目标页'));
  check('参考页文本确实被带入', on.includes('第一页正文') && on.includes('第三页正文'));

  const firstPage = userText(msgsJson({ page: pages[0], neighborPages: 1 }));
  check('首页没有「上一页」', !firstPage.includes('参考：上一页'));
  check('首页仍有「下一页」', firstPage.includes('参考：下一页 P2'));

  const lastPage = userText(msgsJson({ page: pages[4], neighborPages: 1 }));
  check('末页没有「下一页」', !lastPage.includes('参考：下一页'));
  check('末页仍有「上一页」', lastPage.includes('参考：上一页 P4'));

  // 只有一页时不能崩，也不能凭空造出参考页
  const solo = userText(msgsJson({ page: pages[0], pages: [pages[0]], neighborPages: 2 }));
  check('单页课件不产生参考页', !solo.includes('参考：'));

  // 相邻页只带文字、不带图
  const imgCount = userImages(msgsJson({ page: pages[1], neighborPages: 2 })).length;
  check('相邻页不带截图（全文只有 1 张图）', imgCount === 1, `实际 ${imgCount}`);
}

console.log('\n── 相邻页文本过长要截断并标注');
{
  const long = makePage(9, '甲'.repeat(3000));
  const ps = [pages[0], long, pages[1]];
  const t = userText(msgsJson({ page: pages[1], pages: ps, neighborPages: 1 }));
  check('超长参考页被截断', t.includes('此页文本过长，已截断'));
  check('截断后正文不超过上限太多', (t.match(/甲/g) ?? []).length <= 1300, `实际 ${(t.match(/甲/g) ?? []).length} 个甲`);
  check('截断不影响目标页', t.includes('第二页正文'));
}

// ═══════════════════════════════════════════════════════ 6. 所属部分

console.log('\n── v1.0「所属部分」：位置与内容');
{
  const part = {
    title: '反向传播',
    summaryLine: '把损失逐层传回去，算每个参数的梯度',
    items: [
      { id: 'p1', label: 'P1', title: '链式法则' },
      { id: 'p2', label: 'P2', title: '梯度下降' },
      { id: 'p3', label: 'P3', title: '收敛性' },
    ],
  };
  const t = userText(msgsJson({ page: pages[1], part, neighborPages: 1 }));

  check('出现「所属部分」块', t.includes('──── 所属部分 ────'));
  check('含部分名与页码范围', t.includes('部分：反向传播（P1–P3，共 3 页'));
  check('标出本页在部分中的序号', t.includes('本页是其中第 2 页'));
  check('含一句话概括', t.includes('这一部分在讲：把损失逐层传回去'));
  check('列出各页标题', t.includes('P1 链式法则') && t.includes('P3 收敛性'));
  check('标记本页所在行', t.includes('P2 梯度下降  ← 本页'));

  // 位置约束：所属部分必须在参考页之前、目标页分隔线之前
  check('所属部分排在参考页之前', t.indexOf('所属部分') < t.indexOf('参考：上一页'));
  check('所属部分排在目标页之前', t.indexOf('所属部分') < t.indexOf('目标页'));

  // 不传 part 时不能出现
  const without = userText(msgsJson({ page: pages[1] }));
  check('不传 part 时不出现该块', !without.includes('所属部分'));
}

// ═══════════════════════════════════════════════════════ 7. 概念进度

console.log('\n── v1.0「概念进度」：位置与内容');
{
  const concepts = {
    before: [{ name: '梯度', label: 'P1' }, { name: '学习率', label: 'P2' }],
    here: ['反向传播', '链式法则'],
  };
  const t = userText(msgsJson({ page: pages[2], concepts }));

  check('出现「概念进度」块', t.includes('──── 概念进度 ────'));
  check('含已讲概念与出处', t.includes('前面已经讲过的概念') && t.includes('梯度（P1）'));
  check('含本页首讲概念', t.includes('本页首次讲解的概念（需要讲透）：反向传播；链式法则'));
  check('概念进度排在目标页之前', t.indexOf('概念进度') < t.indexOf('目标页'));

  const empty = userText(msgsJson({ page: pages[2], concepts: { before: [], here: [] } }));
  check('概念为空时不出现该块', !empty.includes('概念进度'));

  const onlyBefore = userText(msgsJson({ page: pages[2], concepts: { before: [{ name: '梯度', label: 'P1' }], here: [] } }));
  check('只有 before 时也出现', onlyBefore.includes('概念进度') && onlyBefore.includes('梯度（P1）'));
}

// ═══════════════════════════════════════════════════════ 8. 演讲者备注

console.log('\n── 演讲者备注');
{
  const withNotes = makePage(5, '正文', { notes: '这里是演讲者备注内容。' });
  const ps = [pages[0], withNotes];
  const t = userText(msgsJson({ page: withNotes, pages: ps }));
  check('有备注时出现【演讲者备注】', t.includes('【演讲者备注】'));
  check('备注内容被带入', t.includes('这里是演讲者备注内容'));
  check('备注排在抽取文本之后', t.indexOf('【演讲者备注】') > t.indexOf('【本页抽取文本】'));

  const noNotes = userText(msgsJson({ page: pages[0] }));
  check('无备注时不出现该块', !noNotes.includes('【演讲者备注】'));
}

// ═══════════════════════════════════════════════════════ 9. 总顺序

console.log('\n── 全部上下文块的总顺序');
{
  const part = { title: '某部分', summaryLine: '概括', items: [{ id: 'p2', label: 'P2', title: 'T' }, { id: 'p3', label: 'P3', title: 'U' }] };
  const concepts = { before: [{ name: '旧概念', label: 'P1' }], here: ['新概念'] };
  const t = userText(msgsJson({ page: pages[2], part, concepts, neighborPages: 1 }));

  const order = [
    ['课件背景', t.indexOf('课程：测试课程')],
    ['所属部分', t.indexOf('所属部分')],
    ['概念进度', t.indexOf('概念进度')],
    ['参考页', t.indexOf('参考：上一页')],
    ['目标页', t.indexOf('目标页（只分析这一页）')],
    ['抽取文本', t.indexOf('【本页抽取文本】')],
    ['截图说明', t.indexOf('【本页截图】')],
  ];
  let ok = true;
  let detail = '';
  for (let i = 1; i < order.length; i += 1) {
    if (order[i][1] < 0) {
      ok = false;
      detail = `缺少「${order[i][0]}」`;
      break;
    }
    if (order[i][1] < order[i - 1][1]) {
      ok = false;
      detail = `「${order[i][0]}」排到了「${order[i - 1][0]}」前面`;
      break;
    }
  }
  check('背景 → 部分 → 概念 → 参考 → 目标 → 文本 → 截图', ok, detail);
}

// ═══════════════════════════════════════════════════════ 结果

console.log(`\n通过 ${pass}　失败 ${fail}`);
if (fail > 0) process.exitCode = 1;
