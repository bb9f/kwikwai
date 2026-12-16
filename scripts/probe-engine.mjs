/**
 * scripts/probe-engine.mjs —— 探测 libreoffice-kit 原生引擎是否可用。
 *
 * 用法：npm run probe:engine
 *
 * 存在的意义：`discoverRuntime()` 只看安装元数据，元数据显示正常但引擎真正启动时
 * 仍可能因为缺少 Microsoft Visual C++ v14 运行库而失败。只有真的启一次引擎才知道。
 * 这条命令就是替我们把这件事提前问清楚 —— 而不是等渲染到一半才炸。
 *
 * 退出码：0 = 引擎真正启动成功；1 = 不可用（应用仍可运行，会走浏览器渲染降级路径）。
 */
import { probe, disposeConverter } from '../src/render.js';

const line = (s = '') => console.log(s);

function verdict(info) {
  if (info.available && info.engineStarted) {
    return { tag: '可用', detail: '原生引擎已成功启动，渲染走服务端。' };
  }
  if (info.available && !info.engineStarted) {
    return { tag: '部分可用', detail: '安装元数据正常，但未启用引擎启动检查。' };
  }
  return { tag: '不可用', detail: '渲染将自动降级为浏览器端 pdf.js 方案（PDF 仍可出图，PPTX 只有文字）。' };
}

async function main() {
  line('══════════════════════════════════════════════════════════');
  line('  libreoffice-kit 引擎探测');
  line('══════════════════════════════════════════════════════════');

  let info;
  try {
    info = await probe({ startEngine: true });
  } catch (err) {
    line(`探测过程本身抛错（不应该发生）：${err?.message ?? err}`);
    process.exitCode = 1;
    return;
  }

  line(`Node            ${info.node}  (${info.platform}-${info.arch})`);
  line(`kit 版本         ${info.kitVersion ?? '—'}`);
  line(`引擎版本         ${info.engineVersion ?? '—'}`);
  line(`后端             ${info.backend ?? '—'}`);
  line(`引擎启动         ${info.engineStarted ? '成功' : '未成功'}`);
  line('──────────────────────────────────────────────────────────');

  const v = verdict(info);
  line(`结论：${v.tag}`);
  line(v.detail);

  if (!info.available) {
    line('');
    line(`失败代码：${info.code ?? '未知'}`);
    line(`失败原因：${info.message ?? '未知'}`);
    if (info.hint) {
      line('');
      line('处理建议：');
      line(`  ${info.hint}`);
    }
  }

  line('══════════════════════════════════════════════════════════');

  await disposeConverter();
  process.exitCode = info.available && info.engineStarted ? 0 : 1;
}

main().catch((err) => {
  console.error('探测脚本异常退出：', err);
  process.exitCode = 1;
});
