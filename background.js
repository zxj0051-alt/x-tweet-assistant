// background.js — Service Worker
// 职责：接收 content script 的生成请求，按设置的 AI 提供商调用后端，把结果返回。
// 提供商：worker（你自己的 Cloudflare Worker 免费 AI）、gemini（Google AI Studio 免费 Key 直连）、claude（Anthropic Key 直连）、
// glm（智谱 GLM-4-Flash，国内永久免费）、siliconflow（硅基流动，国内免费模型）、
// openai / deepseek / qwen（通义千问）/ kimi / doubao（豆包）/ grok——六家都是 OpenAI 兼容接口，走同一个调用格式。
// custom（自定义接口）：任意 OpenAI 兼容端点，用户自己填地址 / Key / 模型（如 WorkBuddy 本机桥接）。
// 放在 background 里调接口，可以绕开 content script 直接 fetch 会遇到的 CORS 限制
// （manifest 里给各接口域名加了 host_permissions）。
// 注意：本文件不自动发帖、不做任何 X 操作，只做 AI 接口调用。

// 默认设置（与 options.js 保持一致；用户在设置页改过后以 chrome.storage.sync 为准）
const DEFAULT_SETTINGS = {
  provider: 'glm', // glm | siliconflow | gemini | claude | openai | deepseek | qwen | kimi | doubao | grok | custom
  geminiKey: '',
  geminiModel: 'gemini-3.8-flash',
  claudeKey: '',
  claudeModel: 'claude-haiku-4-5',
  glmKey: '',
  glmModel: 'glm-4-flash',
  siliconKey: '',
  siliconModel: 'Qwen/Qwen3-8B',
  // v1.7.0 新增：六家 OpenAI 兼容提供商（默认模型名均已按官方文档核实，见各函数注释）
  openaiKey: '',
  openaiModel: 'gpt-6.2-astra', // OpenAI 官网模型页主推旗舰
  deepseekKey: '',
  deepseekModel: 'deepseek-chat', // 官方文档：当前 V4 Flash 的非思考模式别名
  qwenKey: '',
  qwenModel: 'qwen-plus', // 阿里云官方示例的通用默认模型
  kimiKey: '',
  kimiModel: 'kimi-k3.1-pro', // Kimi 官方 Chat Completions 文档的默认值
  doubaoKey: '',
  doubaoModel: '', // 豆包没有全局默认模型名：填方舟控制台的推理接入点 ID（ep- 开头）或模型 ID
  grokKey: '',
  grokModel: 'grok-4.7', // xAI 官方模型页旗舰（2026-11-25 更新）
  // v1.7.0 新增：自定义接口（WorkBuddy 本机桥接等任意 OpenAI 兼容端点）
  customUrl: '', // 完整的 chat completions 端点，如 https://xxx/v1/chat/completions
  customKey: '', // 本机桥接不需要 Key 时可留空
  customModel: '', // 必须和接口方给的模型 ID 一字不差
  count: 3,
  domain: '',
  style: '自然口语',
  language: 'zh', // 默认出文语言：zh 中文 / en English（面板和设置页共用）
};

// 从 chrome.storage.sync 读设置，缺失的字段用默认值补齐
function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => resolve(items));
  });
}

// 三种回复风格：默认一次生成 3 条时，每条用一种不同风格，方便用户挑。
const ALL_STYLES = ['自然口语', '专业干货', '幽默'];

// 按条数分配风格：1 条用所选风格；多条时从所选风格开始轮换，保证每条风格不同。
function pickStyles(selected, count) {
  if (count <= 1) return [selected || ALL_STYLES[0]];
  const start = ALL_STYLES.indexOf(selected);
  const base = start >= 0 ? start : 0;
  const out = [];
  for (let i = 0; i < count; i++) out.push(ALL_STYLES[(base + i) % ALL_STYLES.length]);
  return out;
}

// 回复角度：3 条草稿按不同角度出（而不是只按风格分），方便用户挑。
const ALL_ANGLES = ['共鸣', '提问', '补充观点', '温和反驳'];
const ANGLE_EN = { '共鸣': 'Empathy', '提问': 'Question', '补充观点': 'Add a viewpoint', '温和反驳': 'Gentle rebuttal' };
const ANGLE_ZH = { 'Empathy': '共鸣', 'Question': '提问', 'Add a viewpoint': '补充观点', 'Gentle rebuttal': '温和反驳' };

// 开头钩子：热门文案第一句的抓人方式。
const ALL_HOOKS = ['悬念', '争议', '数据', '故事', '提问'];
const HOOK_EN = { '悬念': 'Suspense', '争议': 'Contrarian', '数据': 'Data', '故事': 'Story', '提问': 'Question' };

// 风格名中英互转（面板标签按当前语言显示；传回来的名字可能是中文也可能是英文）
const STYLE_EN = { '自然口语': 'Casual', '专业干货': 'Insightful', '幽默': 'Witty' };
const STYLE_ZH = { 'Casual': '自然口语', 'Insightful': '专业干货', 'Witty': '幽默' };
function normalizeStyle(s) {
  return STYLE_ZH[s] || s;
}
// 生成语言（v1.7.0 扩展）：界面保持中文，只扩展生成语言。
// label：下拉显示名；enName：拼进英文提示词里的语言名（"in Japanese" 这类）。
const LANGS = {
  zh: { label: '中文', enName: 'Chinese' },
  en: { label: 'English', enName: 'English' },
  ja: { label: '日本語', enName: 'Japanese' },
  ko: { label: '한국어', enName: 'Korean' },
  de: { label: 'Deutsch', enName: 'German' },
  fr: { label: 'Français', enName: 'French' },
  es: { label: 'Español', enName: 'Spanish' },
  pt: { label: 'Português', enName: 'Portuguese' },
  it: { label: 'Italiano', enName: 'Italian' },
  ru: { label: 'Русский', enName: 'Russian' },
  ar: { label: 'العربية', enName: 'Arabic' },
};
const LANG_CODES = Object.keys(LANGS);
// 语言参数归一化：payload 优先，其次 settings；非法值回退中文。
function resolveLang(payloadLang, settingsLang) {
  if (LANG_CODES.includes(payloadLang)) return payloadLang;
  if (LANG_CODES.includes(settingsLang)) return settingsLang;
  return 'zh';
}


