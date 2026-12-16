/**
 * web/js/api.js —— 后端接口封装 + SSE 客户端。
 *
 * 两个要点：
 *   1. 所有请求走同一个 request()，统一处理 JSON 解析与错误体（后端错误统一是 {error, details}）。
 *   2. SSE 用 fetch + ReadableStream 手工解帧，**不用 EventSource** ——
 *      因为 EventSource 只能发 GET，而提问必须 POST 一个 JSON body。
 *
 * 解帧规则（与后端 util.js 的 openSse 对应）：
 *   - 事件块之间用空行分隔（已把 \r\n 统一成 \n）
 *   - `event: xxx` 指定事件名，`data: xxx` 是负载（多行 data 用 \n 拼接）
 *   - 以 `:` 开头的是注释行（后端用它做 15 秒心跳），必须忽略
 */

/**
 * @param {string} path
 * @param {{method?:string, body?:any, raw?:BodyInit, contentType?:string, signal?:AbortSignal}} [options]
 */
export async function request(path, { method = 'GET', body, raw, contentType, signal } = {}) {
  const init = { method, headers: {}, signal };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json; charset=utf-8';
    init.body = JSON.stringify(body);
  }
  if (raw !== undefined) {
    init.body = raw;
    init.headers['content-type'] = contentType ?? 'application/octet-stream';
  }

  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    // 网络层失败（服务没起来 / 连接被断）
    const e = new Error(`无法连接后端：${err.message}`);
    e.offline = true;
    throw e;
  }

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const err = new Error(data?.error ?? `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    err.details = data?.details ?? null;
    err.body = data;
    throw err;
  }
  return data;
}

/**
 * 打开一个 SSE 流并逐事件回调。返回一个 Promise，流结束时 resolve。
 *
 * @param {string} path
 * @param {{body?:any, onEvent?:(event:string, data:any)=>void, signal?:AbortSignal}} options
 */
export async function stream(path, { body, onEvent, signal } = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body ?? {}),
    signal,
  });

  if (!res.ok) {
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* 非 JSON 错误体 */
    }
    const err = new Error(data?.error ?? `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    throw err;
  }
  if (!res.body) throw new Error('响应没有可读流，浏览器可能不支持流式读取');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatch = (block) => {
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue; // 注释/心跳，忽略
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        // 按 SSE 规范，冒号后若有一个空格要去掉，其余原样保留
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (!dataLines.length) return;
    const joined = dataLines.join('\n');
    let data = joined;
    try {
      data = JSON.parse(joined);
    } catch {
      /* 不是 JSON 就原样传字符串 */
    }
    onEvent?.(event, data);
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    buffer = buffer.replace(/\r\n/g, '\n');
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (block.trim()) dispatch(block);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) dispatch(buffer);
}

// ═══════════════════════════════════════════════════════ 具体接口

