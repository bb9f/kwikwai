#!/usr/bin/env node
/**
 * server.js — 应用入口。
 *
 * 职责边界：
 *   - 静态托管整个 `web/` 目录（**含 `web/vendor/`**，本地 pdf.js 副本要靠它才能取到；
 *     用 file:// 直接打开页面时浏览器会因模块跨源策略拒绝加载本地 .mjs，所以必须走 http）
 *   - 把 `/api/*` 交给 src/api.js 的 handleApi
 *   - 启动自检与友好横幅
 *
 * 路由约定：handleApi(req, res, url) 返回 true 表示已处理，false 表示没有匹配的接口。
 * 这样 server.js 不需要知道任何具体接口。
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT, DATA_DIR, COURSES_DIR, DECKS_DIR, EXPORT_DIR, ensureConfigFile, getConfig, publicConfig } from './src/config.js';
import { ensureDir, log, logError, sendJson, sendText, HttpError } from './src/util.js';
import { sendFile } from './src/files.js';
import { handleApi } from './src/api.js';
import { probe, disposeConverter } from './src/render.js';

const WEB_DIR = path.join(ROOT, 'web');

/** 从命令行读 --port，方便临时换端口（默认取配置）。 */
function cliPort() {
  const idx = process.argv.indexOf('--port');
  if (idx >= 0 && process.argv[idx + 1]) {
    const n = Number(process.argv[idx + 1]);
    if (Number.isFinite(n) && n > 0 && n < 65536) return n;
  }
  return null;
}

/**
 * 静态托管。带目录穿越防护与 SPA 回落。
 */
async function serveStatic(req, res, url) {
  let relative = decodeURIComponent(url.pathname);
  if (relative === '/' || relative === '') relative = '/index.html';

  // 目录穿越防护：规范化后必须仍在 web/ 之内
  const target = path.resolve(WEB_DIR, `.${relative}`);
  const rel = path.relative(WEB_DIR, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return sendText(res, 403, '禁止访问');
  }

  try {
    const stat = await fs.stat(target);
    if (stat.isFile()) {
      // 前端源码不缓存，改完刷新即可生效；vendor 里的第三方库可以长缓存
      const cache = target.includes(`${path.sep}vendor${path.sep}`)
        ? 'public, max-age=86400'
        : 'no-cache';
      return sendFile(req, res, target, { cache });
    }
  } catch {
    /* 走到下面的回落逻辑 */
  }

  // 没有扩展名的路径一律回落到 index.html（前端自己处理视图切换）
  if (!path.extname(relative)) {
    const indexPath = path.join(WEB_DIR, 'index.html');
    try {
      await fs.access(indexPath);
      return sendFile(req, res, indexPath, { cache: 'no-cache' });
    } catch {
      return sendText(
        res,
        404,
        `找不到 ${relative}\n\n提示：web/index.html 尚不存在，前端界面还没写好。\n`,
        'text/plain; charset=utf-8',
      );
    }
  }

  return sendText(res, 404, `找不到 ${relative}\n`, 'text/plain; charset=utf-8');
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  } catch {
    return sendJson(res, 400, { error: '非法请求地址' });
  }

  try {
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      const handled = await handleApi(req, res, url);
      if (!handled) return sendJson(res, 404, { error: `未知接口 ${url.pathname}` });
      return undefined;
    }
    return await serveStatic(req, res, url);
  } catch (err) {
    if (res.headersSent) {
      logError('响应已开始发送后出错:', err?.message ?? err);
      try {
        res.destroy();
      } catch {
        /* 忽略 */
      }
      return undefined;
    }
    if (err instanceof HttpError) {
      return sendJson(res, err.status, { error: err.message, details: err.details ?? null });
    }
    logError('未捕获的请求错误:', err?.stack ?? err);
    return sendJson(res, 500, { error: err?.message ?? '服务器内部错误' });
  }
});

/** 启动自检 + 横幅。 */
async function bootstrap() {
  // 1) 数据目录
  await ensureDir(DATA_DIR);
  await ensureDir(COURSES_DIR);
  await ensureDir(DECKS_DIR);
  await ensureDir(EXPORT_DIR);

  // 2) 配置文件（首次启动落一份默认值，方便直接编辑）
  const cfg = await ensureConfigFile();

  // 恢复上次被中断的任务：把残留的"分析中"改成"中断"，否则界面会永远卡在分析中
  try {
    const { recoverInterrupted } = await import('./src/store.js');
    const r = await recoverInterrupted();
    if (r.pagesFixed || r.tasksFixed) {
      log(`已恢复上次被中断的任务：${r.pagesFixed} 页分析、${r.tasksFixed} 项任务标记为失败，可在界面上重试`);
    }
  } catch (err) {
    logError('恢复中断任务失败（不影响使用）：', err?.message ?? err);
  }

  // 3) 前端是否就位
  const hasWeb = await fs
    .access(path.join(WEB_DIR, 'index.html'))
    .then(() => true)
    .catch(() => false);

  // 4) 渲染引擎可用性（只读元数据，不启动引擎，很快）
  const engine = await probe({ startEngine: false });

  // 5) 监听
  const port = cliPort() ?? cfg.port;
  const host = cfg.host;

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const shown = host === '0.0.0.0' ? '127.0.0.1' : host;
  const line = '─'.repeat(58);
  const engineText = engine.available
    ? `可用（${engine.backend ?? '?'} ${engine.engineVersion ?? ''}）`.trim()
    : `不可用 —— ${engine.code ?? '未知原因'}，将降级为浏览器渲染`;
  const keyText = cfg.apiKey ? `已配置（${publicConfig(cfg).apiKeyPreview}）` : '未配置 —— 请在设置页填写';

  console.log('');
  console.log(line);
  console.log('  Kwikwai · 快学 —— 课件精读助手');
  console.log(line);
  console.log(`  地址        http://${shown}:${port}`);
  console.log(`  数据目录    ${DATA_DIR}`);
  console.log(`  模型        ${cfg.model}`);
  console.log(`  API Key     ${keyText}`);
  console.log(`  渲染引擎    ${engineText}`);
  console.log(`  前端界面    ${hasWeb ? '就绪' : '⚠ web/index.html 不存在'}`);
  console.log(line);
  console.log('  按 Ctrl+C 停止');
  console.log('');

  if (!engine.available && engine.hint) logError('引擎提示:', engine.hint);
  if (!cfg.apiKey) log('提示：还没有配置 API Key，导入课件后无法自动分析。');
}

/** 优雅退出：释放长驻的原生引擎。 */
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，正在退出…`);
  try {
    await disposeConverter();
  } catch {
    /* 忽略 */
  }
  server.close(() => process.exit(0));
  // 兜底：2 秒内没关干净就强退
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

bootstrap().catch((err) => {
  if (err?.code === 'EADDRINUSE') {
    logError(`端口被占用了。换个端口再试，例如：node server.js --port 5179`);
  } else if (err?.code === 'EACCES') {
    logError(`没有权限监听该端口：${err.message}`);
  } else {
    logError('启动失败:', err?.stack ?? err);
  }
  process.exit(1);
});
