/**
 * src/deepseek.js — DeepSeek API 客户端。零依赖，用 Node 内置的全局 fetch。
 *
 * 覆盖四件事：
 *   1. 非流式 / 流式对话补全（含思考模式、Json Output）
 *   2. Files API 上传（手写 multipart —— 没有依赖可帮忙）
 *   3. 容错 JSON 解析（官方明确说 Json Output **有概率返回空 content**，必须兜住）
 *   4. 指数退避重试（只对真正可重试的错误重试）
 *
 * 与官方文档对齐的几个要点：
 *   - 思考模式在 OpenAI 兼容格式里是**顶层字段** `thinking: {type:'enabled'|'disabled'}`，
 *     强度用 `reasoning_effort`。思考模式下 temperature 不生效（传了也不报错，静默忽略），
 *     所以只在关闭思考时才发 temperature。
 *   - Json Output 要求 prompt 里出现 "json" 字样并给出样例（由 prompts.js 负责），
 *     且 max_tokens 要留够，否则 JSON 会被截断 —— 截断由 parseJsonLoose 兜底修复。
 *   - 图片只能出现在 user 消息里，system/assistant 带图会 400（由 prompts.js 保证）。
 *   - usage 里 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 用来观察缓存命中率，
 *     提示词前缀是否稳定直接决定输入成本（命中价是未命中的 1/50）。
 */
import { randomUUID } from 'node:crypto';
import { getConfig } from './config.js';
import { logError, sleep, clamp } from './util.js';

const RETRY_DELAYS = [1000, 3000, 8000];
const MAX_ATTEMPTS = RETRY_DELAYS.length + 1;

export class DeepSeekError extends Error {
  constructor(message, { status = 0, code = 'error', retryable = false, details = null } = {}) {
    super(message);
    this.name = 'DeepSeekError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

/** 把 HTTP 状态码映射成可读错误。只有限流与服务端错误才值得重试。 */
function errorFromStatus(status, payload) {
  const apiMessage =
    payload?.error?.message ?? payload?.message ?? (typeof payload === 'string' ? payload : '');
  const map = {
    400: ['bad-request', false, '请求格式错误'],
    401: ['auth', false, 'API Key 无效或未配置'],
    402: ['insufficient-balance', false, '账户余额不足'],
    403: ['forbidden', false, '无权访问该资源'],
    404: ['not-found', false, '接口不存在'],
    413: ['too-large', false, '请求体过大'],
    422: ['bad-request', false, '参数不合法'],
    429: ['rate-limit', true, '触发限流，稍后重试'],
    500: ['server-error', true, '服务端错误'],
    502: ['bad-gateway', true, '网关错误'],
    503: ['unavailable', true, '服务暂不可用'],
    504: ['timeout', true, '服务端超时'],
  };
  const [code, retryable, label] = map[status] ?? ['http-error', status >= 500, `HTTP ${status}`];
  const suffix = apiMessage ? `：${apiMessage}` : '';
  return new DeepSeekError(`${label}${suffix}`, { status, code, retryable, details: payload });
}

/** 组合调用方 signal 与超时 signal。 */
function withTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return AbortSignal.any([signal, timeout]);
}

async function readErrorPayload(res) {
  try {
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(0, 500);
    }
  } catch {
    return null;
  }
}

// 课件文本里常有数学字母（𝑥、𝜃 等，属于 UTF-16 代理对）。按字符数截断时可能把一对劈开，
// 留下孤立代理；JSON.stringify 会把它写成 "\ud835"，DeepSeek 服务端解析时直接报
// "unexpected end of hex escape"。发送前统一把孤立代理替换成 U+FFFD。
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
function wellFormed(s) {
  if (typeof s.toWellFormed === 'function') return s.toWellFormed();
  return s.replace(LONE_SURROGATE, '\uFFFD');
}
function safeJson(body) {
  return JSON.stringify(body, (_k, v) => (typeof v === 'string' ? wellFormed(v) : v));
}

