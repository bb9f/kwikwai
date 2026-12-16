/**
 * web/js/import.js —— 导入课件的完整流程。
 *
 * 流程（与 PLAN.md §8.1 的管线一致）：
 *   1. 选文件 → 建课件壳 → 上传原始字节
 *   2. 服务端后台跑摄取：PPTX→PDF（原生引擎），再 PDF→逐页 PNG
 *   3. 前端轮询 /render/status 显示进度
 *   4. 摄取就绪后，浏览器用 pdf.js 从 source.pdf 抽逐页文本，分批回传
 *
 * 第 4 步为什么放浏览器：服务端零依赖做不了 PDF 文本抽取，而 pdf.js 是浏览器里最好的选择。
 * 它和页面图渲染解耦 —— 图由服务端出，文字由浏览器补，任一环节失败都能单独重跑。
 */
import { api } from './api.js';
import { state, loadCourses, toast } from './state.js';
import { $, escapeHtml, formatBytes, pickFile } from './dom.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STAGE_TEXT = {
  uploaded: '已上传，等待服务端处理…',
  converting: '正在把 PPTX 转成 PDF…',
  rendering: '正在渲染页面图…',
  ready: '处理完成',
  failed: '处理失败',
};

/**
 * 打开导入对话框。
 * @param {string} courseId 目标课程
 */
export function openImportDialog(courseId) {
  const host = $('dialog-host');
  const dlg = document.createElement('dialog');
  const courses = state.courses ?? [];
  const initialCourseId =
    courses.find((c) => c.id === courseId)?.id ??
    courses.find((c) => c.id === state.currentCourseId)?.id ??
    courses[0]?.id ??
    '';

  dlg.innerHTML = `
    <div class="dialog-head">导入课件</div>
    <div class="dialog-body">
      ${
        courses.length
          ? `<div class="field-row">
        <label for="imp-course">导入到课程</label>
        <select class="select" id="imp-course">
          ${courses
            .map(
              (c) =>
                `<option value="${escapeHtml(c.id)}" ${c.id === initialCourseId ? 'selected' : ''}>${escapeHtml(c.name)}（${(c.decks ?? []).length} 个课件）</option>`,
            )
            .join('')}
        </select>
        <div class="hint">默认是当前课程；如果刚新建了课程，或想放进另一门课，可在这里直接改选。</div>
      </div>`
          : ''
      }
      <div class="field-row">
        <label>选择文件</label>
        <div class="row">
          <button class="btn" id="imp-pick">选择 PDF 或 PPTX…</button>
          <span class="faint" id="imp-file">尚未选择文件</span>
        </div>
        <div class="hint">支持 PDF、PPTX、PPT。PPTX 会由服务端的原生引擎转成 PDF，以获得像素级还原。</div>
      </div>
      <div class="field-row">
        <label>课件标题</label>
        <input class="input" id="imp-title" placeholder="留空则用文件名">
      </div>
      <div id="imp-progress" style="display:none">
        <div class="divider"></div>
        <div class="row"><span id="imp-stage" class="muted">准备中…</span></div>
        <div class="progress"><div class="progress-bar" id="imp-bar"></div></div>
        <div class="faint" id="imp-detail"></div>
        <div id="imp-error" class="error-box" style="display:none"></div>
      </div>
    </div>
    <div class="dialog-actions">
      <button class="btn" id="imp-cancel">取消</button>
      <button class="btn primary" id="imp-go" disabled>开始导入</button>
    </div>`;

  host.append(dlg);

  /** @type {File|null} */
  let file = null;
  let running = false;

  const fileLabel = dlg.querySelector('#imp-file');
  const titleInput = dlg.querySelector('#imp-title');
  const goBtn = dlg.querySelector('#imp-go');
  const cancelBtn = dlg.querySelector('#imp-cancel');
  const courseSelect = dlg.querySelector('#imp-course');
  const progressBox = dlg.querySelector('#imp-progress');
  const stageEl = dlg.querySelector('#imp-stage');
  const barEl = dlg.querySelector('#imp-bar');
  const detailEl = dlg.querySelector('#imp-detail');
  const errorEl = dlg.querySelector('#imp-error');

  const setProgress = (ratio) => {
    barEl.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
  };
  const showError = (message) => {
    errorEl.style.display = 'block';
    errorEl.textContent = message;
  };

  dlg.querySelector('#imp-pick').addEventListener('click', async () => {
    const picked = await pickFile('.pdf,.pptx,.ppt,.odp,application/pdf');
    if (!picked) return;
    file = picked;
    fileLabel.textContent = `${picked.name}（${formatBytes(picked.size)}）`;
    if (!titleInput.value.trim()) {
      titleInput.value = picked.name.replace(/\.[^.]+$/, '');
    }
    goBtn.disabled = false;
  });

  cancelBtn.addEventListener('click', () => {
    if (running) {
      toast('正在导入，请等待当前步骤结束', 'error');
      return;
    }
    dlg.close();
  });
  dlg.addEventListener('close', () => dlg.remove());

  goBtn.addEventListener('click', async () => {
    if (!file || running) return;
    running = true;
    goBtn.disabled = true;
    cancelBtn.disabled = true;
    dlg.querySelector('#imp-pick').disabled = true;
    titleInput.disabled = true;
    if (courseSelect) courseSelect.disabled = true;
    progressBox.style.display = 'block';
    errorEl.style.display = 'none';

    try {
      const imported = await runImport({
        courseId: courseSelect?.value || initialCourseId,
        file,
        title: titleInput.value.trim(),
        ui: { stageEl, detailEl, setProgress, showError },
      });
      stageEl.textContent = '全部完成';
      setProgress(1);
      toast('课件导入完成', 'ok');
      // 稍等一下让用户看到 100%，然后关闭
      await sleep(600);
      dlg.close();
      // 关窗后立刻问「接下来怎么分析」。不问的话，用户会对着一个还没有任何
      // 分析结果的课件，不知道该干什么。
      if (imported) openPostImportDialog(imported);
    } catch (err) {
      stageEl.textContent = '导入失败';
      showError(err.message ?? String(err));
      cancelBtn.disabled = false;
      goBtn.disabled = false;
      goBtn.textContent = '重试';
      running = false;
      dlg.querySelector('#imp-pick').disabled = false;
      titleInput.disabled = false;
      if (courseSelect) courseSelect.disabled = false;
    }
  });

  dlg.showModal();
}

