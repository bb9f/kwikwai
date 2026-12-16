/**
 * web/js/export.js —— 导出讲义：把课件原页 + 讲解打包成**一个可离线打开的 HTML 文件**。
 *
 * 整个过程在浏览器里完成，服务端只提供数据：
 *   - 页面图：从现有接口取 PNG，画到 canvas 上转成 JPEG（宽度上限 1600），以 data URL 内联；
 *   - 讲解：用和应用里同一套 markdown-it 规则 + KaTeX 预先渲染成 HTML（不需要在打开时再算）；
 *   - KaTeX 样式和字体：读 web/vendor/katex 下的文件，字体转 base64 内联；
 *   - 版式与交互：web/handout/handout.css / handout.js，读入后内联。
 * 所以导出的文件不引用任何外部地址，发到手机、别人的电脑上，断网也能完整显示。
 *
 * 只导出 HTML，不做 PDF（用户明确要求）。需要纸质版时可以在浏览器里打印，样式里写了打印规则。
 */
import { state, toast } from './state.js';
import { api } from './api.js';
import { escapeHtml } from './dom.js';
import { ensureKatex, renderTex } from './math.js';
import { getParts, partRangeText } from './parts.js';

const IMAGE_MAX_WIDTH = 1600;
const IMAGE_QUALITY = 0.82;

// ═══════════════════════════════════════════════════════ 渲染（与应用内规则一致）

const MATH_RE = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$\n]+?\$/g;
const TOKEN = (i) => `${i}`;
const TOKEN_RE = /(\d+)/g;

let md = null;
function getMd() {
  if (md) return md;
  const factory = window.markdownit;
  if (typeof factory !== 'function') throw new Error('markdown-it 未加载，请刷新页面后再试');
  md = factory({ html: false, linkify: false, typographer: false, breaks: true });
  md.disable('code');
  // 讲解里用的是 ###；讲义里页标题占 h2，所以 # / ## / ### 都落到 h3，#### 是 h4
  md.renderer.rules.heading_open = (t, i) => `<h${Math.max(Number(t[i].tag.slice(1)), 3)}>`;
  md.renderer.rules.heading_close = (t, i) => `</h${Math.max(Number(t[i].tag.slice(1)), 3)}>\n`;
  md.renderer.rules.table_open = () => '<div class="tbl"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    tokens[idx].attrSet('target', '_blank');
    tokens[idx].attrSet('rel', 'noopener noreferrer');
    return self.renderToken(tokens, idx, options);
  };
  return md;
}

function texToHtml(src) {
  const display = src.startsWith('$$') || src.startsWith('\\[');
  let body = src.startsWith('$$') || src.startsWith('\\[') || src.startsWith('\\(') ? src.slice(2, -2) : src.slice(1, -1);
  // 行间公式末尾误带的句末标点去掉（和应用内一致）
  if (display) body = body.replace(/[。，、；：！？,.;:]+\s*$/, '');
  return renderTex(body.trim(), display) ?? `<code>${escapeHtml(src)}</code>`;
}

/** Markdown + 公式 → HTML。公式先换成占位符，避免被 Markdown 规则破坏。 */
function render(text, inline = false) {
  const saved = [];
  const protectedText = String(text ?? '')
    .replace(MATH_RE, (m) => (saved.push(m), TOKEN(saved.length - 1)))
    // 模型偶尔把换行写成字面的 \n；只在公式以外修，公式里的 \nu \neq 不能动
    .replace(/\\n/g, '\n');
  const html = inline ? getMd().renderInline(protectedText) : getMd().render(protectedText);
  return html.replace(TOKEN_RE, (_, i) => texToHtml(saved[Number(i)]));
}

// ═══════════════════════════════════════════════════════ 资源内联

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`读取 ${url} 失败（${res.status}）`);
  return res.text();
}

function bytesToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** KaTeX 样式，字体换成内联的 woff2（只保留 woff2，现代浏览器都支持）。 */
async function inlineKatexCss() {
  const base = new URL('../vendor/katex/', import.meta.url).href;
  const css = await fetchText(`${base}katex.min.css`);
  const files = [...new Set([...css.matchAll(/url\(fonts\/([^)]+?\.woff2)\)/g)].map((m) => m[1]))];
  const fonts = new Map();
  await Promise.all(
    files.map(async (f) => {
      const res = await fetch(`${base}fonts/${f}`);
      if (res.ok) fonts.set(f, bytesToBase64(await res.arrayBuffer()));
    }),
  );
  return css.replace(/src:url\(fonts\/([^)]+?\.woff2)\) format\("woff2"\)(,url\([^)]+\) format\("[^"]+"\))*/g, (m, f) =>
    fonts.has(f) ? `src:url(data:font/woff2;base64,${fonts.get(f)}) format("woff2")` : m,
  );
}

/** 页面图 → JPEG data URL。失败返回 null（讲义里显示"没有页面图"）。 */
function imageToJpeg(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, IMAGE_MAX_WIDTH / img.naturalWidth);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', IMAGE_QUALITY));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

// ═══════════════════════════════════════════════════════ 组装讲义

const DIFF = { 基础: 'easy', 入门: 'easy', 进阶: 'mid', 中等: 'mid', 较难: 'hard', 困难: 'hard', 高阶: 'hard' };
const labelOf = (p) => p?.label ?? `P${(p?.index ?? 0) + 1}`;

function pageHtml(p, img, opts) {
  const r = p.analysis?.status === 'done' ? p.analysis.result ?? {} : {};
  const done = Boolean(r.explanation || r.summary);
  const kp = (r.keyPoints ?? []).map((k) => `<li>${render(k, true)}</li>`).join('');
  const terms = (r.terms ?? [])
    .map((t) => `<tr><td>${render(t.term, true)}</td><td>${render(t.translation, true)}</td><td>${render(t.note, true)}</td></tr>`)
    .join('');
  const trans =
    opts.translation && Array.isArray(r.translation)
      ? r.translation
          .map(
            (t) =>
              `<tr><td>${escapeHtml(t.source ?? '').replace(/\n/g, '<br>')}</td><td>${render(String(t.translated ?? '').replace(/\n/g, '  \n'), true)}</td></tr>`,
          )
          .join('')
      : '';
  return `
<article class="page" id="${escapeHtml(labelOf(p))}">
  <div class="page-sticky">
    <header class="page-head">
      <span class="pno">${escapeHtml(labelOf(p))}</span>
      <h2>${r.title ? render(r.title, true) : '（尚未分析）'}</h2>
      ${r.difficulty ? `<span class="diff ${DIFF[r.difficulty] ?? 'mid'}">${escapeHtml(r.difficulty)}</span>` : ''}
    </header>
    <div class="slide-col"><div class="slide-stick">
      ${img ? `<figure class="slide"><img src="${img}" alt="${escapeHtml(labelOf(p))} 课件原页"></figure>` : '<div class="missing">这一页没有页面图。</div>'}
    </div></div>
  </div>
  <div class="text-col">
    ${r.summary ? `<div class="tldr"><b>一句话</b>${render(r.summary, true)}</div>` : ''}
    ${done ? `<div class="md">${render(r.explanation || '')}</div>` : '<div class="missing">这一页导出时还没有讲解。</div>'}
    ${kp ? `<details class="extra"><summary>本页要点（${r.keyPoints.length}）</summary><ul class="kp">${kp}</ul></details>` : ''}
    ${trans ? `<details class="extra trans-block"><summary>原文 / 译文（${r.translation.length} 段）</summary><div class="tbl"><table class="trans"><thead><tr><th>原文</th><th>译文</th></tr></thead><tbody>${trans}</tbody></table></div></details>` : ''}
    ${terms ? `<details class="extra"><summary>术语（${r.terms.length}）</summary><div class="tbl"><table><thead><tr><th>原文</th><th>中文</th><th>说明</th></tr></thead><tbody>${terms}</tbody></table></div></details>` : ''}
  </div>
</article>`;
}