// 按条数分配角度：默认按顺序取前 N 个（3 条就是共鸣、提问、补充观点）。
function pickAngles(count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(ALL_ANGLES[i % ALL_ANGLES.length]);
  return out;
}

function styleHintFor(style, lang) {
  const s = normalizeStyle(style);
  if (lang !== 'zh') {
    return s === '专业干货' ? 'insightful, packed with value, well structured' : s === '幽默' ? 'witty with light teasing' : 'casual, like a real person chatting';
  }
  return s === '专业干货' ? '专业、有干货、条理清晰' : s === '幽默' ? '幽默风趣、带点调侃' : '自然口语、像真人聊天';
}

function angleHintFor(angle, lang) {
  const a = ANGLE_ZH[angle] || angle;
  if (lang !== 'zh') {
    return a === '提问' ? 'ask a good question that invites a reply' : a === '补充观点' ? 'add a small viewpoint they did not mention' : a === '温和反驳' ? 'offer a different view gently, without arguing' : 'start with empathy and echo what they said';
  }
  return a === '提问' ? '提一个能引发对方回答的好问题' : a === '补充观点' ? '补充一个对方没提到的小观点' : a === '温和反驳' ? '温和地提出不同看法，不抬杠' : '先共鸣、再顺着对方的话说';
}

function hookHintFor(hook, lang) {
  const h = hook || '悬念';
  if (lang !== 'zh') {
    return h === '争议' ? 'open with a contrarian take' : h === '数据' ? 'open with a striking number or data point' : h === '故事' ? 'open with a short story or scene' : h === '提问' ? 'open with a pointed question' : 'open with suspense that makes people want to keep reading';
  }
  return h === '争议' ? '开头抛出一个有争议的观点' : h === '数据' ? '开头用一个具体数字或数据抓人' : h === '故事' ? '开头讲一个小故事或场景' : h === '提问' ? '开头提一个直击人心的问题' : '开头留一个悬念，让人想往下看';
}

