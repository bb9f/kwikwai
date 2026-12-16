/**
 * scripts/audit-explanations.mjs —— 量化检查「深度要求」的执行率。
 *
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║ ⚠️ 口径已过期（v0.6 时代），不要用它的结论指导提示词改动。        ║
 * ╚══════════════════════════════════════════════════════════════════╝
 * 这个脚本统计的是 v0.6 的八条"深度要求"落地率：推导、数值例子、易错点、
 * 图怎么看、联系前后页……它们的前提是"讲解越长越像答案越好"。
 *
 * 而 v0.8 起讲解方向**反过来了**：面向"前置数学会、本课全新"的新手，
 * 结构换成九节手把手版，并且**明确删掉了"2000 字以上"和"每页强制考试重点"**。
 * 所以现在跑出来"数值例子只有 68%"之类的数字**并不代表质量差** ——
 * 有些页本来就不该写数值例子。
 *
 * 想继续用它，必须先把判据换成 v0.8/v1.0 的口径（是否先讲直觉、是否先给动机、
 * 新概念第一次出现时有没有大白话、公式是否四步讲法、课程管理页是否够短）。
 *
 * 下面的原始说明保留作背景：
 *
 * v0.5 把 6 条深度要求写进了提示词，但"写了要求"不等于"模型照做"。
 * 而讲解质量**没有自动化评估** —— 只靠人肉翻 73 页是看不出来的，
 * 只看字数也会被"变长了但仍是废话"骗过去。
 *
 * 这个脚本用**关键词启发式**近似检查每条要求是否落地。
 * 它不完美（关键词在不等于做得好），但能把"看起来更好了"变成可比较的数字，
 * 也能抓出"某类要求普遍没被遵守"这种结构性问题。
 *
 * 运行：node scripts/audit-explanations.mjs
 */
const BASE = 'http://127.0.0.1:5178';
const DECKS = [
  { id: 'dk_5e70c0f2949c', name: 'L00' },
  { id: 'dk_382702f66594', name: 'L01' },
  { id: 'dk_aece59683d44', name: 'CNN' },
];

/** 每条要求对应的近似判据。 */
const CHECKS = [
  {
    key: '推导/说清为什么',
    re: /求导|代入|推导|设\s*\$|令\s*\$|边界条件|可以看出|因此.*得到|由此/,
  },
  {
    key: '数值例子',
    re: /\d+(\.\d+)?\s*(km|mi\/h|veh|m\/s|h\b|%|辆|公里|小时|每)/,
  },
  {
    key: '具体易错点',
    re: /易错|容易误|不要误|注意区|常见错误|混淆/,
  },
  {
    key: '讲清图表怎么看',
    re: /坐标轴|曲线|实线|虚线|横轴|纵轴|图例|抛物线|斜率/,
  },
  {
    key: '联系前/后页或主线',
    re: /\bP\d{1,3}\b|上一页|下一页|前面|后续|整讲|主线/,
  },
];

const pages = [];
for (const d of DECKS) {
  const res = await fetch(`${BASE}/api/decks/${d.id}/pages?withAnalysis=1`);
  const json = await res.json();
  for (const p of json.pages ?? []) {
    if (p.analysis?.result?.explanation) pages.push({ ...p, deckName: d.name });
  }
}

console.log(`已读取 ${pages.length} 页有讲解的结果\n`);

const tally = Object.fromEntries(CHECKS.map((c) => [c.key, 0]));
const lens = [];
let full = 0;

for (const p of pages) {
  const text = p.analysis.result.explanation;
  lens.push({ label: `${p.deckName}/${p.label}`, len: text.length, text });
  let hit = 0;
  for (const c of CHECKS) {
    if (c.re.test(text)) {
      tally[c.key] += 1;
      hit += 1;
    }
  }
  if (hit === CHECKS.length) full += 1;
}

