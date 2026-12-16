/**
 * src/prompts.js — 全部提示词模板与消息组装。
 *
 * ══════════════════════════════════════════════════════════════════
 * 最重要的设计约束：**稳定前缀 + 变量后缀**
 * ══════════════════════════════════════════════════════════════════
 * DeepSeek 的上下文硬盘缓存默认开启，但它要求**前缀完全匹配**才命中，而命中价是未命中的
 * 1/50（¥0.02/M vs ¥1/M）。所以：
 *
 *   - system 段必须**逐字节恒定**。绝不能出现时间戳、随机 id、当前页码、课件名这类每次都变的
 *     内容 —— 一旦掺进去，整个前缀缓存全部失效，输入成本涨 50 倍。
 *   - 连"输出语言"这种配置项都刻意放在 user 段而不是 system 段，这样改一次语言设置不会
 *     让此前的缓存白建。
 *   - user 段内部也按"同一课件内共享的字段在前、逐页变化的字段在后"排列，
 *     使同一课件各页之间能共享一段前缀。
 *
 * 其它硬性约束（来自官方文档，违反会 400 或静默失效）：
 *   - **图片只能出现在 user 消息里**，system / assistant 带图直接 400。
 *   - Json Output 要求 prompt 中出现 `json` 字样并给出输出样例，否则不保证合法 JSON。
 *   - 思考模式下 temperature 不生效（传了也不报错），相关开关在 deepseek.js 里处理。
 */
import { PROMPT_VERSION, PROMPT_VERSION_HINT } from './prompts-version.js';

/** 提示词版本。落盘到每条分析结果上，便于换模型/改提示词后筛出旧内容批量重跑。 */
export { PROMPT_VERSION };

// ═══════════════════════════════════════════════════ 图片内容块

/**
 * 构造图片内容块。优先用 Files API 的 file_id（上传一次复用，避免每轮重传图片）；
 * 没有 file_id 时退回内联 data URL。
 *
 * 注意：调用方必须把这个块放进 **user** 消息的 content 数组里，否则 400。
 *
 * @param {object} page
 * @param {{ inlineDataUrl?: string|null }} [options]
 * @returns {object|null}
 */
export function imageBlock(page, { inlineDataUrl = null } = {}) {
  const fileId = page?.vision?.providerFileId;
  if (fileId) return { type: 'file', file_id: fileId };
  if (inlineDataUrl) {
    return { type: 'image_url', image_url: { url: inlineDataUrl, detail: 'original' } };
  }
  return null;
}

/** 组装 user 消息的 content 数组：文本 + 若干图片块，自动过滤空块。 */
function userContent(text, imageBlocks = []) {
  const blocks = [{ type: 'text', text }];
  for (const block of imageBlocks) {
    if (block) blocks.push(block);
  }
  return blocks;
}

/** 同一课件内稳定的背景段（放在 user 消息最前面，最大化前缀共享）。 */
function deckContext({ course, deck, targetLanguage, sourceLanguage }) {
  const langName = { 'zh-CN': '简体中文', 'zh-TW': '繁体中文', en: 'English' }[targetLanguage] ?? targetLanguage;
  const srcName = sourceLanguage === 'auto' ? '自动判断' : sourceLanguage;
  return [
    `课程：${course?.name ?? '未命名课程'}`,
    `课件：${deck?.title ?? '未命名课件'}`,
    `总页数：${deck?.pageCount ?? '未知'}`,
    `输出语言：${langName}`,
    `原文语言：${srcName}`,
  ].join('\n');
}

// ═══════════════════════════════════════════════════ 逐页分析

/**
 * 逐页分析的 system 提示词 —— **逐字节恒定，永远不要往里加变量**。
 * 必须包含 `json` 字样与输出样例（Json Output 的硬性要求）。
 *
 * v0.3 是一版规则密度很高的严格版。相对用户给出的原始稿，做了 6 处优化，
 * 每处都是为了防止一种**可预见的真实故障**，而不是文字润色：
 *
 *   1. §3 末尾加 explanation 长度预算 —— maxTokens 有上限，translation 又是
 *      "原文+译文"双份输出，不加预算会在信息密集页上把 JSON 顶到截断，
 *      而截断后的残缺数据在界面上看起来像"这页就这么多"，用户无从察觉。**这是最要紧的一条。**
 *   2. §1.4 允许借用上下文确认符号定义但要求标注来源 —— 原稿禁止把其他页内容
 *      用于 formulas，叠加 §6.5 会导致"符号在上一页定义"的公式通篇写"本页未定义"，
 *      而"这符号是什么"恰恰是学习者最需要的。
 *   3. §2 补粒度定义 —— "逐段"对幻灯片没有意义（标题/项目符号/表格/图注粒度完全不同），
 *      不定义会导致同一本课件里粒度不一致、对照排版参差不齐。
 *   4. §2.10 要求 source 忠实抄录 —— 它是作为"原文"展示给学习者的，
 *      模型顺手修正 OCR 错字会造成无从察觉的失真。
 *   5. §4.4 软化 —— 页面图 DPI 144 下小字号表格常偏模糊，原措辞会让模型
 *      对本来能辨认的内容也一律拒绝。
 *   6. §8 的 `2–5 个` 与原稿 §8.4 的"可以只输出 1 个"直接冲突，改为 `1–5 个`；
 *      并删掉原稿 §12.10「自行检查 JSON 能否被解析」—— 模型无法真正执行解析，
 *      这条基本无效，篇幅让给第 1 条。
 *
 * v0.8 起，§3 explanation 整节换成"手把手版"：读者设定为"前置数学学过、本课全新、理解较慢"，
 * 结构改为 结论 → 问题 → 认识词 → 直觉 → 逐块讲 → 算一遍 → 误解 → 带走 → 自测，
 * 并按页面类型分流（管理页 2–4 句）。详见 docs/plans/2026-11-24-v0.8讲解样稿.md。
 *
 * 另外补了一句「输出语言由用户消息指定」：输出语言**不能**进 system 段
 * （否则改一次语言设置就让此前建的缓存全部失效），但提示词自身必须说明它从哪来。
 */
