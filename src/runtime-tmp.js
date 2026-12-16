/**
 * src/runtime-tmp.js —— 把本进程的临时目录改到项目内。
 *
 * ⚠️ 这个模块必须在**原生引擎被加载之前**执行，所以 render.js 的第一条 import 就是它。
 *
 * ══════════════════════════════════════════════════════════════════
 * 为什么需要它：实测证据，不是猜测
 * ══════════════════════════════════════════════════════════════════
 * 现象：PPTX→PDF 转换报
 *   LibreOffice native conversion failed: SfxBaseModel::impl_store
 *   <...\AppData\Local\Temp\libreoffice-kit-XXXX\output.pdf> failed:
 *   0x507(Error Area:Io Class:Access Code:7)
 * （0x507 = IO 区 / Access 类 / 7 号 = 访问被拒绝）
 *
 * 隔离诊断（scripts/diag-render.mjs）的结论：
 *   - 系统 Temp 下：引擎的三种操作（render / renderImages / renderPageImages）全部失败。
 *   - 同一脚本把 TEMP/TMP/TMPDIR 指向项目内目录后：**全部成功**（PPTX→PDF 75.7 KB，
 *     5 页 PNG 全部渲染出来）。
 *   - 对照：Node 自己往系统 Temp 写文件与建目录都是成功的 → 不是权限整体缺失，
 *     而是**只有 LibreOffice 子进程**被拒。
 *
 * 这是 DSH 的 Windows 沙箱在系统 Temp 上留下的限制性权限项所致：沙箱以 AppContainer
 * 一类的受限身份运行，引擎子进程换了个身份就写不进去。把临时目录挪出系统 Temp 即可绕开，
 * 而且顺带带来两个好处：临时文件都留在项目内（好清理、不污染系统盘），也不再依赖
 * 系统 Temp 的权限状态。
 *
 * 可用环境变量 KWIKWAI_TMP（旧名 FOR_LECTURE_TMP 仍兼容）覆盖默认位置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 项目根目录（本文件在 src/ 下）。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 我们自己的临时根目录。 */
export const RUNTIME_TMP = process.env.KWIKWAI_TMP || process.env.FOR_LECTURE_TMP || path.join(ROOT, 'data', 'tmp');

try {
  fs.mkdirSync(RUNTIME_TMP, { recursive: true });
  // 三个都设，不同库读的变量不一样（Node 的 os.tmpdir() 读 TEMP/TMP/TMPDIR）
  process.env.TEMP = RUNTIME_TMP;
  process.env.TMP = RUNTIME_TMP;
  process.env.TMPDIR = RUNTIME_TMP;
} catch (err) {
  // 设不上也不要让整个进程起不来 —— 上层会在真正渲染时给出更具体的错误
  console.error(`[runtime-tmp] 无法创建或设置运行时临时目录 ${RUNTIME_TMP}：${err.message}`);
}
