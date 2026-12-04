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
  uiLanguage: 'zh', // 界面语言：zh 中文 / en English / ja / ko / de / fr / es / pt / it / ru / ar（面板和设置页的显示语言，和出文语言 language 键分开）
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
// 生成语言（v1.7.0 扩展到 11 种）；界面语言是另一个键 uiLanguage（v1.7.5），后台报错按它出。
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

  // ================= 界面语言：后台报错（v1.7.5） =================
  // 后台自己拼的提示按界面语言出（settings.uiLanguage，缺省中文）；
  // 提供商接口原样返回的错误文本不翻。ERR 值的顺序与 LANG_CODES 一一对应。
  const ERR = {
    keyMissing: ['请先在设置里填 {label} API Key（{hint}）', 'Please add your {label} API key in Settings ({hint})', '設定で {label} の API キーを入力してください（{hint}）', '설정에서 {label} API 키를 입력하세요({hint})', 'Bitte trage deinen {label}-API-Key in den Einstellungen ein ({hint})', 'Veuillez renseigner votre clé API {label} dans les réglages ({hint})', 'Añade tu clave API de {label} en Ajustes ({hint})', 'Adicione sua chave de API {label} nas Configurações ({hint})', 'Inserisci la chiave API {label} nelle Impostazioni ({hint})', 'Укажите API-ключ {label} в настройках ({hint})', 'يرجى إضافة مفتاح API الخاص بـ {label} في الإعدادات ({hint})'],
    providerError: ['{label} 报错：{msg}', '{label} error: {msg}', '{label} エラー：{msg}', '{label} 오류: {msg}', '{label}-Fehler: {msg}', 'Erreur {label} : {msg}', 'Error de {label}: {msg}', 'Erro {label}: {msg}', 'Errore {label}: {msg}', 'Ошибка {label}: {msg}', 'خطأ {label}: {msg}'],
    reqFail: ['{label} 请求失败，请检查 Key 与网络，稍后再试', '{label} request failed. Check your key and network, then retry.', '{label} のリクエストに失敗しました。キーとネットワークを確認して再試行してください', '{label} 요청 실패. 키와 네트워크를 확인한 뒤 다시 시도하세요.', '{label}-Anfrage fehlgeschlagen. Prüfe Key und Netzwerk und versuche es erneut.', 'La requête {label} a échoué. Vérifiez la clé et le réseau, puis réessayez.', 'La solicitud de {label} falló. Revisa la clave y la red, e inténtalo de nuevo.', 'A solicitação {label} falhou. Verifique a chave e a rede e tente novamente.', 'La richiesta {label} non è riuscita. Controlla chiave e rete, poi riprova.', 'Запрос {label} не выполнен. Проверьте ключ и сеть, затем повторите.', 'فشل طلب {label}. تحقق من المفتاح والشبكة ثم أعد المحاولة.'],
    noDrafts: ['{label} 未返回可用文案，请稍后再试', '{label} returned no usable drafts. Please try again later.', '{label} から使える文案が返ってきませんでした。後でもう一度お試しください', '{label}에서 사용 가능한 문구가 반환되지 않았습니다. 나중에 다시 시도하세요.', '{label} hat keine brauchbaren Entwürfe geliefert. Bitte später erneut versuchen.', '{label} n’a renvoyé aucun brouillon utilisable. Veuillez réessayer plus tard.', '{label} no devolvió borradores utilizables. Inténtalo de nuevo más tarde.', '{label} não retornou rascunhos utilizáveis. Tente novamente mais tarde.', '{label} non ha restituito bozze utilizzabili. Riprova più tardi.', '{label} не вернул подходящих черновиков. Попробуйте позже.', 'لم يُرجع {label} أي مسودات قابلة للاستخدام. حاول مجددًا لاحقًا.'],
    doubaoNoModel: ['请先在设置页填豆包的推理接入点 ID（方舟控制台创建，ep- 开头）或模型 ID，如 doubao-seed-1-6-251015', 'Please add your Doubao inference endpoint ID (created in the Ark console, starting with ep-) or model ID in Settings, e.g. doubao-seed-1-6-251015', '設定で豆包の推論エンドポイント ID（方舟コンソールで作成、ep- で始まるもの）またはモデル ID を入力してください（例：doubao-seed-1-6-251015）', '설정에서 Doubao 추론 엔드포인트 ID(Ark 콘솔에서 생성, ep-로 시작) 또는 모델 ID를 입력하세요(예: doubao-seed-1-6-251015)', 'Bitte trage in den Einstellungen die Doubao-Inferenz-Endpunkt-ID (in der Ark-Konsole erstellt, beginnt mit ep-) oder Modell-ID ein, z. B. doubao-seed-1-6-251015', 'Veuillez renseigner dans les réglages l’ID du point d’inférence Doubao (créé dans la console Ark, commençant par ep-) ou l’ID du modèle, p. ex. doubao-seed-1-6-251015', 'Añade en Ajustes el ID del punto de inferencia de Doubao (creado en la consola Ark, empieza por ep-) o el ID del modelo, p. ej. doubao-seed-1-6-251015', 'Adicione nas Configurações o ID do endpoint de inferência Doubao (criado no console Ark, começando com ep-) ou o ID do modelo, ex.: doubao-seed-1-6-251015', 'Inserisci nelle Impostazioni l’ID dell’endpoint di inferenza Doubao (creato nella console Ark, inizia con ep-) o l’ID del modello, es. doubao-seed-1-6-251015', 'Укажите в настройках ID точки инференса Doubao (создаётся в консоли Ark, начинается с ep-) или ID модели, напр. doubao-seed-1-6-251015', 'يرجى إضافة معرّف نقطة استدلال Doubao (يُنشأ في وحدة تحكم Ark ويبدأ بـ ep-) أو معرّف النموذج في الإعدادات، مثل doubao-seed-1-6-251015'],
    customNoUrl: ['请先在设置页填自定义接口地址（完整的 chat completions 端点，如 https://xxx/v1/chat/completions）', 'Please add your custom endpoint URL in Settings (the full chat completions endpoint, e.g. https://xxx/v1/chat/completions)', '設定でカスタム接口のアドレスを入力してください（chat completions エンドポイントの完全な URL。例：https://xxx/v1/chat/completions）', '설정에서 사용자 지정 인터페이스 주소(전체 chat completions 엔드포인트, 예: https://xxx/v1/chat/completions)를 입력하세요.', 'Bitte trage in den Einstellungen die benutzerdefinierte Endpunkt-URL ein (vollständiger Chat-Completions-Endpunkt, z. B. https://xxx/v1/chat/completions)', 'Veuillez renseigner dans les réglages l’URL de votre endpoint personnalisé (l’endpoint chat completions complet, p. ex. https://xxx/v1/chat/completions)', 'Añade en Ajustes la URL de tu interfaz personalizada (el endpoint completo de chat completions, p. ej. https://xxx/v1/chat/completions)', 'Adicione nas Configurações a URL da sua interface personalizada (o endpoint completo de chat completions, ex.: https://xxx/v1/chat/completions)', 'Inserisci nelle Impostazioni l’URL dell’endpoint personalizzato (l’endpoint chat completions completo, es. https://xxx/v1/chat/completions)', 'Укажите в настройках адрес пользовательского интерфейса (полный эндпоинт chat completions, напр. https://xxx/v1/chat/completions)', 'يرجى إضافة عنوان الواجهة المخصصة في الإعدادات (نقطة نهاية chat completions الكاملة، مثل https://xxx/v1/chat/completions)'],
    customNoModel: ['请先在设置页填自定义接口的模型名称（必须和接口方给的模型 ID 一字不差）', 'Please add your custom interface’s model name in Settings (must match the model ID from the provider exactly)', '設定でカスタム接口のモデル名を入力してください（接口側のモデル ID と一字一句同じである必要があります）', '설정에서 사용자 지정 인터페이스의 모델 이름을 입력하세요(제공업체의 모델 ID와 정확히 일치해야 함)', 'Bitte trage in den Einstellungen den Modellnamen der benutzerdefinierten Schnittstelle ein (muss exakt mit der Modell-ID des Anbieters übereinstimmen)', 'Veuillez renseigner dans les réglages le nom du modèle de votre interface personnalisée (il doit correspondre exactement à l’ID du modèle du fournisseur)', 'Añade en Ajustes el nombre del modelo de tu interfaz personalizada (debe coincidir exactamente con el ID del modelo del proveedor)', 'Adicione nas Configurações o nome do modelo da sua interface personalizada (deve ser idêntico ao ID do modelo do provedor)', 'Inserisci nelle Impostazioni il nome del modello dell’interfaccia personalizzata (deve corrispondere esattamente all’ID del modello del provider)', 'Укажите в настройках имя модели пользовательского интерфейса (должно точно совпадать с ID модели провайдера)', 'يرجى إضافة اسم نموذج الواجهة المخصصة في الإعدادات (يجب أن يطابق معرّف النموذج من المزود تمامًا)'],
    visionNoKey: ['纯图回复需要填 GLM Key（设置页 → 智谱 GLM，免费领取）', 'Image-only replies need a GLM key (Settings → Zhipu GLM, free).', '画像のみの返信には GLM キーが必要です（設定 → 智譜 GLM、無料で取得可）', '이미지만 있는 답글에는 GLM 키가 필요합니다(설정 → Zhipu GLM, 무료).', 'Für Antworten auf reine Bilder ist ein GLM-Key nötig (Einstellungen → Zhipu GLM, kostenlos).', 'Les réponses aux images seules nécessitent une clé GLM (Réglages → Zhipu GLM, gratuite).', 'Las respuestas a imágenes necesitan una clave GLM (Ajustes → Zhipu GLM, gratis).', 'Respostas a imagens precisam de uma chave GLM (Configurações → Zhipu GLM, grátis).', 'Le risposte alle sole immagini richiedono una chiave GLM (Impostazioni → Zhipu GLM, gratuita).', 'Для ответов на изображения нужен ключ GLM (Настройки → Zhipu GLM, бесплатно).', 'الردود على الصور فقط تحتاج إلى مفتاح GLM (الإعدادات ← Zhipu GLM، مجاني).'],
    imageNoKey: ['生成配图需要填 GLM Key（设置页 → 智谱 GLM，免费领取；配图走免费的 CogView-3-Flash 模型）', 'Generating images needs a GLM key (Settings → Zhipu GLM, free; images use the free CogView-3-Flash model).', '配図の生成には GLM キーが必要です（設定 → 智譜 GLM、無料で取得可。配図は無料の CogView-3-Flash モデルを使用）', '이미지 생성에는 GLM 키가 필요합니다(설정 → Zhipu GLM, 무료. 이미지는 무료 CogView-3-Flash 모델 사용).', 'Zum Generieren von Bildern ist ein GLM-Key nötig (Einstellungen → Zhipu GLM, kostenlos; Bilder nutzen das kostenlose CogView-3-Flash-Modell).', 'La génération d’images nécessite une clé GLM (Réglages → Zhipu GLM, gratuite ; les images utilisent le modèle gratuit CogView-3-Flash).', 'Generar imágenes necesita una clave GLM (Ajustes → Zhipu GLM, gratis; las imágenes usan el modelo gratuito CogView-3-Flash).', 'Gerar imagens precisa de uma chave GLM (Configurações → Zhipu GLM, grátis; as imagens usam o modelo gratuito CogView-3-Flash).', 'La generazione di immagini richiede una chiave GLM (Impostazioni → Zhipu GLM, gratuita; le immagini usano il modello gratuito CogView-3-Flash).', 'Для создания изображений нужен ключ GLM (Настройки → Zhipu GLM, бесплатно; изображения — бесплатная модель CogView-3-Flash).', 'يتطلب إنشاء الصور مفتاح GLM (الإعدادات ← Zhipu GLM، مجاني؛ تستخدم الصور نموذج CogView-3-Flash المجاني).'],
    imageInternal: ['配图生成失败（内部错误，请重试）。可以找 Muse 在聊天里生成图片。', 'Image generation failed (internal error, please retry). You can ask Muse to generate an image in chat.', '配図の生成に失敗しました（内部エラー、再試行してください）。チャットで Muse に画像生成を頼むこともできます。', '이미지 생성 실패(내부 오류, 다시 시도하세요). 채팅에서 Muse에게 이미지 생성을 요청할 수 있습니다.', 'Bilderstellung fehlgeschlagen (interner Fehler, bitte erneut versuchen). Du kannst Muse im Chat bitten, ein Bild zu generieren.', 'Échec de la génération d’image (erreur interne, veuillez réessayer). Vous pouvez demander à Muse de générer une image dans le chat.', 'Error al generar la imagen (error interno, inténtalo de nuevo). Puedes pedirle a Muse que genere una imagen en el chat.', 'Falha ao gerar a imagem (erro interno, tente novamente). Você pode pedir ao Muse para gerar uma imagem no chat.', 'Generazione immagine non riuscita (errore interno, riprova). Puoi chiedere a Muse di generare un’immagine in chat.', 'Не удалось создать изображение (внутренняя ошибка, попробуйте ещё раз). Можно попросить Muse создать изображение в чате.', 'فشل إنشاء الصورة (خطأ داخلي، حاول مجددًا). يمكنك أن تطلب من Muse إنشاء صورة في الدردشة.'],
    imageFailed: ['配图生成失败（{failures}）。可以找 Muse 在聊天里生成图片。', 'Image generation failed ({failures}). You can ask Muse to generate an image in chat.', '配図の生成に失敗しました（{failures}）。チャットで Muse に画像生成を頼むこともできます。', '이미지 생성 실패({failures}). 채팅에서 Muse에게 이미지 생성을 요청할 수 있습니다.', 'Bilderstellung fehlgeschlagen ({failures}). Du kannst Muse im Chat bitten, ein Bild zu generieren.', 'Échec de la génération d’image ({failures}). Vous pouvez demander à Muse de générer une image dans le chat.', 'Error al generar la imagen ({failures}). Puedes pedirle a Muse que genere una imagen en el chat.', 'Falha ao gerar a imagem ({failures}). Você pode pedir ao Muse para gerar uma imagem no chat.', 'Generazione immagine non riuscita ({failures}). Puoi chiedere a Muse di generare un’immagine in chat.', 'Не удалось создать изображение ({failures}). Можно попросить Muse создать изображение в чате.', 'فشل إنشاء الصورة ({failures}). يمكنك أن تطلب من Muse إنشاء صورة في الدردشة.'],
    imageChanCogview: ['智谱 CogView：{reason}', 'Zhipu CogView: {reason}', '智譜 CogView：{reason}', 'Zhipu CogView: {reason}', 'Zhipu CogView: {reason}', 'Zhipu CogView : {reason}', 'Zhipu CogView: {reason}', 'Zhipu CogView: {reason}', 'Zhipu CogView: {reason}', 'Zhipu CogView: {reason}', 'Zhipu CogView: {reason}'],
    imageChanKolors: ['硅基流动 Kolors：{reason}', 'SiliconFlow Kolors: {reason}', 'SiliconFlow Kolors：{reason}', 'SiliconFlow Kolors: {reason}', 'SiliconFlow Kolors: {reason}', 'SiliconFlow Kolors : {reason}', 'SiliconFlow Kolors: {reason}', 'SiliconFlow Kolors: {reason}', 'SiliconFlow Kolors: {reason}', 'SiliconFlow Kolors: {reason}', 'SiliconFlow Kolors: {reason}'],
    imageBackupOff: ['备用通道未启用（设置页 → 硅基流动，填 API Key 后可用）', 'Backup channel is off (Settings → SiliconFlow — add an API key to enable it).', '予備チャンネルは無効です（設定 → SiliconFlow で API キーを入力すると使えます）', '백업 채널이 꺼져 있습니다(설정 → SiliconFlow에서 API 키를 입력하면 사용 가능).', 'Ersatzkanal ist aus (Einstellungen → SiliconFlow — API-Key eintragen, um ihn zu aktivieren).', 'Canal de secours désactivé (Réglages → SiliconFlow — ajoutez une clé API pour l’activer).', 'Canal de respaldo desactivado (Ajustes → SiliconFlow: añade una clave API para activarlo).', 'Canal de backup desativado (Configurações → SiliconFlow — adicione uma chave de API para ativar).', 'Canale di riserva disattivato (Impostazioni → SiliconFlow: aggiungi una chiave API per attivarlo).', 'Резервный канал отключён (Настройки → SiliconFlow — добавьте API-ключ, чтобы включить).', 'القناة الاحتياطية متوقفة (الإعدادات ← SiliconFlow — أضف مفتاح API لتفعيلها).'],
    timeout: ['请求超时（60 秒），请检查网络后重试', 'Request timed out (60s). Check your network and retry.', 'リクエストがタイムアウトしました（60秒）。ネットワークを確認して再試行してください', '요청 시간 초과(60초). 네트워크를 확인한 뒤 다시 시도하세요.', 'Anfrage abgelaufen (60 s). Bitte Netzwerk prüfen und erneut versuchen.', 'Requête expirée (60 s). Vérifiez le réseau puis réessayez.', 'La solicitud agotó el tiempo (60 s). Revisa la red e inténtalo de nuevo.', 'A solicitação expirou (60 s). Verifique a rede e tente novamente.', 'Richiesta scaduta (60 s). Controlla la rete e riprova.', 'Время запроса истекло (60 с). Проверьте сеть и повторите.', 'انتهت مهلة الطلب (60 ثانية). تحقق من الشبكة وأعد المحاولة.'],
    backendDown: ['后端未就绪/请求失败，请稍后再试', 'Backend not ready / request failed. Please try again later.', 'バックエンドの準備ができていないか、リクエストに失敗しました。後でもう一度お試しください', '백엔드가 준비되지 않았거나 요청에 실패했습니다. 나중에 다시 시도하세요.', 'Backend nicht bereit / Anfrage fehlgeschlagen. Bitte später erneut versuchen.', 'Backend non prêt / requête échouée. Veuillez réessayer plus tard.', 'Backend no listo / solicitud fallida. Inténtalo de nuevo más tarde.', 'Backend não pronto / solicitação falhou. Tente novamente mais tarde.', 'Backend non pronto / richiesta non riuscita. Riprova più tardi.', 'Бэкенд не готов / запрос не выполнен. Попробуйте позже.', 'الخلفية غير جاهزة / فشل الطلب. حاول مجددًا لاحقًا.'],
    notEnglish: ['连续两次生成的都不是英文，请点“重新生成”再试一次，或换个模型', 'The last two generations weren’t in English. Click “Regenerate” to try again, or switch models.', '2回連続で英語で生成できませんでした。「再生成」をクリックして再試行するか、モデルを変更してください', '두 번 연속 영어로 생성되지 않았습니다. “다시 생성”을 클릭하거나 모델을 바꾸세요.', 'Die letzten beiden Generierungen waren nicht auf Englisch. Klicke auf „Neu generieren“ oder wechsle das Modell.', 'Les deux dernières générations n’étaient pas en anglais. Cliquez sur « Régénérer » ou changez de modèle.', 'Las dos últimas generaciones no fueron en inglés. Haz clic en «Regenerar» o cambia de modelo.', 'As duas últimas gerações não estavam em inglês. Clique em “Regenerar” ou troque de modelo.', 'Le ultime due generazioni non erano in inglese. Fai clic su “Rigenera” o cambia modello.', 'Два последних варианта оказались не на английском. Нажмите «Сгенерировать заново» или смените модель.', 'لم يكن آخر توليدين باللغة الإنجليزية. انقر على «إعادة الإنشاء» للمحاولة مجددًا أو بدّل النموذج.'],
    imgBadUrl: ['图片链接无效', 'Invalid image link', '画像リンクが無効です', '이미지 링크가 잘못되었습니다', 'Ungültiger Bildlink', 'Lien d’image invalide', 'Enlace de imagen no válido', 'Link de imagem inválido', 'Link immagine non valido', 'Недействительная ссылка на изображение', 'رابط الصورة غير صالح'],
    imgDlFail: ['图片下载失败（{status}），请重试', 'Image download failed ({status}). Please retry.', '画像のダウンロードに失敗しました（{status}）。再試行してください', '이미지 다운로드 실패({status}). 다시 시도하세요.', 'Bild-Download fehlgeschlagen ({status}). Bitte erneut versuchen.', 'Échec du téléchargement de l’image ({status}). Veuillez réessayer.', 'Error al descargar la imagen ({status}). Inténtalo de nuevo.', 'Falha ao baixar a imagem ({status}). Tente novamente.', 'Download immagine non riuscito ({status}). Riprova.', 'Не удалось скачать изображение ({status}). Попробуйте ещё раз.', 'فشل تنزيل الصورة ({status}). حاول مجددًا.'],
    imgDlEmpty: ['图片下载为空，请重试', 'Downloaded image is empty. Please retry.', 'ダウンロードした画像が空でした。再試行してください', '다운로드한 이미지가 비어 있습니다. 다시 시도하세요.', 'Heruntergeladenes Bild ist leer. Bitte erneut versuchen.', 'L’image téléchargée est vide. Veuillez réessayer.', 'La imagen descargada está vacía. Inténtalo de nuevo.', 'A imagem baixada está vazia. Tente novamente.', 'L’immagine scaricata è vuota. Riprova.', 'Скачанное изображение пустое. Попробуйте ещё раз.', 'الصورة المنزلة فارغة. حاول مجددًا.'],
    imgDlTimeout: ['图片下载超时（30 秒），请检查网络后重试', 'Image download timed out (30s). Check your network and retry.', '画像のダウンロードがタイムアウトしました（30秒）。ネットワークを確認して再試行してください', '이미지 다운로드 시간 초과(30초). 네트워크를 확인한 뒤 다시 시도하세요.', 'Bild-Download abgelaufen (30 s). Bitte Netzwerk prüfen und erneut versuchen.', 'Téléchargement de l’image expiré (30 s). Vérifiez le réseau puis réessayez.', 'La descarga de la imagen agotó el tiempo (30 s). Revisa la red e inténtalo de nuevo.', 'O download da imagem expirou (30 s). Verifique a rede e tente novamente.', 'Download immagine scaduto (30 s). Controlla la rete e riprova.', 'Время скачивания изображения истекло (30 с). Проверьте сеть и повторите.', 'انتهت مهلة تنزيل الصورة (30 ثانية). تحقق من الشبكة وأعد المحاولة.'],
    imgDlFail2: ['图片下载失败，请检查网络后重试', 'Image download failed. Check your network and retry.', '画像のダウンロードに失敗しました。ネットワークを確認して再試行してください', '이미지 다운로드 실패. 네트워크를 확인한 뒤 다시 시도하세요.', 'Bild-Download fehlgeschlagen. Bitte Netzwerk prüfen und erneut versuchen.', 'Échec du téléchargement de l’image. Vérifiez le réseau puis réessayez.', 'Error al descargar la imagen. Revisa la red e inténtalo de nuevo.', 'Falha ao baixar a imagem. Verifique a rede e tente novamente.', 'Download immagine non riuscito. Controlla la rete e riprova.', 'Не удалось скачать изображение. Проверьте сеть и повторите.', 'فشل تنزيل الصورة. تحقق من الشبكة وأعد المحاولة.'],
    imgNoData: ['没返回可用数据，请重试', 'No usable data returned. Please retry.', '使えるデータが返ってきませんでした。再試行してください', '사용 가능한 데이터가 반환되지 않았습니다. 다시 시도하세요.', 'Keine brauchbaren Daten erhalten. Bitte erneut versuchen.', 'Aucune donnée utilisable renvoyée. Veuillez réessayer.', 'No se devolvieron datos utilizables. Inténtalo de nuevo.', 'Nenhum dado utilizável retornado. Tente novamente.', 'Nessun dato utilizzabile restituito. Riprova.', 'Подходящие данные не получены. Попробуйте ещё раз.', 'لم تُرجع أي بيانات قابلة للاستخدام. حاول مجددًا.'],
    imgNoImage: ['没返回图片，请重试', 'No image returned. Please retry.', '画像が返ってきませんでした。再試行してください', '이미지가 반환되지 않았습니다. 다시 시도하세요.', 'Kein Bild erhalten. Bitte erneut versuchen.', 'Aucune image renvoyée. Veuillez réessayer.', 'No se devolvió ninguna imagen. Inténtalo de nuevo.', 'Nenhuma imagem retornada. Tente novamente.', 'Nessuna immagine restituita. Riprova.', 'Изображение не получено. Попробуйте ещё раз.', 'لم تُرجع أي صورة. حاول مجددًا.'],
    imgTimeout: ['生成超时，请重试', 'Generation timed out. Please retry.', '生成がタイムアウトしました。再試行してください', '생성 시간 초과. 다시 시도하세요.', 'Generierung abgelaufen. Bitte erneut versuchen.', 'Génération expirée. Veuillez réessayer.', 'La generación agotó el tiempo. Inténtalo de nuevo.', 'A geração expirou. Tente novamente.', 'Generazione scaduta. Riprova.', 'Время генерации истекло. Попробуйте ещё раз.', 'انتهت مهلة الإنشاء. حاول مجددًا.'],
    imgNetFail: ['网络请求失败，请检查网络后重试', 'Network request failed. Check your network and retry.', 'ネットワークリクエストに失敗しました。ネットワークを確認して再試行してください', '네트워크 요청 실패. 네트워크를 확인한 뒤 다시 시도하세요.', 'Netzwerkanfrage fehlgeschlagen. Bitte Netzwerk prüfen und erneut versuchen.', 'Échec de la requête réseau. Vérifiez le réseau puis réessayez.', 'Error de red. Revisa la red e inténtalo de nuevo.', 'Falha na solicitação de rede. Verifique a rede e tente novamente.', 'Richiesta di rete non riuscita. Controlla la rete e riprova.', 'Сетевой запрос не выполнен. Проверьте сеть и повторите.', 'فشل طلب الشبكة. تحقق من الشبكة وأعد المحاولة.'],
    imgAuth: ['Key 无效或没权限，请检查 Key', 'Invalid key or no permission. Check your key.', 'キーが無効か権限がありません。キーを確認してください', '키가 잘못되었거나 권한이 없습니다. 키를 확인하세요.', 'Key ungültig oder keine Berechtigung. Bitte Key prüfen.', 'Clé invalide ou sans autorisation. Vérifiez votre clé.', 'Clave no válida o sin permiso. Revisa tu clave.', 'Chave inválida ou sem permissão. Verifique sua chave.', 'Chiave non valida o senza autorizzazione. Controlla la chiave.', 'Недействительный ключ или нет прав. Проверьте ключ.', 'المفتاح غير صالح أو بلا إذن. تحقق من مفتاحك.'],
    imgRateLimit: ['请求太频繁被限流，稍后再试', 'Rate limited — too many requests. Try again later.', 'リクエストが多すぎて制限されました。後でもう一度お試しください', '요청이 너무 많아 제한되었습니다. 나중에 다시 시도하세요.', 'Zu viele Anfragen — limitiert. Bitte später erneut versuchen.', 'Trop de requêtes, limite atteinte. Réessayez plus tard.', 'Demasiadas solicitudes, límite alcanzado. Inténtalo más tarde.', 'Solicitações demais, limite atingido. Tente mais tarde.', 'Troppe richieste, limite raggiunto. Riprova più tardi.', 'Слишком много запросов — ограничение. Попробуйте позже.', 'طلبات كثيرة جدًا، تم تقييدك. حاول لاحقًا.'],
    imgServer: ['服务暂时不可用（HTTP {status}）', 'Service temporarily unavailable (HTTP {status})', 'サービスが一時的に利用できません（HTTP {status}）', '서비스를 일시적으로 사용할 수 없습니다(HTTP {status})', 'Dienst vorübergehend nicht verfügbar (HTTP {status})', 'Service temporairement indisponible (HTTP {status})', 'Servicio no disponible temporalmente (HTTP {status})', 'Serviço temporariamente indisponível (HTTP {status})', 'Servizio temporaneamente non disponibile (HTTP {status})', 'Сервис временно недоступен (HTTP {status})', 'الخدمة غير متاحة مؤقتًا (HTTP {status})'],
    imgHttpFail: ['请求失败（HTTP {status}）', 'Request failed (HTTP {status})', 'リクエストに失敗しました（HTTP {status}）', '요청 실패(HTTP {status})', 'Anfrage fehlgeschlagen (HTTP {status})', 'Requête échouée (HTTP {status})', 'Solicitud fallida (HTTP {status})', 'Solicitação falhou (HTTP {status})', 'Richiesta non riuscita (HTTP {status})', 'Запрос не выполнен (HTTP {status})', 'فشل الطلب (HTTP {status})'],
    workerBackendError: ['后端报错（HTTP {status}）：{msg}', 'Backend error (HTTP {status}): {msg}', 'バックエンドエラー（HTTP {status}）：{msg}', '백엔드 오류(HTTP {status}): {msg}', 'Backend-Fehler (HTTP {status}): {msg}', 'Erreur du backend (HTTP {status}) : {msg}', 'Error del backend (HTTP {status}): {msg}', 'Erro do backend (HTTP {status}): {msg}', 'Errore del backend (HTTP {status}): {msg}', 'Ошибка бэкенда (HTTP {status}): {msg}', 'خطأ في الخلفية (HTTP {status}): {msg}'],
    workerNoData: ['后端未返回数据，请稍后再试', 'Backend returned no data. Please try again later.', 'バックエンドからデータが返ってきませんでした。後でもう一度お試しください', '백엔드에서 데이터를 반환하지 않았습니다. 나중에 다시 시도하세요.', 'Backend hat keine Daten geliefert. Bitte später erneut versuchen.', 'Le backend n’a renvoyé aucune donnée. Veuillez réessayer plus tard.', 'El backend no devolvió datos. Inténtalo de nuevo más tarde.', 'O backend não retornou dados. Tente novamente mais tarde.', 'Il backend non ha restituito dati. Riprova più tardi.', 'Бэкенд не вернул данные. Попробуйте позже.', 'لم تُرجع الخلفية أي بيانات. حاول مجددًا لاحقًا.'],
    workerError: ['后端返回错误，请稍后再试', 'Backend returned an error. Please try again later.', 'バックエンドがエラーを返しました。後でもう一度お試しください', '백엔드에서 오류가 반환되었습니다. 나중에 다시 시도하세요.', 'Backend hat einen Fehler gemeldet. Bitte später erneut versuchen.', 'Le backend a renvoyé une erreur. Veuillez réessayer plus tard.', 'El backend devolvió un error. Inténtalo de nuevo más tarde.', 'O backend retornou um erro. Tente novamente mais tarde.', 'Il backend ha restituito un errore. Riprova più tardi.', 'Бэкенд вернул ошибку. Попробуйте позже.', 'أرجعت الخلفية خطأ. حاول مجددًا لاحقًا.'],
    workerNoResults: ['后端未返回文案，请稍后再试', 'Backend returned no drafts. Please try again later.', 'バックエンドから文案が返ってきませんでした。後でもう一度お試しください', '백엔드에서 문구가 반환되지 않았습니다. 나중에 다시 시도하세요.', 'Backend hat keine Entwürfe geliefert. Bitte später erneut versuchen.', 'Le backend n’a renvoyé aucun brouillon. Veuillez réessayer plus tard.', 'El backend no devolvió borradores. Inténtalo de nuevo más tarde.', 'O backend não retornou rascunhos. Tente novamente mais tarde.', 'Il backend non ha restituito bozze. Riprova più tardi.', 'Бэкенд не вернул черновиков. Попробуйте позже.', 'لم تُرجع الخلفية أي مسودات. حاول مجددًا لاحقًا.'],
    workerBackendDown: ['后端未就绪/请求失败（HTTP {status}），请稍后再试', 'Backend not ready / request failed (HTTP {status}). Please try again later.', 'バックエンドの準備ができていないか、リクエストに失敗しました（HTTP {status}）。後でもう一度お試しください', '백엔드가 준비되지 않았거나 요청에 실패했습니다(HTTP {status}). 나중에 다시 시도하세요.', 'Backend nicht bereit / Anfrage fehlgeschlagen (HTTP {status}). Bitte später erneut versuchen.', 'Backend non prêt / requête échouée (HTTP {status}). Veuillez réessayer plus tard.', 'Backend no listo / solicitud fallida (HTTP {status}). Inténtalo de nuevo más tarde.', 'Backend não pronto / solicitação falhou (HTTP {status}). Tente novamente mais tarde.', 'Backend non pronto / richiesta non riuscita (HTTP {status}). Riprova più tardi.', 'Бэкенд не готов / запрос не выполнен (HTTP {status}). Попробуйте позже.', 'الخلفية غير جاهزة / فشل الطلب (HTTP {status}). حاول مجددًا لاحقًا.'],
    workerTopicsNoGlm: ['今日选题暂不支持 Worker，请在设置页填智谱 GLM Key（免费）或切换提供商', 'Today’s topics don’t support Worker yet. Add a Zhipu GLM key in Settings (free) or switch providers.', '今日のテーマは Worker にまだ対応していません。設定で智譜 GLM キーを入力するか（無料）、提供商を切り替えてください', '오늘의 주제는 아직 Worker를 지원하지 않습니다. 설정에서 Zhipu GLM 키를 입력하거나(무료) 제공업체를 바꾸세요.', 'Themen heute unterstützen Worker noch nicht. Bitte GLM-Key in den Einstellungen eintragen (kostenlos) oder Anbieter wechseln.', 'Les sujets du jour ne prennent pas encore en charge Worker. Ajoutez une clé GLM Zhipu dans les réglages (gratuite) ou changez de fournisseur.', 'Los temas de hoy aún no admiten Worker. Añade una clave GLM de Zhipu en Ajustes (gratis) o cambia de proveedor.', 'Os temas de hoje ainda não suportam Worker. Adicione uma chave GLM Zhipu nas Configurações (grátis) ou troque de provedor.', 'I temi di oggi non supportano ancora Worker. Aggiungi una chiave GLM Zhipu nelle Impostazioni (gratuita) o cambia provider.', 'Темы на сегодня пока не поддерживают Worker. Добавьте ключ GLM Zhipu в настройках (бесплатно) или смените провайдера.', 'مواضيع اليوم لا تدعم Worker بعد. أضف مفتاح Zhipu GLM في الإعدادات (مجاني) أو بدّل المزود.'],
  };

  // Key 领取提示（keyMissing 模板里的 {hint}）：按提供商取对应语言的短提示。
  const KEYHINT = {
    gemini: ['Google AI Studio 免费领取', 'free from Google AI Studio', 'Google AI Studioで無料取得', 'Google AI Studio에서 무료 발급', 'kostenlos bei Google AI Studio', 'gratuit sur Google AI Studio', 'gratis en Google AI Studio', 'grátis no Google AI Studio', 'gratuita su Google AI Studio', 'бесплатно в Google AI Studio', 'مجانية من Google AI Studio'],
    claude: ['console.anthropic.com', 'console.anthropic.com', 'console.anthropic.com', 'console.anthropic.com', 'console.anthropic.com', 'console.anthropic.com', 'console.anthropic.com', 'console.anthropic.com', 'console.anthropic.com', 'console.anthropic.com', 'console.anthropic.com'],
    glm: ['open.bigmodel.cn 免费领取', 'free at open.bigmodel.cn', 'open.bigmodel.cnで無料取得', 'open.bigmodel.cn에서 무료 발급', 'kostenlos bei open.bigmodel.cn', 'gratuit sur open.bigmodel.cn', 'gratis en open.bigmodel.cn', 'grátis em open.bigmodel.cn', 'gratuita su open.bigmodel.cn', 'бесплатно на open.bigmodel.cn', 'مجانية من open.bigmodel.cn'],
    silicon: ['cloud.siliconflow.cn 免费领取', 'free at cloud.siliconflow.cn', 'cloud.siliconflow.cnで無料取得', 'cloud.siliconflow.cn에서 무료 발급', 'kostenlos bei cloud.siliconflow.cn', 'gratuit sur cloud.siliconflow.cn', 'gratis en cloud.siliconflow.cn', 'grátis em cloud.siliconflow.cn', 'gratuita su cloud.siliconflow.cn', 'бесплатно на cloud.siliconflow.cn', 'مجانية من cloud.siliconflow.cn'],
    openai: ['platform.openai.com 付费 Key', 'paid key at platform.openai.com', 'platform.openai.com の有料キー', 'platform.openai.com 유료 키', 'kostenpflichtiger Key bei platform.openai.com', 'clé payante sur platform.openai.com', 'clave de pago en platform.openai.com', 'chave paga em platform.openai.com', 'chiave a pagamento su platform.openai.com', 'платный ключ на platform.openai.com', 'مفتاح مدفوع من platform.openai.com'],
    deepseek: ['platform.deepseek.com', 'platform.deepseek.com', 'platform.deepseek.com', 'platform.deepseek.com', 'platform.deepseek.com', 'platform.deepseek.com', 'platform.deepseek.com', 'platform.deepseek.com', 'platform.deepseek.com', 'platform.deepseek.com', 'platform.deepseek.com'],
    qwen: ['阿里云百炼 bailian.console.aliyun.com', 'Alibaba Cloud Bailian, bailian.console.aliyun.com', 'アリババクラウド百錬 bailian.console.aliyun.com', '알리바바 클라우드 Bailian, bailian.console.aliyun.com', 'Alibaba Cloud Bailian, bailian.console.aliyun.com', 'Alibaba Cloud Bailian, bailian.console.aliyun.com', 'Alibaba Cloud Bailian, bailian.console.aliyun.com', 'Alibaba Cloud Bailian, bailian.console.aliyun.com', 'Alibaba Cloud Bailian, bailian.console.aliyun.com', 'Alibaba Cloud Bailian, bailian.console.aliyun.com', 'Alibaba Cloud Bailian, bailian.console.aliyun.com'],
    kimi: ['platform.moonshot.cn', 'platform.moonshot.cn', 'platform.moonshot.cn', 'platform.moonshot.cn', 'platform.moonshot.cn', 'platform.moonshot.cn', 'platform.moonshot.cn', 'platform.moonshot.cn', 'platform.moonshot.cn', 'platform.moonshot.cn', 'platform.moonshot.cn'],
    doubao: ['火山方舟 console.volcengine.com/ark', 'Volcano Ark, console.volcengine.com/ark', '火山方舟 console.volcengine.com/ark', '화산 방주 console.volcengine.com/ark', 'Volcano Ark, console.volcengine.com/ark', 'Volcano Ark, console.volcengine.com/ark', 'Volcano Ark, console.volcengine.com/ark', 'Volcano Ark, console.volcengine.com/ark', 'Volcano Ark, console.volcengine.com/ark', 'Volcano Ark, console.volcengine.com/ark', 'Volcano Ark, console.volcengine.com/ark'],
    grok: ['console.x.ai', 'console.x.ai', 'console.x.ai', 'console.x.ai', 'console.x.ai', 'console.x.ai', 'console.x.ai', 'console.x.ai', 'console.x.ai', 'console.x.ai', 'console.x.ai'],
    custom: ['接口方提供的 Key；本机桥接不需要 Key 时可留空', 'key from your provider; leave empty for local bridges without a key', '接口側のキー。本機ブリッジでキーが不要な場合は空欄可', '제공업체의 키. 키가 필요 없는 로컬 브릿지는 비워 두세요', 'Key des Anbieters; bei lokalen Bridges ohne Key leer lassen', 'clé du fournisseur ; laissez vide pour les ponts locaux sans clé', 'clave del proveedor; déjala vacía para puentes locales sin clave', 'chave do provedor; deixe vazio para pontes locais sem chave', 'chiave del provider; lascia vuoto per i bridge locali senza chiave', 'ключ провайдера; для локальных мостов без ключа оставьте пустым', 'مفتاح المزود؛ اتركه فارغًا للجسور المحلية بدون مفتاح'],
  };

  // 取报错文案：settings.uiLanguage 决定语言，缺省中文；{name} 占位按 params 替换。
  function err(settings, key, params) {
    const lang = (settings && LANG_CODES.includes(settings.uiLanguage)) ? settings.uiLanguage : 'zh';
    const arr = ERR[key];
    let s = arr ? (arr[LANG_CODES.indexOf(lang)] || arr[0] || '') : '';
    if (!s) s = key;
    if (params) Object.keys(params).forEach((k) => { s = s.split('{' + k + '}').join(String(params[k])); });
    return s;
  }

  // 取 Key 领取提示：按提供商 id + 界面语言。
  function keyHintFor(id, settings) {
    const lang = (settings && LANG_CODES.includes(settings.uiLanguage)) ? settings.uiLanguage : 'zh';
    const arr = KEYHINT[id];
    if (!arr) return '';
    return arr[LANG_CODES.indexOf(lang)] || arr[0] || '';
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
  // v1.7.6：原创写法改版——诊断显示通用鸡汤句几乎零曝光（12-04 当天 10 条原创仅 3–55 浏览），
  // 而具体有用的帖子（插件推广 1.7K）和及时新闻+观点（肯塔基地震 782）明显更好。
  // 禁通用励志句、强制具体内容+明确立场/提问，三条草稿三种写法。
  const postRules = !isZh
    ? 'Write like a real person with a real take, not a motivational poster. Never open with or write a generic aphorism (no "Life\'s too short", "Remember that moment", "Negativity is a thief", "In a world where...", "October whispers" style lines). Every post must contain something concrete: a specific fact, number, name, event or example taken from the hot tweets or keywords below — never a vague feeling that could be about anything. Take a stance or give something usable: a clear opinion, a practical tip, or a question that invites a reply. Vary the drafts: one useful tip or how-to, one opinion on a current event from the hot tweets, one question that invites discussion. Do not make all drafts the same motivational style. '
    : '像真人发帖、有真实观点，不要写成励志海报。绝不要用通用鸡汤句开头或收尾（不要“人生太短”“记住那个瞬间”“消极是窃贼”“在这个世界里……”这类句子）。每条必须有具体内容：从下面热门推文或关键词里取一个具体事实、数字、人名、事件或例子，不要写放哪都行的空泛感受。要有立场或给人有用的东西：一个明确观点、一条实用建议，或一个能引发回复的问题。三条草稿三种写法：一条实用建议、一条对热门新闻的观点、一条引发讨论的问题，不要三条都是同一种励志风。';
  const sys = !isZh
    ? `You are the X account operator assistant for ${persona}. Based on the hot topics and popular tweets below on X, write new post copy: in ${langName},${langLock} ${styleHint}, ${hookText}. ${postRules}${keywordText}${threadText}${angle}${humanFeelText}${growthText}Don't hard-sell, don't make fortune-telling claims, don't use a superstitious tone. Format: one sentence per line, separated by line breaks, without trailing periods. Each post 60-180 words. Output JSON only, example format: {"drafts":["full text of post 1","full text of post 2","full text of post 3"]}. Don't add any other text, don't number the posts, don't use keys like "post1", and don't write "1/5" style numbering inside the text.`
    : `你是${persona}的 X 账号运营助手。根据下面 X 上的热门话题和热门推文，写新的发帖文案：中文、${styleHint}、${hookText}。${postRules}${keywordText}${threadText}${angle}${humanFeelText}${growthText}不要生硬推销、不要算命断言、不要迷信口吻。排版：一句话一行，用换行分句，不要用“。”结尾。每条 60-180 字。只输出 JSON，格式示例：{"drafts":["这是第一条文案的全文","这是第二条文案的全文","这是第三条文案的全文"]}。不要加任何其他文字，不要给文案编号，不要用"文案1"这样的键名，也不要在正文里写"1/5"这样的编号。`;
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
  if (!settings.geminiKey) return { ok: false, error: err(settings, 'keyMissing', { label: 'Gemini', hint: keyHintFor('gemini', settings) }) };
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
  if (data && data.error) return { ok: false, error: err(settings, 'providerError', { label: 'Gemini', msg: data.error.message || '未知错误' }) };
  if (!res.ok || !data) return { ok: false, error: err(settings, 'reqFail', { label: 'Gemini' }) };
  const text = (data.candidates && data.candidates[0] && data.candidates[0].content && Array.isArray(data.candidates[0].content.parts))
    ? data.candidates[0].content.parts.map((p) => p.text || '').join('') : '';
  const drafts = parseDrafts(text, count);
  if (!drafts.length) return { ok: false, error: err(settings, 'noDrafts', { label: 'Gemini' }) };
  return { ok: true, results: drafts, model, styles, angles };
}