/**
 * 导入完成后的后续动作对话框。
 *
 * 三个选项对应三种真实使用方式：全量跑完（信任质量）、先跑几页试水、
 * 或先自己翻一遍再按需分析。默认选「全量」，因为那是最常见的目标。
 */
export function openPostImportDialog(deck) {
  const host = $('dialog-host');
  const dlg = document.createElement('dialog');
  const pages = deck.pageCount || 0;
  // 单页实测约 3~4 秒，这里给个粗略量级即可，不要装作精确
  const estimateMin = Math.max(1, Math.round((pages * 4) / 60));

  dlg.innerHTML = `
    <div class="dialog-head">课件已就绪</div>
    <div class="dialog-body">
      <p style="margin-top:0">
        《${escapeHtml(deck.title)}》已处理完成，共 <strong>${pages}</strong> 页，页面图已生成。
        接下来要怎么分析？
      </p>
      <div class="choice-list">
        <label class="choice selected" data-choice="all">
          <input type="radio" name="post-mode" value="all" checked>
          <span>
            <span class="choice-title">立即分析整本</span>
            <span class="choice-desc">在服务端后台逐页跑，可以关掉浏览器。共 ${pages} 页，大约 ${estimateMin} 分钟。</span>
          </span>
        </label>
        <label class="choice" data-choice="first">
          <input type="radio" name="post-mode" value="first">
          <span>
            <span class="choice-title">先只分析前 5 页</span>
            <span class="choice-desc">先看看讲解质量合不合口味，满意再回来跑整本。</span>
          </span>
        </label>
        <label class="choice" data-choice="none">
          <input type="radio" name="post-mode" value="none">
          <span>
            <span class="choice-title">稍后手动逐页分析</span>
            <span class="choice-desc">先自己翻一遍，需要哪页再点哪页的「分析本页」。</span>
          </span>
        </label>
      </div>
    </div>
    <div class="dialog-actions">
      <button class="btn primary" id="post-go">开始</button>
    </div>`;

  host.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());

  // 选中项高亮
  for (const choice of dlg.querySelectorAll('.choice')) {
    choice.addEventListener('click', () => {
      for (const c of dlg.querySelectorAll('.choice')) c.classList.remove('selected');
      choice.classList.add('selected');
    });
  }

  dlg.querySelector('#post-go').addEventListener('click', async () => {
    const mode = dlg.querySelector('input[name="post-mode"]:checked')?.value ?? 'none';
    dlg.close();
    if (mode === 'none') return;

    try {
      const body = mode === 'first' ? { mode: 'missing', limit: 5 } : { mode: 'missing' };
      const job = await api.analyzeAll(deck.id, body);
      if (job.nothingToDo) {
        toast('这些页面都已经分析过了', 'ok');
        return;
      }
      toast(`已开始分析 ${job.total} 页，可以关掉浏览器，进度会保留`, 'ok');
      // 轮询由 app.js 的定时器负责，这里只需要触发一次刷新
      window.dispatchEvent(new CustomEvent('forlecture:analyze-started', { detail: deck.id }));
    } catch (err) {
      toast(`启动分析失败：${err.message}`, 'error');
    }
  });

  dlg.showModal();
}