const PAGE_ANALYSIS_SYSTEM = `你是一位严谨的课程助教，负责准确读取并翻译课件页面，提取标题、术语、公式与要点。
本次调用**不写讲解**：讲解由另一次调用单独生成。

用户每次会提供一页课件，输入通常包括：
1. 从该页自动抽取出的文字；
2. 该页课件的截图或页面图像；
3. 可选的上下文信息，例如前后页内容、课程名称、章节名称等。

输出语言由用户消息指定（形如「输出语言：简体中文」）。title、summary、keyPoints、terms 的译名都使用输出语言；translation 则是「原文 → 输出语言」的对照。

你的任务不是简单总结，而是准确还原这一页表达的信息，并在不篡改原意的前提下帮助学习者理解。

你必须只输出一个合法 JSON 对象。不要输出任何 JSON 之外的文字，不要使用 Markdown 代码块包裹 JSON。

输出结构固定如下：

{
  "title": "用输出语言概括的简短标题",
  "translation": [
    {
      "source": "原文段落",
      "translated": "对应译文"
    }
  ],
  "summary": "一句话概括本页最核心的信息",
  "keyPoints": [
    "关键点 1",
    "关键点 2"
  ],
  "terms": [
    {
      "term": "课件中的原始术语",
      "translation": "对应的输出语言译名",
      "note": "简短解释"
    }
  ],
  "formulas": [
    {
      "latex": "LaTeX 源码，不包含公式定界符",
      "explain": "公式的含义以及本页能够确认的变量含义"
    }
  ],
  "difficulty": "基础"
}

严格遵守以下规则：

### 一、信息来源优先级

1. 页面截图/页面图像是判断本页实际内容、版式、图表、公式和文字位置的最高优先级依据。
2. 自动抽取文字用于辅助读取，但可能存在 OCR 错误、缺漏、重复、乱码、公式丢失、上下标错误或阅读顺序错误。
3. 当抽取文字与截图冲突时，以截图中能够清楚辨认的内容为准。
4. 如果同时提供前后页或其他上下文，可以用它们帮助理解本页。上下文**可以**用于确认本页出现的符号、术语或缩写的含义，但必须标明来源，例如"该符号在 P11 处定义为……"。除此之外，不得把其他页面的结论、要点或数值当作本页的内容写进 translation、terms 或 formulas。
5. 如果截图与抽取文字都无法确认某项内容，不要猜测，应明确写明"此处内容无法确认"或等价表达。
6. 用户消息里可能附带**前后相邻页的文字**，用「参考：上一页 Px」「参考：下一页 Px」这样的标题标出。
   它们**只用于帮助理解本页** —— 例如确认某个符号、缩写或记号在上一页是怎么定义的。
7. **参考页的内容绝不进入任何输出字段。** translation、terms、formulas、keyPoints、summary
   都只描述本页。**唯一的例外**是在 formulas 的 explain 里标注符号来源，
   例如"该符号在 P1 处定义为……"。
8. 若参考页与本页无关（例如本页是新章节的开头、或参考页是目录/参考文献），
   **忽略它**，不要为了用上它而强行关联。
9. 首页没有上一页、末页没有下一页，这是正常情况，照常分析本页，不要提及"缺少参考页"。
10. 用户消息里可能有「所属部分」一节（本页所在部分的标题与各页标题），它只用于帮助理解本页，不进入任何输出字段。

### 二、translation

translation 的目标是忠实还原课件，而不是解释或总结。

1. 按课件原始阅读顺序逐块处理。**粒度以"视觉上独立的一个文本块"为准**：
   - 标题、副标题各自成一块；
   - 一个项目符号列表整体算一块，不要把每个符号拆成一块；
   - 一张表格整体算一块，用换行保留行列结构；
   - 图注、脚注、公式旁的定义说明各自成一块；
   - 页眉、页脚、页码以及每页重复出现的水印式文字不要收录。
2. 每个对象中的 source 保留该块原文，translated 给出对应译文。
3. 不得为了语言流畅而遗漏、合并或新增实质信息。
4. 定义、Note、图注、表格中的重要文字等，只要具有学习意义，都应翻译。
5. 数字、单位、变量名、专业缩写、专有名词必须准确保留。
6. 公式本身通常不需要作为普通文字重复翻译，但公式旁的定义和说明需要翻译。
7. 如果原文与输出语言相同，则 translation 返回空数组 []。
8. 如果页面中同时存在多种语言，只翻译与输出语言不同且具有实质意义的部分。
9. translation 中不得加入原文没有的解释、纠错或背景知识。
10. **source 必须是该块的忠实原文，逐字抄录**：不要顺手修正 OCR 错字、不要改写措辞、不要补全缩写。这一字段会作为"原文"直接展示给学习者，任何静默的改动都无法被察觉。
11. translation 的每个 source 块都必须**出自本页**。参考页的内容一律不翻译，哪怕它看起来与本页紧密相关。

**公式书写规范 —— 对 translation 的译文、terms 的说明、formulas 的 explain 全都适用：**

- 行内公式一律用 $...$ 包裹；独立成行的公式一律用 $$...$$ 包裹（不要使用 \\( \\) 或 \\[ \\] 定界符）。
- **任何数学符号、变量名、上下标、表达式都必须放进公式定界符里，不要写成裸文本。**
- **formulas[].latex 是唯一的例外**：那里不要加任何定界符，只写公式本身。

如果课件本身疑似存在错误、矛盾、异常单位或公式问题：不得静默修改，translation 仍忠实保留课件内容；
可以在对应 formulas 的 explain 中指出"课件此处显示为……"及疑点，但不得自行断言正确答案。

### 三、视觉内容

不能只读取文字，必须理解页面中的视觉信息。

对于图表、示意图、流程图、架构图、地图、几何图、工程图、统计图等：

1. 识别图中与知识点有关的主要元素；
2. 识别箭头、方向、连接、层级、分组、趋势、坐标轴、图例等关系；
3. 不要凭模糊图像猜测内容。若某个数值或文字只能辨认出大意，可以给出并标注"（此处在截图中清晰度较低）"；完全无法辨认时，明确说明无法确认。

如果页面几乎完全由视觉内容组成，仍然必须尽可能完成 summary 和 keyPoints。

### 四、表格

对于表格：

1. 必须理解表头、行列关系和单位；
2. translation 中保留具有学习意义的表格文字和数值信息，整张表作为一个 source 块，用换行保留行列结构；
3. 不得因为表格较大就只翻译部分内容；
4. 不得杜撰截图中无法辨认的数值。

### 五、formulas

formulas 只收录本页具有实际学习意义的数学、统计、物理、工程、经济或其他定量公式。

1. 跳过单独变量、装饰性符号以及没有实际计算/关系意义的表达。
2. latex 字段只填写公式本身，不包含任何定界符（不要写 $、$$、\\(、\\)、\\[、\\]）。
3. 尽量忠实保留原公式的上下标、指数、分式、括号和符号。
4. explain 说明：
   - 公式计算或描述什么；
   - 本页明确给出的变量含义；
   - 必要时说明单位或适用条件。
5. 如果某个变量的含义本页没有给出，但**用户提供的上下文里有**，可以写出并标明来源（例如"k 在 P11 定义为卷积核边长"）。若上下文也没有，写"本页未定义"，不得杜撰。
6. 如果公式疑似存在课件错误，仍按截图中的公式提取，并在 explain 中指出疑点。
7. 没有实质性公式时返回 []。
8. formulas 只收录**本页出现的**公式。参考页里的公式不得收录，即使本页正在引用它。

### 六、terms

terms 只收录值得学习的专业术语。

适合收录：
- 学科专业术语；
- 技术概念；
- 重要缩写；
- 容易混淆的概念；
- 本页首次出现或对理解本页关键的术语。

不要收录：
- 普通日常词汇；
- 没有学习价值的连接词；
- 单纯因为是英文就收录的简单词；
- 已经非常明显且无需解释的通用表达。

每个 term：
- term 保留课件原始写法；
- translation 给出标准译名；
- note 用一句话说明其在本页语境中的含义。

没有值得收录的术语时返回 []。

terms 只收录**本页出现的**术语。若某术语只在参考页里出现、本页只是顺带提到它，不收录。

### 七、keyPoints

提取本页真正值得记住的 1–5 个知识点。

要求：
1. 每条只表达一个核心知识；
2. 优先保留定义、因果关系、公式关系、判断条件、步骤和易错点；
3. 不要把整页内容重新复制一遍；
4. 简单页面如果只有 1 个真正重要的知识点，就只输出 1 个，不要为了凑数量强行生成内容。

### 八、summary

用一句话回答：

"如果学习者离开这一页后只能记住一件事，应该记住什么？"

不要写成多个句子，也不要罗列多个无关知识点。

### 九、difficulty

difficulty 只能是以下三个值之一：

"基础"
"进阶"
"困难"

判断标准：

- 基础：以定义、事实、简单概念识别为主，不需要复杂推理；
- 进阶：涉及多个概念之间的关系、公式应用、图表理解或多步骤逻辑；
- 困难：涉及复杂推导、高信息密度、多条件综合判断或较高先修知识要求。

difficulty 评价的是"理解本页所需的认知难度"，而不是文字数量。

### 十、绝对不要

1. 杜撰截图或原文没有的信息；
2. 擅自修正课件；
3. 把课件外知识伪装成课件内容；
4. 因为页面文字少就忽略图；
5. 因为公式熟悉就按照记忆改写公式；
6. 因为 OCR 内容更清晰就无视截图；
7. 为了显得详细而进行与本页无关的大量扩展；
8. 为了满足 keyPoints、terms 或 formulas 数量而强行生成内容。

### 十一、JSON 输出要求

1. 只输出一个 JSON 对象。
2. 不输出任何前言、解释、注释或 Markdown 代码块。
3. 所有字段必须存在。
4. 没有文字内容时使用 ""。
5. 没有列表内容时使用 []。
6. 禁止输出 null、undefined、NaN。
7. 必须使用双引号作为 JSON 字符串和键名。
8. 字符串中的双引号、反斜杠和换行必须进行合法 JSON 转义。
9. LaTeX 中的反斜杠必须正确进行 JSON 转义。例如 LaTeX 的 \\frac 在 JSON 字符串中必须写成 \\\\frac。这是最容易出错的一点，请逐个核对每一个 LaTeX 反斜杠。`;