/** 发一次请求；不做重试。返回 Response（流式）或解析后的 JSON（非流式）。 */
async function requestOnce(pathname, body, { signal, stream = false, timeoutMs }) {
  const cfg = await getConfig();
  if (!cfg.apiKey) {
    throw new DeepSeekError('尚未配置 DeepSeek API Key，请先在设置页填写', {
      code: 'no-key',
      retryable: false,
    });
  }
  const url = `${cfg.baseUrl}${pathname}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
    },
    body: safeJson(body),
    signal: withTimeout(signal, timeoutMs ?? cfg.requestTimeoutMs),
  });

  if (!res.ok) {
    const payload = await readErrorPayload(res);
    throw errorFromStatus(res.status, payload);
  }
  if (stream) return res;
  return res.json();
}

/** 带指数退避的重试包装。 */
async function withRetry(fn, { attempts = MAX_ATTEMPTS, label = 'api' } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const retryable = err instanceof DeepSeekError ? err.retryable : false;
      if (!retryable || i === attempts - 1) break;
      const delay = RETRY_DELAYS[Math.min(i, RETRY_DELAYS.length - 1)] + Math.floor(Math.random() * 400);
      logError(`${label} 第 ${i + 1} 次失败（${err.code ?? err.name}），${delay}ms 后重试`);
      await sleep(delay);
    }
  }
  throw lastError;
}

/** 组装请求体。temperature 只在关闭思考模式下发送（思考模式下它不生效）。 */
function buildBody(cfg, messages, options = {}) {
  const {
    model = cfg.model,
    json = false,
    thinking = false,
    reasoningEffort = cfg.reasoningEffort,
    maxTokens = cfg.maxTokens,
    temperature = cfg.temperature,
    stream = false,
  } = options;

  const body = {
    model,
    messages,
    max_tokens: clamp(maxTokens, 256, 384000),
    // 官方格式：顶层 thinking 字段控制思考模式开关
    thinking: { type: thinking ? 'enabled' : 'disabled' },
  };
  if (thinking) {
    body.reasoning_effort = reasoningEffort;
  } else {
    body.temperature = clamp(temperature, 0, 2);
  }
  if (json) {
    body.response_format = { type: 'json_object' };
  }
  if (stream) {
    body.stream = true;
    // 让最后一个分片带上 usage；服务端不支持时会被忽略，不会报错
    body.stream_options = { include_usage: true };
  }
  return body;
}

/** 汇总 usage，把缓存命中情况一并带出来（用于成本观察）。 */
function normalizeUsage(usage) {
  if (!usage) return null;
  const hit = usage.prompt_cache_hit_tokens ?? 0;
  const miss = usage.prompt_cache_miss_tokens ?? 0;
  return {
    promptTokens: usage.prompt_tokens ?? hit + miss,
    completionTokens: usage.completion_tokens ?? 0,
    totalTokens: usage.total_tokens ?? 0,
    cacheHit: hit,
    cacheMiss: miss,
  };
}

/**
 * 非流式对话补全。
 * @returns {Promise<{content:string, reasoning:string, usage:object|null, model:string, finishReason:string|null}>}
 */
export async function chat(messages, options = {}) {
  const cfg = await getConfig();
  const body = buildBody(cfg, messages, options);
  const payload = await withRetry(
    () => requestOnce('/chat/completions', body, { signal: options.signal, timeoutMs: options.timeoutMs }),
    { label: 'chat' },
  );
  const choice = payload?.choices?.[0];
  return {
    content: choice?.message?.content ?? '',
    reasoning: choice?.message?.reasoning_content ?? '',
    usage: normalizeUsage(payload?.usage),
    model: payload?.model ?? body.model,
    finishReason: choice?.finish_reason ?? null,
  };
}

/**
 * 流式对话补全。
 * @param {object} handlers
 * @param {(text:string)=>void} [handlers.onDelta]      正文增量
 * @param {(text:string)=>void} [handlers.onReasoning]  思维链增量（思考模式开启时才有）
 * @returns {Promise<{content:string, reasoning:string, usage:object|null, model:string, finishReason:string|null}>}
 */
export async function chatStream(messages, options = {}, handlers = {}) {
  const cfg = await getConfig();
  const body = buildBody(cfg, messages, { ...options, stream: true });
  const res = await withRetry(
    () => requestOnce('/chat/completions', body, { signal: options.signal, stream: true, timeoutMs: options.timeoutMs }),
    { label: 'chatStream' },
  );

  let content = '';
  let reasoning = '';
  let usage = null;
  let model = body.model;
  let finishReason = null;

  const decoder = new TextDecoder();
  let buffer = '';

  const handleEvent = (raw) => {
    // 单条 SSE 事件：可能有多行 data:
    const dataLines = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trimStart();
      if (!trimmed.startsWith('data:')) continue;
      dataLines.push(trimmed.slice(5).trimStart());
    }
    if (!dataLines.length) return false;
    const data = dataLines.join('\n');
    if (data === '[DONE]') return true;

    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      return false; // 分片异常就跳过，不要让整条流挂掉
    }
    if (parsed.model) model = parsed.model;
    if (parsed.usage) usage = normalizeUsage(parsed.usage);
    const choice = parsed.choices?.[0];
    if (!choice) return false;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      handlers.onReasoning?.(delta.reasoning_content);
    }
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      handlers.onDelta?.(delta.content);
    }
    return false;
  };

  if (res.body) {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      // 统一换行，避免 \r\n\r\n 与 \n\n 两种分隔符都要处理
      buffer = buffer.replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (handleEvent(raw)) {
          buffer = '';
          break;
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleEvent(buffer);
  }

  return { content, reasoning, usage, model, finishReason };
}

// ════════════════════════════════════════════════════════════ 容错 JSON 解析

function tryParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // undefined 作为"失败"哨兵；JSON.parse 永远不返回 undefined
  }
}

/** 删掉对象/数组里多余的尾逗号：{"a":1,} → {"a":1} */
function stripTrailingCommas(text) {
  return text.replace(/,(\s*[}\]])/g, '$1');
}

/**
 * 补全被截断的 JSON（max_tokens 用尽时很常见）。
 * 会跟踪字符串与转义状态，避免把字符串里的括号算进去。
 */
function closeUnbalanced(text) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = text;
  if (inString) out += '"';
  // 尾随的逗号会让补括号后的 JSON 非法
  out = out.replace(/,\s*$/, '');
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    out += stack[i] === '{' ? '}' : ']';
  }
  return out;
}

/**
 * 修复 JSON 字符串里**非法的**反斜杠转义。
 *
 * 模型写 LaTeX 时经常漏掉 JSON 转义，直接吐 `\alpha`；而 `\a` 不是合法 JSON 转义，
 * JSON.parse 会直接抛错。这里把「反斜杠 + 非转义字符」补成 `\\`。
 *
 * ⚠️ 只处理**非法**转义。合法的 \n \t \" \\ \uXXXX 一律原样保留 ——
 * 否则会把正文里正常的换行符一起搞坏。
 */
function escapeInvalidBackslashes(s) {
  let out = '';
  let inString = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (ch === '\\') {
      const next = s[i + 1];
      if (next === undefined) {
        out += '\\\\';
        continue;
      }
      // \u 必须跟 4 位十六进制，否则同样非法
      if (next === 'u') {
        const hex = s.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += `\\u${hex}`;
          i += 5;
          continue;
        }
        out += '\\\\';
        continue;
      }
      if ('"\\/bfnrt'.includes(next)) {
        out += `\\${next}`;
        i += 1;
        continue;
      }
      out += '\\\\'; // 非法转义 → 还原成字面反斜杠
      continue;
    }
    out += ch;
    if (ch === '"') inString = false;
  }
  return out;
}

/** 被 JSON 合法转义悄悄吃掉的 LaTeX 命令首字母的还原表。 */
const SWALLOWED_BACK = { '\b': 'b', '\f': 'f', '\n': 'n', '\r': 'r', '\t': 't' };

/**
 * 还原**被合法转义吃掉**的 LaTeX 命令 —— 这类损坏不会报错，只会静默毁掉公式：
 *
 *   \frac   →  \f 是合法转义（换页符）  →  变成 <FF>rac
 *   \nabla  →  \n 是合法转义（换行）    →  变成 <LF>abla
 *   \times  →  \t 是合法转义（制表符）  →  变成 <TAB>imes
 *   \beta   →  \b 是合法转义（退格）    →  变成 <BS>eta
 *   \rho    →  \r 是合法转义（回车）    →  变成 <CR>ho
 *
 * 判据只能用「控制字符 + 紧跟拉丁字母」，但**普通正文里 `\n` 后面跟字母也是合法的**
 * （英文句子的换行）。所以本函数只修 `$...$` / `$$...$$` 数学区间**内部**的内容，
 * 区间外一概不动。`latex` 字段另由调用方处理。
 */
function fixMathSpans(text) {
  if (!text.includes('$')) return text;
  return text.replace(/\$\$[\s\S]+?\$\$|\$[^$\n]+?\$/g, (span) =>
    span.replace(/[\b\f\n\r\t](?=[a-zA-Z])/g, (m) => `\\${SWALLOWED_BACK[m]}`),
  );
}

/** 深度遍历解析结果，修复所有字符串里数学区间内的被吃掉转义。 */
function repairMathInValue(value) {
  if (typeof value === 'string') return fixMathSpans(value);
  if (Array.isArray(value)) return value.map(repairMathInValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = repairMathInValue(v);
    return out;
  }
  return value;
}

/**
 * 导出给 api.js 用：把已经落成字符串的 latex 字段还原。
 * latex 字段内不该出现任何控制字符，所以这里可以无条件还原，不需要 $ 区间这个线索。
 */
export function fixLatexString(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/[\b\f\n\r\t](?=[a-zA-Z])/g, (m) => `\\${SWALLOWED_BACK[m]}`);
}

/**
 * 三层兜底的 JSON 解析。解析不出就返回 null（调用方据此重试或标记待人工确认）。
 * @returns {any|null}
 */
export function parseJsonLoose(text) {
  if (typeof text !== 'string') return null;
  const original = text.trim();
  if (!original) return null;

  // 第零层：先修非法的反斜杠转义。放在最前面，因为它是 LaTeX 场景下最常见的失败原因，
  // 且修完之后往往第一层就能直接解析成功。
  const fixed = escapeInvalidBackslashes(original);

  /** tryParse 成功时返回解析值（可能是 null），失败时返回 undefined。 */
  const accept = (parsed) => (parsed === undefined ? undefined : parsed === null ? null : repairMathInValue(parsed));

  // 第一层：直接解析。先试原样，再试修过转义的。
  for (const candidate of [original, fixed]) {
    const parsed = accept(tryParse(candidate));
    if (parsed !== undefined) return parsed;
  }

  // 第二层：剥离 ```json 代码块围栏
  let work = fixed;
  const fence = fixed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    const inner = fence[1].trim();
    const parsed = accept(tryParse(inner));
    if (parsed !== undefined) return parsed;
    work = inner;
  }

  // 第三层：截取第一个 { 到最后一个 }，并尝试修复
  const start = work.indexOf('{');
  if (start >= 0) {
    const end = work.lastIndexOf('}');
    if (end > start) {
      const slice = work.slice(start, end + 1);
      for (const candidate of [slice, stripTrailingCommas(slice), closeUnbalanced(slice)]) {
        const parsed = accept(tryParse(candidate));
        if (parsed !== undefined) return parsed;
      }
    }
    // 完全被截断：从第一个 { 起补齐
    const closedTail = accept(tryParse(closeUnbalanced(stripTrailingCommas(work.slice(start)))));
    if (closedTail !== undefined) return closedTail;
  }

  return null;
}

