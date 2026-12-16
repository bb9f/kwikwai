/**
 * web/js/digest.js —— 对话整理卡片。
 *
 * 两处刻意的设计取舍：
 *
 * 1. **用对话框而不是嵌进对话流**。它是一次性的整理产物，嵌进消息流会打断阅读，
 *    而且每次回看都要一路滚过去找。对话框也更方便承载"重新整理 / 复制"这类动作。
 *
 * 2. **`confusions`（仍然存疑）在视觉上单独加重**。提示词里写得很明确：
 *    "confusions 是整张卡片里最有价值的部分……宁可多留一条存疑，也不要漏"。
 *    既然它是最有价值的，界面上就不该和普通结论一样平铺 —— 所以给它加左侧色条与色标题。
 *
 * 另外：整理结果落在线程上（thread.digest），所以再次打开是**零成本**的，
 * 只有点「重新整理」才会真的再调一次模型。
 */
import { state, toast } from './state.js';
import { api } from './api.js';
import { $, escapeHtml, renderInline, renderMarkdown } from './dom.js';
import { renderMathIn } from './math.js';

let dlg = null;

export function openDigestDialog() {
  if (!state.deckId || !state.thread) {
    toast('先打开一个课件的某一页', 'error');
    return;
  }
  const messages = state.thread.messages ?? [];
  if (!messages.some((m) => m.role === 'user')) {
    toast('这段对话还没有提问，没有可整理的内容', 'error');
    return;
  }
  if (!messages.some((m) => m.role === 'assistant')) {
    toast('这段对话还没有回答，没有可整理的内容', 'error');
    return;
  }

  if (!dlg) build();

  const page = state.pages[state.currentPageIndex];
  dlg.querySelector('#digest-scope').textContent = `${page?.label ?? ''}（${messages.length} 条消息）`;

  if (!dlg.open) dlg.showModal();
  generate(false);
}

function build() {
  dlg = document.createElement('dialog');
  dlg.id = 'digest-dlg';
  dlg.className = 'digest-dlg';
  dlg.innerHTML = `
    <div class="dialog-head">对话整理<span class="faint" id="digest-scope"></span></div>
    <div class="dialog-body" id="digest-body"></div>
    <div class="dialog-actions">
      <button class="btn sm" id="digest-copy" hidden>复制为 Markdown</button>
      <button class="btn sm" id="digest-regen" hidden>重新整理</button>
      <button class="btn sm primary" id="digest-close">关闭</button>
    </div>`;
  $('dialog-host')?.append(dlg);

  dlg.querySelector('#digest-close').addEventListener('click', () => dlg.close());
  dlg.querySelector('#digest-regen').addEventListener('click', () => generate(true));
  dlg.querySelector('#digest-copy').addEventListener('click', onCopy);
}

async function generate(force) {
  const body = dlg.querySelector('#digest-body');
  const copyBtn = dlg.querySelector('#digest-copy');
  const regenBtn = dlg.querySelector('#digest-regen');

  // 已有结果且不是强制重做：直接显示，省一次模型调用
  const cached = state.thread?.digest;
  if (!force && cached?.result) {
    render(cached);
    return;
  }

  copyBtn.hidden = true;
  regenBtn.hidden = true;
  const t0 = Date.now();
  body.innerHTML = `
    <div class="row" style="gap:10px;margin-bottom:12px">
      <div class="spinner" style="width:18px;height:18px;border-width:2px"></div>
      <span class="muted">正在整理这段对话…（思考模式，通常十几秒）</span>
    </div>
    <div class="skeleton" style="width:70%"></div>
    <div class="skeleton" style="width:92%"></div>
    <div class="skeleton" style="width:61%"></div>`;

  try {
    const { digest } = await api.digestThread(state.deckId, state.thread.id);
    state.thread.digest = digest;
    render(digest, Date.now() - t0);
  } catch (err) {
    // 失败也把重试入口留出来，不要让用户只能关掉重开
    body.innerHTML = `<div class="error-box">${escapeHtml(err.message)}</div>`;
    regenBtn.hidden = false;
  }
}