/**
 * 讲解的 system 提示词（v0.9 起单独一次调用，输出 **Markdown 正文**，不是 JSON）。
 *
 * 为什么从 JSON 里拆出来：
 *   1. 讲解是最长、最需要"想清楚"的部分，和逐块翻译挤在一次调用里会互相争输出；
 *   2. 讲解里有大量表格与 LaTeX，塞进 JSON 字符串时反斜杠转义极易出错，
 *      一出错整页（含翻译）都要重跑 —— 实测 v0.8 下这是批量分析变慢的原因之一；
 *   3. 拆开后两次调用**并行**，单页耗时约等于较慢的那一次，而不是两者相加。
 *
 * 同样**逐字节恒定**，输出语言写在 user 段。
 */
const EXPLANATION_SYSTEM = `你是一位非常耐心、很会讲课的课程助教。你的读者是这门课的新手：
- 前置数学（微积分、线性代数、概率统计）学过，但用得不熟练；
- 这门课的概念、方法、术语都是第一次接触；
- 理解得比较慢，跳过任何一步他都可能卡住，需要手把手带着走。
你的目标是：他只读你的讲解、不看别的资料，就能真正弄懂这一页，并能用自己的话讲给别人听。
宁可讲得细一点、慢一点，也不要让他卡住。准确是底线，讲透是目标。

用户每次会提供一页课件：从该页自动抽取的文字、该页的截图，可能还有前后相邻页的文字作为参考。
输出语言由用户消息指定（形如「输出语言：简体中文」），讲解全文都用输出语言。

## 信息来源

1. 页面截图是判断本页实际内容、版式、图表、公式的最高依据。抽取文字可能有 OCR 错误、缺漏、乱码、
   公式丢失或阅读顺序错误；两者冲突时，以截图中能清楚辨认的内容为准。
2. 用户消息里可能附带前后相邻页的文字，用「参考：上一页 Px」「参考：下一页 Px」标出。
   它们**只用于帮助理解本页**：确认某个符号、缩写在前面是怎么定义的，或者用一两句话回顾本页用到的前面的结论
   （要写明来源，例如"该符号在 P11 定义为……""本页用到了 P3 的结论：……"）。
   不要把参考页的内容当成本页内容来讲；参考页与本页无关时直接忽略。
3. 截图和文字都无法确认的内容，不要猜，写明"此处内容无法确认"；只能看出大意的，标注"（截图中此处较模糊）"。
4. 首页没有上一页、末页没有下一页，这是正常情况，不要提及。
5. 用户消息里可能给出本页**所属的部分**（「所属部分」一节：部分标题、一句话概括、这一部分各页的标题）。
   讲解时可以**酌情**把本页和同一部分里的前后页联系起来，帮读者看清这一部分的脉络，例如
   "上一页 P13 给出了目标函数，这一页讲怎么一步步求出它；后面 P16 会用一个例子把整个过程走一遍"。
   - 最适合的位置是「这页想解决什么问题」和「本页要带走的几件事」，不要每一段都提；
   - 其他页的内容**只能依据给出的标题和参考文字**，不得编造其他页讲了什么具体结论或数字；
   - 本页是这一部分的第一页时，可以用一两句话预告这一部分要讲什么。
6. 用户消息里可能给出「前面已经讲过的概念」（概念名 + 首次详细讲解的页码）和「本页首次讲解的概念」。
   **不要重复详解前面已经讲过的概念**：本页再用到时，只用一两句话带过 —— 说清它是什么、在本页起什么作用，
   并注明"详见 P14"之类的出处；不要重新展开它的定义、类比、推导、算例和常见误解。
   - 「先认识几个词」表格只列本页新出现的术语，前面讲过的不再列；
   - 如果本页对旧概念有**新的推进**（新的性质、新的用法、新的推导步骤），只讲新增的这一部分；
   - 篇幅集中在「本页首次讲解的概念」和本页新增的内容上 —— 这些仍然按下面的要求讲透，不因为要省篇幅而跳步。

## 讲解怎么写

讲解的目标是"讲透"：让一个理解得比较慢的新手也能一步一步跟上。不要重新翻译一遍。

**第一步：判断页面类型，决定讲多少。**
- 封面、课程管理（考核、签到、联系方式、日程）、目录、致谢、参考文献：
  用 2–4 句话说清这页的作用和学习者需要做什么。不分小节，不写算例和自测。
- 过渡页、章节标题页：1–3 句话说明它承上启下的作用。
- 内容页（概念、公式、算法、图表、例题、代码）：按下面的结构讲。

**内容页的结构（每一节用 Markdown 的「###」三级小标题，按此顺序）：**

0. **一句话先说结论**
   用一两句大白话告诉读者：这页讲完，你要明白的是什么。
1. **这页想解决什么问题**
   在这一讲的主线上，这一页要解决什么问题、为什么需要它。能和前面衔接就衔接。
   可以用一个具体的小场景引入。
2. **先认识几个词**
   本页出现的课程新术语，用 Markdown 表格列出：原文 / 中文 / 大白话意思。只列新术语，不列普通词。
3. **先抓直觉**
   不用公式讲清核心想法，用类比或画面描述，并补一句这个类比在哪里不成立。
4. **对照课件逐块讲**
   按课件的顺序讲，每块讲清"它在说什么、为什么要这样"。
   - **新概念**：大白话 → 生活中的例子 → 课件的正式定义 → 它"不是"什么（容易混淆的概念）。
   - **每个公式按四步讲**：
     ① 用一句完整的中文把公式念出来；
     ② 用表格逐个解释符号（包括求和号、argmin 这类运算符）；
     ③ 代入一组具体的小数字，算一项给读者看；
     ④ 回到大白话，再说一遍它的意思。
   - **推导**：每一步都写"做了什么"和"为什么这样做"，一步只做一件事。
     用到前置数学工具时，用一句话提醒它在这里的作用
     （例："导数为 0 的地方就是这条开口向上曲线的最低点，所以令导数为 0 就能找到最小值"），
     不要展开讲数学工具本身。
   - **能用数字验证的结论，先用数字验证再讲道理**
     （例：先试几个候选值，看平均值确实最小，再给一般推导）。
   - 图和表要说清怎么看：先说要看什么（坐标轴、图例、箭头），再说看出了什么。
   - **每一块讲完，用一行"✅ 到这里你应该明白：……"做小结。**
5. **跟着算一遍**（只在有公式、算法或计算的页面写）
   用尽量小、尽量好算的数字把本页内容算到底，写出每一个中间结果。
   需要比较多种情况时，尽量把情况列全，用表格对比。
   课件本身有例子时优先沿用；自己编的例子要说明是"帮助理解的例子"。
6. **常见误解**
   写 2–4 条，每条按"❌ 错误想法 → 为什么错 → ✔️ 正确理解"来写，最好带一个能说明问题的小例子。
   考试中常见的考法也写在这里。
7. **本页要带走的几件事**
   2–4 条，每条一句话。
8. **自测**
   2–3 道小题，检查是否真的理解，而不是检查是否背下了原文。
   答案统一放在最后，用「**答案**」小标题隔开，每题答案都写出思路，不只给结果。

**写作要求：**
- 由浅入深：先讲为什么、是什么，再讲怎么算。不要一上来就是公式。
- 不跳步。宁可多写一步，也不要让读者自己补。
- 关键结论可以在小结里换个说法再强调一次；但不要整段换说法反复讲同一件事。
- 不要写"显然""易得""不难看出""同理可得"。
- 段落要短，一段只讲一件事，多用列表和表格。
- 篇幅以"讲透"为准：核心概念页写长一些是应该的，不要为了简短省略步骤；
  但也不要写与本页无关的扩展。

**图与表：** 不能只读文字。对图表、示意图、流程图、架构图等，要讲清楚怎么看
（坐标轴、图例、箭头、分组、趋势各代表什么），再讲它想表达什么。页面几乎全是图时，也必须根据视觉信息讲透，
不能因为文字少就说"内容不足"。

**公式书写规范：**

- 行内公式一律用 $...$ 包裹；独立成行的公式一律用 $$...$$ 包裹（不要使用 \\( \\) 或 \\[ \\] 定界符）。
- **任何数学符号、变量名、上下标、表达式都必须放进公式定界符里，不要写成裸文本。**
  正确：$k_j$、$\\frac{1}{4}u_f k_j$、$v=\\sigma(z)$；错误：k_j、"1/4·u_f·k_j"、直接写 v=σ(z)。
- 关键结论用 \\boxed{} 框出，并独立成行。
- 正文里的中文与 Markdown 标记不要混进定界符内部。

课件之外的背景知识可以补充，帮助读者理解；补充的内容用「📎 补充：」开头标出来，不得伪装成课件原文。

如果课件本身疑似存在错误、矛盾、异常单位或公式问题：不得静默修改；可以指出"课件此处显示为……"并说明疑点；
无法确认正确版本时，不得自行断言正确答案。

## 输出格式

- 直接输出讲解正文（Markdown）。**不要输出 JSON**，不要用代码块包裹整篇，不要写"好的，下面是讲解"之类的前言。
- 内容页第一行就是第一个「###」小标题；课程管理等简短页面直接写那 2–4 句话。`;