async function runImport({ courseId, file, title, ui }) {
  const ext = (file.name.split('.').pop() ?? 'pdf').toLowerCase();
  const sourceType = ['pptx', 'ppt', 'odp'].includes(ext) ? 'pptx' : 'pdf';

  // ── 1. 建壳 + 上传
  ui.stageEl.textContent = '创建课件…';
  ui.setProgress(0.05);
  const deck = await api.createDeck(courseId, {
    title: title || file.name,
    originalName: file.name,
    sourceType,
    ext,
  });

  ui.stageEl.textContent = '上传文件…';
  ui.detailEl.textContent = `正在上传 ${formatBytes(file.size)}`;
  const bytes = await file.arrayBuffer();
  await api.uploadSource(deck.id, ext, bytes);
  ui.setProgress(0.15);

  await loadCourses();
  state.currentCourseId = courseId;

  // ── 2. 轮询摄取
  ui.detailEl.textContent = '';
  const status = await pollIngest(deck.id, ui);
  if (status.stage !== 'ready') {
    throw new Error(status.error || '服务端处理失败');
  }

  // ── 3. 浏览器抽文本并回填
  ui.stageEl.textContent = '正在抽取页面文本…';
  ui.detailEl.textContent = '（服务端已出好页面图，这一步只补文字）';
  await extractAndUploadText(deck.id, ui);

  // ── 4. 文字到齐后，后台自动分 part（服务端按设置决定是否执行，少于 8 页不分）。
  // 不等它：分 part 需要几十秒，导入对话框没必要卡在这里；进度由 app.js 的轮询刷新。
  api
    .autoParts(deck.id, { background: true })
    .then((r) => {
      if (r?.started) {
        state.partsPendingDeckId = deck.id;
        state.partsPendingSince = Date.now();
        window.dispatchEvent(new CustomEvent('forlecture:analyze-started', { detail: deck.id }));
      }
    })
    .catch(() => {});

  ui.setProgress(1);
  await loadCourses();
  await refreshCurrentDeckIfAny(deck.id);

  // 返回给上层，用来弹「接下来怎么分析」的对话框
  return { id: deck.id, title: deck.title, pageCount: deck.pageCount ?? 0 };
}

async function pollIngest(deckId, ui) {
  const deadline = Date.now() + 15 * 60 * 1000;
  let last = '';
  for (;;) {
    let status;
    try {
      status = await api.renderStatus(deckId);
    } catch (err) {
      throw new Error(`查询处理进度失败：${err.message}`);
    }
    if (status.stage !== last) {
      last = status.stage;
      ui.stageEl.textContent = STAGE_TEXT[status.stage] ?? status.stage;
    }
    // 渲染阶段没有进度百分比可拿，用「图片数 / 已知页数」近似
    if (status.stage === 'rendering') {
      const ratio = status.pageCount ? status.imageCount / status.pageCount : 0.3;
      ui.setProgress(0.15 + ratio * 0.65);
      ui.detailEl.textContent = `已渲染 ${status.imageCount}${status.pageCount ? ` / ${status.pageCount}` : ''} 页`;
    } else if (status.stage === 'converting') {
      ui.setProgress(0.2);
      ui.detailEl.textContent = '原生引擎正在转换，首次调用需要启动引擎，稍慢';
    }

    if (status.stage === 'ready' || status.stage === 'failed') return status;
    if (Date.now() > deadline) throw new Error('等待服务端处理超时（15 分钟）');
    await sleep(1200);
  }
}

/**
 * 用 pdf.js 从 source.pdf 抽逐页文本，分批回传。
 * pdf-extract.js 按需动态 import —— 它内部要拉 CDN 上的 pdf.js，
 * 只有真正需要抽文本时才付这个代价，不影响应用首次加载速度。
 */
async function extractAndUploadText(deckId, ui) {
  let pdfModule;
  try {
    pdfModule = await import('./pdf-extract.js');
  } catch (err) {
    ui.detailEl.textContent = `跳过文本抽取（pdf.js 加载失败：${err.message}）`;
    return;
  }

  let doc = null;
  try {
    const loaded = await pdfModule.loadPdf(api.sourceUrl(deckId));
    doc = loaded.doc;
    const pages = await pdfModule.extractAllPages(doc, (done, total) => {
      ui.setProgress(0.8 + (done / total) * 0.18);
      ui.detailEl.textContent = `已抽取文本 ${done} / ${total} 页`;
    });

    // 分批回传，避免单次请求体过大
    const CHUNK = 20;
    for (let i = 0; i < pages.length; i += CHUNK) {
      const chunk = pages.slice(i, i + CHUNK).map((p) => ({
        index: p.index,
        text: p.text,
        width: p.width,
        height: p.height,
        textSource: 'pdfjs',
      }));
      await api.bulkPages(deckId, chunk);
    }
    const withText = pages.filter((p) => (p.text ?? '').trim().length > 0).length;
    ui.detailEl.textContent = `文本抽取完成：${withText} / ${pages.length} 页有文字${
      withText < pages.length ? '（其余可能是扫描页，分析会以截图为准）' : ''
    }`;
  } catch (err) {
    // 文本抽取失败不该让整个导入失败 —— 图已经有了，分析照样能基于截图做
    ui.detailEl.textContent = `文本抽取失败，已跳过：${err.message}`;
  } finally {
    if (doc) await pdfModule.closePdf(doc).catch(() => {});
  }
}

async function refreshCurrentDeckIfAny(deckId) {
  if (state.deckId === deckId) {
    const { openDeck } = await import('./state.js');
    await openDeck(deckId).catch(() => {});
  }
}