export const api = {
  // 健康与配置
  health: () => request('/api/health'),
  getConfig: () => request('/api/config'),
  patchConfig: (patch) => request('/api/config', { method: 'PATCH', body: patch }),
  testConnection: () => request('/api/config/test', { method: 'POST', body: {} }),

  // 课程
  listCourses: () => request('/api/courses'),
  createCourse: (body) => request('/api/courses', { method: 'POST', body }),
  updateCourse: (id, patch) => request(`/api/courses/${id}`, { method: 'PATCH', body: patch }),
  deleteCourse: (id) => request(`/api/courses/${id}?withDecks=1`, { method: 'DELETE' }),

  // 课件
  createDeck: (courseId, body) => request(`/api/courses/${courseId}/decks`, { method: 'POST', body }),
  reorderDecks: (courseId, ids) =>
    request(`/api/courses/${courseId}/decks/reorder`, { method: 'POST', body: { ids } }),
  getDeck: (id) => request(`/api/decks/${id}`),
  updateDeck: (id, patch) => request(`/api/decks/${id}`, { method: 'PATCH', body: patch }),
  deleteDeck: (id) => request(`/api/decks/${id}`, { method: 'DELETE' }),
  uploadSource: (id, ext, bytes) =>
    request(`/api/decks/${id}/source?ext=${encodeURIComponent(ext)}`, { method: 'PUT', raw: bytes }),
  sourceUrl: (id) => `/api/decks/${id}/source`,
  renderStatus: (id) => request(`/api/decks/${id}/render/status`),
  startRender: (id) => request(`/api/decks/${id}/render`, { method: 'POST', body: {} }),

  // 页面
  getPages: (id, withAnalysis = true) =>
    request(`/api/decks/${id}/pages?withAnalysis=${withAnalysis ? 1 : 0}`),
  bulkPages: (id, pages) => request(`/api/decks/${id}/pages/bulk`, { method: 'PUT', body: { pages } }),
  patchPage: (deckId, pageId, patch) =>
    request(`/api/decks/${deckId}/pages/${pageId}`, { method: 'PATCH', body: patch }),
  uploadPageImage: (deckId, pageId, ext, bytes) =>
    request(`/api/decks/${deckId}/pages/${pageId}/image?ext=${encodeURIComponent(ext)}`, {
      method: 'PUT',
      raw: bytes,
    }),
  pageImageUrl: (deckId, pageId, cacheBust = '') =>
    `/api/decks/${deckId}/pages/${pageId}/image${cacheBust ? `?v=${encodeURIComponent(cacheBust)}` : ''}`,
  analyzePage: (deckId, pageId, force = false) =>
    request(`/api/decks/${deckId}/pages/${pageId}/analyze?force=${force ? 1 : 0}`, {
      method: 'POST',
      body: {},
    }),

  /**
   * 单页分析（流式）。讲解边生成边推送。
   * @param {(event:string, data:any)=>void} onEvent 事件：reason / delta / reset / structured / done / error
   */
  analyzePageStream: (deckId, pageId, force, onEvent, signal) =>
    stream(`/api/decks/${deckId}/pages/${pageId}/analyze-stream`, {
      body: { force: force === true },
      onEvent,
      signal,
    }),

  // 批量分析（服务端后台跑，前端轮询进度）
  analyzeAll: (deckId, body = {}) =>
    request(`/api/decks/${deckId}/analyze-all`, { method: 'POST', body }),
  analyzeStatus: (deckId) => request(`/api/decks/${deckId}/analyze-status`),
  analyzeCancel: (deckId) =>
    request(`/api/decks/${deckId}/analyze-cancel`, { method: 'POST', body: {} }),

  // 自动分 part 与联动组（part = source:'auto' 的联动组）
  autoParts: (deckId, body = {}) => request(`/api/decks/${deckId}/parts/auto`, { method: 'POST', body }),
  renameSection: (deckId, sid, title) =>
    request(`/api/decks/${deckId}/sections/${sid}`, { method: 'PATCH', body: { title } }),
  deleteSection: (deckId, sid) => request(`/api/decks/${deckId}/sections/${sid}`, { method: 'DELETE' }),
  mergeSectionNext: (deckId, sid) =>
    request(`/api/decks/${deckId}/sections/${sid}/merge-next`, { method: 'POST', body: {} }),
  splitSection: (deckId, sid, pageId) =>
    request(`/api/decks/${deckId}/sections/${sid}/split`, { method: 'POST', body: { pageId } }),
  summarizeSection: (deckId, sid) =>
    request(`/api/decks/${deckId}/sections/${sid}/summarize`, { method: 'POST', body: {} }),

  // 对话
  listThreads: (deckId) => request(`/api/decks/${deckId}/threads`),
  /**
   * 按 scope 解析线程。`create` 缺省 false —— 浏览页面时只查不建，避免留下空线程。
   * 找不到时后端返回 null，调用方按"还没提过问"处理。
   */
  resolveThread: (deckId, scope, create = false) =>
    request(`/api/decks/${deckId}/threads`, { method: 'POST', body: { scope, create } }),
  getThread: (deckId, threadId) => request(`/api/decks/${deckId}/threads/${threadId}`),
  deleteThread: (deckId, threadId) =>
    request(`/api/decks/${deckId}/threads/${threadId}`, { method: 'DELETE' }),

  /** 把一段对话整理成复习卡片。这是同步调用，思考模式下可能十几秒。 */
  digestThread: (deckId, threadId) =>
    request(`/api/decks/${deckId}/threads/${threadId}/digest`, { method: 'POST', body: {} }),

  /**
   * 提问并流式接收回答。
   * @param {(event:string, data:any)=>void} onEvent 事件：user / delta / reason / done / error
   * @param {string[]|null} contextPageIds 本次提问要包含的页；null 表示用线程 scope 的默认范围
   */
  streamMessage: (deckId, threadId, question, onEvent, signal, contextPageIds = null) =>
    stream(`/api/decks/${deckId}/threads/${threadId}/messages`, {
      body: { question, contextPageIds },
      onEvent,
      signal,
    }),
};