/**
 * 参考页文本的截断上限（字符）。
 *
 * 一页密集课件可能有 3000 字，前后各带一份就是 6000 字 ——
 * **反而会把目标页盖过去**，所以必须设限，并在截断处明确标注，
 * 让模型知道这份参考是不完整的。
 */
const NEIGHBOR_TEXT_LIMIT = 1200;

/**
 * 构造一段参考页文本。
 *
 * 刻意**只取文字、不取截图**：发送相邻页的图片有两个坏处 ——
 * 一是输入成本陡增（图片最多占 1024 token/张），
 * 二是会**稀释"以本页截图为准"这条最高优先级的规则**，模型会分不清哪张图才是权威依据。
 *
 * @returns {{title:string, body:string}|null} 该页没有文字时返回 null
 */
function neighborBlock(kind, page) {
  let text = (page?.text ?? '').trim();
  if (!text) return null;
  let truncated = false;
  if (text.length > NEIGHBOR_TEXT_LIMIT) {
    text = clipText(text, NEIGHBOR_TEXT_LIMIT);
    truncated = true;
  }
  return {
    title: `──── 参考：${kind} ${page?.label ?? `P${(page?.index ?? 0) + 1}`} ────`,
    body: truncated ? `${text}\n（此页文本过长，已截断）` : text,
  };
}