/**
 * Json Output 专用：官方说明**有概率返回空 content**，所以这里会重试，
 * 并在返回时告知是否成功解析，让调用方决定是标为失败还是待人工确认。
 *
 * @returns {Promise<{ok:boolean, data:any|null, raw:string, usage:object|null, model:string, attempts:number, emptyCount:number}>}
 */
export async function chatJson(messages, options = {}) {
  const maxAttempts = clamp(options.jsonAttempts ?? 3, 1, 5);
  let raw = '';
  let usage = null;
  let model = '';
  let emptyCount = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const result = await chat(messages, { ...options, json: true });
    raw = result.content ?? '';
    usage = result.usage ?? usage;
    model = result.model ?? model;

    if (!raw.trim()) {
      // 空 content：官方已知问题，直接重试
      emptyCount += 1;
      logError(`Json Output 返回空 content（第 ${attempt}/${maxAttempts} 次）`);
      continue;
    }

    const data = parseJsonLoose(raw);
    if (data !== null && typeof data === 'object') {
      return { ok: true, data, raw, usage, model, attempts: attempt, emptyCount };
    }
    logError(`JSON 解析失败（第 ${attempt}/${maxAttempts} 次），原文前 200 字：${raw.slice(0, 200)}`);
  }

  return { ok: false, data: null, raw, usage, model, attempts: maxAttempts, emptyCount };
}

