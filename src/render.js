/**
 * src/render.js —— 封装 @deepseek-ai/libreoffice-kit（本项目唯一的运行时依赖）。
 *
 * 为什么单独包一层：原生引擎的失败模式很多（缺少 VC++ 运行库、架构不匹配、超时、
 * 页数超限、输出路径已存在……），每一种都要能被上层**看见并降级**，而不是变成 500。
 * 所以本模块的约定是：
 *   - 绝不向上抛"引擎类"错误；一律返回 `{ ok:false, code, message, hint }`。
 *   - `probe()` 只做探测，不产生副作用。
 *   - 长驻一个 converter 复用（Converter 内部把文档操作串行化，正好符合我们的需要）。
 *
 * 三个容易踩的坑（来自官方类型声明，不是猜的）：
 *   1. `maxPages` 默认 100，且**绝不截断** —— 超限会直接报错。所以超过一批时必须自己切
 *      `pages` 分批，不能指望它自动截断。
 *   2. `outputDir` **必须不存在**，失败/取消时整个目录会被删除。所以每次渲染都要用全新目录，
 *      绝不能先 mkdir 再传进去。
 *   3. `pages` 是 **1-based** 的物理页/幻灯片编号。
 *
 * DPI 的选择：默认 144 已经是最优解，不要调高。DeepSeek 会把输入图片缩放到约
 * 1300×1300 等效总像素，而 10 英寸宽的幻灯片在 144 DPI 下正好约 1440px —— 再高也是白给。
 */
// 必须是第一条 import：在原生引擎被加载之前把临时目录改到项目内。
// 系统 Temp 对本机 LibreOffice 子进程不可写（写入报 0x507 Access Denied），
// 实测证据与原因见 src/runtime-tmp.js。
import './runtime-tmp.js';

import fs from 'node:fs/promises';
import path from 'node:path';
import { uid, log, logError, ensureDir } from './util.js';

/** 单批最多渲染多少页。默认 maxPages=100 且绝不截断，所以我们自己保守切批。 */
export const RENDER_BATCH_SIZE = 60;

/** 渲染 DPI。与 DeepSeek 的图像缩放目标匹配，见文件头说明。 */
export const DEFAULT_DPI = 144;

/** @type {any | null} 已加载的 kit 命名空间 */
let kit = null;
/** @type {Error | null} 加载失败的原因（避免反复重试一个必然失败的 import） */
let kitLoadError = null;
/** @type {Promise<any> | null} 长驻 converter */
let converterPromise = null;

/**
 * 加载 kit 模块并缓存。失败原因也缓存，避免每次请求都重试。
 * @returns {Promise<any>}
 */
async function loadKit() {
  if (kit) return kit;
  if (kitLoadError) throw kitLoadError;
  try {
    kit = await import('@deepseek-ai/libreoffice-kit');
    return kit;
  } catch (err) {
    kitLoadError = err;
    throw err;
  }
}

/**
 * 取（或惰性创建）长驻 converter。Converter 会把文档操作串行化，符合本项目需求。
 * 超时与体积上限都放得比较宽 —— 这是单用户本机工具，不是共享服务。
 * @returns {Promise<any>}
 */
async function getConverter() {
  if (converterPromise) return converterPromise;
  converterPromise = (async () => {
    const kitNs = await loadKit();
    return kitNs.createConverter({
      timeoutMs: 10 * 60 * 1000, // 一本几百页的课件渲染可能要几分钟
      maxInputBytes: 256 * 1024 * 1024, // 带大量图片的 PPTX 很容易超过默认的 64 MiB
      maxOutputBytes: 512 * 1024 * 1024,
    });
  })().catch((err) => {
    converterPromise = null; // 允许下次重试
    throw err;
  });
  return converterPromise;
}

/** 释放长驻 converter。服务退出时调用；释放后再请求会自动重建。 */
export async function disposeConverter() {
  const pending = converterPromise;
  converterPromise = null;
  if (!pending) return;
  try {
    const conv = await pending;
    await conv.dispose();
  } catch {
    /* 已经坏了就算了 */
  }
}

/**
 * 把引擎错误翻译成中文可读的 code / message / hint。
 * @param {any} err
 */