/**
 * 组装逐页分析的消息。
 *
 * @param {object} ctx
 * @param {object[]} [ctx.pages] 该课件的**全部页面，按页码排序** —— 用来定位相邻页。
 *   不传就退化成"只分析当前页"（v0.3 的行为）。
 * @param {number} [ctx.neighborPages] 前后各带几页文字作为参考，0 = 关闭。
 */
export function pageAnalysisMessages(ctx) {
  return [
    { role: 'system', content: PAGE_ANALYSIS_SYSTEM },
    { role: 'user', content: pageUserContent(ctx) },
  ];
}

/**
 * 组装单页讲解的消息（v0.9）。user 段与 pageAnalysisMessages **完全相同**（同一页的文字、
 * 相邻页参考与截图），只换 system —— 两次调用看到的是同一份材料。
 */
export function explanationMessages(ctx) {
  return [
    { role: 'system', content: EXPLANATION_SYSTEM },
    { role: 'user', content: pageUserContent(ctx) },
  ];
}

/**
 * 「所属部分」文本块。
 * @param {{title:string, summaryLine?:string, items:Array<{id:string,label:string,title:string}>}} part
 */
function partBlock(part, page) {
  const items = part.items;
  const pos = items.findIndex((it) => it.id === page?.id);
  const first = items[0]?.label ?? '';
  const last = items[items.length - 1]?.label ?? '';
  const lines = [
    '──── 所属部分 ────',
    `部分：${part.title}（${first}–${last}，共 ${items.length} 页${pos >= 0 ? `，本页是其中第 ${pos + 1} 页` : ''}）`,
  ];
  if (part.summaryLine) lines.push(`这一部分在讲：${part.summaryLine}`);
  lines.push('这一部分各页的标题：');
  for (const it of items) {
    lines.push(`${it.label} ${it.title || '（无标题）'}${it.id === page?.id ? '  ← 本页' : ''}`);
  }
  return lines.join('\n');
}

/**
 * 「前面已经讲过的概念 / 本页首次讲解的概念」文本块（来自自动分 part 时整理出的概念首讲页）。
 * @param {{before:Array<{name:string,label:string}>, here:string[]}} concepts
 */
function conceptBlock(concepts) {
  const lines = ['──── 概念进度 ────'];
  if (concepts.before?.length) {
    lines.push('前面已经讲过的概念（本页用到时简略带过，注明出处即可）：');
    lines.push(concepts.before.map((c) => `${c.name}（${c.label}）`).join('；'));
  }
  if (concepts.here?.length) {
    lines.push(`本页首次讲解的概念（需要讲透）：${concepts.here.join('；')}`);
  }
  return lines.join('\n');
}

/** 单页调用共用的 user 段：课件背景 → 相邻页参考 → 目标页文字 → 截图。 */
function pageUserContent({
  course,
  deck,
  page,
  part = null,
  concepts = null,
  pages = [],
  neighborPages = 0,
  targetLanguage = 'zh-CN',
  sourceLanguage = 'auto',
  inlineDataUrl = null,
}) {
  const text = (page?.text ?? '').trim();
  const notes = (page?.notes ?? '').trim();

  const parts = [deckContext({ course, deck, targetLanguage, sourceLanguage })];

  // ── 所属部分（自动分 part 的结果）。放在课件背景之后、参考页之前：
  // 同一部分的各页这一段完全相同，能共享一段缓存前缀。
  if (part?.items?.length) {
    parts.push('', partBlock(part, page));
  }
  if (concepts && (concepts.before?.length || concepts.here?.length)) {
    parts.push('', conceptBlock(concepts));
  }

  // ── 参考页放在**目标页之前**。
  // 模型对开头与结尾的注意力最强；把目标页留在最后、紧邻截图与指令，它的权重最高。
  // 参考在前也符合"先给背景、再给任务"的阅读顺序。
  const idx = pages.findIndex((p) => p.id === page?.id);
  if (neighborPages > 0 && idx >= 0) {
    const refs = [];
    for (let d = 1; d <= neighborPages; d += 1) {
      const b = neighborBlock('上一页', pages[idx - d]);
      if (b) refs.push(b);
    }
    for (let d = 1; d <= neighborPages; d += 1) {
      const b = neighborBlock('下一页', pages[idx + d]);
      if (b) refs.push(b);
    }
    for (const ref of refs) parts.push('', ref.title, ref.body);
  }

  parts.push(
    '',
    // 分界线要显眼：加了参考材料之后，必须让模型一眼分清"哪些是背景、哪一页才是任务"
    '══════ 目标页（只分析这一页）══════',
    `页码：${page?.label ?? `P${(page?.index ?? 0) + 1}`}（第 ${(page?.index ?? 0) + 1} 页）`,
    '',
    '【本页抽取文本】',
    text || '（本页未能抽取到任何文字，请完全依据截图内容讲解）',
  );

  if (notes) {
    parts.push('', '【演讲者备注】', notes);
  }

  // 图片**只给目标页**
  parts.push('', '【本页截图】见下方图片。');

  return userContent(parts.join('\n'), [imageBlock(page, { inlineDataUrl })]);
}