// Claude 直连（Anthropic）
async function callClaude(task, payload, settings, count) {
  if (!settings.claudeKey) return { ok: false, error: err(settings, 'keyMissing', { label: 'Claude', hint: keyHintFor('claude', settings) }) };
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
  if (data && data.error) return { ok: false, error: err(settings, 'providerError', { label: 'Claude', msg: data.error.message || '未知错误' }) };
  if (!res.ok || !data) return { ok: false, error: err(settings, 'reqFail', { label: 'Claude' }) };
  const text = Array.isArray(data.content) ? data.content.map((c) => c.text || '').join('') : '';
  const drafts = parseDrafts(text, count);
  if (!drafts.length) return { ok: false, error: err(settings, 'noDrafts', { label: 'Claude' }) };
  return { ok: true, results: drafts, model, styles, angles };
}

// OpenAI 兼容接口通用调用（智谱 GLM、硅基流动等国内接口都用这个格式）
// config: { baseUrl, apiKey, model, label, keyHint, fullUrl?, allowEmptyKey? }
// fullUrl：自定义接口用的完整端点地址（有它就直接用，不再拼 /chat/completions）；
// allowEmptyKey：本机桥接等不需要 Key 的接口，Key 为空时不发 Authorization 头、也不报错。
async function callOpenAICompatible(task, payload, settings, count, config) {
  if (!config.apiKey && !config.allowEmptyKey) return { ok: false, error: err(settings, 'keyMissing', { label: config.label, hint: keyHintFor(config.id, settings) }) };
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
    return { ok: false, error: err(settings, 'providerError', { label: config.label, msg }) };
  }
  if (!res.ok || !data) return { ok: false, error: err(settings, 'reqFail', { label: config.label }) };
  const text = (data.choices && data.choices[0] && data.choices[0].message) ? String(data.choices[0].message.content || '') : '';
  const drafts = parseDrafts(text, count);
  if (!drafts.length) return { ok: false, error: err(settings, 'noDrafts', { label: config.label }) };
  return { ok: true, results: drafts, model, styles, angles };
}