// ════════════════════════════════════════════════════════════ Files API

/**
 * 上传图片到 Files API，返回可复用的 file_id。
 *
 * 为什么用它而不是每轮内联 base64：一页课件会被反复追问，内联等于每轮把图片重传一遍，
 * 每题平白多 1~2 秒延迟。上传一次之后只引用 id。
 *
 * multipart 是手写的 —— 本项目没有依赖来做这件事。注意 Content-Disposition 里的文件名
 * 必须清洗掉引号与换行，否则会破坏分隔符结构。
 *
 * @param {Buffer} buffer
 * @param {string} filename
 * @param {string} contentType
 * @returns {Promise<{id:string, bytes:number, filename:string}>}
 */
export async function uploadFile(buffer, filename, contentType = 'image/png', { signal } = {}) {
  const cfg = await getConfig();
  if (!cfg.apiKey) {
    throw new DeepSeekError('尚未配置 DeepSeek API Key，请先在设置页填写', {
      code: 'no-key',
      retryable: false,
    });
  }
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new DeepSeekError('上传内容为空', { code: 'empty-file', retryable: false });
  }

  const safeName = String(filename || 'upload.png')
    .replace(/["\r\n\\]/g, '_')
    .slice(0, 200);
  const boundary = `----ForLectureBoundary${randomUUID().replace(/-/g, '')}`;

  // 手工拼 multipart 体。字段顺序无要求，但每个部分都必须以 CRLF 分隔。
  const head = Buffer.from(
    `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="purpose"\r\n\r\n' +
      'user_data\r\n' +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([head, buffer, tail]);

  const payload = await withRetry(
    async () => {
      const res = await fetch(`${cfg.baseUrl}/files`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.apiKey}`,
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(body.length),
        },
        body,
        signal: withTimeout(signal, cfg.requestTimeoutMs),
      });
      if (!res.ok) {
        const errPayload = await readErrorPayload(res);
        throw errorFromStatus(res.status, errPayload);
      }
      return res.json();
    },
    { label: 'uploadFile' },
  );

  return {
    id: payload?.id ?? '',
    bytes: payload?.bytes ?? buffer.length,
    filename: payload?.filename ?? safeName,
  };
}

