/**
 * src/files.js —— 静态托管与文件下载共用的助手。
 *
 * 单独成模块的原因：server.js（静态托管）和 api.js（下载源文件 / 页面图 / 导出笔记）
 * 都需要它，放在任一边都会造成循环 import。
 *
 * Range 支持是刚需：浏览器里的 pdf.js 拉取几十 MB 的课件 PDF 时会发 Range 请求，
 * 不支持就只能整份重下，翻页体验会很差。
 */
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sendJson } from './util.js';

/** 扩展名 → MIME。`.mjs` 必须在表内，否则前端 ES 模块会被浏览器拒绝执行。 */
export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.zip': 'application/zip',
});

export function guessMime(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * 发送文件，支持单段 Range 与 HEAD。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} absPath
 * @param {{ contentType?: string, downloadName?: string, cache?: string }} [options]
 */
export async function sendFile(req, res, absPath, options = {}) {
  const { contentType, downloadName = null, cache = 'no-store' } = options;

  let stat;
  try {
    stat = await fs.stat(absPath);
  } catch {
    return sendJson(res, 404, { error: '文件不存在' });
  }
  if (!stat.isFile()) return sendJson(res, 404, { error: '目标不是文件' });

  const headers = {
    'content-type': contentType || guessMime(absPath),
    'cache-control': cache,
    'accept-ranges': 'bytes',
    'last-modified': stat.mtime.toUTCString(),
  };
  if (downloadName) {
    headers['content-disposition'] =
      `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
  }

  const rangeHeader = req.headers?.range;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    if (match) {
      let start = match[1] === '' ? null : Number(match[1]);
      let end = match[2] === '' ? null : Number(match[2]);

      if (start === null && end !== null) {
        // 后缀写法：bytes=-500 表示最后 500 字节
        start = Math.max(0, stat.size - end);
        end = stat.size - 1;
      } else if (start !== null && end === null) {
        end = stat.size - 1;
      }

      if (start !== null && end !== null && start <= end && start < stat.size) {
        end = Math.min(end, stat.size - 1);
        headers['content-range'] = `bytes ${start}-${end}/${stat.size}`;
        headers['content-length'] = String(end - start + 1);
        res.writeHead(206, headers);
        if (req.method === 'HEAD') return res.end();
        const stream = createReadStream(absPath, { start, end });
        stream.on('error', () => res.destroy());
        return stream.pipe(res);
      }

      res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
      return res.end();
    }
  }

  headers['content-length'] = String(stat.size);
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(absPath);
  stream.on('error', () => res.destroy());
  return stream.pipe(res);
}