// 智谱 GLM 直连（GLM-4-Flash 永久免费，每天 100 万 token；国内直接访问，不用代理）
async function callGlm(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: (settings.glmKey || '').trim(),
    model: settings.glmModel || 'glm-4-flash',
    id: 'glm',
    label: '智谱 GLM',
  });
}

// 硅基流动直连（Qwen3-8B 等模型免费；国内直接访问，不用代理）
async function callSiliconFlow(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: (settings.siliconKey || '').trim(),
    model: settings.siliconModel || 'Qwen/Qwen3-8B',
    id: 'silicon',
    label: '硅基流动',
  });
}

// OpenAI 直连（按量付费）。默认模型 gpt-6.2-astra 是 OpenAI 官网模型页的主推旗舰
// （developers.openai.com/api/docs/models：If you're not sure where to start, use GPT-6.2 Astra）。
async function callOpenAI(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: (settings.openaiKey || '').trim(),
    model: settings.openaiModel || 'gpt-6.2-astra',
    id: 'openai',
    label: 'OpenAI',
  });
}

// DeepSeek 直连（按量付费，很便宜）。deepseek-chat 是官方文档里的标准模型名，
// 当前对应 DeepSeek-V4 Flash 的非思考模式；想直接用新名字可改成 deepseek-v4-flash。
async function callDeepSeek(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: (settings.deepseekKey || '').trim(),
    model: settings.deepseekModel || 'deepseek-chat',
    id: 'deepseek',
    label: 'DeepSeek',
  });
}

