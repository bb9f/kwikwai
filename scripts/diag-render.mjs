/**
 * scripts/diag-render.mjs —— 原生引擎渲染失败的隔离诊断。
 *
 * 背景：PPTX→PDF 转换报 `0x507 (Error Area:Io Class:Access Code:7)`，即写入被拒绝，
 * 路径落在**系统 Temp** 的 kit 私有目录里。有三种可能：
 *   A. 系统 Temp 目录对这一进程不可写
 *   B. 我们自己的封装（src/render.js）用法有误
 *   C. 引擎包本身在这台机器上跑不起来
 *
 * 这个脚本按顺序把三者分开，每一步都独立可判定。
 *
 * 用法：
 *   node scripts/diag-render.mjs
 * 或在项目内 Temp 下重跑（验证 A）：
 *   $env:TEMP="$PWD\tmp\lotemp"; $env:TMP=$env:TEMP; $env:TMPDIR=$env:TEMP; node scripts/diag-render.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname, '..');
const PPTX = path.join(ROOT, 'tmp', 'test-deck.pptx');
const OUT = path.join(ROOT, 'tmp', 'diag');

const line = (s = '') => console.log(s);
const head = (t) => {
  line('');
  line('─'.repeat(60));
  line(`  ${t}`);
  line('─'.repeat(60));
};

async function step(name, fn) {
  line('');
  line(`▶ ${name}`);
  try {
    const detail = await fn();
    line(`  ✅ 成功${detail ? ` — ${detail}` : ''}`);
    return { ok: true, detail };
  } catch (err) {
    line(`  ❌ 失败 — ${err?.message ?? err}`);
    if (err?.code) line(`     code=${err.code}`);
    return { ok: false, error: err };
  }
}

head('环境');

line(`Node        ${process.version}`);
line(`平台        ${process.platform}-${process.arch}`);
line(`cwd         ${process.cwd()}`);
line(`os.tmpdir() ${os.tmpdir()}`);
line(`TEMP        ${process.env.TEMP ?? '(未设置)'}`);
line(`TMP         ${process.env.TMP ?? '(未设置)'}`);
line(`TMPDIR      ${process.env.TMPDIR ?? '(未设置)'}`);

// ── A. 系统 Temp 能不能写
head('A. 系统 Temp 目录可写性');
await step('在 os.tmpdir() 下创建并写入文件', async () => {
  const probeFile = path.join(os.tmpdir(), `for-lecture-writetest-${Date.now()}.txt`);
  await fs.writeFile(probeFile, 'hello');
  const back = await fs.readFile(probeFile, 'utf8');
  await fs.unlink(probeFile).catch(() => {});
  if (back !== 'hello') throw new Error('写入后读回内容不一致');
  return probeFile;
});

await step('在 os.tmpdir() 下创建子目录并写入', async () => {
  const dir = path.join(os.tmpdir(), `for-lecture-dirtest-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  const f = path.join(dir, 'out.pdf');
  await fs.writeFile(f, 'x');
  await fs.rm(dir, { recursive: true, force: true });
  return dir;
});

// ── 准备
head('准备');
await fs.mkdir(path.join(ROOT, 'tmp'), { recursive: true });
await step('测试用 PPTX 是否存在', async () => {
  const stat = await fs.stat(PPTX);
  return `${(stat.size / 1024).toFixed(1)} KB`;
});

// ── B. 引擎探测
head('B. 引擎探测');
const render = await import('../src/render.js');

let probeInfo = null;
await step('probe({startEngine:true})', async () => {
  probeInfo = await render.probe({ startEngine: true });
  return `available=${probeInfo.available} started=${probeInfo.engineStarted} backend=${probeInfo.backend} engine=${probeInfo.engineVersion}`;
});
if (probeInfo && !probeInfo.available) {
  line(`     code=${probeInfo.code}`);
  line(`     message=${probeInfo.message}`);
  if (probeInfo.hint) line(`     hint=${probeInfo.hint}`);
}

// ── C. 直接用 kit（绕过我们自己的封装）
head('C. 直接用 kit.converter.render（绕过 src/render.js）');
await step('最新版 kit 直接转换 PPTX→PDF', async () => {
  const kit = await import('@deepseek-ai/libreoffice-kit');
  const conv = await kit.createConverter({ timeoutMs: 300_000 });
  await fs.rm(OUT, { recursive: true, force: true });
  await fs.mkdir(OUT, { recursive: true });
  const outputPath = path.join(OUT, 'direct.pdf');
  await fs.rm(outputPath, { force: true });
  try {
    const res = await conv.render({ inputPath: PPTX, outputPath });
    const stat = await fs.stat(outputPath);
    return `backend=${res.backend} 产出 ${(stat.size / 1024).toFixed(1)} KB`;
  } finally {
    await conv.dispose();
  }
});

// ── D. 走我们自己的封装
head('D. 走 src/render.js 的 convertToPdf');
await step('convertToPdf(PPTX → PDF)', async () => {
  await fs.rm(OUT, { recursive: true, force: true });
  await fs.mkdir(OUT, { recursive: true });
  const outputPath = path.join(OUT, 'wrapped.pdf');
  const res = await render.convertToPdf({ inputPath: PPTX, outputPath });
  if (!res.ok) {
    const e = new Error(`${res.code}: ${res.message}`);
    e.code = res.code;
    throw e;
  }
  const stat = await fs.stat(outputPath);
  return `backend=${res.backend} 产出 ${(stat.size / 1024).toFixed(1)} KB`;
});

// ── E. 直接对 PPTX 做图像渲染（renderImages 也接受 pptx）
head('E. renderImages 直接作用在 PPTX 上');
await step('renderImages(PPTX) 前 2 页', async () => {
  const kit = await import('@deepseek-ai/libreoffice-kit');
  const conv = await kit.createConverter({ timeoutMs: 300_000 });
  const dir = path.join(ROOT, 'tmp', 'diag-images');
  await fs.rm(dir, { recursive: true, force: true });
  try {
    const res = await conv.renderImages({
      inputPath: PPTX,
      outputDir: dir,
      pages: [1, 2],
      dpi: 144,
      maxPages: 2,
    });
    return `backend=${res.backend} raster=${res.rasterEngine} pageCount=${res.pageCount} 产出 ${res.images.length} 张`;
  } finally {
    await conv.dispose();
  }
});

// ── F. PDF 输入是否比 PPTX 输入更顺（需要 C 或 D 已产出 PDF）
head('F. 已有 PDF 时走 renderPageImages');
await step('renderPageImages(PDF) 前 2 页', async () => {
  const candidates = [path.join(OUT, 'direct.pdf'), path.join(OUT, 'wrapped.pdf')];
  let pdf = null;
  for (const c of candidates) {
    try {
      await fs.access(c);
      pdf = c;
      break;
    } catch {
      /* 试下一个 */
    }
  }
  if (!pdf) throw new Error('前两步都没产出 PDF，无法继续');
  const imagesDir = path.join(ROOT, 'tmp', 'diag-pdf-images');
  const workDir = path.join(ROOT, 'tmp', 'diag-pdf-work');
  await fs.rm(imagesDir, { recursive: true, force: true });
  await fs.rm(workDir, { recursive: true, force: true });
  const res = await render.renderPageImages({
    inputPath: pdf,
    outDir: imagesDir,
    workRoot: workDir,
    dpi: 144,
  });
  if (!res.ok) {
    const e = new Error(`${res.code}: ${res.message}`);
    e.code = res.code;
    throw e;
  }
  return `backend=${res.backend} 产出 ${res.images.length} 张（页数 ${res.pageCount}）`;
});

await render.disposeConverter();

head('诊断结束');
line('');
