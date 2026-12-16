/**
 * web/js/settings.js —— 设置对话框。
 *
 * 两个刻意的设计：
 *   1. API Key 用密码框，且**留空即表示不修改**。后端返回的永远是脱敏预览值
 *      （`sk-d3e…2d95`），如果把它当成真 Key 回写就会把 Key 写坏 ——
 *      后端也做了同样的防御（收到带 `…` 的值直接忽略）。
 *   2. 保存后立刻更新 state.config，并顺带刷新顶栏的状态指示。
 */
import { state, loadConfig, loadHealth, toast, emit } from './state.js';
import { api } from './api.js';
import { resetLayout } from './splitters.js';
import { $, escapeAttr, escapeHtml } from './dom.js';

const LANGUAGES = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'zh-TW', label: '繁体中文' },
  { value: 'en', label: 'English' },
];

const EFFORTS = [
  { value: 'low', label: 'low（快，省）' },
  { value: 'high', label: 'high（默认）' },
  { value: 'max', label: 'max（最贵）' },
];

export function openSettingsDialog() {
  const host = $('dialog-host');
  const cfg = state.config ?? {};

  const dlg = document.createElement('dialog');
  dlg.innerHTML = `
    <div class="dialog-head">设置</div>
    <div class="dialog-body">
      <div class="field-row">
        <label>DeepSeek API Key</label>
        <input class="input" id="set-key" type="password" autocomplete="off"
               placeholder="${cfg.hasApiKey ? `已配置：${escapeAttr(cfg.apiKeyPreview)}（留空则不修改）` : 'sk-…'}">
        <div class="hint">只保存在本机 data/config.json（已在 .gitignore 中），不会发给前端。</div>
      </div>

      <div class="divider"></div>
      <div class="field-row">
        <label>模型</label>
        <input class="input" id="set-model" value="${escapeAttr(cfg.model ?? 'deepseek-flash')}">
        <div class="hint">必须是支持图像理解的模型，当前产品线里是 deepseek-flash。换模型会失去"读截图"能力。</div>
      </div>

      <div class="field-row">
        <label>输出语言</label>
        <select class="select" id="set-lang">
          ${LANGUAGES.map(
            (l) => `<option value="${l.value}" ${cfg.targetLanguage === l.value ? 'selected' : ''}>${l.label}</option>`,
          ).join('')}
        </select>
      </div>

      <div class="divider"></div>
      <label class="checkbox-row">
        <input type="checkbox" id="set-vision" ${cfg.visionEnabled !== false ? 'checked' : ''}>
        把页面截图交给模型（关掉则退化为纯文本分析）
      </label>
      <label class="checkbox-row">
        <input type="checkbox" id="set-think-analysis" ${cfg.thinkingForAnalysis ? 'checked' : ''}>
        逐页分析开启思考模式
        <span class="faint">（默认关闭：批量分析关掉更快更省，质量差别很小）</span>
      </label>
      <label class="checkbox-row">
        <input type="checkbox" id="set-think-qa" ${cfg.thinkingForQA !== false ? 'checked' : ''}>
        问答开启思考模式
        <span class="faint">（默认开启：提问需要推理质量）</span>
      </label>

      <div class="field-row">
        <label>思考强度</label>
        <select class="select" id="set-effort">
          ${EFFORTS.map(
            (e) => `<option value="${e.value}" ${cfg.reasoningEffort === e.value ? 'selected' : ''}>${e.label}</option>`,
          ).join('')}
        </select>
      </div>

      <div class="divider"></div>
      <div class="row">
        <div class="field-row" style="flex:1">
          <label>渲染 DPI</label>
          <input class="input" id="set-dpi" type="number" min="24" max="600" value="${escapeAttr(cfg.dpi ?? 144)}">
          <div class="hint">144 已与模型内部缩放目标匹配，调高没有收益。</div>
        </div>
        <div class="field-row" style="flex:1">
          <label>分析并发</label>
          <input class="input" id="set-conc" type="number" min="1" max="16" value="${escapeAttr(cfg.analysisConcurrency ?? 6)}">
        </div>
      </div>

      <div class="divider"></div>
      <div class="row">
        <button class="btn" id="set-test">测试连接</button>
        <span class="faint" id="set-test-result"></span>
      </div>

      <div class="divider"></div>
      <div class="field-row">
        <label>界面布局</label>
        <div class="row">
          <button class="btn" id="set-reset-layout">重置布局</button>
          <span class="faint">把四栏宽度与追问框高度恢复默认（也可以双击任意分隔线只复位那一项）</span>
        </div>
      </div>
    </div>
    <div class="dialog-actions">
      <button class="btn" id="set-close">关闭</button>
      <button class="btn primary" id="set-save">保存</button>
    </div>`;

  host.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());

  const testResult = dlg.querySelector('#set-test-result');

  dlg.querySelector('#set-close').addEventListener('click', () => dlg.close());

  dlg.querySelector('#set-reset-layout').addEventListener('click', () => {
    resetLayout();
    toast('布局已恢复默认', 'ok');
  });

  dlg.querySelector('#set-test').addEventListener('click', async () => {
    testResult.textContent = '测试中…';
    testResult.style.color = '';
    try {
      const r = await api.testConnection();
      if (r.ok) {
        testResult.textContent = `✅ 可用 · ${r.model} · ${r.latencyMs}ms`;
        testResult.style.color = 'var(--ok)';
      } else {
        testResult.textContent = `❌ ${r.message}`;
        testResult.style.color = 'var(--danger)';
      }
    } catch (err) {
      testResult.textContent = `❌ ${err.message}`;
      testResult.style.color = 'var(--danger)';
    }
  });

  dlg.querySelector('#set-save').addEventListener('click', async () => {
    const patch = {
      model: dlg.querySelector('#set-model').value.trim() || 'deepseek-flash',
      targetLanguage: dlg.querySelector('#set-lang').value,
      visionEnabled: dlg.querySelector('#set-vision').checked,
      thinkingForAnalysis: dlg.querySelector('#set-think-analysis').checked,
      thinkingForQA: dlg.querySelector('#set-think-qa').checked,
      reasoningEffort: dlg.querySelector('#set-effort').value,
      dpi: Number(dlg.querySelector('#set-dpi').value) || 144,
      analysisConcurrency: Number(dlg.querySelector('#set-conc').value) || 6,
    };

    // 留空表示不修改；只有真的输入了新 Key 才回写
    const typedKey = dlg.querySelector('#set-key').value.trim();
    if (typedKey) {
      if (!typedKey.startsWith('sk-')) {
        toast('API Key 应以 sk- 开头', 'error');
        return;
      }
      patch.apiKey = typedKey;
    }

    try {
      state.config = await api.patchConfig(patch);
      emit();
      await loadHealth();
      toast('设置已保存', 'ok');
      dlg.close();
    } catch (err) {
      toast(`保存失败：${err.message}`, 'error');
    }
  });

  dlg.showModal();
}
