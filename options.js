// options.js — 设置页逻辑：读 / 写 chrome.storage.sync
// 与 background.js 的 DEFAULT_SETTINGS 保持一致。

const DEFAULT_SETTINGS = {
  provider: 'glm',
  geminiKey: '',
  geminiModel: 'gemini-3.8-flash',
  claudeKey: '',
  claudeModel: 'claude-haiku-4-5',
  glmKey: '',
  glmModel: 'glm-4-flash',
  siliconKey: '',
  siliconModel: 'Qwen/Qwen3-8B',
  // v1.7.0 新增：六家 OpenAI 兼容提供商 + 自定义接口（与 background.js 的 DEFAULT_SETTINGS 保持一致）
  openaiKey: '',
  openaiModel: 'gpt-6.2-astra',
  deepseekKey: '',
  deepseekModel: 'deepseek-chat',
  qwenKey: '',
  qwenModel: 'qwen-plus',
  kimiKey: '',
  kimiModel: 'kimi-k3.1-pro',
  doubaoKey: '',
  doubaoModel: '',
  grokKey: '',
  grokModel: 'grok-4.7',
  customUrl: '',
  customKey: '',
  customModel: '',
  count: 3,
  domain: '',
  style: '自然口语',
  language: 'zh', // 默认出文语言：zh 中文 / en English
};

const $ = (id) => document.getElementById(id);

// 按提供商显示/隐藏对应设置区（只显示当前选中的提供商那一组）
function updateSections() {
  const p = $('provider').value;
  $('section-glm').style.display = p === 'glm' ? '' : 'none';
  $('section-siliconflow').style.display = p === 'siliconflow' ? '' : 'none';
  $('section-gemini').style.display = p === 'gemini' ? '' : 'none';
  $('section-claude').style.display = p === 'claude' ? '' : 'none';
  $('section-openai').style.display = p === 'openai' ? '' : 'none';
  $('section-deepseek').style.display = p === 'deepseek' ? '' : 'none';
  $('section-qwen').style.display = p === 'qwen' ? '' : 'none';
  $('section-kimi').style.display = p === 'kimi' ? '' : 'none';
  $('section-doubao').style.display = p === 'doubao' ? '' : 'none';
  $('section-grok').style.display = p === 'grok' ? '' : 'none';
  $('section-custom').style.display = p === 'custom' ? '' : 'none';
}

// 显示版本号（从 manifest 里读，改版本后自动同步）
try {
  const ver = chrome.runtime.getManifest().version;
  const verEl = document.getElementById('version');
  if (verEl) verEl.textContent = '版本 v' + ver;
} catch (e) { /* 忽略 */ }

// 打开设置页时，把已保存的值（没有则用默认值）填进表单
chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => {
  $('provider').value = items.provider;
  $('geminiKey').value = items.geminiKey;
  $('geminiModel').value = items.geminiModel;
  $('claudeKey').value = items.claudeKey;
  $('claudeModel').value = items.claudeModel;
  $('glmKey').value = items.glmKey;
  $('glmModel').value = items.glmModel;
  $('siliconKey').value = items.siliconKey;
  $('siliconModel').value = items.siliconModel;
  $('openaiKey').value = items.openaiKey;
  $('openaiModel').value = items.openaiModel;
  $('deepseekKey').value = items.deepseekKey;
  $('deepseekModel').value = items.deepseekModel;
  $('qwenKey').value = items.qwenKey;
  $('qwenModel').value = items.qwenModel;
  $('kimiKey').value = items.kimiKey;
  $('kimiModel').value = items.kimiModel;
  $('doubaoKey').value = items.doubaoKey;
  $('doubaoModel').value = items.doubaoModel;
  $('grokKey').value = items.grokKey;
  $('grokModel').value = items.grokModel;
  $('customUrl').value = items.customUrl;
  $('customKey').value = items.customKey;
  $('customModel').value = items.customModel;
  $('count').value = items.count;
  $('domain').value = items.domain;
  $('style').value = items.style;
  $('language').value = items.language;
  updateSections();
});

$('provider').addEventListener('change', updateSections);

$('save').addEventListener('click', () => {
  const count = Math.min(5, Math.max(1, parseInt($('count').value, 10) || 3));
  chrome.storage.sync.set({
    provider: $('provider').value,
    geminiKey: $('geminiKey').value.trim(),
    geminiModel: $('geminiModel').value.trim() || DEFAULT_SETTINGS.geminiModel,
    claudeKey: $('claudeKey').value.trim(),
    claudeModel: $('claudeModel').value.trim() || DEFAULT_SETTINGS.claudeModel,
    glmKey: $('glmKey').value.trim(),
    glmModel: $('glmModel').value.trim() || DEFAULT_SETTINGS.glmModel,
    siliconKey: $('siliconKey').value.trim(),
    siliconModel: $('siliconModel').value.trim() || DEFAULT_SETTINGS.siliconModel,
    openaiKey: $('openaiKey').value.trim(),
    openaiModel: $('openaiModel').value.trim() || DEFAULT_SETTINGS.openaiModel,
    deepseekKey: $('deepseekKey').value.trim(),
    deepseekModel: $('deepseekModel').value.trim() || DEFAULT_SETTINGS.deepseekModel,
    qwenKey: $('qwenKey').value.trim(),
    qwenModel: $('qwenModel').value.trim() || DEFAULT_SETTINGS.qwenModel,
    kimiKey: $('kimiKey').value.trim(),
    kimiModel: $('kimiModel').value.trim() || DEFAULT_SETTINGS.kimiModel,
    doubaoKey: $('doubaoKey').value.trim(),
    doubaoModel: $('doubaoModel').value.trim() || DEFAULT_SETTINGS.doubaoModel,
    grokKey: $('grokKey').value.trim(),
    grokModel: $('grokModel').value.trim() || DEFAULT_SETTINGS.grokModel,
    customUrl: $('customUrl').value.trim(),
    customKey: $('customKey').value.trim(),
    customModel: $('customModel').value.trim(),
    count,
    domain: $('domain').value.trim() || DEFAULT_SETTINGS.domain,
    style: $('style').value,
    language: $('language').value,
  }, () => {
    const saved = $('saved');
    saved.style.display = 'inline';
    setTimeout(() => { saved.style.display = 'none'; }, 2000);
  });
});