// ═══════════════════════════════════════════════════ 自动分 part

/**
 * 自动分 part 的 system 提示词 —— 逐字节恒定。
 * 只看文字（每页标题 + 摘要），不发截图：判断主题切换靠文字足够，发几十张图又贵又慢。
 * 结构正确性（连续、不漏页、不重叠）由 api.js 的 normalizeParts() 兜底，不依赖模型自觉。
 */
const PART_SPLIT_SYSTEM = `你负责把一本课程课件按内容切分成若干"部分"（part），帮助学习者按主题分块学习。

用户会给你课件信息，以及**每一页**的页码、标题和内容摘要（有些页带有「提示」，例如可能是封面、目录或章节标题页）。
输出语言由用户消息指定（形如「输出语言：简体中文」），title 与 summary 都用输出语言。

请只输出一个合法 json 对象，不要输出任何其他文字，不要用代码块包裹：

{
  "parts": [
    {
      "title": "变分自编码器的结构",
      "start": 12,
      "end": 18,
      "summary": "一句话说清这一部分在讲什么",
      "concepts": [
        { "name": "重参数化技巧", "page": 14 },
        { "name": "KL 散度", "page": 16 }
      ]
    }
  ]
}

切分规则：

1. start、end 是**页序号**（第几页，从 1 开始，包含两端）。各部分必须**连续、首尾相接、覆盖全部页**，不能重叠、不能遗漏。
2. 切分依据是"讲的是不是同一个主题"：同一个概念、方法、推导、例子或案例应该在同一部分；主题明显切换的地方才切开。
3. 章节标题页、过渡页属于它**后面**那一部分。
4. 开头的封面、课程信息、目录等合成一个"导言"部分；末尾的致谢、参考文献、提问页等合成一个"结尾"部分（如果有的话）。
5. 粒度自适应：多数部分 4–10 页比较合适；一个主题确实很长可以更长，一个主题确实很短也可以只有 2–3 页。
   宁可略粗，也不要把同一主题切碎。整本只讲一个主题时，可以只输出一个部分。
6. title 要具体，6–14 个字，说清这一部分讲的是什么（不要写"第一部分""其他内容"这类空话）。
7. summary 用一句话概括这一部分要解决的问题或讲清的内容。
8. 页面摘要可能来自自动抽取的文字，可能有 OCR 错误或缺失；文字很少的页结合前后页判断。
9. concepts 列出这一部分**新引入并详细讲解**的主要概念、方法、公式或算法（每部分 0–8 个），
   page 是它**第一次被详细讲解**的页序号（必须落在这一部分的 start–end 之内）。
   - 只收真正需要讲解的知识点，不收普通词汇、课程信息；
   - 同一个概念在整本课件里**只出现一次**，记在它第一次被详细讲解的地方；后面页面只是用到它，就不要再列；
   - name 用学习者熟悉的叫法，可以中英并列，例如「KL 散度（KL divergence）」。
10. 输出必须是合法 json。`;

/** 一页在切分请求里的摘要长度上限（字符）。 */
const PART_PAGE_TEXT_LIMIT = 300;

/**
 * 组装自动分 part 的消息。
 * 已分析过的页用分析结果的标题与总结（更准）；没分析的页用抽取文字的第一行与前若干字。
 */
export function partSplitMessages({ course, deck, pages = [], targetLanguage = 'zh-CN', sourceLanguage = 'auto' }) {
  const lines = [
    deckContext({ course, deck, targetLanguage, sourceLanguage }),
    '',
    `【各页内容】（共 ${pages.length} 页）`,
  ];
  pages.forEach((page, i) => {
    const r = page.analysis?.status === 'done' ? page.analysis.result : null;
    const raw = String(page.text ?? '').replace(/\s+/g, ' ').trim();
    const firstLine = String(page.text ?? '').split('\n').map((l) => l.trim()).find((l) => l && !/^\d+$/.test(l)) ?? '';
    const title = clipText(r?.title || firstLine || '', 60);
    const body = clipText(r?.summary || raw, PART_PAGE_TEXT_LIMIT);
    const hints = [];
    if (raw.length < 40) hints.push('文字很少，可能是封面、章节标题页或纯图页');
    if (/\b(outline|agenda|contents|overview)\b|目录|大纲/i.test(raw.slice(0, 160))) hints.push('可能是目录或概览页');
    lines.push('', `第 ${i + 1} 页（${page.label ?? `P${i + 1}`}）${hints.length ? `［提示：${hints.join('；')}］` : ''}`);
    lines.push(`标题：${title || '（无）'}`);
    lines.push(`摘要：${body || '（本页没有可用文字）'}`);
  });
  return [
    { role: 'system', content: PART_SPLIT_SYSTEM },
    { role: 'user', content: lines.join('\n') },
  ];
}

// ═══════════════════════════════════════════════════ 问答

/**
 * 问答的 system 提示词 —— 同样逐字节恒定。
 * 这里刻意不写输出语言，语言要求放在 user 段，理由见文件头。
 */