// 解析 AI 返回的草稿：先试标准 JSON，再修复模型常犯的格式错误。
// 模型常把 {"drafts":["草稿1":"...","草稿2":"..."]} 写成数组里套键值对（非法 JSON），
// 或写成 {"草稿1":"...","草稿2":"..."} 对象——这两种都要能取出来，别原样显示。
function parseDrafts(raw, count) {
  // 去掉草稿开头的编号/标签（如“草稿1：”“1.”），只留正文
  const clean = (s) => String(s).trim().replace(/^(草稿\s*\d+|第\s*\d+\s*条|\(\s*\d+\s*\)|\d+\s*[.、）])\s*[:：]?\s*/, '').trim();
  const m = raw.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (m) {
    try {
      const parsed = JSON.parse(m[0]);
      const arr = Array.isArray(parsed) ? parsed : parsed.drafts;
      if (Array.isArray(arr)) {
        const out = arr.map(clean).filter(Boolean);
        if (out.length) return out.slice(0, count);
      }
      // {"草稿1":"...","草稿2":"..."} 这种对象形式：取它的值
      if (parsed && typeof parsed === 'object') {
        const vals = Object.values(parsed).flatMap((v) => (Array.isArray(v) ? v : [v])).map(clean).filter(Boolean);
        if (vals.length) return vals.slice(0, count);
      }
    } catch { /* 继续走修复提取 */ }
  }
  // 修复：提取 "xxx":"yyy" 键值对里的值（数组里套键值对的非法 JSON 就靠这步）
  const kv = [...raw.matchAll(/"[^"\n]*"\s*:\s*"((?:[^"\\]|\\.)*)"/g)]
    .map((x) => clean(x[1].replace(/\\"/g, '"').replace(/\\n/g, '\n')))
    .filter(Boolean);
  if (kv.length) return kv.slice(0, count);
  // 提取所有双引号字符串（去掉“drafts”“草稿1”这类键名本身）
  const quoted = [...raw.matchAll(/"((?:[^"\\]|\\.)*)"/g)]
    .map((x) => clean(x[1].replace(/\\"/g, '"')))
    .filter((s) => s.length > 1 && !/^草稿\s*\d+$/.test(s) && s !== 'drafts');
  if (quoted.length) return quoted.slice(0, count);
  // 最后按行拆
  return raw.split(/\n+/).map((l) => clean(l)).filter((l) => l.length > 1).slice(0, count);
}

// 按任务与设置拼提示词（与 Worker 端的文案口径一致；领域为空 = 自由发挥）。
// payload 可带：language（'zh' | 'en' | 'ja' | 'ko' | 'de' | 'fr' | 'es' | 'pt' | 'it' | 'ru' | 'ar'，默认取 settings.language）、humanFeel（真人感）、
// growthMode（涨粉模式）、hook（热门文案开头钩子）、thread（热门文案是否写成 thread）、
// angle（单条重新生成时指定角度）。
// 返回 { sys, user, styles, angles }：styles/angles 是每条草稿用的风格名/角度名（按当前语言），供面板打标签。
// reply：payload.style 有值时（单条重新生成）只用那一种；否则按条数分配不同风格；角度同理。
// trending：payload.style 有值时（面板里选的风格）优先用它，否则用设置页的风格。
function buildPrompts(task, payload, settings, count) {
  const domain = (settings.domain || '').trim();
  const lang = resolveLang(payload.language, settings.language);
  const isZh = lang === 'zh';
  const langName = LANGS[lang].enName;
  // v1.7.3：语言锁定——小模型常无视 "in English" 回中文；英文模式加硬性禁令，面板拿不到英文草稿时由消息处理重试/报错。
  const langLock = isZh ? '' : (lang === 'en'
    ? ' Write ONLY in English. Do not include any Chinese characters.'
    : ` Write ONLY in ${langName}.`);
  const persona = domain ? (!isZh ? `${domain}` : `${domain}领域`) : 'X';
  const humanFeelText = payload.humanFeel
    ? (!isZh
      ? 'Sound like a real person posting casually: colloquial, with filler words, varied sentence lengths, slightly imperfect — not too polished or AI-like. '
      : '语气要像真人随手发的：口语化、带语气词、句子长短不一、偶尔有点不完美，不要写得太工整、太像 AI。')
    : '';
  const growthText = payload.growthMode
    ? (!isZh
      ? 'Goal is growth and engagement: ask questions, leave hooks, make readers want to reply and check out your profile. '
      : '目标是涨粉互动：多提问、多留钩子，让看到的人想回你、想点进你的主页看看。')
    : '';
  const displayStyle = (s) => (!isZh ? (STYLE_EN[normalizeStyle(s)] || s) : normalizeStyle(s));
  const displayAngle = (a) => (!isZh ? (ANGLE_EN[ANGLE_ZH[a] || a] || a) : (ANGLE_ZH[a] || a));

  if (task === 'reply') {
    const t = payload.tweet || {};
    const text = String(t.text || '').slice(0, 1000);
    const images = Array.isArray(t.images) ? t.images.filter(Boolean).slice(0, 2) : [];
    const styles = payload.style ? [normalizeStyle(payload.style)] : pickStyles(normalizeStyle(settings.style || ''), count || 3);
    const angles = payload.angle ? [(ANGLE_ZH[payload.angle] || payload.angle)] : pickAngles(count || 3);
    const perDraft = styles.map((s, i) => {
      const a = angles[i % angles.length];
      return !isZh
        ? `Draft ${i + 1}: ${styleHintFor(s, 'en')} style, from the "${displayAngle(a)}" angle (${angleHintFor(a, 'en')})`
        : `第${i + 1}条用${styleHintFor(s, lang)}风格，从「${a}」的角度写（${angleHintFor(a, lang)}）`;
    }).join(!isZh ? '; ' : '；');
    // 只有纯图（几乎没有文字）才需要看图；有文字的图文推文不走视觉识别（见 callAi）
    const visionText = images.length && !text.trim()
      ? (!isZh
        ? 'The tweet includes images — look at them first, then write replies based on the images together with the text; if there is almost no text, reply based on what is in the images. '
        : '推文配了图片，先看懂图片内容，再结合图片和文字写回复；如果推文几乎没有文字，就按图片内容回。')
      : '';
    const sys = !isZh
      ? `You are the X account operator assistant for ${persona}. Write reply drafts for the tweet below: in ${langName},${langLock} don't sound like an ad. First pin down the tweet's core claim or stance in one short phrase, then answer it with a clear, considered viewpoint — agree or disagree — plus one brief reason. No generic praise, no filler, no empty agreement. Never address the author by name and never greet them by name. Do not @ the author or include any @mentions; do not add hashtags. Format: one sentence per line, separated by line breaks, without trailing periods; mirror the original tweet's line-break style. Each draft is 1-2 sentences, no more than 200 characters. ${perDraft}. ${visionText}${humanFeelText}${growthText}The drafts must be entirely in ${langName}. Output JSON only, example format: {"drafts":["full text of draft 1","full text of draft 2","full text of draft 3"]}. Don't add any other text, don't number the drafts, don't use keys like "draft1".`
      : `你是${persona}的 X 账号运营助手。给下面这条推文写回复草稿：中文，不要像广告。先用一句话提炼原推文的核心观点或立场，再给出一个明确的、有过思考的观点回应（赞同或反对）加一个简短理由；不要泛泛夸、不要套话、不要空洞附和。绝不要直呼作者的名字，也不要用名字打招呼。不要 @ 作者、不要带任何 @提及；不要加 #话题标签。排版：一句话一行，用换行分句，不要用“。”结尾；参考原推文的排版风格。每条 1–2 句，200 字以内。${perDraft}。${visionText}${humanFeelText}${growthText}只输出 JSON，格式示例：{"drafts":["这是第一条草稿的全文","这是第二条草稿的全文","这是第三条草稿的全文"]}。不要加任何其他文字，不要给草稿编号，不要用"草稿1"这样的键名。`;
    // 注意：作者名字/句柄不发给模型——模型看到名字就会用名字打招呼（"Hi <名字>"），
    // 这是 v1.6.1 名字漏网的根因；名字只留在本地，供 formatDraft 做确定性兜底清洗。
    const user = !isZh
      ? `Tweet:\n${text}`
      : `推文：\n${text}`;
    return { sys, user, styles: styles.map(displayStyle), angles: angles.map(displayAngle) };
  }

  if (task === 'topics') {
    const topics = Array.isArray(payload.topics) ? payload.topics.map(String).slice(0, 10) : [];
    const tweets = Array.isArray(payload.tweets) ? payload.tweets.slice(0, 5).map((x) => String((x && x.text) || '').slice(0, 300)) : [];
    // 原因行的标记：中文用“为什么值得写”，英文用 "Why it is worth writing"，
    // 其他语言统一用 "Why: "（面板按这个标记拆标题和原因）。
    const reasonLabel = isZh ? '为什么值得写' : (lang === 'en' ? 'Why it is worth writing' : 'Why');
    const sys = !isZh
      ? `You are the X account operator assistant for ${persona}. Write your answer in ${langName}.${langLock} Based on the hot topics and popular tweets below on X, suggest 3 topics worth writing about today: for each, one sentence saying what to write, plus one short line starting with "${reasonLabel}: " explaining why it is worth writing (e.g. trending right now, controversial, likely to go viral). Output JSON only, example format: {"drafts":["Topic one sentence\\n${reasonLabel}: ...","Topic two sentence\\n${reasonLabel}: ...","Topic three sentence\\n${reasonLabel}: ..."]}. Don't add any other text.`
      : `你是${persona}的 X 账号运营助手。根据下面 X 上的热门话题和热门推文，给出今天值得写的 3 个选题：每个选题一句话说清写什么，再加一行简短说明为什么值得写（比如正热、争议大、容易出爆款）。只输出 JSON，格式示例：{"drafts":["一句话选题1\\n为什么值得写：……","一句话选题2\\n为什么值得写：……","一句话选题3\\n为什么值得写：……"]}。不要加任何其他文字。`;
    const user = !isZh
      ? `Hot topics: ${topics.join('; ') || 'none'}\nPopular tweets:\n${tweets.map((x, i) => `${i + 1}. ${x}`).join('\n') || 'none'}`
      : `热门话题：${topics.join('；') || '无'}\n热门推文：\n${tweets.map((x, i) => `${i + 1}. ${x}`).join('\n') || '无'}`;
    return { sys, user, styles: [], angles: [] };
  }

  // trending
  const topics = Array.isArray(payload.topics) ? payload.topics.map(String).slice(0, 10) : [];
  const tweets = Array.isArray(payload.tweets) ? payload.tweets.slice(0, 5).map((x) => String((x && x.text) || '').slice(0, 300)) : [];
  // v1.7.0：热门文案改为关键词驱动——以用户选中的关键词为核心写，不再只拿热搜话题泛泛发挥。
  // payload.keywords 优先（面板传选中的热词），没有时回退到 topics。
  const keywords = Array.isArray(payload.keywords) && payload.keywords.length ? payload.keywords.map(String).slice(0, 10) : topics;
  const keywordText = keywords.length
    ? (!isZh
      ? `Write the post around these keywords: ${keywords.join(', ')}. The post must be clearly about them — pick the 1-2 most relevant keywords and build the post around them; do not write something generic that could be about anything. `
      : `围绕以下关键词写：${keywords.join('、')}。文案必须紧扣这些关键词，挑其中最相关的 1-2 个深入写，不要写成放哪都行的泛泛之谈。`)
    : '';
  const styleRaw = normalizeStyle(payload.style || settings.style || '');
  const styleHint = styleHintFor(styleRaw, lang);
  const hook = payload.hook || '悬念';
  const hookText = hookHintFor(hook, lang);
  const angle = domain
    ? (!isZh ? `You may write from a ${domain} angle, or just write freely about the topic itself.` : `可以结合${domain}的角度，也可以就事论事自由发挥。`)
    : (!isZh ? 'Write freely about the topic itself — be interesting and opinionated, no need to lean toward any specific direction.' : '就事论事自由发挥，写得有趣、有观点，不必往特定方向靠。');
  const threadText = payload.thread
    ? (!isZh
      ? 'Write it as a thread: output 3-5 connected tweets that form one coherent short essay, each building on the previous one. '
      : '写成一个 thread：输出 3-5 条前后连贯的推文，组成一个完整的小长文，每条承接上一条、层层递进。')
    : '';
  const sys = !isZh
    ? `You are the X account operator assistant for ${persona}. Based on the hot topics and popular tweets below on X, write new post copy: in ${langName},${langLock} ${styleHint}, ${hookText}. ${keywordText}${threadText}${angle} Don't hard-sell, don't make fortune-telling claims, don't use a superstitious tone. Format: one sentence per line, separated by line breaks, without trailing periods. Each post 60-180 words. Output JSON only, example format: {"drafts":["full text of post 1","full text of post 2","full text of post 3"]}. Don't add any other text, don't number the posts, don't use keys like "post1", and don't write "1/5" style numbering inside the text.`
    : `你是${persona}的 X 账号运营助手。根据下面 X 上的热门话题和热门推文，写新的发帖文案：中文、${styleHint}、${hookText}。${keywordText}${threadText}${angle}不要生硬推销、不要算命断言、不要迷信口吻。排版：一句话一行，用换行分句，不要用“。”结尾。每条 60-180 字。只输出 JSON，格式示例：{"drafts":["这是第一条文案的全文","这是第二条文案的全文","这是第三条文案的全文"]}。不要加任何其他文字，不要给文案编号，不要用"文案1"这样的键名，也不要在正文里写"1/5"这样的编号。`;
  const user = !isZh
    ? `Keywords: ${keywords.join('; ') || 'none'}\nHot topics: ${topics.join('; ') || 'none'}\nPopular tweets:\n${tweets.map((x, i) => `${i + 1}. ${x}`).join('\n') || 'none'}`
    : `关键词：${keywords.join('、') || '无'}\n热门话题：${topics.join('；') || '无'}\n热门推文：\n${tweets.map((x, i) => `${i + 1}. ${x}`).join('\n') || '无'}`;
  return { sys, user, styles: [displayStyle(styleRaw || ALL_STYLES[0])], angles: [] };
}

// 成稿定型：保证回复/文案符合排版要求（模型提示词可能被忽略，这里再强制兜底）。
// reply：去掉 @提及和 #话题标签；reply/trending：一句话一行（中文句号“。”改换行），去掉空行。
// v1.7.0：reply 还要去掉作者名字称呼——模型常写 "Hi <名字>，" 这类打招呼，
// 提示词里已禁（且名字不再发给模型），这里再确定性兜底：authorName/handle 由调用方从推文里传进来。
function formatDraft(text, task, authorName, handle) {
  let t = String(text || '');
  if (task === 'reply') {
    t = t.replace(/@[A-Za-z0-9_\u4e00-\u9fa5]+/g, '');
    t = t.replace(/#[^\s#.,!?;:，。！？；：]+/g, '');
    t = stripAuthorName(t, authorName, handle);
  }
  t = t.replace(/。/g, '\n');
  return t.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

// 去掉回复里对作者的名字称呼：开头的 "Hi <名字>，" / "你好，<名字>"、
// 以及正文里残留的名字。名字未知时只去带标点的通用打招呼词；
// 不带标点的 "Hello world" 这类正常开头不会被误伤。
function stripAuthorName(t, authorName, handle) {
  let s = String(t || '');
  const names = [];
  if (authorName) names.push(String(authorName).trim());
  if (handle) names.push(String(handle).replace(/^@/, '').trim());
  const known = names.filter(Boolean);
  if (known.length) {
    const alt = known.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    // 打招呼 + 名字："Hi Sarah，" / "你好，张三，"
    s = s.replace(new RegExp('^(hi|hey|hello|dear|你好|您好|哈喽|嗨|喂)\\s+(' + alt + ')\\s*[,，:：!！]?\\s*', 'i'), '');
  }
  // 只有打招呼词 + 标点："Hi，" / "你好，"
  s = s.replace(/^(hi|hey|hello|dear|你好|您好|哈喽|嗨|喂)\s*[,，:：!！]\s*/i, '');
  for (const n of known) {
    const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // 开头就是名字："Sarah，" / "张三："
    s = s.replace(new RegExp('^' + esc + '\\s*[,，:：!！]?\\s*', 'i'), '');
    // 文中残留：拉丁名按词边界去（不伤到单词内部），中文名直接去
    if (/[\u4e00-\u9fa5]/.test(n)) s = s.split(n).join('');
    else s = s.replace(new RegExp('\\b' + esc + '\\b', 'gi'), '');
  }
  return s.trim();
}

// 回复要短，token 上限也收紧，逼模型少写水词；热门文案/选题保持原上限。
function maxTokensFor(task) {
  if (task === 'reply') return 400;
  if (task === 'topics') return 500;
  return 700;
}

// 带超时的 fetch（超时后 AbortController 取消请求）
function fetchWithTimeout(url, options, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
}

// Gemini 直连（Google AI Studio 免费 Key）
async function callGemini(task, payload, settings, count) {
  if (!settings.geminiKey) return { ok: false, error: '请先在设置里填 Gemini API Key（Google AI Studio 免费领取）' };
  const { sys, user, styles, angles } = buildPrompts(task, payload, settings, count);
  let model = (settings.geminiModel || 'gemini-3.8-flash').trim();
  // 旧版默认模型 gemini-2.5-flash 已下线（新用户不可用），已存的旧值自动改用新模型
  if (model === 'gemini-2.5-flash') model = 'gemini-3.8-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.geminiKey)}`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: sys }] },
      contents: [{ parts: [{ text: user }] }],
      generationConfig: { maxOutputTokens: maxTokensFor(task), temperature: 0.7 },
    }),
  }, 60000);
  const data = await res.json().catch(() => null);
  if (data && data.error) return { ok: false, error: `Gemini 报错：${data.error.message || '未知错误'}` };
  if (!res.ok || !data) return { ok: false, error: 'Gemini 请求失败，请检查 Key 与网络，稍后再试' };
  const text = (data.candidates && data.candidates[0] && data.candidates[0].content && Array.isArray(data.candidates[0].content.parts))
    ? data.candidates[0].content.parts.map((p) => p.text || '').join('') : '';
  const drafts = parseDrafts(text, count);
  if (!drafts.length) return { ok: false, error: 'Gemini 未返回可用文案，请稍后再试' };
  return { ok: true, results: drafts, model, styles, angles };
}

// Claude 直连（Anthropic）
async function callClaude(task, payload, settings, count) {
  if (!settings.claudeKey) return { ok: false, error: '请先在设置里填 Claude API Key（console.anthropic.com）' };
  const { sys, user, styles, angles } = buildPrompts(task, payload, settings, count);
  const model = (settings.claudeModel || 'claude-haiku-4-5').trim();
  const res = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': settings.claudeKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokensFor(task),
      system: sys,
      messages: [{ role: 'user', content: user }],
    }),
  }, 60000);
  const data = await res.json().catch(() => null);
  if (data && data.error) return { ok: false, error: `Claude 报错：${data.error.message || '未知错误'}` };
  if (!res.ok || !data) return { ok: false, error: 'Claude 请求失败，请检查 Key 与网络，稍后再试' };
  const text = Array.isArray(data.content) ? data.content.map((c) => c.text || '').join('') : '';
  const drafts = parseDrafts(text, count);
  if (!drafts.length) return { ok: false, error: 'Claude 未返回可用文案，请稍后再试' };
  return { ok: true, results: drafts, model, styles, angles };
}

// OpenAI 兼容接口通用调用（智谱 GLM、硅基流动等国内接口都用这个格式）
// config: { baseUrl, apiKey, model, label, keyHint, fullUrl?, allowEmptyKey? }
// fullUrl：自定义接口用的完整端点地址（有它就直接用，不再拼 /chat/completions）；
// allowEmptyKey：本机桥接等不需要 Key 的接口，Key 为空时不发 Authorization 头、也不报错。
async function callOpenAICompatible(task, payload, settings, count, config) {
  if (!config.apiKey && !config.allowEmptyKey) return { ok: false, error: `请先在设置里填 ${config.label} API Key（${config.keyHint}）` };
  const { sys, user, styles, angles } = buildPrompts(task, payload, settings, count);
  const model = (config.model || '').trim();
  const url = config.fullUrl ? config.fullUrl : `${config.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: user },
      ],
      max_tokens: maxTokensFor(task),
      temperature: 0.7,
    }),
  }, 60000);
  const data = await res.json().catch(() => null);
  if (data && data.error) {
    const msg = typeof data.error === 'string' ? data.error : (data.error.message || '未知错误');
    return { ok: false, error: `${config.label} 报错：${msg}` };
  }
  if (!res.ok || !data) return { ok: false, error: `${config.label} 请求失败，请检查 Key 与网络，稍后再试` };
  const text = (data.choices && data.choices[0] && data.choices[0].message) ? String(data.choices[0].message.content || '') : '';
  const drafts = parseDrafts(text, count);
  if (!drafts.length) return { ok: false, error: `${config.label} 未返回可用文案，请稍后再试` };
  return { ok: true, results: drafts, model, styles, angles };
}

// 智谱 GLM 直连（GLM-4-Flash 永久免费，每天 100 万 token；国内直接访问，不用代理）
async function callGlm(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: (settings.glmKey || '').trim(),
    model: settings.glmModel || 'glm-4-flash',
    label: '智谱 GLM',
    keyHint: 'open.bigmodel.cn 免费领取',
  });
}

// 硅基流动直连（Qwen3-8B 等模型免费；国内直接访问，不用代理）
async function callSiliconFlow(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: (settings.siliconKey || '').trim(),
    model: settings.siliconModel || 'Qwen/Qwen3-8B',
    label: '硅基流动',
    keyHint: 'cloud.siliconflow.cn 免费领取',
  });
}

// OpenAI 直连（按量付费）。默认模型 gpt-6.2-astra 是 OpenAI 官网模型页的主推旗舰
// （developers.openai.com/api/docs/models：If you're not sure where to start, use GPT-6.2 Astra）。
async function callOpenAI(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: (settings.openaiKey || '').trim(),
    model: settings.openaiModel || 'gpt-6.2-astra',
    label: 'OpenAI',
    keyHint: 'platform.openai.com 付费 Key',
  });
}

// DeepSeek 直连（按量付费，很便宜）。deepseek-chat 是官方文档里的标准模型名，
// 当前对应 DeepSeek-V4 Flash 的非思考模式；想直接用新名字可改成 deepseek-v4-flash。
async function callDeepSeek(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: (settings.deepseekKey || '').trim(),
    model: settings.deepseekModel || 'deepseek-chat',
    label: 'DeepSeek',
    keyHint: 'platform.deepseek.com',
  });
}

// 通义千问直连（阿里云百炼 DashScope，OpenAI 兼容模式）。qwen-plus 是阿里云官方
// 文档示例里的通用默认模型（help.aliyun.com 官方 LangChain 接入文档）。
async function callQwen(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: (settings.qwenKey || '').trim(),
    model: settings.qwenModel || 'qwen-plus',
    label: '通义千问',
    keyHint: '阿里云百炼 bailian.console.aliyun.com',
  });
}

// Kimi 直连（Moonshot 开放平台，OpenAI 兼容）。默认模型 kimi-k3.1-pro 是 Kimi 官方
// Chat Completions 文档（platform.moonshot.cn/docs/api/chat）的默认值；
// moonshot-v1-8k 是上一代，已被 K2/K3 系列取代，仍可用（模型栏里改）。
async function callKimi(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://api.moonshot.cn/v1',
    apiKey: (settings.kimiKey || '').trim(),
    model: settings.kimiModel || 'kimi-k3.1-pro',
    label: 'Kimi',
    keyHint: 'platform.moonshot.cn',
  });
}

// 豆包直连（火山方舟 Ark，OpenAI 兼容）。豆包没有全局默认模型名：调用时 model 栏
// 必须填你在方舟控制台创建的推理接入点 ID（ep- 开头）或模型 ID（如 doubao-seed-1-6-251015）；
// 留空会在这里直接提示，不发请求。当前主推 Seed 系列，旗舰为 Doubao-Seed-2.0-Pro。
async function callDoubao(task, payload, settings, count) {
  const model = (settings.doubaoModel || '').trim();
  if (!model) return { ok: false, error: '请先在设置页填豆包的推理接入点 ID（方舟控制台创建，ep- 开头）或模型 ID，如 doubao-seed-1-6-251015' };
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKey: (settings.doubaoKey || '').trim(),
    model,
    label: '豆包',
    keyHint: '火山方舟 console.volcengine.com/ark',
  });
}

// Grok 直连（xAI，OpenAI 兼容）。默认模型 grok-4.7 是 xAI 官方模型页的旗舰
// （docs.x.ai/docs/models，2026-11-25 更新：Our flagship model for code and everything else）。
async function callGrok(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://api.x.ai/v1',
    apiKey: (settings.grokKey || '').trim(),
    model: settings.grokModel || 'grok-4.7',
    label: 'Grok',
    keyHint: 'console.x.ai',
  });
}

// 自定义接口（v1.7.0 新增）：任意 OpenAI 兼容端点，用户自己填地址 / Key / 模型。
// 典型用途是 WorkBuddy 本机桥接（workbuddy-bridge 127.0.0.1:8799 或 workbuddy-connect-api
// 127.0.0.1:8787）：桥接服务在本机暴露 OpenAI 兼容接口，地址填完整端点如
// http://127.0.0.1:8799/v1/chat/completions，模型名按桥接工具的说明填，
// 不需要 Key 的桥接可以把 Key 留空（不发 Authorization 头）。
// 注意：地址必须是完整的 chat completions 端点（不要只填到 /v1）；模型名必须和
// 接口方给的模型 ID 一字不差，否则接口会报模型不存在。
async function callCustom(task, payload, settings, count) {
  const url = (settings.customUrl || '').trim();
  if (!url) return { ok: false, error: '请先在设置页填自定义接口地址（完整的 chat completions 端点，如 https://xxx/v1/chat/completions）' };
  const model = (settings.customModel || '').trim();
  if (!model) return { ok: false, error: '请先在设置页填自定义接口的模型名称（必须和接口方给的模型 ID 一字不差）' };
  return callOpenAICompatible(task, payload, settings, count, {
    fullUrl: url,
    apiKey: (settings.customKey || '').trim(),
    model,
    label: '自定义接口',
    keyHint: '接口方提供的 Key；本机桥接不需要 Key 时可留空',
    allowEmptyKey: true,
  });
}

// 纯图/带图回复：GLM-4V-Flash 视觉模型（免费），不论当前 provider 是谁都走这里。
// messages 的 user 部分用 OpenAI 兼容的 image_url 格式。
async function callGlmVision(task, payload, settings, count) {
  const glmKey = (settings.glmKey || '').trim();
  if (!glmKey) return { ok: false, error: '纯图回复需要填 GLM Key（设置页 → 智谱 GLM，免费领取）' };
  const { sys, user, styles, angles } = buildPrompts(task, payload, settings, count);
  const images = (payload.tweet && Array.isArray(payload.tweet.images) ? payload.tweet.images : []).filter(Boolean).slice(0, 2);
  const userContent = [{ type: 'text', text: user }];
  images.forEach((url) => userContent.push({ type: 'image_url', image_url: { url } }));
  const res = await fetchWithTimeout('https://open.bigmodel.cn/api/paas/v4/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${glmKey}`,
    },
    body: JSON.stringify({
      model: 'glm-4v-flash',
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: userContent },
      ],
      max_tokens: maxTokensFor(task),
      temperature: 0.9,
    }),
  }, 60000);
  const data = await res.json().catch(() => null);
  if (data && data.error) {
    const msg = typeof data.error === 'string' ? data.error : (data.error.message || '未知错误');
    return { ok: false, error: `智谱 GLM 报错：${msg}` };
  }
  if (!res.ok || !data) return { ok: false, error: '智谱 GLM 请求失败，请检查 Key 与网络，稍后再试' };
  const text = (data.choices && data.choices[0] && data.choices[0].message) ? String(data.choices[0].message.content || '') : '';
  const drafts = parseDrafts(text, count);
  if (!drafts.length) return { ok: false, error: '智谱 GLM 未返回可用文案，请稍后再试' };
  return { ok: true, results: drafts, model: 'glm-4v-flash', styles, angles, vision: true };
}