console.log('── 各条要求的命中率');
for (const c of CHECKS) {
  const n = tally[c.key];
  const pct = Math.round((100 * n) / pages.length);
  const bar = '█'.repeat(Math.round(pct / 5)).padEnd(20, '·');
  console.log(`  ${c.key.padEnd(16)} ${bar} ${String(pct).padStart(3)}%  (${n}/${pages.length})`);
}

console.log(`\n── 六条全中的页：${full}/${pages.length}（${Math.round((100 * full) / pages.length)}%）`);

/*
 * ⚠️ 按全体做分母会**低估** —— 大量页面本来就没有公式、没有图表
 * （封面页、课程须知、纯术语表）。要求封面页讲推导是荒谬的。
 * 所以下面按"这一页是否真的有该内容"取条件分母，这才是公平的比率。
 */
console.log('\n── 条件命中率（只在"该有"的页上统计，这才是公平分母）');
{
  const withFormula = pages.filter((p) => (p.analysis.result.formulas ?? []).length > 0);
  const formulaOk = withFormula.filter((p) => /求导|代入|推导|设\s*\$|令\s*\$|边界条件|由此|因此.*得到/.test(p.analysis.result.explanation));
  console.log(
    `  有公式的页 ${withFormula.length} 个 → 其中讲了推导的 ${formulaOk.length} 个` +
      `（${withFormula.length ? Math.round((100 * formulaOk.length) / withFormula.length) : 0}%）`,
  );

  const withTerms = pages.filter((p) => (p.analysis.result.terms ?? []).length >= 3);
  const termsOk = withTerms.filter((p) => /易错|容易误|不要误|注意区|常见错误|混淆/.test(p.analysis.result.explanation));
  console.log(
    `  术语密集的页 ${withTerms.length} 个 → 其中讲了易错点的 ${termsOk.length} 个` +
      `（${withTerms.length ? Math.round((100 * termsOk.length) / withTerms.length) : 0}%）`,
  );

  // 图表页无法可靠地程序化识别，只能用提取文字里是否出现图表类词汇做粗代理
  const chartish = pages.filter((p) => /figure|chart|graph|curve|图\b|曲線|曲线/i.test(p.text ?? ''));
  const chartOk = chartish.filter((p) => /坐标轴|曲线|实线|虚线|横轴|纵轴|图例|抛物线|斜率/.test(p.analysis.result.explanation));
  console.log(
    `  疑似图表页 ${chartish.length} 个 → 其中讲了怎么看的 ${chartOk.length} 个` +
      `（${chartish.length ? Math.round((100 * chartOk.length) / chartish.length) : 0}%）` +
      `  ← 代理指标，图表页识别本身就不准`,
  );

  // 完全没有技术内容的页（封面/须知）不该计入深度要求
  const trivial = pages.filter((p) => p.analysis.result.difficulty === '基础' && (p.analysis.result.formulas ?? []).length === 0);
  console.log(`  标记为「基础」且无公式的页：${trivial.length} 个（这类页讲解偏短是合理的）`);
}

lens.sort((a, b) => a.len - b.len);
const sum = lens.reduce((s, x) => s + x.len, 0);
console.log(`\n── 字数分布`);
console.log(`  最短 ${lens[0].len}（${lens[0].label}）`);
console.log(`  中位 ${lens[Math.floor(lens.length / 2)].len}`);
console.log(`  平均 ${Math.round(sum / lens.length)}`);
console.log(`  最长 ${lens[lens.length - 1].len}（${lens[lens.length - 1].label}）`);
console.log(`  不足 500 字的页：${lens.filter((x) => x.len < 500).length}`);

console.log(`\n── 最短的 3 页（最可能是"欠深度"的候选，值得人工看一眼）`);
for (const x of lens.slice(0, 3)) {
  console.log(`\n  ▼ ${x.label}（${x.len} 字）`);
  console.log(`    ${x.text.slice(0, 220).replace(/\n/g, ' ')}…`);
}