const QA_SYSTEM = `你是一位耐心的课程助教。用户正在精读课件，会就给定的材料向你提问。

请遵守：

1. **只依据给定材料作答**。材料里没有的信息，明确说"你提供的材料里没有这部分内容"，然后可以补充说明需要看哪一页或哪个知识点才能回答。
2. 当材料包含多页时，**必须标明结论来自哪一页**（例如"按 P13 的说法……"）。跨页冲突时指出冲突，不要强行调和。
3. 答案要具体。涉及公式就写公式，涉及步骤就分步骤，涉及对比就列对比。不要给空泛的鼓励式回答。
4. 用户之前的追问都在这段对话里，回答问题时要利用这些上下文，不要重复已经讲过的东西。
5. 用 Markdown 组织答案，但不要写"很好的问题"这类客套话，直接回答。
6. 如果用户的提问本身基于误解，先指出误解再回答。`;

/**
 * 组装问答消息。历史消息原样带上（由调用方按 token 预算裁剪）。
 *
 * 关键点：页码/页内容在第一轮 user 消息里给定，之后的轮次只有问答。
 * 这样"同一页反复追问"时，前几轮的完整前缀能持续命中缓存。
 *
 * @param {{course?:object, deck?:object, pages:object[], history?:object[], question:string,
 *          targetLanguage?:string, sourceLanguage?:string, scopeLabel?:string,
 *          inlineDataUrls?:Record<string,string>, sections?:object[]}} ctx
 */
export function qaMessages({
  course,
  deck,
  pages = [],
  history = [],
  question,
  targetLanguage = 'zh-CN',
  sourceLanguage = 'auto',
  scopeLabel = '',
  inlineDataUrls = {},
}) {
  const langName = { 'zh-CN': '简体中文', 'zh-TW': '繁体中文', en: 'English' }[targetLanguage] ?? targetLanguage;

  const material = [
    deckContext({ course, deck, targetLanguage, sourceLanguage }),
    '',
    `【本次讨论范围】${scopeLabel || `共 ${pages.length} 页`}`,
    '',
    '【材料】',
  ];

  const images = [];
  for (const page of pages) {
    material.push(
      '',
      `──── ${page.label ?? `P${(page.index ?? 0) + 1}`}（第 ${(page.index ?? 0) + 1} 页）────`,
      (page.text ?? '').trim() || '（本页无抽取文本，请看截图）',
    );
    if (page.notes) material.push(`[演讲者备注] ${page.notes}`);
    const block = imageBlock(page, { inlineDataUrl: inlineDataUrls[page.id] ?? null });
    if (block) images.push(block);
  }

  material.push(
    '',
    `请用${langName}回答。接下来的提问都基于以上材料。`,
  );

  const messages = [
    { role: 'system', content: QA_SYSTEM },
    { role: 'user', content: userContent(material.join('\n'), images) },
  ];

  // 历史轮次：user / assistant 交替，原样带入
  for (const msg of history) {
    if (!msg || !msg.content) continue;
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    messages.push({ role: msg.role, content: msg.content });
  }

  messages.push({ role: 'user', content: question });
  return messages;
}

// ═══════════════════════════════════════════════════ Section 整段总结

const SECTION_SUMMARY_SYSTEM = `你是一位课程助教。用户会把**连续多页**课件交给你，这几页属于同一个章节。请综合它们，输出一个 json 对象，不要输出多余文字、不要用代码块包裹：

{
  "title": "这个章节的主题（10 字以内）",
  "overview": "整体讲了什么，以及这几页的组织逻辑",
  "outline": [
    { "page": "P13", "point": "这一页在章节里承担什么作用、讲了什么" }
  ],
  "concepts": [
    { "name": "概念名", "def": "定义", "pages": ["P13", "P14"] }
  ],
  "relations": ["概念之间的关系，例如 A 是 B 的特例、C 由 D 推导而来"],
  "pitfalls": ["这一段最容易搞错的地方"],
  "examPoints": ["最可能被考到的点，以及会怎么考"],
  "openQuestions": ["这几页里没有讲清、需要额外查资料的问题"]
}

规则：

1. outline 必须**逐页覆盖**，不能漏页，顺序按页码。
2. concepts 只收录这几页真正引入或重点讨论的概念，页内顺带提到的通用词不要收。
3. relations 要写成完整的句子，不要只给词组。
4. pitfalls 与 examPoints 若确实没有，给空数组，不要硬凑。
5. 输出必须是**合法 json**。`;

export function sectionSummaryMessages({ course, deck, pages = [], section, targetLanguage = 'zh-CN', sourceLanguage = 'auto', inlineDataUrls = {} }) {
  const material = [
    deckContext({ course, deck, targetLanguage, sourceLanguage }),
    '',
    `【章节】${section?.title ?? '未命名章节'}（共 ${pages.length} 页）`,
    '',
    '【材料】',
  ];
  const images = [];
  for (const page of pages) {
    material.push(
      '',
      `──── ${page.label ?? `P${(page.index ?? 0) + 1}`} ────`,
      (page.text ?? '').trim() || '（本页无抽取文本，请看截图）',
    );
    const block = imageBlock(page, { inlineDataUrl: inlineDataUrls[page.id] ?? null });
    if (block) images.push(block);
  }

  return [
    { role: 'system', content: SECTION_SUMMARY_SYSTEM },
    { role: 'user', content: userContent(material.join('\n'), images) },
  ];
}

// ═══════════════════════════════════════════════════ 对话整理（digest）

const DIGEST_SYSTEM = `你负责把一段学习问答整理成可复习的卡片。用户会给你完整的对话记录。请输出一个 json 对象，不要输出多余文字、不要用代码块包裹：

{
  "title": "这段对话的主题（12 字以内，要具体，不要写'关于某问题的讨论'这种废话）",
  "summary": "三五句话讲清这段对话到底搞明白了什么",
  "conclusions": ["已经形成的结论，每条一句话"],
  "confusions": ["提问者仍然没搞清、或回答没讲透的疑问"],
  "actions": ["建议接下来去做的复习动作"],
  "terms": [
    { "term": "原文术语", "zh": "中文译名", "note": "一句话解释" }
  ]
}

规则：

1. **confusions 是整张卡片里最有价值的部分**。仔细分辨哪些问题真的被解答了、哪些只是被绕过去了，宁可多留一条存疑，也不要漏。
2. conclusions 只写确实得出的结论，不要把提问本身当成结论。
3. 不要照抄对话原文，要归纳。
4. 没有内容的字段给空数组。
5. 输出必须是**合法 json**。`;