/** 把要导出的页按 part 分组；不属于任何 part 的连续页归成一个无标题分组。 */
function groupPages(pages) {
  const parts = getParts();
  const partOf = new Map();
  parts.forEach((part, i) => part.pageIds.forEach((id) => partOf.set(id, { part, no: i + 1 })));
  const groups = [];
  for (const p of pages) {
    const hit = partOf.get(p.id) ?? null;
    const last = groups[groups.length - 1];
    if (last && (last.part?.id ?? null) === (hit?.part.id ?? null)) last.pages.push(p);
    else groups.push({ part: hit?.part ?? null, no: hit?.no ?? null, pages: [p] });
  }
  return groups;
}

function partHeadHtml(group) {
  const { part, no } = group;
  const byId = new Map(state.pages.map((p) => [p.id, p]));
  const chips = (part.concepts ?? [])
    .map((c) => `<span class="chip">${escapeHtml(c.name)}<small>${escapeHtml(labelOf(byId.get(c.pageId)))}</small></span>`)
    .join('');
  const overview = part.summary?.status === 'done' ? part.summary.result?.overview : '';
  return `
  <header class="part-head">
    <div class="part-kicker">第 ${no} 部分 · ${escapeHtml(partRangeText(part))}</div>
    <h1>${escapeHtml(part.title)}</h1>
    ${part.summaryLine ? `<p>${escapeHtml(part.summaryLine)}</p>` : ''}
    ${chips ? `<div class="chips"><span class="chips-label">这一部分的新概念</span>${chips}</div>` : ''}
    ${overview ? `<details class="part-summary"><summary>整段总结</summary><div class="md">${render(overview)}</div></details>` : ''}
  </header>`;
}