// 热门文案配图：根据文案内容 + 关键词拼英文生图提示词。
// CogView 对英文提示词效果更好；图里不带文字，避免模型把字画糊。
function buildImagePrompt(draft, keywords, style) {
  const kw = (Array.isArray(keywords) ? keywords : []).map((s) => String(s || '').trim()).filter(Boolean).slice(0, 3).join(', ');
  const core = String(draft || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const s = normalizeStyle(style);
  const styleWord = s === '专业干货' ? 'clean editorial illustration' : s === '幽默' ? 'playful cartoon illustration' : 'vibrant social media poster illustration';
  return `${styleWord}, ${kw ? `about ${kw}` : 'about a trending topic'}${core ? `. Visual concept inspired by this post: "${core}"` : ''}. Bold composition, high contrast, no text, no words, no watermark.`;
}

// 生成配图：主通道智谱 CogView-3-Flash（免费模型，和文本共用同一个 GLM Key），
// 失败自动换备用通道硅基流动 Kolors（免费模型，复用设置里的 siliconKey）再试；
// 每个通道失败后自动重试一次。返回的图片链接约 1 小时后失效，拿到后要尽快保存。
// 不论当前 provider 是谁都走这里，和纯图回复走 GLM-4V-Flash 的做法一致。
// 两个通道都失败时，报错会提示找 Muse 在聊天里生成图片（兜底在聊天窗口，不在插件里）。
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 生图串行队列：免费档并发限制严，同一时刻只跑一个生图请求，两次请求之间至少间隔 2 秒。
let imageQueue = Promise.resolve();
let lastImageRequestAt = 0;
const IMAGE_MIN_GAP_MS = 2000;
function queueImageJob(job) {
  const run = imageQueue.then(async () => {
    const gap = IMAGE_MIN_GAP_MS - (Date.now() - lastImageRequestAt);
    if (gap > 0) await sleep(gap);
    try {
      return await job();
    } finally {
      lastImageRequestAt = Date.now();
    }
  });
  imageQueue = run.catch(() => {}); // 本次失败也不卡住下一个排队请求
  return run;
}

// 把一次生图 HTTP 失败翻译成中文原因（status 为 HTTP 状态码，data 为解析后的响应体）
function imageHttpReason(status, data) {
  const msg = data && data.error ? (typeof data.error === 'string' ? data.error : (data.error.message || '')) : '';
  const tail = msg ? `（${msg}）` : '';
  if (status === 401 || status === 403) return 'Key 无效或没权限，请检查 Key' + tail;
  if (status === 429) return '请求太频繁被限流，稍后再试' + tail;
  if (status >= 500) return `服务暂时不可用（HTTP ${status}）` + tail;
  return `请求失败（HTTP ${status}）` + tail;
}

// 单次调用智谱 CogView-3-Flash：{ ok, url } 或 { ok: false, reason }
async function callCogViewOnce(imagePrompt, glmKey) {
  try {
    const res = await fetchWithTimeout('https://open.bigmodel.cn/api/paas/v4/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${glmKey}`,
      },
      body: JSON.stringify({ model: 'cogview-3-flash', prompt: imagePrompt, size: '1024x1024', watermark: false }),
    }, 120000);
    const data = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, reason: imageHttpReason(res.status, data) };
    if (!data) return { ok: false, reason: '没返回可用数据，请重试' };
    const url = Array.isArray(data.data) && data.data[0] ? data.data[0].url : '';
    if (!url) return { ok: false, reason: '没返回图片，请重试' };
    return { ok: true, url };
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, reason: '生成超时，请重试' };
    return { ok: false, reason: '网络请求失败，请检查网络后重试' };
  }
}