function describeError(err) {
  const code = err?.code ?? err?.name ?? 'error';
  const message = err?.message ?? String(err);
  let hint = null;
  switch (code) {
    case 'unavailable':
      hint =
        '原生引擎不可用。最常见原因是缺少 Microsoft Visual C++ v14 运行库（该 npm 包不捆绑它）。' +
        '可执行 winget install Microsoft.VCRedist.2015+.x64 后重开终端；在此之前应用会走浏览器渲染降级路径。';
      break;
    case 'timeout':
      hint = '引擎超时。可调大 src/render.js 里的 timeoutMs，或调小 RENDER_BATCH_SIZE。';
      break;
    case 'input-too-large':
      hint = '输入文件超过 maxInputBytes 限制。可在 src/render.js 中调大。';
      break;
    case 'output-too-large':
      hint = '输出超过 maxOutputBytes 限制。可降低 DPI 或调小每批页数。';
      break;
    case 'unsupported-format':
      hint = '该文件格式不受支持。图像渲染支持 doc/docx/odt、xls/xlsx/ods、ppt/pptx/odp、pdf。';
      break;
    case 'invalid-document':
      hint = '文件损坏，或不是有效的 Office / PDF 文档。';
      break;
    case 'invalid-output':
      hint = '引擎产出的文件签名不正确，通常意味着转换本身失败了。';
      break;
    default:
      hint = null;
  }
  return { code, message, hint };
}

/**
 * 探测引擎可用性。分两层：
 *   第一层 `discoverRuntime()` 只读安装元数据，**不启动引擎**，很快；
 *   第二层 `createConverter()` 真正启动一次引擎 —— 只有这样才能暴露
 *   "缺 VC++ 运行库" 这类问题（元数据看起来是好的，一启动就炸）。
 *
 * @param {{ startEngine?: boolean }} [options]
 * @returns {Promise<object>} 结构化的探测结果，供 /api/health 与 probe 脚本使用。
 */
export async function probe({ startEngine = true } = {}) {
  /** @type {any} */
  const info = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    kitVersion: null,
    engineVersions: null,
    engineVersion: null,
    backend: null,
    available: false,
    engineStarted: false,
    code: null,
    message: null,
    hint: null,
  };

  let kitNs;
  try {
    kitNs = await loadKit();
  } catch (err) {
    info.code = 'module-missing';
    info.message = err?.message ?? String(err);
    info.hint = '依赖未安装。请在项目目录执行：npm install';
    return info;
  }

  info.kitVersion = kitNs.ENGINE_VERSION ?? null;
  info.engineVersions = kitNs.ENGINE_VERSIONS ?? null;

  // 第一层：只读元数据
  try {
    const runtime = await kitNs.discoverRuntime();
    info.engineVersion = runtime.version ?? null;
    info.backend = runtime.backend ?? null;
    info.available = true;
  } catch (err) {
    Object.assign(info, describeError(err));
    return info;
  }

  // 第二层：真正启动一次引擎
  if (startEngine) {
    try {
      const conv = await kitNs.createConverter({ timeoutMs: 60_000 });
      info.engineStarted = true;
      info.backend = conv.backend ?? info.backend;
      await conv.dispose();
    } catch (err) {
      Object.assign(info, describeError(err));
      info.available = false;
      info.engineStarted = false;
    }
  }

  return info;
}

/**
 * PPTX / PPT / ODP → PDF。用于把 PPTX 归一化成我们统一的处理格式。
 * 注意 `render()` 拒绝已存在的输出路径，所以这里会先删掉目标。
 *
 * @param {{ inputPath: string, outputPath: string, signal?: AbortSignal }} req
 * @returns {Promise<{ok: true, outputPath: string, backend: string, missingFonts: string[]}
 *                 | {ok: false, code: string, message: string, hint: string|null}>}
 */
export async function convertToPdf({ inputPath, outputPath, signal } = {}) {
  try {
    await ensureDir(path.dirname(outputPath));
    await fs.rm(outputPath, { force: true }); // render() 拒绝已存在的输出
    const conv = await getConverter();
    const res = await conv.render({ inputPath, outputPath }, signal);
    return {
      ok: true,
      outputPath,
      backend: res.backend,
      missingFonts: res.missingFonts ?? [],
    };
  } catch (err) {
    logError('convertToPdf 失败:', err?.message ?? String(err));
    await fs.rm(outputPath, { force: true }).catch(() => {});
    return { ok: false, ...describeError(err) };
  }
}