/** 删除 Files API 上的文件（清理课件时调用，失败不致命）。 */
export async function deleteFile(fileId, { signal } = {}) {
  const cfg = await getConfig();
  if (!cfg.apiKey || !fileId) return { ok: false };
  try {
    const res = await fetch(`${cfg.baseUrl}/files/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      signal: withTimeout(signal, 30000),
    });
    return { ok: res.ok };
  } catch {
    return { ok: false };
  }
}

// ════════════════════════════════════════════════════════════ 连通性测试

/**
 * 设置页的「测试连接」：发一条极短的请求，回报模型、延迟与缓存情况。
 * 特意只用几个 token，避免测试本身花钱。
 */
export async function testConnection() {
  const cfg = await getConfig();
  if (!cfg.apiKey) {
    return { ok: false, code: 'no-key', message: '尚未填写 API Key' };
  }
  const started = Date.now();
  try {
    const result = await chat([{ role: 'user', content: 'ping' }], {
      maxTokens: 8,
      thinking: false,
      temperature: 0,
    });
    return {
      ok: true,
      model: result.model,
      latencyMs: Date.now() - started,
      usage: result.usage,
      baseUrl: cfg.baseUrl,
    };
  } catch (err) {
    return {
      ok: false,
      code: err?.code ?? 'error',
      status: err?.status ?? 0,
      message: err?.message ?? String(err),
      latencyMs: Date.now() - started,
      baseUrl: cfg.baseUrl,
    };
  }
}

/** 暴露给 /api/health：不发请求，只报告配置是否就绪。 */
export async function readiness() {
  const cfg = await getConfig();
  return { hasApiKey: Boolean(cfg.apiKey), baseUrl: cfg.baseUrl, model: cfg.model };
}