// 单次调用硅基流动 Kolors（备用通道；响应是 { images: [{ url }] }，
// 也兼容 OpenAI 风格的 { data: [{ url }] }）。
// 字段依据：SiliconFlow 图片接口文档 /v1/images/generations：model / prompt / image_size。
async function callKolorsOnce(imagePrompt, siliconKey) {
  try {
    const res = await fetchWithTimeout('https://api.siliconflow.cn/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${siliconKey}`,
      },
      body: JSON.stringify({ model: 'Kwai-Kolors/Kolors', prompt: imagePrompt, image_size: '1024x1024' }),
    }, 120000);
    const data = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, reason: imageHttpReason(res.status, data) };
    if (!data) return { ok: false, reason: '没返回可用数据，请重试' };
    const url = (Array.isArray(data.images) && data.images[0] && data.images[0].url)
      || (Array.isArray(data.data) && data.data[0] ? data.data[0].url : '');
    if (!url) return { ok: false, reason: '没返回图片，请重试' };
    return { ok: true, url };
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, reason: '生成超时，请重试' };
    return { ok: false, reason: '网络请求失败，请检查网络后重试' };
  }
}

// 一个通道最多试 2 次（首次 + 自动重试 1 次），两次之间等 2 秒；返回最后一次失败的原因
async function tryImageChannel(channelFn) {
  let lastReason = '未知错误';
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(2000);
    const r = await channelFn();
    if (r.ok) return r;
    lastReason = r.reason || lastReason;
  }
  return { ok: false, reason: lastReason };
}