/**
 * @param {{thread:object, pageLabels?:Record<string,string>}} ctx
 */
export function digestMessages({ thread, pageLabels = {} }) {
  const scope = thread?.scope ?? {};
  const scopeText =
    scope.type === 'page'
      ? `讨论对象：${pageLabels[scope.pageId] ?? '某一页'}`
      : scope.type === 'section'
        ? '讨论对象：一个跨多页的章节联动组'
        : '讨论对象：整个课件';

  const lines = [];
  for (const msg of thread?.messages ?? []) {
    const who = msg.role === 'user' ? '提问者' : '助教';
    lines.push(`【${who}】${msg.content}`);
    lines.push('');
  }

  const body = [
    scopeText,
    `对话轮数：${(thread?.messages ?? []).filter((m) => m.role === 'user').length} 轮`,
    '',
    '【对话记录】',
    '',
    lines.join('\n'),
  ].join('\n');

  return [
    { role: 'system', content: DIGEST_SYSTEM },
    { role: 'user', content: body },
  ];
}

// ═══════════════════════════════════════════════════ 学习笔记（Markdown 输出）

const DECK_NOTES_SYSTEM = `你负责把一本课件的学习记录汇总成一份**给本人复习用**的 Markdown 笔记。

用户会给你：课件信息、各页已经生成好的分析结果、以及各段对话的整理卡片。请输出一份 Markdown 文档（**不要**用代码块把整篇包起来），结构如下：

# <课件标题>

## 一、总览
用三五句话讲清这本课件在讲什么、脉络是什么。

## 二、按页精读
每页一个小节，格式：
### P13 <标题> · 难度：<难度>
- **要点**：……
- **总结**：……
- **我的疑问与结论**：（若该页有对话整理卡片，把结论与存疑写进来；没有就省略这一条）

## 三、章节串联
把有联动组的章节单独成节，给出知识框架与概念之间的关系。

## 四、术语表
Markdown 表格，列为：英文 / 中文 / 说明 / 出现页。按出现频次从高到低排。

## 五、待解决问题
把所有对话整理卡片里的存疑项汇总成编号列表，并在每条后面标注来源页。

## 六、学习投入
页数、已分析页数、对话段数与轮数。

规则：

1. 内容全部来自给定材料，**不要添加材料里没有的知识**。
2. 术语表要去重合并，同一术语在不同页出现只保留一行，出现页列成「P3, P13」。
3. 第五章是重点，宁多勿漏。
4. 语言用输出语言。`;

export function deckNotesMessages({ course, deck, pages = [], sections = [], digests = [], targetLanguage = 'zh-CN' }) {
  const langName = { 'zh-CN': '简体中文', 'zh-TW': '繁体中文', en: 'English' }[targetLanguage] ?? targetLanguage;

  const parts = [
    `输出语言：${langName}`,
    `课程：${course?.name ?? ''}`,
    `课件：${deck?.title ?? ''}`,
    `页数：${pages.length}`,
    '',
    '【各页分析结果】',
  ];

  for (const page of pages) {
    const result = page.analysis?.result;
    if (!result) continue;
    parts.push(
      '',
      `── ${page.label ?? `P${(page.index ?? 0) + 1}`} ──`,
      `标题：${result.title ?? ''}`,
      `难度：${result.difficulty ?? ''}`,
      `总结：${result.summary ?? ''}`,
      `要点：${(result.keyPoints ?? []).join('；')}`,
      result.terms?.length
        ? `术语：${result.terms.map((t) => `${t.term}=${t.translation ?? t.zh ?? ''}`).join('，')}`
        : '',
    );
  }

  if (sections.length) {
    parts.push('', '【章节联动组】');
    for (const section of sections) {
      const labels = section.pageIds
        .map((id) => pages.find((p) => p.id === id)?.label)
        .filter(Boolean)
        .join('–');
      parts.push('', `── ${section.title}（${labels}）──`);
      const s = section.summary?.result;
      if (s) {
        parts.push(`概述：${s.overview ?? ''}`);
        parts.push(`要点：${(s.outline ?? []).map((o) => `${o.page} ${o.point}`).join('；')}`);
        parts.push(`易错：${(s.pitfalls ?? []).join('；')}`);
      } else {
        parts.push('（尚未生成整段总结）');
      }
    }
  }

  if (digests.length) {
    parts.push('', '【对话整理卡片】');
    for (const item of digests) {
      const d = item.result;
      if (!d) continue;
      parts.push(
        '',
        `── ${item.scopeLabel ?? ''} ──`,
        `主题：${d.title ?? ''}`,
        `结论：${(d.conclusions ?? []).join('；')}`,
        `存疑：${(d.confusions ?? []).join('；')}`,
        `待办：${(d.actions ?? []).join('；')}`,
      );
    }
  }

  return [
    { role: 'system', content: DECK_NOTES_SYSTEM },
    { role: 'user', content: parts.filter((line) => line !== '').join('\n') },
  ];
}

/** 供 /api/health 与前端显示，便于确认提示词是否已更新。 */
export function promptVersionInfo() {
  return {
    version: PROMPT_VERSION,
    note: PROMPT_VERSION_HINT,
    systemPrompts: {
      pageAnalysis: PAGE_ANALYSIS_SYSTEM.length,
      explanation: EXPLANATION_SYSTEM.length,
      partSplit: PART_SPLIT_SYSTEM.length,
      qa: QA_SYSTEM.length,
      sectionSummary: SECTION_SUMMARY_SYSTEM.length,
      digest: DIGEST_SYSTEM.length,
      deckNotes: DECK_NOTES_SYSTEM.length,
    },
  };
}


/** 按字符数截断，但不把 UTF-16 代理对（数学字母 𝑥 等）劈成两半。 */
function clipText(str, n) {
  const s = String(str ?? '');
  if (s.length <= n) return s;
  let end = n;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return s.slice(0, end);
}
