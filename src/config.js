/**
 * 配置层：设置存本地 data/config.json，API Key 只留在服务端，
 * 发给前端的一律是脱敏结果（masked）。
 *
 * 模型名注意：当前 DeepSeek 产品线是 `deepseek-flash` 与 `deepseek-v4-pro`。
 * `deepseek-chat` / `deepseek-reasoner` 已不是现行名称。
 * 只有 `deepseek-flash` 支持**图像理解**，而本项目要靠它读课件截图，所以默认必须是它。
 */
import path from 'node:path';
import { readJson, writeJsonAtomic, clamp, log } from './util.js';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const COURSES_DIR = path.join(DATA_DIR, 'courses');
export const DECKS_DIR = path.join(DATA_DIR, 'decks');
export const EXPORT_DIR = path.join(DATA_DIR, 'exports');

export const DEFAULTS = Object.freeze({
  /** DeepSeek API Key，仅存本地，不回传前端。 */
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',

  // ---- 模型 ----
  /** 主模型。必须是支持图像理解的 deepseek-flash。 */
  model: 'deepseek-flash',
  /** 备选模型（不支持图像理解，仅作对比用）。 */
  reasoningModel: 'deepseek-v4-pro',

  // ---- 思考模式 ----
  /**
   * 逐页批量分析是否开启思考模式。
   * 默认关闭：这是格式化的转述任务，思维链按输出 token 计费，开了会让几百页的
   * 批量任务又慢又贵，而质量收益很小。
   */
  thinkingForAnalysis: false,
  /*
   * 逐页分析时附带前后各几页的**文字**作为参考（0 = 关闭）。
   * 课件里的符号与缩写常在上一页定义，单页分析会因此写出"本页未定义"。
   * 刻意只带文字、不带截图：发送相邻页图片会稀释"以本页截图为准"这条最高优先级的规则。
   */
  analysisNeighborPages: 1,
  /** 问答是否开启思考模式。默认开启：用户是真的在问问题，需要推理质量。 */
  thinkingForQA: true,
  /** 思考强度：low / high / max。 */
  reasoningEffort: 'high',

  // ---- 语言 ----
  /** 课件原文语言，'auto' 表示让模型自行判断。 */
  sourceLanguage: 'auto',
  /** 译文 / 讲解语言。 */
  targetLanguage: 'zh-CN',

  // ---- 渲染 ----
  /**
   * 页面图渲染方式：
   *   'auto'    优先服务端原生引擎，不可用时自动降级到浏览器
   *   'server'  强制服务端（不可用就报错）
   *   'browser' 强制浏览器端 pdf.js
   */
  renderBackend: 'auto',
  /** 渲染 DPI。144 已与 DeepSeek 的图像缩放目标匹配，调高没有收益。 */
  dpi: 144,
  /** 是否把页面图交给模型（deepseek-flash 支持图像理解）。关掉则退化为纯文本分析。 */
  visionEnabled: true,

  // ---- 流水线 ----
  /** 导入后是否自动排队做逐页分析。 */
  autoAnalyzeOnImport: true,
  /** 导入后是否自动按内容把课件分成若干 part（一次模型调用；少于 8 页的课件不分）。 */
  autoPartOnImport: true,
  /** 逐页分析的并发数。deepseek-flash 并发上限 2500，本地磁盘也无压力，6 足够稳。 */
  analysisConcurrency: 10,

  // ---- 问答 ----
  /** 每积累多少轮问答自动整理一次对话（0 = 关闭自动整理）。 */
  autoDigestEveryTurns: 6,
  /** 问答历史裁剪的 token 预算。模型上下文 1M，留足余量即可。 */
  qaHistoryBudgetTokens: 120000,
  /** 单页问答时是否允许模型参考前后相邻页。 */
  qaIncludeNeighborPages: false,

  // ---- 生成参数 ----
  /**
   * 温度。注意：**思考模式下 temperature 不生效**（传了也不报错，静默忽略）。
   * 所以只有关闭思考的批量分析会真正用到它。
   */
  temperature: 0.3,
  /** 单次回复上限。Json Output 官方提示要留够，否则 JSON 会被截断。 */
  // 8000 → 12000：v0.3 的 translation 是「原文+译文」双份输出，加上更详尽的多字段规则，
  // 信息密集页（公式推导、大表格）有顶到上限把 JSON 截断的风险。截断后的残缺数据
  // 在界面上看起来像"这页就这么多"，用户无从察觉，所以宁可把余量给足。
  maxTokens: 12000,
  /** 单次 API 请求超时（毫秒）。 */
  requestTimeoutMs: 300000,

  // ---- 服务 ----
  /** 服务端口。 */
  port: 5178,
  /** 监听地址。改成 0.0.0.0 可让同一局域网内的其他设备访问。 */
  host: '127.0.0.1',
});

let cache = null;

function normalize(raw) {
  const merged = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const renderBackend = ['auto', 'server', 'browser'].includes(merged.renderBackend)
    ? merged.renderBackend
    : 'auto';
  const reasoningEffort = ['low', 'high', 'max'].includes(merged.reasoningEffort)
    ? merged.reasoningEffort
    : 'high';
  return {
    ...merged,
    apiKey: String(merged.apiKey ?? '').trim(),
    baseUrl: String(merged.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, ''),
    model: String(merged.model || DEFAULTS.model),
    reasoningModel: String(merged.reasoningModel || DEFAULTS.reasoningModel),
    thinkingForAnalysis: Boolean(merged.thinkingForAnalysis),
    // 0 是合法值（关闭），所以不能用 `|| 默认值` 那种写法
    analysisNeighborPages: clamp(
      Number.isFinite(Number(merged.analysisNeighborPages))
        ? Number(merged.analysisNeighborPages)
        : DEFAULTS.analysisNeighborPages,
      0,
      3,
    ),
    thinkingForQA: Boolean(merged.thinkingForQA),
    reasoningEffort,
    renderBackend,
    dpi: clamp(merged.dpi, 24, 600),
    analysisConcurrency: clamp(merged.analysisConcurrency, 1, 16),
    autoDigestEveryTurns: clamp(merged.autoDigestEveryTurns, 0, 50),
    qaHistoryBudgetTokens: clamp(merged.qaHistoryBudgetTokens, 2000, 900000),
    temperature: clamp(merged.temperature, 0, 2),
    maxTokens: clamp(merged.maxTokens, 256, 384000),
    requestTimeoutMs: clamp(merged.requestTimeoutMs, 5000, 1800000),
    port: clamp(merged.port, 1, 65535),
  };
}

export async function getConfig() {
  if (!cache) {
    cache = normalize(await readJson(CONFIG_FILE, {}));
  }
  return cache;
}

export async function updateConfig(patch) {
  const current = await getConfig();
  const next = normalize({ ...current, ...(patch || {}) });
  cache = next;
  await writeJsonAtomic(CONFIG_FILE, next);
  log('配置已更新');
  return next;
}

/** 首次启动时把默认配置落盘，方便用户直接编辑文件。 */
export async function ensureConfigFile() {
  const raw = await readJson(CONFIG_FILE, null);
  if (raw === null) {
    const cfg = await getConfig();
    await writeJsonAtomic(CONFIG_FILE, cfg);
    return cfg;
  }
  return getConfig();
}

/** 前端可见的设置：隐藏 API Key，只暴露是否已配置。 */
export function publicConfig(cfg) {
  const { apiKey, ...rest } = cfg;
  return {
    ...rest,
    hasApiKey: Boolean(apiKey),
    apiKeyPreview: apiKey ? `${apiKey.slice(0, 6)}…${apiKey.slice(-4)}` : '',
  };
}