/** 跨卷安全地移动文件（rename 失败则退化为 copy + unlink）。 */
async function moveFile(src, dest) {
  try {
    await fs.rename(src, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fs.copyFile(src, dest);
    await fs.unlink(src).catch(() => {});
  }
}

/**
 * 跑一个批次。`outputDir` 绝不能预先存在 —— renderImages 要求它是全新的，
 * 失败或取消时会把整个目录删掉。
 */
async function renderBatch(conv, { inputPath, outputDir, pages, dpi, maxPages, signal }) {
  await fs.rm(outputDir, { recursive: true, force: true });
  return conv.renderImages(
    {
      inputPath,
      outputDir,
      pages,
      dpi,
      maxPages, // 必须显式给：默认 100 且绝不截断，超了会直接报错
      maxPixels: 16777216, // 即默认值上限
      maxDimension: 8192,
    },
    signal,
  );
}

/**
 * 把一个 PDF / Office 文档逐页渲染成 PNG，并规范化命名为 `p0001.png`、`p0002.png`…
 *
 * 分批逻辑：`maxPages` 默认 100 且绝不截断，所以超过一批时必须自己切 `pages`。
 * 而切分需要先知道总页数，因此在页数未知时会先跑一个"只渲染第 1 页"的小批次，
 * 从返回的 `pageCount` 拿到总数（该字段表示**文档总页数**，与本次选中的子集无关）。
 * 已知总页数时（重跑场景）会跳过这一步。
 *
 * @param {{
 *   inputPath: string,
 *   outDir: string,          // 规范化命名的 PNG 落在这里
 *   workRoot: string,        // 临时批次目录的父目录
 *   pageCount?: number|null, // 已知总页数可传进来，省掉探测批次
 *   dpi?: number,
 *   batchSize?: number,
 *   signal?: AbortSignal,
 *   onProgress?: (p: {done:number,total:number,phase:string}) => void,
 * }} req
 * @returns {Promise<{ok:true, backend:string, pageCount:number,
 *                    images:Array<{page:number,file:string,bytes:number,contentType:string}>}
 *                 | {ok:false, code:string, message:string, hint:string|null}>}
 */
export async function renderPageImages({
  inputPath,
  outDir,
  workRoot,
  pageCount = null,
  dpi = DEFAULT_DPI,
  batchSize = RENDER_BATCH_SIZE,
  signal,
  onProgress,
} = {}) {
  const tempDirs = [];
  try {
    await ensureDir(outDir);
    await ensureDir(workRoot);
    const conv = await getConverter();

    /** @type {Map<number, string>} 页号 → 渲染出的 PNG 绝对路径 */
    const byPage = new Map();
    let backend = null;
    let totalPages =
      Number.isFinite(pageCount) && pageCount > 0 ? Math.floor(pageCount) : null;

    // ---- 第一步：总页数未知时，用一个单页批次问出来 ----
    if (!totalPages) {
      const dir = path.join(workRoot, `probe-${uid('r')}`);
      tempDirs.push(dir);
      const res = await renderBatch(conv, {
        inputPath,
        outputDir: dir,
        pages: [1],
        dpi,
        maxPages: 1,
        signal,
      });
      backend = res.backend;
      totalPages = res.pageCount;
      if (!totalPages) {
        return { ok: false, code: 'invalid-output', message: '引擎未返回总页数，无法分批渲染', hint: null };
      }
      res.images.forEach((img, idx) => byPage.set(img.page ?? 1, img.path));
      onProgress?.({ done: byPage.size, total: totalPages, phase: 'probing' });
    }

    // ---- 第二步：分批渲染尚未拿到的页 ----
    const pending = [];
    for (let p = 1; p <= totalPages; p += 1) {
      if (!byPage.has(p)) pending.push(p);
    }
    const size = Math.max(1, Math.floor(batchSize) || RENDER_BATCH_SIZE);
    for (let i = 0; i < pending.length; i += size) {
      const pages = pending.slice(i, i + size);
      const dir = path.join(workRoot, `batch-${uid('r')}`);
      tempDirs.push(dir);
      const res = await renderBatch(conv, {
        inputPath,
        outputDir: dir,
        pages,
        dpi,
        maxPages: pages.length,
        signal,
      });
      backend = res.backend ?? backend;
      // 引擎通常会在 img.page 里给出真实页号；缺失时按请求顺序回推。
      res.images.forEach((img, idx) => {
        const page = img.page ?? pages[idx] ?? pages[0] + idx;
        byPage.set(page, img.path);
      });
      onProgress?.({ done: byPage.size, total: totalPages, phase: 'rendering' });
    }

    // ---- 第三步：规范化命名并搬运到 outDir ----
    const images = [];
    for (let p = 1; p <= totalPages; p += 1) {
      const src = byPage.get(p);
      if (!src) continue; // 个别页渲染失败不致命，跳过即可
      const file = `p${String(p).padStart(4, '0')}.png`;
      const dest = path.join(outDir, file);
      await moveFile(src, dest);
      const stat = await fs.stat(dest);
      images.push({ page: p, file, bytes: stat.size, contentType: 'image/png' });
    }

    if (!images.length) {
      return { ok: false, code: 'invalid-output', message: '渲染完成但没有产出任何图片', hint: null };
    }

    log(`渲染完成：${images.length}/${totalPages} 页，backend=${backend}`);
    return { ok: true, backend, pageCount: totalPages, images };
  } catch (err) {
    logError('renderPageImages 失败:', err?.message ?? String(err));
    return { ok: false, ...describeError(err) };
  } finally {
    // 批次目录统一清理（无论成败）—— 失败的批次引擎自己会删，成功的由我们删
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** 引擎是否可用（带缓存，供 /api/health 快速返回）。 */
let availabilityCache = null;
export async function isAvailable() {
  if (!availabilityCache) availabilityCache = await probe({ startEngine: false });
  return availabilityCache.available === true;
}