function today() {
  const d = new Date();
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

/**
 * 生成讲义 HTML。
 * @param {object[]} pages 要导出的页（按页序）
 * @param {{translation:boolean, onProgress?:(done:number,total:number)=>void}} opts
 */
export async function buildHandout(pages, opts) {
  const katex = await ensureKatex();
  if (!katex) throw new Error('公式库 KaTeX 没能加载，无法生成讲义');
  const [katexCss, css, js] = await Promise.all([
    inlineKatexCss(),
    fetchText(new URL('../handout/handout.css', import.meta.url).href),
    fetchText(new URL('../handout/handout.js', import.meta.url).href),
  ]);

  // 图片逐张处理并汇报进度（一次全并发会占很多内存）
  const images = new Map();
  let n = 0;
  for (const p of pages) {
    images.set(p.id, p.image?.file ? await imageToJpeg(api.pageImageUrl(state.deckId, p.id)) : null);
    opts.onProgress?.(++n, pages.length);
  }

  const groups = groupPages(pages);
  const body = groups
    .map((g, i) =>
      g.part
        ? `<section class="part" id="part-${g.no}">${partHeadHtml(g)}${g.pages.map((p) => pageHtml(p, images.get(p.id), opts)).join('')}</section>`
        : `<section class="part section-plain" id="sec-${i + 1}">${g.pages.map((p) => pageHtml(p, images.get(p.id), opts)).join('')}</section>`,
    )
    .join('\n');
  const toc = groups
    .map((g, i) => {
      const items = g.pages
        .map((p) => {
          const t = p.analysis?.result?.title;
          return `<li><a href="#${escapeHtml(labelOf(p))}"><span>${escapeHtml(labelOf(p))}</span>${t ? render(t, true) : '（尚未分析）'}</a></li>`;
        })
        .join('');
      return g.part
        ? `<li><a class="toc-part" href="#part-${g.no}">第 ${g.no} 部分 · ${escapeHtml(g.part.title)}</a><ol>${items}</ol></li>`
        : `<li><ol>${items}</ol></li>`;
    })
    .join('');

  const deck = state.deck;
  const all = pages.length === state.pages.length;
  const rangeText = all ? `全部 ${pages.length} 页` : `${labelOf(pages[0])}–${labelOf(pages[pages.length - 1])}（${pages.length} 页）`;
  const partGroups = groups.filter((g) => g.part);
  const coverToc = partGroups.length
    ? `<ul class="cover-toc">${partGroups.map((g) => `<li><span>${g.no}</span>${escapeHtml(g.part.title)}<em>${g.pages.length} 页</em></li>`).join('')}</ul>`
    : '';

  // 内联脚本里不能出现 </script>
  const safeJs = js.replace(/<\/script/gi, '<\\/script');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="Kwikwai 导出讲义">
<title>${escapeHtml(deck.title)} · ${escapeHtml(rangeText)} · 讲义</title>
<style>${katexCss}</style>
<style>${css}</style>
</head><body>
<nav class="toc"><div class="toc-title">${escapeHtml(deck.title)}</div><ol>${toc}</ol></nav>
<button class="toc-btn" id="toc-btn">目录</button>
<main><div class="sheet">
  <section class="cover">
    <div class="cover-kicker">课程讲义 · 离线版</div>
    <h1 class="cover-title">${escapeHtml(deck.title)}</h1>
    <p class="cover-meta">${escapeHtml(rangeText)}　·　导出于 ${today()}</p>
    ${coverToc}
  </section>
  ${body}
</div></main>
<script>${safeJs}</script>
</body></html>`;
}

// ═══════════════════════════════════════════════════════ 对话框

/** 解析 "28-33, 40, 45-50" 这样的页码（1 起），返回页序下标集合。 */
function parsePageSpec(spec, total) {
  const set = new Set();
  for (const raw of String(spec).split(/[,，、\s]+/).filter(Boolean)) {
    const m = raw.replace(/^p/i, '').match(/^(\d+)(?:\s*[-–~～]\s*p?(\d+))?$/i);
    if (!m) throw new Error(`看不懂"${raw}"，请写成 28-33 或 5, 9, 12 这样`);
    let a = Number(m[1]);
    let b = m[2] ? Number(m[2]) : a;
    if (a > b) [a, b] = [b, a];
    if (a < 1 || b > total) throw new Error(`页码超出范围（1–${total}）`);
    for (let i = a; i <= b; i++) set.add(i - 1);
  }
  if (!set.size) throw new Error('请填写要导出的页码');
  return [...set].sort((x, y) => x - y);
}

function safeFileName(s) {
  return String(s).replace(/[\\/:*?"<>|]+/g, '_').trim() || '讲义';
}

function download(html, name) {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

let exporting = false;

export function openExportDialog() {
  if (!state.deck || !state.pages.length) return;
  const total = state.pages.length;
  const current = state.pages[state.currentPageIndex];
  const curPart = getParts().find((p) => current && p.pageIds.includes(current.id)) ?? null;

  const host = document.getElementById('dialog-host') ?? document.body;
  const dlg = document.createElement('dialog');
  dlg.innerHTML = `
    <div class="dialog-head">导出讲义</div>
    <div class="dialog-body">
      <p class="muted" style="margin-top:0">生成一个 HTML 文件，包含课件原页和每页讲解。不需要联网，手机、平板、别人的电脑上都能直接打开。</p>
      <div class="choice-list">
        <label class="choice selected">
          <input type="radio" name="ex-range" value="all" checked>
          <span><span class="choice-title">整本</span><span class="choice-desc">全部 ${total} 页</span></span>
        </label>
        ${
          curPart
            ? `<label class="choice">
          <input type="radio" name="ex-range" value="part">
          <span><span class="choice-title">当前部分</span><span class="choice-desc">${escapeHtml(curPart.title)} · ${escapeHtml(partRangeText(curPart))}</span></span>
        </label>`
            : ''
        }
        <label class="choice">
          <input type="radio" name="ex-range" value="custom">
          <span style="flex:1"><span class="choice-title">指定页码</span>
            <input type="text" id="ex-spec" placeholder="例如 28-33 或 5, 9, 12-15" style="margin-top:6px;width:100%"></span>
        </label>
      </div>
      <label class="checkbox-row" style="margin-top:14px"><input type="checkbox" id="ex-trans" checked> 附上逐句原文 / 译文（默认收起）</label>
      <div class="faint" id="ex-note"></div>
      <div id="ex-progress" hidden>
        <div class="progress"><div id="ex-bar" style="width:0%;height:100%;background:var(--accent)"></div></div>
        <div class="faint" id="ex-status"></div>
      </div>
    </div>
    <div class="dialog-actions">
      <button class="btn" data-act="cancel">取消</button>
      <button class="btn primary" data-act="go">导出 HTML</button>
    </div>`;
  host.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('cancel', (e) => exporting && e.preventDefault());

  const choices = [...dlg.querySelectorAll('.choice')];
  const spec = dlg.querySelector('#ex-spec');
  const note = dlg.querySelector('#ex-note');

  const selectedPages = () => {
    const mode = dlg.querySelector('input[name="ex-range"]:checked').value;
    if (mode === 'part') {
      const ids = new Set(curPart.pageIds);
      return state.pages.filter((p) => ids.has(p.id));
    }
    if (mode === 'custom') return parsePageSpec(spec.value, total).map((i) => state.pages[i]);
    return state.pages;
  };
  const refreshNote = () => {
    try {
      const pages = selectedPages();
      const missing = pages.filter((p) => p.analysis?.status !== 'done').length;
      note.textContent = missing
        ? `所选 ${pages.length} 页里有 ${missing} 页还没有讲解，导出后这些页只有课件原图。`
        : `共 ${pages.length} 页，预计文件大小约 ${Math.max(1, Math.round(pages.length * 0.22))} MB。`;
      note.classList.toggle('warn-text', missing > 0);
    } catch (err) {
      note.textContent = spec.value.trim() ? err.message : '';
    }
  };
  for (const c of choices) {
    c.addEventListener('click', () => {
      choices.forEach((x) => x.classList.toggle('selected', x === c));
      refreshNote();
    });
  }
  spec.addEventListener('focus', () => {
    const radio = dlg.querySelector('input[value="custom"]');
    radio.checked = true;
    choices.forEach((x) => x.classList.toggle('selected', x.contains(radio)));
  });
  spec.addEventListener('input', refreshNote);
  refreshNote();

  dlg.querySelector('[data-act="cancel"]').addEventListener('click', () => !exporting && dlg.close());
  dlg.querySelector('[data-act="go"]').addEventListener('click', async () => {
    if (exporting) return;
    let pages;
    try {
      pages = selectedPages();
    } catch (err) {
      toast(err.message, 'error');
      return;
    }
    exporting = true;
    const goBtn = dlg.querySelector('[data-act="go"]');
    const cancelBtn = dlg.querySelector('[data-act="cancel"]');
    goBtn.disabled = cancelBtn.disabled = true;
    goBtn.textContent = '正在生成…';
    dlg.querySelector('#ex-progress').hidden = false;
    const bar = dlg.querySelector('#ex-bar');
    const status = dlg.querySelector('#ex-status');
    try {
      // 用服务端最新数据（批量分析可能刚完成了几页）
      const fresh = await api.getPages(state.deckId, true);
      const freshById = new Map((fresh.pages ?? fresh).map((p) => [p.id, p]));
      pages = pages.map((p) => freshById.get(p.id) ?? p);
      status.textContent = '正在处理课件图片…';
      const html = await buildHandout(pages, {
        translation: dlg.querySelector('#ex-trans').checked,
        onProgress: (d, t) => {
          bar.style.width = `${Math.round((d / t) * 90)}%`;
          status.textContent = `正在处理课件图片 ${d} / ${t}…`;
        },
      });
      bar.style.width = '100%';
      const all = pages.length === state.pages.length;
      const suffix = all ? '' : `-${labelOf(pages[0])}-${labelOf(pages[pages.length - 1])}`;
      download(html, `${safeFileName(state.deck.title)}${suffix}-讲义.html`);
      toast(`讲义已导出（${(html.length / 1048576).toFixed(1)} MB），在浏览器的下载里可以找到`, 'ok');
      exporting = false;
      dlg.close();
    } catch (err) {
      exporting = false;
      goBtn.disabled = cancelBtn.disabled = false;
      goBtn.textContent = '导出 HTML';
      status.textContent = '';
      dlg.querySelector('#ex-progress').hidden = true;
      toast(`导出失败：${err.message}`, 'error');
    }
  });

  dlg.showModal();
}