async function callGlmImage(imagePrompt, settings) {
  const glmKey = (settings.glmKey || '').trim();
  if (!glmKey) return { ok: false, error: '生成配图需要填 GLM Key（设置页 → 智谱 GLM，免费领取；配图走免费的 CogView-3-Flash 模型）' };
  const failures = [];
  let result;
  try {
    result = await queueImageJob(async () => {
      const main = await tryImageChannel(() => callCogViewOnce(imagePrompt, glmKey));
      if (main.ok) return main;
      failures.push(`智谱 CogView：${main.reason}`);
      const siliconKey = (settings.siliconKey || '').trim();
      if (!siliconKey) {
        failures.push('备用通道未启用（设置页 → 硅基流动，填 API Key 后可用）');
        return { ok: false };
      }
      const backup = await tryImageChannel(() => callKolorsOnce(imagePrompt, siliconKey));
      if (backup.ok) return backup;
      failures.push(`硅基流动 Kolors：${backup.reason}`);
      return { ok: false };
    });
  } catch (err) {
    return { ok: false, error: '配图生成失败（内部错误，请重试）。可以找 Muse 在聊天里生成图片。' };
  }
  if (result && result.ok) return { ok: true, url: result.url, imagePrompt };
  return { ok: false, error: `配图生成失败（${failures.join('；')}）。可以找 Muse 在聊天里生成图片。` };
}

