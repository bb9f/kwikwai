/**
 * web/js/theme.js —— 白天 / 夜间主题的手动切换与记忆。
 *
 * 首次打开跟随系统 prefers-color-scheme；点过顶栏按钮后把 'light' / 'dark'
 * 写入 localStorage（kwikwai.theme），以后刷新、重启都保持用户选择。
 * 真正的颜色只在 web/css/app.css 的 :root[data-theme="dark"] 里，本模块不写死色值。
 */
import { $ } from './dom.js';

const THEME_KEY = 'kwikwai.theme';
const media = window.matchMedia?.('(prefers-color-scheme: dark)');

export function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function paintButton() {
  const btn = $('btn-theme');
  if (!btn) return;
  const dark = currentTheme() === 'dark';
  const target = dark ? '白天' : '夜间';
  btn.title = `切换到${target}模式`;
  btn.setAttribute('aria-label', `切换到${target}模式`);
  btn.innerHTML = dark
    ? `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><span>白天模式</span>`
    : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.2A8.7 8.7 0 0 1 9.8 3.5 8.7 8.7 0 1 0 20.5 14.2Z"/></svg><span>夜间模式</span>`;
}

export function themeButtonHtml() {
  const dark = currentTheme() === 'dark';
  const target = dark ? '白天' : '夜间';
  return `<button type="button" class="btn sm ghost theme-toggle" id="btn-theme"
    title="切换到${target}模式" aria-label="切换到${target}模式">
    ${dark
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><span>白天模式</span>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.2A8.7 8.7 0 0 1 9.8 3.5 8.7 8.7 0 1 0 20.5 14.2Z"/></svg><span>夜间模式</span>'}
  </button>`;
}

export function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* 隐私模式下仍可在当前页面切换，只是不记忆 */
  }
  paintButton();
  return next;
}

/** 顶栏重绘后重新绑定按钮；并监听系统主题变化（仅当用户尚未手动选择时跟随）。 */
export function bindThemeToggle() {
  paintButton();
  $('btn-theme')?.addEventListener('click', toggleTheme);
}

export function initTheme() {
  // 内联脚本已在首屏绘制前设置过 data-theme；这里兜底处理没有执行内联脚本的极端情况。
  if (!document.documentElement.dataset.theme) {
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_KEY);
    } catch {
      /* 忽略 */
    }
    document.documentElement.dataset.theme = saved === 'dark' || (saved !== 'light' && media?.matches) ? 'dark' : 'light';
  }
  media?.addEventListener?.('change', (e) => {
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_KEY);
    } catch {
      /* 忽略 */
    }
    if (saved === 'light' || saved === 'dark') return;
    document.documentElement.dataset.theme = e.matches ? 'dark' : 'light';
    paintButton();
  });
}
