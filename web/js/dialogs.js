/**
 * web/js/dialogs.js —— 应用内统一的确认 / 单行输入弹窗。
 *
 * 原生 window.confirm / prompt 无法和其余 <dialog> 保持同一套视觉与无障碍行为，
 * 在 Windows 上还常常顶着控制台风格。这里只做两件很薄的事：
 *   confirmDialog(...) -> Promise<boolean>
 *   promptDialog(...)  -> Promise<string|null>
 * 取消、Esc、点击遮罩一律返回 false / null，调用方只有在拿到确认值时才发请求。
 */
import { $, escapeAttr, escapeHtml } from './dom.js';

let seq = 0;

function host() {
  return $('dialog-host') ?? document.body;
}

function attach(dlg) {
  host().append(dlg);
  // 点击遮罩只取消当前弹窗，不穿透到后面的阅读区。
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) {
      dlg.returnValue = 'cancel';
      dlg.close();
    }
  });
}

/**
 * 应用内确认框。
 * @param {{title?: string, message?: string, confirmText?: string, cancelText?: string, danger?: boolean}} opts
 * @returns {Promise<boolean>}
 */
export function confirmDialog({
  title = '请确认',
  message = '',
  confirmText = '继续',
  cancelText = '取消',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'confirm-dlg';
    const titleId = `dlg-title-${++seq}`;
    dlg.setAttribute('aria-labelledby', titleId);
    dlg.innerHTML = `
      <div class="dialog-head" id="${titleId}">${escapeHtml(title)}</div>
      <div class="dialog-body dialog-message">${escapeHtml(message)}</div>
      <div class="dialog-actions">
        <button class="btn" type="button" data-dialog-cancel>${escapeHtml(cancelText)}</button>
        <button class="btn ${danger ? 'danger-solid' : 'primary'}" type="button" data-dialog-confirm>${escapeHtml(confirmText)}</button>
      </div>`;
    dlg.addEventListener('close', () => {
      resolve(dlg.returnValue === 'confirm');
      dlg.remove();
    });
    dlg.addEventListener('cancel', () => {
      // 原生 Esc 关闭前把结果固定为取消；close 事件会统一 resolve。
      dlg.returnValue = 'cancel';
    });
    attach(dlg);
    dlg.querySelector('[data-dialog-cancel]').addEventListener('click', () => {
      dlg.returnValue = 'cancel';
      dlg.close();
    });
    dlg.querySelector('[data-dialog-confirm]').addEventListener('click', () => {
      dlg.returnValue = 'confirm';
      dlg.close();
    });
    dlg.showModal();
    // 危险操作的默认焦点落在“取消”，避免一路回车误删。
    (danger ? dlg.querySelector('[data-dialog-cancel]') : dlg.querySelector('[data-dialog-confirm]'))?.focus();
  });
}

/**
 * 应用内单行输入框。
 * @param {{title: string, label?: string, value?: string, placeholder?: string, confirmText?: string, cancelText?: string, maxLength?: number}} opts
 * @returns {Promise<string|null>}
 */
export function promptDialog({
  title,
  label = '',
  value = '',
  placeholder = '',
  confirmText = '保存',
  cancelText = '取消',
  maxLength = 120,
} = {}) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'prompt-dlg';
    const id = ++seq;
    const inputId = `dlg-input-${id}`;
    const errorId = `dlg-error-${id}`;
    const titleId = `dlg-title-${id}`;
    dlg.setAttribute('aria-labelledby', titleId);
    dlg.innerHTML = `
      <form class="dialog-form" novalidate>
        <div class="dialog-head" id="${titleId}">${escapeHtml(title)}</div>
        <div class="dialog-body">
          ${label ? `<label class="dialog-label" for="${inputId}">${escapeHtml(label)}</label>` : ''}
          <input class="input" id="${inputId}" type="text" maxlength="${maxLength}"
                 autocomplete="off" value="${escapeAttr(value)}" placeholder="${escapeAttr(placeholder)}"
                 aria-describedby="${errorId}">
          <div class="field-error" id="${errorId}" role="alert" hidden>名称不能为空。</div>
        </div>
        <div class="dialog-actions">
          <button class="btn" type="button" data-dialog-cancel>${escapeHtml(cancelText)}</button>
          <button class="btn primary" type="submit">${escapeHtml(confirmText)}</button>
        </div>
      </form>`;
    const input = dlg.querySelector('input');
    const error = dlg.querySelector('.field-error');
    let result = null;
    dlg.addEventListener('close', () => {
      resolve(result);
      dlg.remove();
    });
    dlg.addEventListener('cancel', () => {
      result = null;
    });
    attach(dlg);
    dlg.querySelector('[data-dialog-cancel]').addEventListener('click', () => {
      result = null;
      dlg.close();
    });
    dlg.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const trimmed = input.value.trim();
      if (!trimmed) {
        input.setAttribute('aria-invalid', 'true');
        error.hidden = false;
        input.focus();
        return;
      }
      result = trimmed;
      dlg.close();
    });
    dlg.showModal();
    input.focus();
    input.select();
  });
}