function render(digest, elapsedMs) {
  const body = dlg.querySelector('#digest-body');
  const d = digest.result ?? {};

  // 整理卡片里同样会出现公式与粗体（提示词允许），所以全部走 Markdown 渲染，
  // 公式在 DOM 插入后由 renderMathIn 统一处理。
  const section = (title, items, cls = '') => {
    if (!items?.length) return '';
    const lis = items.map((x) => `<li>${renderMarkdown(x)}</li>`).join('');
    return `<div class="digest-sec ${cls}"><h5>${escapeHtml(title)}</h5><ul>${lis}</ul></div>`;
  };

  let html = '';
  if (d.title) html += `<div class="digest-title">${escapeHtml(d.title)}</div>`;
  if (d.summary) html += `<div class="digest-summary">${renderMarkdown(d.summary)}</div>`;

  html += section('已经形成的结论', d.conclusions);
  html += section('仍然存疑', d.confusions, 'digest-key');
  html += section('建议的复习动作', d.actions);

  if (d.terms?.length) {
    html += `<div class="digest-sec"><h5>术语</h5>
      <table class="terms-table"><thead><tr><th>原文</th><th>译名</th><th>说明</th></tr></thead><tbody>`;
    for (const t of d.terms) {
      // 表格单元格用 renderInline：塞 <p> 会让表格散架
      html += `<tr><td>${renderInline(t.term)}</td><td>${renderInline(t.translation)}</td><td>${renderInline(t.note)}</td></tr>`;
    }
    html += `</tbody></table></div>`;
  }

  const meta = [];
  if (digest.rounds) meta.push(`${digest.rounds} 轮`);
  if (digest.usage?.completionTokens) meta.push(`输出 ${digest.usage.completionTokens}`);
  if (digest.model) meta.push(digest.model);
  if (elapsedMs) meta.push(`用时 ${(elapsedMs / 1000).toFixed(1)} 秒`);
  if (meta.length) html += `<div class="usage-line">${escapeHtml(meta.join('　'))}</div>`;

  body.innerHTML = html || '<div class="empty">模型没有给出可整理的内容。</div>';
  // 必须在 innerHTML 之后：公式是遍历文本节点替换进去的
  renderMathIn(body);
  dlg.querySelector('#digest-copy').hidden = false;
  dlg.querySelector('#digest-regen').hidden = false;
  dlg.querySelector('#digest-regen').textContent = '重新整理';
}

/** 把卡片导成 Markdown —— 与将来「学习笔记」的导出复用同一套结构。 */
function toMarkdown() {
  const d = state.thread?.digest?.result;
  if (!d) return '';
  const lines = [`# ${d.title || '对话整理'}`, ''];
  if (d.summary) lines.push(d.summary, '');

  const sec = (title, items) => {
    if (!items?.length) return;
    lines.push(`## ${title}`, '');
    for (const x of items) lines.push(`- ${x}`);
    lines.push('');
  };
  sec('已经形成的结论', d.conclusions);
  sec('仍然存疑', d.confusions);
  sec('建议的复习动作', d.actions);

  if (d.terms?.length) {
    lines.push('## 术语', '', '| 原文 | 译名 | 说明 |', '| --- | --- | --- |');
    for (const t of d.terms) lines.push(`| ${t.term} | ${t.translation} | ${t.note} |`);
    lines.push('');
  }
  return lines.join('\n');
}

async function onCopy() {
  const md = toMarkdown();
  if (!md) return;
  try {
    await navigator.clipboard.writeText(md);
    toast('已复制为 Markdown', 'ok');
  } catch {
    // 剪贴板在非安全上下文/无权限时会被拒，必须给出可读原因而不是静默失败
    toast('复制失败：浏览器拒绝了剪贴板访问', 'error');
  }
}