// 按提供商分发；网络不通、超时、后端未上线时统一给友好提示
async function callAi(task, payload, settings, countOverride) {
  let count = countOverride || settings.count;
  // 今日选题固定 3 个；thread 固定 3-5 条
  if (task === 'topics') count = 3;
  if (task === 'trending' && payload.thread) count = Math.min(5, Math.max(3, count));
  try {
    // 只有纯图（几乎没有文字）才走 GLM-4V-Flash 视觉识别；有文字的图文推文走正常提供商，不再报图片识别错误
    const tweetText = String((payload.tweet && payload.tweet.text) || '').trim();
    const hasImages = payload.tweet && Array.isArray(payload.tweet.images) && payload.tweet.images.length > 0;
    if (task === 'reply' && hasImages && !tweetText) {
      return await callGlmVision(task, payload, settings, count);
    }
    if (settings.provider === 'gemini') return await callGemini(task, payload, settings, count);
    if (settings.provider === 'claude') return await callClaude(task, payload, settings, count);
    if (settings.provider === 'glm') return await callGlm(task, payload, settings, count);
    if (settings.provider === 'siliconflow') return await callSiliconFlow(task, payload, settings, count);
    if (settings.provider === 'openai') return await callOpenAI(task, payload, settings, count);
    if (settings.provider === 'deepseek') return await callDeepSeek(task, payload, settings, count);
    if (settings.provider === 'qwen') return await callQwen(task, payload, settings, count);
    if (settings.provider === 'kimi') return await callKimi(task, payload, settings, count);
    if (settings.provider === 'doubao') return await callDoubao(task, payload, settings, count);
    if (settings.provider === 'grok') return await callGrok(task, payload, settings, count);
    if (settings.provider === 'custom') return await callCustom(task, payload, settings, count);
    return await callGlm(task, payload, settings, count); // 默认智谱 GLM
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, error: '请求超时（60 秒），请检查网络后重试' };
    return { ok: false, error: '后端未就绪/请求失败，请稍后再试' };
  }
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 生成文案：{ type: 'xAssistantGenerate', task: 'reply' | 'trending' | 'topics', payload: {...}, count?: number }
  if (message && message.type === 'xAssistantGenerate') {
    (async () => {
      const settings = await getSettings();
      const lang = resolveLang((message.payload || {}).language, settings.language);
      let result = await callAi(message.task, message.payload || {}, settings, message.count);
      // v1.7.3：英文模式语言合规——GLM 常无视 in English 回中文；只留不含 CJK 的草稿，全不合规则自动重试一次，仍不行就报错而不展示中文草稿
      if (result && result.ok && Array.isArray(result.results) && (message.task === 'reply' || message.task === 'trending' || message.task === 'topics') && lang === 'en') {
        const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF]/;
        const keepEn = (r) => (r && Array.isArray(r.results)) ? r.results.filter((d) => !CJK_RE.test(String(d))) : [];
        let kept = keepEn(result);
        if (!kept.length) {
          const retry = await callAi(message.task, message.payload || {}, settings, message.count);
          if (retry && retry.ok) {
            kept = keepEn(retry);
            if (kept.length) result = retry;
          }
        }
        if (kept.length) {
          result.results = kept;
        } else {
          sendResponse({ ok: false, error: '连续两次生成的都不是英文，请点“重新生成”再试一次，或换个模型' });
          return;
        }
      }
      // 成稿定型后再回给面板（覆盖所有提供商，包括 Worker）；
      // 回复要把作者名字/句柄传给 formatDraft 做去名字兜底
      if (result && result.ok && Array.isArray(result.results)) {
        const tw = (message.payload && message.payload.tweet) || {};
        result.results = result.results.map((d) => formatDraft(d, message.task, tw.author || '', tw.handle || ''));
      }
      sendResponse(result);
    })();
    return true; // 异步回包
  }

  // 生成配图：{ type: 'xAssistantGenerateImage', draft, keywords, style, language, imagePrompt? }
  if (message && message.type === 'xAssistantGenerateImage') {
    (async () => {
      const settings = await getSettings();
      const prompt = (message.imagePrompt || '').trim() || buildImagePrompt(message.draft || '', message.keywords || [], message.style);
      const result = await callGlmImage(prompt, settings);
      sendResponse(result);
    })();
    return true; // 异步回包
  }

  // 取配图文件：{ type: 'xAssistantFetchImage', url }（v1.7.3：复制图片按钮用；后台有 host 权限，不受 CORS 限制，只取图不发帖）
  if (message && message.type === 'xAssistantFetchImage') {
    (async () => {
      const url = String((message.url || '')).trim();
      if (!url || !/^https?:\/\//i.test(url)) {
        sendResponse({ ok: false, error: '图片链接无效' });
        return;
      }
      try {
        const res = await fetchWithTimeout(url, {}, 30000);
        if (!res.ok) {
          sendResponse({ ok: false, error: '图片下载失败（' + res.status + '），请重试' });
          return;
        }
        const blob = await res.blob();
        if (!blob || !blob.size) {
          sendResponse({ ok: false, error: '图片下载为空，请重试' });
          return;
        }
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
        }
        sendResponse({ ok: true, dataUrl: 'data:' + (blob.type || 'image/png') + ';base64,' + btoa(bin), mime: blob.type || 'image/png' });
      } catch (err) {
        sendResponse({ ok: false, error: (err && err.name === 'AbortError') ? '图片下载超时（30 秒），请检查网络后重试' : '图片下载失败，请检查网络后重试' });
      }
    })();
    return true; // 异步回包
  }

  // 打开设置页：{ type: 'xAssistantOpenOptions' }
  if (message && message.type === 'xAssistantOpenOptions') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