// 通义千问直连（阿里云百炼 DashScope，OpenAI 兼容模式）。qwen-plus 是阿里云官方
// 文档示例里的通用默认模型（help.aliyun.com 官方 LangChain 接入文档）。
async function callQwen(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: (settings.qwenKey || '').trim(),
    model: settings.qwenModel || 'qwen-plus',
    id: 'qwen',
    label: '通义千问',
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
    id: 'kimi',
    label: 'Kimi',
  });
}

// 豆包直连（火山方舟 Ark，OpenAI 兼容）。豆包没有全局默认模型名：调用时 model 栏
// 必须填你在方舟控制台创建的推理接入点 ID（ep- 开头）或模型 ID（如 doubao-seed-1-6-251015）；
// 留空会在这里直接提示，不发请求。当前主推 Seed 系列，旗舰为 Doubao-Seed-2.0-Pro。
async function callDoubao(task, payload, settings, count) {
  const model = (settings.doubaoModel || '').trim();
  if (!model) return { ok: false, error: err(settings, 'doubaoNoModel') };
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKey: (settings.doubaoKey || '').trim(),
    model,
    id: 'doubao',
    label: '豆包',
  });
}

// Grok 直连（xAI，OpenAI 兼容）。默认模型 grok-4.7 是 xAI 官方模型页的旗舰
// （docs.x.ai/docs/models，2026-11-25 更新：Our flagship model for code and everything else）。
async function callGrok(task, payload, settings, count) {
  return callOpenAICompatible(task, payload, settings, count, {
    baseUrl: 'https://api.x.ai/v1',
    apiKey: (settings.grokKey || '').trim(),
    model: settings.grokModel || 'grok-4.7',
    id: 'grok',
    label: 'Grok',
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
  if (!url) return { ok: false, error: err(settings, 'customNoUrl') };
  const model = (settings.customModel || '').trim();
  if (!model) return { ok: false, error: err(settings, 'customNoModel') };
  return callOpenAICompatible(task, payload, settings, count, {
    fullUrl: url,
    apiKey: (settings.customKey || '').trim(),
    model,
    id: 'custom',
    label: '自定义接口',
    allowEmptyKey: true,
  });
}

// 纯图/带图回复：GLM-4V-Flash 视觉模型（免费），不论当前 provider 是谁都走这里。
// messages 的 user 部分用 OpenAI 兼容的 image_url 格式。
async function callGlmVision(task, payload, settings, count) {
  const glmKey = (settings.glmKey || '').trim();
  if (!glmKey) return { ok: false, error: err(settings, 'visionNoKey') };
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
    return { ok: false, error: err(settings, 'providerError', { label: '智谱 GLM', msg }) };
  }
  if (!res.ok || !data) return { ok: false, error: err(settings, 'reqFail', { label: '智谱 GLM' }) };
  const text = (data.choices && data.choices[0] && data.choices[0].message) ? String(data.choices[0].message.content || '') : '';
  const drafts = parseDrafts(text, count);
  if (!drafts.length) return { ok: false, error: err(settings, 'noDrafts', { label: '智谱 GLM' }) };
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
function imageHttpReason(status, data, settings) {
  const msg = data && data.error ? (typeof data.error === 'string' ? data.error : (data.error.message || '')) : '';
  const tail = msg ? `（${msg}）` : '';
  if (status === 401 || status === 403) return err(settings, 'imgAuth') + tail;
  if (status === 429) return err(settings, 'imgRateLimit') + tail;
  if (status >= 500) return err(settings, 'imgServer', { status }) + tail;
  return err(settings, 'imgHttpFail', { status }) + tail;
}

// 单次调用智谱 CogView-3-Flash：{ ok, url } 或 { ok: false, reason }
async function callCogViewOnce(imagePrompt, glmKey, settings) {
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
    if (!res.ok) return { ok: false, reason: imageHttpReason(res.status, data, settings) };
    if (!data) return { ok: false, reason: err(settings, 'imgNoData') };
    const url = Array.isArray(data.data) && data.data[0] ? data.data[0].url : '';
    if (!url) return { ok: false, reason: err(settings, 'imgNoImage') };
    return { ok: true, url };
  } catch (e) {
    if (e && e.name === 'AbortError') return { ok: false, reason: err(settings, 'imgTimeout') };
    return { ok: false, reason: err(settings, 'imgNetFail') };
  }
}

// 单次调用硅基流动 Kolors（备用通道；响应是 { images: [{ url }] }，
// 也兼容 OpenAI 风格的 { data: [{ url }] }）。
// 字段依据：SiliconFlow 图片接口文档 /v1/images/generations：model / prompt / image_size。
async function callKolorsOnce(imagePrompt, siliconKey, settings) {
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
    if (!res.ok) return { ok: false, reason: imageHttpReason(res.status, data, settings) };
    if (!data) return { ok: false, reason: err(settings, 'imgNoData') };
    const url = (Array.isArray(data.images) && data.images[0] && data.images[0].url)
      || (Array.isArray(data.data) && data.data[0] ? data.data[0].url : '');
    if (!url) return { ok: false, reason: err(settings, 'imgNoImage') };
    return { ok: true, url };
  } catch (e) {
    if (e && e.name === 'AbortError') return { ok: false, reason: err(settings, 'imgTimeout') };
    return { ok: false, reason: err(settings, 'imgNetFail') };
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
  if (!glmKey) return { ok: false, error: err(settings, 'imageNoKey') };
  const failures = [];
  let result;
  try {
    result = await queueImageJob(async () => {
      const main = await tryImageChannel(() => callCogViewOnce(imagePrompt, glmKey, settings));
      if (main.ok) return main;
      failures.push(err(settings, 'imageChanCogview', { reason: main.reason }));
      const siliconKey = (settings.siliconKey || '').trim();
      if (!siliconKey) {
        failures.push(err(settings, 'imageBackupOff'));
        return { ok: false };
      }
      const backup = await tryImageChannel(() => callKolorsOnce(imagePrompt, siliconKey, settings));
      if (backup.ok) return backup;
      failures.push(err(settings, 'imageChanKolors', { reason: backup.reason }));
      return { ok: false };
    });
  } catch (e) {
    return { ok: false, error: err(settings, 'imageInternal') };
  }
  if (result && result.ok) return { ok: true, url: result.url, imagePrompt };
  return { ok: false, error: err(settings, 'imageFailed', { failures: failures.join('；') }) };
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
  } catch (e) {
    if (e && e.name === 'AbortError') return { ok: false, error: err(settings, 'timeout') };
    return { ok: false, error: err(settings, 'backendDown') };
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
          sendResponse({ ok: false, error: err(settings, 'notEnglish') });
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
      const settings = await getSettings();
      const url = String((message.url || '')).trim();
      if (!url || !/^https?:\/\//i.test(url)) {
        sendResponse({ ok: false, error: err(settings, 'imgBadUrl') });
        return;
      }
      try {
        const res = await fetchWithTimeout(url, {}, 30000);
        if (!res.ok) {
          sendResponse({ ok: false, error: err(settings, 'imgDlFail', { status: res.status }) });
          return;
        }
        const blob = await res.blob();
        if (!blob || !blob.size) {
          sendResponse({ ok: false, error: err(settings, 'imgDlEmpty') });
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
      } catch (e) {
        sendResponse({ ok: false, error: err(settings, (e && e.name === 'AbortError') ? 'imgDlTimeout' : 'imgDlFail2') });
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
