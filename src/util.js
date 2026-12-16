/**
 * 通用工具层：无第三方依赖，只用 Node 内置模块。
 * 包含 id 生成、原子化 JSON 落盘、HTTP 请求/响应助手、SSE、并发限流。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// ---------------------------------------------------------------- 基础

/** 生成短 id，带可读前缀，例如 `pg_3f9a1c2b`。 */
export function uid(prefix = 'id') {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function nowIso() {
  return new Date().toISOString();
}

/** 统一日志前缀，方便在终端里区分来源。 */
export function log(...args) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...args);
}

export function logError(...args) {
  console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...args);
}

// ---------------------------------------------------------------- 文件

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** 读 JSON；文件不存在或内容损坏时返回 fallback，并给出告警（不抛错）。 */
export async function readJson(file, fallback = null) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logError(`读取 JSON 失败 ${file}: ${err.message}，已回退到默认值`);
    }
    return fallback;
  }
}

/**
 * 原子写 JSON：先写临时文件再 rename，避免进程中断把数据文件写坏。
 * 同一个目标路径的写入会串行化，防止并发请求互相覆盖。
 */
const writeChains = new Map();

export function writeJsonAtomic(file, data) {
  const prev = writeChains.get(file) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      await ensureDir(path.dirname(file));
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      const body = `${JSON.stringify(data, null, 2)}\n`;
      await fs.writeFile(tmp, body, 'utf8');
      await fs.rename(tmp, file);
    })
    .catch((err) => {
      logError(`写入 JSON 失败 ${file}: ${err.message}`);
      throw err;
    })
    .finally(() => {
      if (writeChains.get(file) === next) writeChains.delete(file);
    });
  writeChains.set(file, next);
  return next;
}

/** 原子写文本文件（Markdown 导出等）。 */
export function writeTextAtomic(file, text) {
  return writeJsonAtomicRaw(file, text);
}

async function writeJsonAtomicRaw(file, text) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, file);
}

/**
 * 把用户可控的相对路径安全地拼到 root 下，拦截 `..` 与绝对路径逃逸。
 */
export function safeJoin(root, ...parts) {
  const target = path.resolve(root, ...parts);
  const rel = path.relative(path.resolve(root), target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new HttpError(400, '非法路径');
  }
  return target;
}

// ---------------------------------------------------------------- 并发

/**
 * 有限并发地遍历数组，保持结果顺序。
 * 用于批量调用 LLM 时不要一次性打爆 API。
 */
export async function mapLimit(items, limit, worker) {
  const list = [...items];
  const size = Math.max(1, Math.min(Number(limit) || 1, list.length || 1));
  const results = new Array(list.length);
  let cursor = 0;
  let firstError = null;
  const runners = Array.from({ length: size }, async () => {
    while (cursor < list.length) {
      const i = cursor++;
      if (firstError) return;
      try {
        results[i] = await worker(list[i], i);
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (firstError) throw firstError;
  return results;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------- HTTP

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.details = details;
  }
}

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** 读取请求体，超过 limit 字节直接中断并报 413。 */
export function readBody(req, limit = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, '上传内容过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJsonBody(req, limit = 32 * 1024 * 1024) {
  const raw = await readBody(req, limit);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

// ---------------------------------------------------------------- SSE

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

/** 打开一个 SSE 流。返回一个带 send/end/close 的小对象。 */
export function openSse(res) {
  res.writeHead(200, SSE_HEADERS);
  res.write(': connected\n\n');
  let closed = false;
  const onClose = () => {
    closed = true;
  };
  res.on('close', onClose);
  return {
    get closed() {
      return closed || res.writableEnded;
    },
    send(event, data) {
      if (this.closed) return false;
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      res.write(`event: ${event}\n`);
      for (const line of payload.split('\n')) res.write(`data: ${line}\n`);
      res.write('\n');
      return true;
    },
    comment(text) {
      if (this.closed) return;
      res.write(`: ${text}\n\n`);
    },
    end() {
      if (closed) return;
      res.off('close', onClose);
      try {
        res.end();
      } catch {
        /* 连接已断开，忽略 */
      }
      closed = true;
    },
  };
}

/** 把异步迭代器的分片转成 SSE delta，并在结束时下发 done。 */
export async function pipeSse(res, producer, { onDone, onError } = {}) {
  const sse = openSse(res);
  try {
    const result = await producer((chunk) => sse.send('delta', { text: chunk }));
    sse.send('done', onDone ? await onDone(result) : {});
  } catch (err) {
    logError('SSE 处理失败:', err.message);
    if (!sse.closed) {
      sse.send('error', { message: err.message ?? String(err) });
    }
    onError?.(err);
  } finally {
    sse.end();
  }
}

// ---------------------------------------------------------------- 杂项

/** 从任意字符串派生一个可用于文件名的 slug，保留中文。 */
export function slugify(input, fallback = 'untitled') {
  const s = String(input ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80);
  return s || fallback;
}

export function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(Math.max(n, min), max);
}

/** 粗略估算 token 数，用于上下文裁剪与成本提示。CJK 约 1 字 1 token，拉丁约 4 字符 1 token。 */
export function approxTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const rest = s.length - cjk;
  return Math.ceil(cjk + rest / 4);
}

/**
 * 按 token 预算裁剪历史消息，从最旧开始丢，但始终保留最近 keepRecent 条。
 */
export function trimHistory(messages, budgetTokens, keepRecent = 6) {
  const list = Array.isArray(messages) ? [...messages] : [];
  if (!list.length) return list;
  const kept = [];
  let used = 0;
  const recentCut = Math.max(0, list.length - keepRecent);
  // 先无条件保留最近若干条
  const head = list.slice(0, recentCut);
  const tail = list.slice(recentCut);
  for (const m of tail) used += approxTokens(m.content);
  for (let i = head.length - 1; i >= 0; i -= 1) {
    const cost = approxTokens(head[i].content);
    if (used + cost > budgetTokens) break;
    used += cost;
    kept.unshift(head[i]);
  }
  return [...kept, ...tail];
}
