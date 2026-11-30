// content.js — 跑在 x.com / twitter.com 的内容脚本
// 职责：
//   1. 抓取用户点开的推文（作者、句柄、正文），交给 AI 生成回复草稿
//   2. 抓取右侧热搜 + 时间线高互动推文，交给 AI 生成热门发帖文案
//   3. 在窗口右侧渲染面板（Shadow DOM，与 X 样式隔离）
// 原则：只读页面、只生成文案；不自动插入回复框、不自动发帖、不点赞、不关注、不转发。

(() => {
  'use strict';

  // ================= 常量 =================
  const PANEL_WIDTH = 380;
  const TRENDING_TOP_N = 5; // 热门取时间线前 5 条高互动推文
  const FALLBACK_ERROR = '后端未就绪/请求失败，请稍后再试';

  // ================= 状态 =================
  let currentTweet = null; // { author, handle, text }
  let lastAutoKey = ''; // 上一次自动生成过的推文 key，避免同一条重复生成
  let replyDrafts = []; // 当前回复草稿
  let replyStyles = []; // 每条回复草稿对应的风格（与 replyDrafts 下标对应）
  let trendingDrafts = []; // 当前热门文案
  let trendingImages = {}; // 热门文案配图：下标 -> { url, imagePrompt }（图片链接约 1 小时后失效）
  let trendingContext = null; // { topics: [], tweets: [] }
  let scrapedTopics = []; // 刚从 X 抓到的热搜话题 + 推文关键词
  let customHotWords = []; // 用户自己添加的热词（存在 chrome.storage.sync）
  let selectedHotWords = new Set(); // 当前选中的热词
  let generating = false;
  let replyAngles = []; // 每条回复草稿对应的角度（与 replyDrafts 下标对应）
  let panelLanguage = 'zh'; // 出文语言选择（存在 chrome.storage.sync，和设置页共用 language 键）
  // 出文语言（v1.7.0 扩展到 11 种）；界面语言是另一个键 uiLanguage（v1.7.5），面板显示语言跟它走。
  const PANEL_LANGS = ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'es', 'pt', 'it', 'ru', 'ar'];
  let panelHumanFeel = false; // 真人感开关
  let panelGrowthMode = false; // 涨粉模式开关
  let panelHook = '悬念'; // 热门文案开头钩子
  let panelThread = false; // 热门文案是否写成 thread
  let topicSuggestions = []; // 今日选题列表（展示用）
  let suggestedTopics = []; // 从选题里点出来的热词（显示为虚线 chip）

  // 启动时读出用户保存的热词和面板偏好（语言、真人感、涨粉模式、钩子、thread）
  try {
    chrome.storage.sync.get({ customHotWords: [], language: 'zh', uiLanguage: 'zh', humanFeel: false, growthMode: false, hook: '悬念', thread: false }, (items) => {
      customHotWords = Array.isArray(items.customHotWords) ? items.customHotWords.filter(Boolean) : [];
      panelLanguage = PANEL_LANGS.includes(items.language) ? items.language : 'zh';
      panelUiLang = PANEL_LANGS.includes(items.uiLanguage) ? items.uiLanguage : 'zh';
      panelHumanFeel = !!items.humanFeel;
      panelGrowthMode = !!items.growthMode;
      panelHook = items.hook || '悬念';
      panelThread = !!items.thread;
      syncPanelPrefs();
      renderHotwordChips();
    });
  } catch (e) { /* 忽略 */ }

  // ================= 界面语言（v1.7.5） =================
  // 面板与设置页的显示语言，和出文语言（language 键）分开设置。
  // UI_I18N 值的顺序与 UI_LANGS 一一对应：[zh, en, ja, ko, de, fr, es, pt, it, ru, ar]
  const UI_LANGS = PANEL_LANGS;
  let panelUiLang = 'zh';
  const UI_I18N = {
    title: ['X 推文助手', 'X Assistant', 'Xアシスタント', 'X 어시스턴트', 'X-Assistent', 'Assistant X', 'Asistente de X', 'Assistente X', 'Assistente X', 'Ассистент X', 'مساعد X'],
    toggleAssistant: ['助手', 'Assistant', 'アシスタント', '어시스턴트', 'Assistent', 'Assistant', 'Asistente', 'Assistente', 'Assistente', 'Ассистент', 'المساعد'],
    toggleCollapse: ['收起', 'Collapse', '閉じる', '접기', 'Einklappen', 'Réduire', 'Contraer', 'Recolher', 'Comprimi', 'Свернуть', 'طي'],
    tabReply: ['回复助手', 'Reply Assistant', '返信アシスタント', '답글 어시스턴트', 'Antwort-Assistent', 'Assistant de réponses', 'Asistente de respuestas', 'Assistente de respostas', 'Assistente risposte', 'Ассистент ответов', 'مساعد الردود'],
    tabTrending: ['热门文案', 'Trending Posts', '人気投稿', '인기 게시물', 'Trending-Beiträge', 'Posts tendances', 'Publicaciones en tendencia', 'Posts em alta', 'Post di tendenza', 'Популярные посты', 'منشورات رائجة'],
    replyEmpty: ['点一下任意推文，这里会显示推文内容并自动生成回复草稿。', 'Click any tweet and its content will appear here, with reply drafts generated automatically.', 'ツイートをクリックすると、内容がここに表示され、返信の下書きが自動生成されます。', '트윗을 클릭하면 내용이 여기에 표시되고 답글 초안이 자동으로 생성됩니다.', 'Klicke auf einen Tweet: Der Inhalt erscheint hier und Antwortentwürfe werden automatisch erstellt.', 'Cliquez sur un tweet : son contenu s’affichera ici et des brouillons de réponse seront générés automatiquement.', 'Haz clic en cualquier tuit y su contenido aparecerá aquí con borradores de respuesta generados automáticamente.', 'Clique em qualquer tweet e o conteúdo aparecerá aqui, com rascunhos de resposta gerados automaticamente.', 'Fai clic su un tweet: il contenuto apparirà qui e le bozze di risposta verranno generate automaticamente.', 'Нажмите на любой твит: его текст появится здесь, а черновики ответов будут созданы автоматически.', 'انقر على أي تغريدة وسيظهر محتواها هنا مع مسودات ردود تُنشأ تلقائيًا.'],
    replyNoTweet: ['没抓到推文内容，点一下推文再试。', 'Couldn’t capture the tweet. Click a tweet and try again.', 'ツイートを取得できませんでした。ツイートをクリックして再試行してください。', '트윗을 가져오지 못했습니다. 트윗을 클릭하고 다시 시도하세요.', 'Tweet konnte nicht erfasst werden. Klicke auf einen Tweet und versuche es erneut.', 'Impossible de récupérer le tweet. Cliquez sur un tweet et réessayez.', 'No se pudo capturar el tuit. Haz clic en un tuit e inténtalo de nuevo.', 'Não foi possível capturar o tweet. Clique em um tweet e tente novamente.', 'Impossibile acquisire il tweet. Fai clic su un tweet e riprova.', 'Не удалось получить твит. Нажмите на твит и попробуйте ещё раз.', 'تعذّر التقاط التغريدة. انقر على تغريدة وحاول مجددًا.'],
    replyUnknownAuthor: ['未知作者', 'Unknown author', '不明な作者', '알 수 없는 작성자', 'Unbekannter Autor', 'Auteur inconnu', 'Autor desconocido', 'Autor desconhecido', 'Autore sconosciuto', 'Неизвестный автор', 'كاتب غير معروف'],
    replyImageOnly: ['这条推文是纯图（没有文字），将按图片内容生成回复。', 'This tweet is image-only (no text). The reply will be based on the image.', 'このツイートは画像のみ（テキストなし）です。画像の内容から返信を生成します。', '이 트윗은 이미지만 있습니다(텍스트 없음). 이미지 내용을 바탕으로 답글을 생성합니다.', 'Dieser Tweet enthält nur ein Bild (kein Text). Die Antwort basiert auf dem Bildinhalt.', 'Ce tweet ne contient qu’une image (pas de texte). La réponse sera générée à partir de l’image.', 'Este tuit solo tiene imagen (sin texto). La respuesta se generará a partir de la imagen.', 'Este tweet tem apenas imagem (sem texto). A resposta será gerada a partir da imagem.', 'Questo tweet contiene solo un’immagine (nessun testo). La risposta sarà generata in base all’immagine.', 'В этом твите только изображение (без текста). Ответ будет создан по содержанию изображения.', 'هذه التغريدة صورة فقط (بدون نص). سيتم إنشاء الرد بناءً على محتوى الصورة.'],
    replyDescPh: ['推文是纯图时，在这里描述图片内容，如：帅气的罗纳尔多', 'If the tweet is image-only, describe the image here, e.g. handsome Ronaldo', 'ツイートが画像のみの場合、画像の内容をここに書いてください（例：かっこいいロナウド）', '트윗이 이미지만 있는 경우 이미지 내용을 여기에 설명하세요. 예: 멋진 호날두', 'Wenn der Tweet nur ein Bild enthält, beschreibe es hier, z. B. gutaussehender Ronaldo', 'Si le tweet ne contient qu’une image, décrivez-la ici, p. ex. Ronaldo séduisant', 'Si el tuit solo tiene imagen, describe la imagen aquí, p. ej. Ronaldo atractivo', 'Se o tweet tiver apenas imagem, descreva-a aqui, ex.: Ronaldo bonito', 'Se il tweet contiene solo un’immagine, descrivila qui, es. Ronaldo affascinante', 'Если в твите только изображение, опишите его здесь, например: красавчик Роналду', 'إذا كانت التغريدة صورة فقط، فصِف الصورة هنا، مثل: رونالدو الوسيم'],
    replyLangLabel: ['回复语言', 'Reply language', '返信の言語', '답글 언어', 'Antwortsprache', 'Langue des réponses', 'Idioma de respuesta', 'Idioma das respostas', 'Lingua delle risposte', 'Язык ответов', 'لغة الردود'],
    replyHumanFeel: ['真人感', 'Human feel', '人間らしさ', '사람 같은 느낌', 'Menschlicher Stil', 'Ton humain', 'Toque humano', 'Tom humano', 'Tono umano', 'Живой стиль', 'أسلوب بشري'],
    replyGrowth: ['涨粉模式', 'Growth mode', 'フォロワー増加モード', '팔로워 증가 모드', 'Wachstumsmodus', 'Mode croissance', 'Modo crecimiento', 'Modo crescimento', 'Modalità crescita', 'Режим роста', 'وضع النمو'],
    replyGenBtn: ['生成回复', 'Generate replies', '返信を生成', '답글 생성', 'Antworten generieren', 'Générer des réponses', 'Generar respuestas', 'Gerar respostas', 'Genera risposte', 'Создать ответы', 'إنشاء الردود'],
    replyGenerating: ['正在生成…', 'Generating…', '生成中…', '생성 중…', 'Wird generiert…', 'Génération en cours…', 'Generando…', 'Gerando…', 'Generazione in corso…', 'Генерация…', 'جارٍ الإنشاء…'],
    replyVisionNote: ['（已识别图片内容）', ' (image recognized)', '（画像を認識しました）', '(이미지 인식됨)', '(Bild erkannt)', '(image reconnue)', '(imagen reconocida)', '(imagem reconhecida)', '(immagine riconosciuta)', '(изображение распознано)', '(تم التعرف على الصورة)'],
    replyModel: ['模型：', 'Model: ', 'モデル：', '모델: ', 'Modell: ', 'Modèle : ', 'Modelo: ', 'Modelo: ', 'Modello: ', 'Модель: ', 'النموذج: '],
    replyDone: ['已生成，自己复制粘贴到 X 回复框里发。', 'Done. Copy and paste it into the X reply box yourself.', '生成しました。自分でコピーして X の返信欄に貼り付けてください。', '생성되었습니다. 직접 복사해서 X 답글란에 붙여넣으세요.', 'Fertig. Kopiere den Text selbst und füge ihn in das X-Antwortfeld ein.', 'Terminé. Copiez-collez vous-même dans la zone de réponse X.', 'Listo. Cópialo y pégalo tú mismo en el cuadro de respuesta de X.', 'Pronto. Copie e cole você mesmo na caixa de resposta do X.', 'Fatto. Copia e incolla tu stesso nella casella di risposta di X.', 'Готово. Скопируйте и вставьте сами в поле ответа в X.', 'تم. انسخ والصق بنفسك في مربع الرد في X.'],
    draftCopy: ['复制', 'Copy', 'コピー', '복사', 'Kopieren', 'Copier', 'Copiar', 'Copiar', 'Copia', 'Копировать', 'نسخ'],
    draftCopied: ['已复制', 'Copied', 'コピーしました', '복사됨', 'Kopiert', 'Copié', 'Copiado', 'Copiado', 'Copiato', 'Скопировано', 'تم النسخ'],
    draftRegen: ['重新生成', 'Regenerate', '再生成', '다시 생성', 'Neu generieren', 'Régénérer', 'Regenerar', 'Regenerar', 'Rigenera', 'Сгенерировать заново', 'إعادة الإنشاء'],
    draftRegenerating: ['生成中…', 'Generating…', '生成中…', '생성 중…', 'Wird generiert…', 'Génération…', 'Generando…', 'Gerando…', 'Generazione…', 'Генерация…', 'جارٍ الإنشاء…'],
    draftGenImage: ['生成配图', 'Generate image', '画像を生成', '이미지 생성', 'Bild generieren', 'Générer une image', 'Generar imagen', 'Gerar imagem', 'Genera immagine', 'Создать изображение', 'إنشاء صورة'],
    draftImgAlt: ['配图', 'Image', '画像', '이미지', 'Bild', 'Image', 'Imagen', 'Imagem', 'Immagine', 'Изображение', 'صورة'],
    draftImgNote: ['点图片看原图；链接约 1 小时后失效，尽快保存。', 'Click the image for the original; the link expires in about 1 hour, save it soon.', '画像をクリックで原画を表示；リンクは約1時間で無効になるので早めに保存してください。', '이미지를 클릭하면 원본 보기. 링크는 약 1시간 후 만료되니 빨리 저장하세요.', 'Klicke auf das Bild für das Original; der Link läuft in ca. 1 Stunde ab, speichere ihn bald.', 'Cliquez sur l’image pour l’original ; le lien expire dans environ 1 heure, enregistrez-le vite.', 'Haz clic en la imagen para ver la original; el enlace caduca en ~1 hora, guárdalo pronto.', 'Clique na imagem para ver a original; o link expira em cerca de 1 hora, salve logo.', 'Fai clic sull’immagine per l’originale; il link scade tra circa 1 ora, salvalo presto.', 'Нажмите на изображение, чтобы открыть оригинал; ссылка действует около 1 часа — сохраните скорее.', 'انقر على الصورة لعرض الأصل؛ تنتهي صلاحية الرابط خلال ساعة تقريبًا، احفظها قريبًا.'],
    draftImgPrompt: ['图片提示词：', 'Image prompt: ', '画像プロンプト：', '이미지 프롬프트: ', 'Bild-Prompt: ', 'Prompt de l’image : ', 'Prompt de imagen: ', 'Prompt da imagem: ', 'Prompt immagine: ', 'Промпт изображения: ', 'موجه الصورة: '],
    draftCopyImgLink: ['复制图片链接', 'Copy image link', '画像リンクをコピー', '이미지 링크 복사', 'Bildlink kopieren', 'Copier le lien de l’image', 'Copiar enlace de imagen', 'Copiar link da imagem', 'Copia link immagine', 'Копировать ссылку на изображение', 'نسخ رابط الصورة'],
    draftCopyImg: ['复制图片', 'Copy image', '画像をコピー', '이미지 복사', 'Bild kopieren', 'Copier l’image', 'Copiar imagen', 'Copiar imagem', 'Copia immagine', 'Копировать изображение', 'نسخ الصورة'],
    imgFetching: ['取图中…', 'Fetching image…', '画像取得中…', '이미지 가져오는 중…', 'Bild wird geladen…', 'Récupération de l’image…', 'Obteniendo imagen…', 'Buscando imagem…', 'Recupero immagine…', 'Загрузка изображения…', 'جارٍ جلب الصورة…'],
    imgCopyFail: ['复制失败，请重试', 'Copy failed, please retry', 'コピーに失敗しました。再試行してください', '복사 실패, 다시 시도하세요', 'Kopieren fehlgeschlagen, bitte erneut versuchen', 'Échec de la copie, veuillez réessayer', 'Error al copiar, inténtalo de nuevo', 'Falha ao copiar, tente novamente', 'Copia non riuscita, riprova', 'Не удалось скопировать, попробуйте ещё раз', 'فشل النسخ، حاول مجددًا'],
    trendGrabBtn: ['抓取热门', 'Grab trending', '人気を取得', '인기 가져오기', 'Trends abrufen', 'Récupérer les tendances', 'Obtener tendencias', 'Buscar tendências', 'Prendi tendenze', 'Собрать тренды', 'جلب الرائج'],
    trendTopicsBtn: ['今日选题', 'Today’s topics', '今日のテーマ', '오늘의 주제', 'Themen heute', 'Sujets du jour', 'Temas de hoy', 'Temas de hoje', 'Temi di oggi', 'Темы на сегодня', 'مواضيع اليوم'],
    trendHotwordsLabel: ['热词（点一下选中 / 取消）', 'Hot words (click to select / deselect)', 'ホットワード（クリックで選択/解除）', '핫워드(클릭하여 선택/해제)', 'Hot-Wörter (klicken zum Auswählen/Abwählen)', 'Mots chauds (cliquer pour sélectionner / désélectionner)', 'Palabras calientes (clic para seleccionar / quitar)', 'Palavras quentes (clique para selecionar / remover)', 'Parole calde (clic per selezionare / deselezionare)', 'Горячие слова (нажмите, чтобы выбрать / снять выбор)', 'الكلمات الرائجة (انقر للتحديد / إلغاء التحديد)'],
    trendHotwordPh: ['添加热词，比如：Claude、AI 编程', 'Add a hot word, e.g. Claude, AI coding', 'ホットワードを追加（例：Claude、AIプログラミング）', '핫워드 추가, 예: Claude, AI 프로그래밍', 'Hot-Wort hinzufügen, z. B. Claude, KI-Programmierung', 'Ajouter un mot chaud, p. ex. Claude, programmation IA', 'Añadir palabra caliente, p. ej. Claude, programación con IA', 'Adicionar palavra quente, ex.: Claude, programação com IA', 'Aggiungi una parola calda, es. Claude, programmazione AI', 'Добавить горячее слово, напр.: Claude, программирование с ИИ', 'أضف كلمة رائجة، مثل: Claude، برمجة الذكاء الاصطناعي'],
    trendAddBtn: ['添加', 'Add', '追加', '추가', 'Hinzufügen', 'Ajouter', 'Añadir', 'Adicionar', 'Aggiungi', 'Добавить', 'إضافة'],
    trendStyleLabel: ['内容风格', 'Content style', 'コンテンツスタイル', '콘텐츠 스타일', 'Inhaltsstil', 'Style du contenu', 'Estilo de contenido', 'Estilo do conteúdo', 'Stile del contenuto', 'Стиль контента', 'أسلوب المحتوى'],
    trendHookLabel: ['开头钩子', 'Opening hook', '冒頭のフック', '오프닝 훅', 'Einstiegs-Hook', 'Accroche d’ouverture', 'Gancho inicial', 'Gancho inicial', 'Gancio iniziale', 'Вступительный хук', 'خطاف الافتتاحية'],
    trendLangLabel: ['出文语言', 'Post language', '投稿の言語', '게시물 언어', 'Beitragssprache', 'Langue des posts', 'Idioma de publicación', 'Idioma da publicação', 'Lingua dei post', 'Язык постов', 'لغة المنشور'],
    trendThread: ['写成 thread（3-5 条连贯推文）', 'Write as a thread (3–5 connected posts)', 'スレッドにする（3〜5件の連続投稿）', '스레드로 작성(3~5개 연속 게시물)', 'Als Thread schreiben (3–5 zusammenhängende Beiträge)', 'Écrire en thread (3 à 5 posts liés)', 'Escribir como hilo (3–5 publicaciones conectadas)', 'Escrever como thread (3–5 posts conectados)', 'Scrivi come thread (3–5 post collegati)', 'Оформить как тред (3–5 связанных постов)', 'اكتب كسلسلة (3–5 منشورات مترابطة)'],
    trendGenBtn: ['生成文案', 'Generate posts', '文案を生成', '문구 생성', 'Beiträge generieren', 'Générer des posts', 'Generar publicaciones', 'Gerar posts', 'Genera post', 'Создать посты', 'إنشاء المنشورات'],
    trendImgContext: ['文案按选中的关键词写；生成后每条下面可以点“生成配图”（走 GLM 免费图片模型，需在设置页填 GLM Key，链接约 1 小时后失效）。', 'Posts are written from the selected keywords. After generating, click “Generate image” under each post (free GLM image model; add your GLM key in Settings; the link expires in about 1 hour).', '文案は選択したキーワードで書きます。生成後、各文案の下の「画像を生成」をクリックできます（GLM無料画像モデル。設定でGLMキーを入力してください。リンクは約1時間で無効になります）。', '문구는 선택한 키워드로 작성됩니다. 생성 후 각 문구 아래의 “이미지 생성”을 클릭하세요(GLM 무료 이미지 모델, 설정에서 GLM 키 입력 필요, 링크는 약 1시간 후 만료).', 'Beiträge werden aus den gewählten Keywords geschrieben. Danach unter jedem Beitrag „Bild generieren“ klicken (kostenloses GLM-Bildmodell; GLM-Key in den Einstellungen eintragen; Link läuft in ca. 1 Stunde ab).', 'Les posts sont rédigés à partir des mots-clés sélectionnés. Après génération, cliquez sur « Générer une image » sous chaque post (modèle d’image GLM gratuit ; ajoutez votre clé GLM dans les réglages ; le lien expire dans environ 1 heure).', 'Las publicaciones se escriben con las palabras clave seleccionadas. Después, haz clic en «Generar imagen» debajo de cada una (modelo de imagen GLM gratuito; añade tu clave GLM en Ajustes; el enlace caduca en ~1 hora).', 'Os posts são escritos com as palavras-chave selecionadas. Depois, clique em “Gerar imagem” abaixo de cada um (modelo de imagem GLM gratuito; adicione sua chave GLM nas Configurações; o link expira em cerca de 1 hora).', 'I post sono scritti dalle parole chiave selezionate. Dopo la generazione, fai clic su “Genera immagine” sotto ogni post (modello immagine GLM gratuito; inserisci la chiave GLM nelle Impostazioni; il link scade tra circa 1 ora).', 'Посты пишутся по выбранным ключевым словам. После генерации нажмите «Создать изображение» под каждым постом (бесплатная модель изображений GLM; добавьте ключ GLM в настройках; ссылка действует около 1 часа).', 'تُكتب المنشورات من الكلمات المفتاحية المحددة. بعد الإنشاء، انقر على «إنشاء صورة» أسفل كل منشور (نموذج صور GLM المجاني؛ أضف مفتاح GLM في الإعدادات؛ تنتهي صلاحية الرابط خلال ساعة تقريبًا).'],
    trendNoHotwords: ['还没有热词，点“抓取热门”从 X 抓，或在下面自己添加。', 'No hot words yet. Click “Grab trending” to fetch from X, or add your own below.', 'ホットワードがまだありません。「人気を取得」で X から取得するか、下で自分で追加してください。', '핫워드가 아직 없습니다. “인기 가져오기”로 X에서 가져오거나 아래에 직접 추가하세요.', 'Noch keine Hot-Wörter. Klicke auf „Trends abrufen“, um sie von X zu holen, oder füge unten eigene hinzu.', 'Aucun mot chaud pour l’instant. Cliquez sur « Récupérer les tendances » ou ajoutez-en ci-dessous.', 'Aún no hay palabras calientes. Haz clic en «Obtener tendencias» o añade las tuyas abajo.', 'Ainda não há palavras quentes. Clique em “Buscar tendências” ou adicione as suas abaixo.', 'Ancora nessuna parola calda. Fai clic su “Prendi tendenze” oppure aggiungile qui sotto.', 'Горячих слов пока нет. Нажмите «Собрать тренды» или добавьте свои ниже.', 'لا توجد كلمات رائجة بعد. انقر على «جلب الرائج» من X أو أضف كلماتك أدناه.'],
    trendDelHotword: ['删除这个热词', 'Delete this hot word', 'このホットワードを削除', '이 핫워드 삭제', 'Dieses Hot-Wort löschen', 'Supprimer ce mot chaud', 'Eliminar esta palabra caliente', 'Excluir esta palavra quente', 'Elimina questa parola calda', 'Удалить это горячее слово', 'حذف هذه الكلمة الرائجة'],
    trendTopTweets: ['已抓到高互动推文 {n} 条（最高 {max} 互动），生成时会一起参考。', 'Captured {n} high-engagement tweets (top {max} interactions); they’ll be used as reference.', '高エンゲージメントのツイート {n} 件を取得しました（最大 {max} 件）。生成時に参考にします。', '상호작용이 높은 트윗 {n}개를 가져왔습니다(최대 {max}회). 생성 시 함께 참고합니다.', '{n} Tweets mit hoher Interaktion erfasst (max. {max}); sie werden bei der Generierung berücksichtigt.', '{n} tweets à fort engagement capturés (max {max} interactions) ; ils serviront de référence.', 'Se capturaron {n} tuits de alta interacción (máx. {max}); se usarán como referencia.', '{n} tweets de alto engajamento capturados (máx. {max} interações); serão usados como referência.', '{n} tweet ad alto coinvolgimento acquisiti (max {max} interazioni); saranno usati come riferimento.', 'Собрано {n} твитов с высокой вовлечённостью (макс. {max}); они будут учтены при генерации.', 'تم التقاط {n} تغريدات عالية التفاعل (بحد أقصى {max} تفاعل)؛ وستُستخدم كمرجع.'],
    trendGrabbed: ['已抓到 {n} 个热搜话题（按热度排序）和 {k} 个推文关键词，选好热词和风格后点“生成文案”。', 'Captured {n} trending topics (by popularity) and {k} tweet keywords. Pick your hot words and style, then click “Generate posts”.', '話題 {n} 件（人気順）とツイートキーワード {k} 件を取得しました。ホットワードとスタイルを選んで「文案を生成」をクリックしてください。', '인기 주제 {n}개(인기순)와 트윗 키워드 {k}개를 가져왔습니다. 핫워드와 스타일을 고른 뒤 “문구 생성”을 클릭하세요.', '{n} Trendthemen (nach Beliebtheit) und {k} Tweet-Keywords erfasst. Hot-Wörter und Stil wählen, dann „Beiträge generieren“ klicken.', '{n} sujets tendances (par popularité) et {k} mots-clés capturés. Choisissez vos mots chauds et votre style, puis cliquez sur « Générer des posts ».', 'Se capturaron {n} temas en tendencia (por popularidad) y {k} palabras clave. Elige palabras y estilo, y haz clic en «Generar publicaciones».', '{n} tópicos em alta (por popularidade) e {k} palavras-chave capturados. Escolha as palavras e o estilo e clique em “Gerar posts”.', '{n} argomenti di tendenza (per popolarità) e {k} parole chiave acquisite. Scegli parole calde e stile, poi fai clic su “Genera post”.', 'Собрано {n} трендовых тем (по популярности) и {k} ключевых слов. Выберите горячие слова и стиль, затем нажмите «Создать посты».', 'تم التقاط {n} مواضيع رائجة (حسب الشعبية) و{k} كلمات مفتاحية. اختر كلماتك وأسلوبك ثم انقر على «إنشاء المنشورات».'],
    trendGrabbedNoKw: ['已抓到 {n} 个热搜话题（按热度排序），选好热词和风格后点“生成文案”。', 'Captured {n} trending topics (by popularity). Pick your hot words and style, then click “Generate posts”.', '話題 {n} 件（人気順）を取得しました。ホットワードとスタイルを選んで「文案を生成」をクリックしてください。', '인기 주제 {n}개를 가져왔습니다(인기순). 핫워드와 스타일을 고른 뒤 “문구 생성”을 클릭하세요.', '{n} Trendthemen (nach Beliebtheit) erfasst. Hot-Wörter und Stil wählen, dann „Beiträge generieren“ klicken.', '{n} sujets tendances (par popularité) capturés. Choisissez vos mots chauds et votre style, puis cliquez sur « Générer des posts ».', 'Se capturaron {n} temas en tendencia (por popularidad). Elige palabras y estilo, y haz clic en «Generar publicaciones».', '{n} tópicos em alta (por popularidade) capturados. Escolha as palavras e o estilo e clique em “Gerar posts”.', '{n} argomenti di tendenza (per popolarità) acquisiti. Scegli parole calde e stile, poi fai clic su “Genera post”.', 'Собрано {n} трендовых тем (по популярности). Выберите горячие слова и стиль, затем нажмите «Создать посты».', 'تم التقاط {n} مواضيع رائجة (حسب الشعبية). اختر كلماتك وأسلوبك ثم انقر على «إنشاء المنشورات».'],
    trendNoTopics: ['没抓到热搜话题，可以自己添加热词再生成。', 'No trending topics captured. Add your own hot words and generate.', '話題を取得できませんでした。自分でホットワードを追加して生成してください。', '인기 주제를 가져오지 못했습니다. 핫워드를 직접 추가하고 생성하세요.', 'Keine Trendthemen erfasst. Füge eigene Hot-Wörter hinzu und generiere.', 'Aucun sujet tendance capturé. Ajoutez vos propres mots chauds puis générez.', 'No se capturaron temas en tendencia. Añade tus propias palabras y genera.', 'Nenhum tópico em alta capturado. Adicione suas palavras e gere.', 'Nessun argomento di tendenza acquisito. Aggiungi le tue parole calde e genera.', 'Трендовых тем не найдено. Добавьте свои горячие слова и сгенерируйте.', 'لم يتم التقاط أي مواضيع رائجة. أضف كلماتك الخاصة وأنشئ.'],
    trendRetrying: ['没抓到热门内容，正在重试…', 'Couldn’t capture trending content, retrying…', '人気コンテンツを取得できませんでした。再試行中…', '인기 콘텐츠를 가져오지 못했습니다. 다시 시도 중…', 'Trends konnten nicht abgerufen werden, erneuter Versuch…', 'Contenu tendance introuvable, nouvel essai…', 'No se pudo obtener el contenido en tendencia, reintentando…', 'Não foi possível capturar o conteúdo em alta, tentando novamente…', 'Impossibile acquisire i contenuti di tendenza, nuovo tentativo…', 'Не удалось получить тренды, повторная попытка…', 'تعذّر جلب المحتوى الرائج، إعادة المحاولة…'],
    trendCacheUsed: ['这次没抓到最新热门，用的是 {time} 缓存的热词（可能不是最新的），也可以自己添加热词再生成。', 'Latest trends weren’t captured this time; using hot words cached at {time} (may not be the latest). You can also add your own and generate.', '今回は最新の人気を取得できなかったため、{time} にキャッシュしたホットワードを使います（最新でない可能性があります）。自分で追加して生成することもできます。', '이번에는 최신 인기를 가져오지 못해 {time}에 캐시된 핫워드를 사용합니다(최신이 아닐 수 있음). 직접 추가하고 생성할 수도 있습니다.', 'Aktuelle Trends konnten diesmal nicht abgerufen werden; es werden die um {time} zwischengespeicherten Hot-Wörter verwendet (evtl. nicht aktuell). Eigene hinzufügen und generieren ist auch möglich.', 'Tendances récentes introuvables ; utilisation des mots chauds mis en cache à {time} (peut-être pas à jour). Vous pouvez aussi ajouter les vôtres.', 'No se pudieron obtener las tendencias recientes; se usan las palabras en caché de las {time} (pueden no ser las últimas). También puedes añadir las tuyas.', 'Não foi possível capturar as tendências recentes; usando palavras em cache das {time} (podem não ser as mais recentes). Você também pode adicionar as suas.', 'Impossibile acquisire le tendenze recenti; uso le parole calde memorizzate alle {time} (potrebbero non essere aggiornate). Puoi anche aggiungere le tue.', 'Свежие тренды получить не удалось; используются горячие слова из кэша на {time} (могут быть не самыми свежими). Можно добавить свои.', 'تعذّر جلب أحدث الرائج هذه المرة؛ يتم استخدام الكلمات المخزنة مؤقتًا من {time} (قد لا تكون الأحدث). يمكنك أيضًا إضافة كلماتك.'],
    trendGrabFail: ['热点抓取失败，请稍后重试（也可以自己添加热词再生成）', 'Failed to grab trending topics. Please retry later (or add your own hot words and generate).', '話題の取得に失敗しました。後でもう一度お試しください（自分でホットワードを追加して生成することもできます）', '인기 주제 가져오기 실패. 나중에 다시 시도하세요(핫워드를 직접 추가하고 생성할 수도 있음)', 'Abrufen der Trends fehlgeschlagen. Bitte später erneut versuchen (oder eigene Hot-Wörter hinzufügen und generieren).', 'Échec de la récupération des tendances. Réessayez plus tard (ou ajoutez vos propres mots chauds).', 'Error al obtener tendencias. Inténtalo más tarde (o añade tus propias palabras).', 'Falha ao buscar tendências. Tente mais tarde (ou adicione suas palavras).', 'Recupero delle tendenze non riuscito. Riprova più tardi (oppure aggiungi le tue parole calde).', 'Не удалось получить тренды. Попробуйте позже (или добавьте свои горячие слова).', 'فشل جلب المواضيع الرائجة. حاول لاحقًا (أو أضف كلماتك الخاصة).'],
    topicsNeedGrab: ['先点“抓取热门”，抓到内容后再生成选题', 'Click “Grab trending” first, then generate topics once content is captured.', 'まず「人気を取得」をクリックし、内容を取得してからテーマを生成してください', '먼저 “인기 가져오기”를 클릭해 콘텐츠를 가져온 뒤 주제를 생성하세요.', 'Klicke zuerst auf „Trends abrufen“ und generiere Themen, sobald Inhalte vorliegen.', 'Cliquez d’abord sur « Récupérer les tendances », puis générez les sujets.', 'Haz clic primero en «Obtener tendencias» y luego genera los temas.', 'Clique primeiro em “Buscar tendências” e depois gere os temas.', 'Fai prima clic su “Prendi tendenze”, poi genera i temi.', 'Сначала нажмите «Собрать тренды», затем создайте темы.', 'انقر أولًا على «جلب الرائج»، ثم أنشئ المواضيع بعد التقاط المحتوى.'],
    topicsThinking: ['正在想今天的选题…', 'Thinking up today’s topics…', '今日のテーマを考え中…', '오늘의 주제를 생각 중…', 'Themen für heute werden überlegt…', 'Réflexion sur les sujets du jour…', 'Pensando los temas de hoy…', 'Pensando nos temas de hoje…', 'Sto pensando ai temi di oggi…', 'Подбираю темы на сегодня…', 'جارٍ التفكير في مواضيع اليوم…'],
    topicsDone: ['已生成今日选题，点一个就能把它加进热词，再点“生成文案”。', 'Today’s topics are ready. Click one to add it to your hot words, then click “Generate posts”.', '今日のテーマを生成しました。1つクリックするとホットワードに追加され、「文案を生成」をクリックできます。', '오늘의 주제를 생성했습니다. 하나를 클릭하면 핫워드에 추가되고 “문구 생성”을 클릭하세요.', 'Themen für heute sind fertig. Klicke eines an, um es zu den Hot-Wörtern hinzuzufügen, dann „Beiträge generieren“ klicken.', 'Sujets du jour prêts. Cliquez sur l’un d’eux pour l’ajouter aux mots chauds, puis sur « Générer des posts ».', 'Temas de hoy listos. Haz clic en uno para añadirlo a las palabras calientes y luego en «Generar publicaciones».', 'Temas de hoje prontos. Clique em um para adicioná-lo às palavras quentes e depois em “Gerar posts”.', 'Temi di oggi pronti. Fai clic su uno per aggiungerlo alle parole calde, poi su “Genera post”.', 'Темы на сегодня готовы. Нажмите на тему, чтобы добавить её в горячие слова, затем «Создать посты».', 'مواضيع اليوم جاهزة. انقر على أحدها لإضافته إلى كلماتك الرائجة ثم انقر على «إنشاء المنشورات».'],
    topicsAdded: ['已把「{title}」加进热词，选好风格后点“生成文案”。', 'Added “{title}” to your hot words. Pick a style and click “Generate posts”.', '「{title}」をホットワードに追加しました。スタイルを選んで「文案を生成」をクリックしてください。', '“{title}”을(를) 핫워드에 추가했습니다. 스타일을 고르고 “문구 생성”을 클릭하세요.', '„{title}“ zu den Hot-Wörtern hinzugefügt. Stil wählen und „Beiträge generieren“ klicken.', '« {title} » ajouté aux mots chauds. Choisissez un style puis cliquez sur « Générer des posts ».', '«{title}» añadido a las palabras calientes. Elige un estilo y haz clic en «Generar publicaciones».', '“{title}” adicionado às palavras quentes. Escolha um estilo e clique em “Gerar posts”.', '«{title}» aggiunto alle parole calde. Scegli uno stile e fai clic su “Genera post”.', '«{title}» добавлено в горячие слова. Выберите стиль и нажмите «Создать посты».', 'تمت إضافة «{title}» إلى كلماتك الرائجة. اختر أسلوبًا وانقر على «إنشاء المنشورات».'],
    trendNeedWords: ['先抓取热门或添加热词，再生成文案', 'Grab trending topics or add hot words first, then generate posts.', '先に人気を取得するかホットワードを追加してから文案を生成してください', '먼저 인기를 가져오거나 핫워드를 추가한 뒤 문구를 생성하세요.', 'Rufe zuerst Trends ab oder füge Hot-Wörter hinzu, dann generieren.', 'Récupérez d’abord les tendances ou ajoutez des mots chauds, puis générez.', 'Obtén primero las tendencias o añade palabras calientes, luego genera.', 'Busque as tendências ou adicione palavras quentes primeiro e depois gere.', 'Prendi prima le tendenze o aggiungi parole calde, poi genera.', 'Сначала соберите тренды или добавьте горячие слова, затем создавайте.', 'اجلب الرائج أو أضف كلمات رائجة أولًا، ثم أنشئ المنشورات.'],
    trendDoneThread: ['已生成 thread（{n} 条），按顺序复制发。', 'Thread generated ({n} posts). Copy and post them in order.', 'スレッドを生成しました（{n} 件）。順番にコピーして投稿してください。', '스레드를 생성했습니다({n}개). 순서대로 복사해서 게시하세요.', 'Thread erstellt ({n} Beiträge). Der Reihe nach kopieren und posten.', 'Thread généré ({n} posts). Copiez-les et publiez-les dans l’ordre.', 'Hilo generado ({n} publicaciones). Cópialas y publícalas en orden.', 'Thread gerada ({n} posts). Copie e publique em ordem.', 'Thread generato ({n} post). Copiali e pubblicali in ordine.', 'Тред создан ({n} постов). Скопируйте и опубликуйте по порядку.', 'تم إنشاء السلسلة ({n} منشورات). انسخها وانشرها بالترتيب.'],
    trendDone: ['已生成，自己复制粘贴到 X 发帖框里发。', 'Done. Copy and paste it into the X post box yourself.', '生成しました。自分でコピーして X の投稿欄に貼り付けてください。', '생성되었습니다. 직접 복사해서 X 게시란에 붙여넣으세요.', 'Fertig. Kopiere den Text selbst und füge ihn in das X-Beitragsfeld ein.', 'Terminé. Copiez-collez vous-même dans la zone de publication X.', 'Listo. Cópialo y pégalo tú mismo en el cuadro de publicación de X.', 'Pronto. Copie e cole você mesmo na caixa de publicação do X.', 'Fatto. Copia e incolla tu stesso nella casella di pubblicazione di X.', 'Готово. Скопируйте и вставьте сами в поле публикации в X.', 'تم. انسخ والصق بنفسك في مربع النشر في X.'],
    trendModel: ['模型：{model}。', 'Model: {model}. ', 'モデル：{model}。', '모델: {model}. ', 'Modell: {model}. ', 'Modèle : {model}. ', 'Modelo: {model}. ', 'Modelo: {model}. ', 'Modello: {model}. ', 'Модель: {model}. ', 'النموذج: {model}. '],
    imgGenBtn: ['生成配图中…', 'Generating image…', '画像生成中…', '이미지 생성 중…', 'Bild wird generiert…', 'Génération de l’image…', 'Generando imagen…', 'Gerando imagem…', 'Generazione immagine…', 'Создание изображения…', 'جارٍ إنشاء الصورة…'],
    imgGenStatus: ['正在生成配图（约几十秒）…', 'Generating the image (takes tens of seconds)…', '配図を生成中（数十秒ほど）…', '이미지 생성 중(약 수십 초)…', 'Bild wird generiert (dauert einige zehn Sekunden)…', 'Génération de l’image (quelques dizaines de secondes)…', 'Generando la imagen (tarda decenas de segundos)…', 'Gerando a imagem (leva dezenas de segundos)…', 'Generazione dell’immagine (alcune decine di secondi)…', 'Создание изображения (десятки секунд)…', 'جارٍ إنشاء الصورة (يستغرق عشرات الثواني)…'],
    imgDone: ['配图已生成，链接约 1 小时后失效，尽快保存。', 'Image generated. The link expires in about 1 hour — save it soon.', '画像を生成しました。リンクは約1時間で無効になるので早めに保存してください。', '이미지를 생성했습니다. 링크는 약 1시간 후 만료되니 빨리 저장하세요.', 'Bild erstellt. Der Link läuft in ca. 1 Stunde ab — bald speichern.', 'Image générée. Le lien expire dans environ 1 heure — enregistrez-la vite.', 'Imagen generada. El enlace caduca en ~1 hora, guárdala pronto.', 'Imagem gerada. O link expira em cerca de 1 hora — salve logo.', 'Immagine generata. Il link scade tra circa 1 ora — salvala presto.', 'Изображение создано. Ссылка действует около 1 часа — сохраните скорее.', 'تم إنشاء الصورة. تنتهي صلاحية الرابط خلال ساعة تقريبًا — احفظها قريبًا.'],
    footerNote: ['只生成文案，不自动发帖', 'Drafts only — never auto-posts', '文案生成のみ。自動投稿しません', '문구만 생성하며 자동 게시하지 않습니다', 'Nur Entwürfe — kein automatisches Posten', 'Brouillons uniquement — jamais de publication auto', 'Solo borradores, nunca publica solo', 'Somente rascunhos — nunca publica sozinho', 'Solo bozze, mai pubblicazione automatica', 'Только черновики — без автопубликации', 'مسودات فقط — لا نشر تلقائي أبدًا'],
    footerContact: ['联系作者', 'Contact author', '作者に連絡', '작성자에게 연락', 'Autor kontaktieren', 'Contacter l’auteur', 'Contactar al autor', 'Contatar o autor', 'Contatta l’autore', 'Связаться с автором', 'الاتصال بالمؤلف'],
    footerSettings: ['设置', 'Settings', '設定', '설정', 'Einstellungen', 'Réglages', 'Ajustes', 'Configurações', 'Impostazioni', 'Настройки', 'الإعدادات'],
    errFallback: ['后端未就绪/请求失败，请稍后再试', 'Backend not ready / request failed. Please try again later.', 'バックエンドの準備ができていないか、リクエストに失敗しました。後でもう一度お試しください', '백엔드가 준비되지 않았거나 요청에 실패했습니다. 나중에 다시 시도하세요.', 'Backend nicht bereit / Anfrage fehlgeschlagen. Bitte später erneut versuchen.', 'Backend non prêt / requête échouée. Veuillez réessayer plus tard.', 'Backend no listo / solicitud fallida. Inténtalo de nuevo más tarde.', 'Backend não pronto / solicitação falhou. Tente novamente mais tarde.', 'Backend non pronto / richiesta non riuscita. Riprova più tardi.', 'Бэкенд не готов / запрос не выполнен. Попробуйте позже.', 'الخلفية غير جاهزة / فشل الطلب. حاول مجددًا لاحقًا.'],
    styleCasual: ['自然口语', 'Casual', '自然な口語', '자연스러운 구어', 'Natürlich', 'Naturel', 'Natural', 'Natural', 'Naturale', 'Разговорный', 'طبيعي'],
    styleInsightful: ['专业干货', 'Insightful', '専門的で有益', '전문적이고 알찬', 'Gehaltvoll', 'Instructif', 'Con sustancia', 'Com substância', 'Approfondito', 'С пользой', 'قيّم ومفيد'],
    styleWitty: ['幽默', 'Witty', 'ユーモア', '유머', 'Humorvoll', 'Humoristique', 'Humorístico', 'Humorístico', 'Umoristico', 'С юмором', 'فكاهي'],
    hookSuspense: ['悬念', 'Suspense', 'サスペンス', '서스펜스', 'Spannung', 'Suspense', 'Suspenso', 'Suspense', 'Suspense', 'Интрига', 'تشويق'],
    hookContrarian: ['争议', 'Contrarian', '議論を呼ぶ', '논쟁', 'Kontrovers', 'Polémique', 'Polémico', 'Polêmico', 'Controverso', 'Спорный', 'مثير للجدل'],
    hookData: ['数据', 'Data', 'データ', '데이터', 'Daten', 'Données', 'Datos', 'Dados', 'Dati', 'Данные', 'بيانات'],
    hookStory: ['故事', 'Story', 'ストーリー', '스토리', 'Geschichte', 'Histoire', 'Historia', 'História', 'Storia', 'История', 'قصة'],
    hookQuestion: ['提问', 'Question', '質問', '질문', 'Frage', 'Question', 'Pregunta', 'Pergunta', 'Domanda', 'Вопрос', 'سؤال'],
  };

  // 取界面文案：按当前界面语言取对应下标，缺失时回退中文；{name} 占位按 params 替换。
  function t(key, params) {
    const arr = UI_I18N[key];
    let s = '';
    if (arr) {
      const idx = UI_LANGS.indexOf(panelUiLang);
      s = arr[idx >= 0 ? idx : 0] || arr[0] || '';
    }
    if (!s) s = key;
    if (params) Object.keys(params).forEach((k) => { s = s.split('{' + k + '}').join(String(params[k])); });
    return s;
  }

  // 切换界面语言：重建面板并恢复当前状态（打开/标签/推文/草稿/热词/选题）
  let activeTabName = 'reply';
  function rebuildPanel() {
    const wasOpen = isPanelOpen();
    const host = document.getElementById('xa-host');
    if (host) host.remove();
    shadow = null;
    els = {};
    buildPanel();
    syncPanelPrefs();
    renderReplyTweet();
    renderDrafts('reply');
    renderDrafts('trending');
    renderHotwordChips();
    renderTopics();
    switchTab(activeTabName);
    setPanelOpen(wasOpen);
  }

  // 设置页改了界面语言时，面板实时跟随（不刷新 X 页面）
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync' || !changes.uiLanguage) return;
      const v = changes.uiLanguage.newValue;
      panelUiLang = UI_LANGS.includes(v) ? v : 'zh';
      rebuildPanel();
    });
  } catch (e) { /* 忽略 */ }

  // ================= 小工具 =================
  // 把 "1.2K" / "3.4万" / "1.2M" / "1,234" 这类文本解析成数字
  function parseCount(raw) {
    if (!raw) return 0;
    const s = String(raw).replace(/,/g, '').trim();
    const m = s.match(/([\d.]+)\s*([KkMm万亿]?)/);
    if (!m) return 0;
    const num = parseFloat(m[1]);
    if (isNaN(num)) return 0;
    const unit = m[2];
    if (unit === 'K' || unit === 'k') return Math.round(num * 1000);
    if (unit === 'M' || unit === 'm') return Math.round(num * 1000000);
    if (unit === '万') return Math.round(num * 10000);
    if (unit === '亿') return Math.round(num * 100000000);
    return Math.round(num);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // 推文去重 key：句柄 + 正文前 80 字 + 首张配图（纯图推文没有文字，靠图区分）
  function tweetKey(t) {
    return (t.handle || '') + '|' + (t.text || '').slice(0, 80) + '|' + ((t.images || [])[0] || '');
  }

  function formatCount(n) {
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(n);
  }

  // ================= 推文抓取 =================
  // 从一条 article[data-testid="tweet"] 里提取作者、句柄、正文
  function extractTweet(article) {
    if (!article) return null;

    // 正文：data-testid="tweetText"（X 官方 testid，相对稳定）
    const textEl = article.querySelector('div[data-testid="tweetText"]');
    const text = textEl ? textEl.innerText.trim() : '';

    // 作者区：data-testid="User-Name"，里面一般是“名字\n@句柄”两行
    let author = '';
    let handle = '';
    const userName = article.querySelector('div[data-testid="User-Name"]');
    if (userName) {
      const raw = userName.innerText || '';
      const hm = raw.match(/@([A-Za-z0-9_]+)/);
      if (hm) handle = '@' + hm[1];
      const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean);
      author = lines.find((l) => !l.startsWith('@')) || '';
    }

    // fallback：从推文链接 /<handle>/status/<id> 里取句柄
    if (!handle) {
      const link = article.querySelector('a[href*="/status/"]');
      if (link) {
        const hm = (link.getAttribute('href') || '').match(/^\/([^/]+)\/status\//);
        if (hm) handle = '@' + hm[1];
      }
    }

    if (!text && !author && !handle) return null;
    return { author, handle, text, images: extractTweetImages(article) };
  }

  // 抓推文配图：优先取 data-testid="tweetPhoto" 里的 img；fallback 再从 article 里找
  // pbs.twimg.com/media 的大图（排除头像 profile_images 和小图）。最多 2 张，
  // 原图链接把 name=small 换成 name=large，让视觉模型看得更清楚。
  function extractTweetImages(article) {
    const urls = [];
    const push = (src) => {
      if (!src || urls.includes(src) || urls.length >= 2) return;
      urls.push(src.replace(/([?&])name=\w+/, '$1name=large'));
    };
    if (!article) return urls;
    article.querySelectorAll('[data-testid="tweetPhoto"] img').forEach((img) => {
      push(img.getAttribute('src') || img.currentSrc || '');
    });
    if (urls.length) return urls;
    article.querySelectorAll('img').forEach((img) => {
      const src = img.getAttribute('src') || '';
      if (!src || /profile_images/.test(src)) return;
      if (img.closest('[data-testid="User-Avatar"], [data-testid="Tweet-User-Avatar"]')) return;
      if (!/pbs\.twimg\.com\/(media|tweet_video_thumb)/.test(src)) return;
      push(src);
    });
    return urls;
  }

  // 详情页（x.com/<handle>/status/<id>）的主推文一般是页面上第一条 article
  function getDetailMainTweet() {
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    if (!articles.length) return null;
    return extractTweet(articles[0]);
  }

  function isStatusPage() {
    return /\/status\/\d+/.test(location.pathname);
  }

  // 推文底部操作栏里的互动数（点赞 / 转发）
  function getActionCount(article, testId) {
    const btn = article.querySelector('[data-testid="' + testId + '"]');
    if (!btn) return 0;
    // 优先读 aria-label，如 "1.2K Likes" / "1234 个赞"
    let n = parseCount(btn.getAttribute('aria-label') || '');
    if (n > 0) return n;
    // 再试按钮内文本
    n = parseCount(btn.innerText || '');
    if (n > 0) return n;
    // 有些版本数字在按钮父级相邻的 span 里
    const span = btn.parentElement ? btn.parentElement.querySelector('span') : null;
    if (span) n = parseCount(span.innerText || '');
    return n;
  }

  // ================= 热门抓取 =================
  // 一个 trend 元素的 innerText 通常是三行：
  //   分类行（如“商业・金融 · 趋势”）/ 真正的话题名 / 帖子数（如“1.2万 条帖子”）
  // 以前取第 1 行，拿到的是分类（商业・金融、日本、美食……），不是话题本身；
  // 现在跳过分类行和帖子数行，取真正的话题名，并按帖子数从高到低排序，最热的排前面。
  function pickTopicLine(lines) {
    return lines.find((l) => !/趋势|Trending/i.test(l) && !/帖子|Posts/i.test(l) && !/^[\d,.]+[KkMm万]?/.test(l) && l.length > 1) || lines[0];
  }

  // 从 trend 元素的各行里找帖子数行（如“1.2万 条帖子”/“12.3K posts”），解析成数字
  function pickPostCount(lines) {
    const line = lines.find((l) => /帖子|Posts/i.test(l));
    return line ? parseCount(line) : 0;
  }

  function extractTrendingTopics() {
    const found = new Map(); // 话题名 -> 帖子数（同一话题出现多次时取最大的）
    const add = (topic, posts) => {
      if (!topic || topic.length <= 1) return;
      const prev = found.get(topic);
      if (prev === undefined || posts > prev) found.set(topic, posts);
    };
    // 首选：data-testid="trend" 的词条
    document.querySelectorAll('[data-testid="trend"]').forEach((el) => {
      const lines = (el.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
      add(pickTopicLine(lines), pickPostCount(lines));
    });
    if (found.size) return [...found.entries()].sort((a, b) => b[1] - a[1]).map(([topic]) => topic);

    // fallback：在“正在发生 / What's happening”标题附近找链接文本
    const headings = Array.from(document.querySelectorAll('h2, span')).filter((el) => {
      const t = (el.textContent || '').trim();
      return t === '正在发生' || t === "What's happening";
    });
    for (const h of headings) {
      const container = h.closest('section') || h.parentElement;
      if (!container) continue;
      container.querySelectorAll('a, [role="link"]').forEach((a) => {
        const lines = (a.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
        add(pickTopicLine(lines), pickPostCount(lines));
      });
      if (found.size) break;
    }
    return [...found.entries()].sort((a, b) => b[1] - a[1]).map(([topic]) => topic);
  }

  // 从高互动推文里提关键词：hashtag + 高频实词（去掉停用词、URL、@提及），按出现次数排序。
  // 用来补热搜栏抓不到的“当下正在聊”的词。
  const KEYWORD_STOPWORDS = new Set(('的 了 在 是 我 有 和 就 不 你 都 也 还 这 那 他 她 它 我们 你们 他们 一个 没有 什么 怎么 可以 这个 那个 就是 但是 因为 所以 如果 还是 不是 不要 现在 今天 今年 大家 真的 以及 或者 而且 然后 之后 这样 那样 那里 这里 时候 可能 应该 进行 通过 the a an and or of to in on for with is are was were be been this that it its as at by from have has had you your we our they their he she his her not but all can will would about into more than then them there what when who which how just like get got one two new now today').split(' '));

  function extractKeywordsFromTweets(tweets, limit) {
    const counts = new Map();
    const add = (w) => {
      const k = String(w || '').trim();
      if (k.length < 2 || KEYWORD_STOPWORDS.has(k) || KEYWORD_STOPWORDS.has(k.toLowerCase())) return;
      counts.set(k, (counts.get(k) || 0) + 1);
    };
    for (const t of tweets || []) {
      let text = String((t && t.text) || '');
      if (!text) continue;
      text = text.replace(/https?:\/\/\S+/g, ' ').replace(/@\w+/g, ' ');
      // hashtag：#词
      const tags = text.match(/#([^\s#.,!?;:，。！？；：]+)/g) || [];
      tags.forEach((tag) => add(tag));
      const plain = text.replace(/#[^\s#.,!?;:，。！？；：]+/g, ' ');
      // 中文：2-4 字连续中文
      const zhWords = plain.match(/[\u4e00-\u9fa5]{2,4}/g) || [];
      zhWords.forEach((w) => add(w));
      // 英文：3 字母以上的单词
      const enWords = plain.match(/[A-Za-z][A-Za-z0-9_]{2,}/g) || [];
      enWords.forEach((w) => add(w.toLowerCase()));
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
      .slice(0, limit || 8)
      .map(([w]) => w);
  }

  // 扫当前时间线，按（点赞 + 转发）取前 N 条高互动推文
  function extractTopTweets(limit) {
    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    const scored = [];
    for (const a of articles) {
      const t = extractTweet(a);
      if (!t || !t.text) continue;
      const likes = getActionCount(a, 'like');
      const reposts = getActionCount(a, 'retweet');
      scored.push({ author: t.author, handle: t.handle, text: t.text, likes, reposts, score: likes + reposts });
    }
    scored.sort((x, y) => y.score - x.score);
    // 去重：同一条推文可能在时间线里出现多次
    const seen = new Set();
    const top = [];
    for (const s of scored) {
      const k = tweetKey(s);
      if (seen.has(k)) continue;
      seen.add(k);
      top.push(s);
      if (top.length >= limit) break;
    }
    return top;
  }

  // ================= 面板 UI（Shadow DOM） =================
  const CSS = `
    * { box-sizing: border-box; }
    .xa-toggle {
      position: fixed; top: 42%; right: 0; z-index: 2147483647;
      width: 34px; height: 72px; border: none; border-radius: 8px 0 0 8px;
      background: #1a1a2e; color: #fff; font-size: 16px; font-weight: 700;
      cursor: pointer; box-shadow: -2px 0 8px rgba(0,0,0,.25);
      writing-mode: vertical-rl; letter-spacing: 3px; padding: 0;
    }
    .xa-toggle.open { right: ${PANEL_WIDTH}px; }
    .xa-panel {
      position: fixed; top: 0; right: 0; width: ${PANEL_WIDTH}px; height: 100vh;
      background: #fff; color: #0f1419; z-index: 2147483646;
      box-shadow: -4px 0 16px rgba(0,0,0,.18);
      display: flex; flex-direction: column;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 14px; line-height: 1.5;
    }
    .xa-panel.hidden { display: none; }
    .xa-header { display: flex; justify-content: space-between; align-items: center; padding: 12px 14px; border-bottom: 1px solid #eff3f4; }
    .xa-title { font-weight: 700; font-size: 15px; }
    .xa-collapse { border: 1px solid #cfd9de; background: #fff; border-radius: 999px; padding: 4px 12px; cursor: pointer; font-size: 13px; color: #0f1419; }
    .xa-tabs { display: flex; border-bottom: 1px solid #eff3f4; }
    .xa-tab { flex: 1; padding: 10px 0; border: none; background: #fff; font-size: 14px; cursor: pointer; color: #536471; border-bottom: 2px solid transparent; }
    .xa-tab.active { color: #0f1419; font-weight: 700; border-bottom-color: #1d9bf0; }
    .xa-body { flex: 1; overflow-y: auto; padding: 12px 14px; }
    .xa-pane.hidden { display: none; }
    .xa-tweet { background: #f7f9f9; border: 1px solid #eff3f4; border-radius: 12px; padding: 10px 12px; margin-bottom: 10px; }
    .xa-author { font-weight: 700; }
    .xa-handle { color: #536471; margin-left: 6px; }
    .xa-text { margin-top: 4px; white-space: pre-wrap; word-break: break-word; }
    .xa-empty { color: #536471; }
    .xa-btn { width: 100%; padding: 9px 0; border: none; border-radius: 999px; background: #1d9bf0; color: #fff; font-size: 14px; font-weight: 700; cursor: pointer; }
    .xa-btn:disabled { opacity: .5; cursor: default; }
    .xa-status { color: #536471; font-size: 13px; min-height: 20px; margin: 8px 0; }
    .xa-status.error { color: #f4212e; }
    .xa-draft { border: 1px solid #eff3f4; border-radius: 12px; padding: 10px 12px; margin-bottom: 10px; }
    .xa-draft-text { white-space: pre-wrap; word-break: break-word; }
    .xa-draft-actions { display: flex; gap: 8px; margin-top: 8px; }
    .xa-mini { border: 1px solid #cfd9de; background: #fff; border-radius: 999px; padding: 3px 12px; font-size: 13px; cursor: pointer; color: #0f1419; }
    .xa-context { font-size: 13px; color: #536471; margin-bottom: 8px; }
    .xa-context b { color: #0f1419; }
    .xa-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; }
    .xa-chip { border: 1px solid #cfd9de; background: #fff; border-radius: 999px; padding: 3px 10px; font-size: 13px; cursor: pointer; color: #0f1419; }
    .xa-chip.selected { background: #1d9bf0; border-color: #1d9bf0; color: #fff; }
    .xa-chip .xa-chip-x { margin-left: 4px; color: #f4212e; font-weight: 700; }
    .xa-chip.selected .xa-chip-x { color: #fff; }
    .xa-row { display: flex; gap: 8px; margin: 8px 0; }
    .xa-input { flex: 1; padding: 7px 10px; border: 1px solid #cfd9de; border-radius: 8px; font-size: 13px; }
    .xa-select { width: 100%; padding: 7px 10px; border: 1px solid #cfd9de; border-radius: 8px; font-size: 13px; margin: 4px 0 8px; background: #fff; }
    .xa-label { font-size: 13px; font-weight: 700; margin-top: 10px; }
    .xa-style-tag { display: inline-block; font-size: 12px; color: #1d9bf0; border: 1px solid #1d9bf0; border-radius: 999px; padding: 1px 8px; margin-bottom: 6px; }
    .xa-check { display: flex; align-items: center; gap: 6px; font-size: 13px; margin: 6px 0; cursor: pointer; flex: 1; }
    .xa-check input { accent-color: #1d9bf0; }
    .xa-row .xa-select { flex: 1; margin: 0; }
    .xa-btn-secondary { background: #f7f9f9; color: #0f1419; border: 1px solid #cfd9de; margin-top: 8px; }
    .xa-topic { border: 1px solid #eff3f4; border-radius: 12px; padding: 10px 12px; margin-bottom: 10px; cursor: pointer; }
    .xa-topic:hover { border-color: #1d9bf0; }
    .xa-topic-title { font-weight: 700; }
    .xa-topic-reason { color: #536471; font-size: 13px; margin-top: 4px; white-space: pre-wrap; word-break: break-word; }
    .xa-chip.suggested { border-style: dashed; }
    .xa-footer { border-top: 1px solid #eff3f4; padding: 8px 14px; font-size: 12px; color: #536471; display: flex; justify-content: space-between; align-items: center; }
    .xa-footer button { border: none; background: none; color: #1d9bf0; cursor: pointer; font-size: 12px; padding: 0; }
    .xa-footer #xa-version { color: #536471; margin-right: 8px; }
    .xa-footer .xa-author-link { color: #1d9bf0; text-decoration: none; margin-right: 8px; }
    .xa-img-wrap { margin-top: 8px; }
    .xa-img-thumb { width: 100%; border-radius: 12px; border: 1px solid #eff3f4; display: block; cursor: pointer; }
    .xa-img-note { font-size: 12px; color: #536471; margin-top: 4px; }
    .xa-img-prompt { font-size: 12px; color: #536471; margin-top: 4px; white-space: pre-wrap; word-break: break-word; }
  `;

  let shadow = null;
  let els = {};

  function buildPanel() {
    const host = document.createElement('div');
    host.id = 'xa-host';
    // host 本身不挡点击，里面的面板和开关按钮各自接管点击
    host.style.cssText = 'position: fixed; top: 0; right: 0; z-index: 2147483647; pointer-events: none;';
    document.body.appendChild(host);
    shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);

    const toggle = document.createElement('button');
    toggle.className = 'xa-toggle';
    toggle.textContent = t('toggleAssistant');
    toggle.style.pointerEvents = 'auto';
    toggle.addEventListener('click', () => setPanelOpen(!isPanelOpen()));
    shadow.appendChild(toggle);

    const panel = document.createElement('div');
    panel.className = 'xa-panel hidden';
    panel.style.pointerEvents = 'auto';
    panel.innerHTML =
      '<div class="xa-header">' +
        '<span class="xa-title">' + t('title') + '</span>' +
        '<button class="xa-collapse" type="button">' + t('toggleCollapse') + '</button>' +
      '</div>' +
      '<div class="xa-tabs">' +
        '<button class="xa-tab active" type="button" data-tab="reply">' + t('tabReply') + '</button>' +
        '<button class="xa-tab" type="button" data-tab="trending">' + t('tabTrending') + '</button>' +
      '</div>' +
      '<div class="xa-body">' +
        '<div class="xa-pane" id="pane-reply">' +
          '<div class="xa-tweet" id="reply-tweet"><span class="xa-empty">' + t('replyEmpty') + '</span></div>' +
          '<input class="xa-input" type="text" id="reply-image-desc" placeholder="' + t('replyDescPh') + '">' +
          '<div class="xa-label">' + t('replyLangLabel') + '</div>' +
          '<select class="xa-select" id="reply-language">' +
            '<option value="zh">中文回复</option>' +
            '<option value="en">English replies</option>' +
            '<option value="ja">日语回复</option>' +
            '<option value="ko">韩语回复</option>' +
            '<option value="de">德语回复</option>' +
            '<option value="fr">法语回复</option>' +
            '<option value="es">西班牙语回复</option>' +
            '<option value="pt">葡萄牙语回复</option>' +
            '<option value="it">意大利语回复</option>' +
            '<option value="ru">俄语回复</option>' +
            '<option value="ar">阿拉伯语回复</option>' +
          '</select>' +
          '<div class="xa-row">' +
            '<label class="xa-check"><input type="checkbox" id="reply-humanfeel"> ' + t('replyHumanFeel') + '</label>' +
            '<label class="xa-check"><input type="checkbox" id="reply-growth"> ' + t('replyGrowth') + '</label>' +
          '</div>' +
          '<button class="xa-btn" type="button" id="btn-gen-reply">' + t('replyGenBtn') + '</button>' +
          '<div class="xa-status" id="reply-status"></div>' +
          '<div id="reply-list"></div>' +
        '</div>' +
        '<div class="xa-pane hidden" id="pane-trending">' +
          '<button class="xa-btn" type="button" id="btn-grab-trending">' + t('trendGrabBtn') + '</button>' +
          '<button class="xa-btn xa-btn-secondary" type="button" id="btn-topics">' + t('trendTopicsBtn') + '</button>' +
          '<div id="topic-list"></div>' +
          '<div class="xa-context" id="trending-context"></div>' +
          '<div class="xa-label">' + t('trendHotwordsLabel') + '</div>' +
          '<div class="xa-chips" id="hotword-chips"></div>' +
          '<div class="xa-row">' +
            '<input class="xa-input" type="text" id="hotword-input" placeholder="' + t('trendHotwordPh') + '">' +
            '<button class="xa-mini" type="button" id="btn-add-hotword">' + t('trendAddBtn') + '</button>' +
          '</div>' +
          '<div class="xa-label">' + t('trendStyleLabel') + '</div>' +
          '<select class="xa-select" id="trending-style">' +
            '<option value="自然口语">' + t('styleCasual') + '</option>' +
            '<option value="专业干货">' + t('styleInsightful') + '</option>' +
            '<option value="幽默">' + t('styleWitty') + '</option>' +
          '</select>' +
          '<div class="xa-label">' + t('trendHookLabel') + '</div>' +
          '<select class="xa-select" id="trending-hook">' +
            '<option value="悬念">' + t('hookSuspense') + '</option>' +
            '<option value="争议">' + t('hookContrarian') + '</option>' +
            '<option value="数据">' + t('hookData') + '</option>' +
            '<option value="故事">' + t('hookStory') + '</option>' +
            '<option value="提问">' + t('hookQuestion') + '</option>' +
          '</select>' +
          '<div class="xa-label">' + t('trendLangLabel') + '</div>' +
          '<select class="xa-select" id="trending-language">' +
            '<option value="zh">中文文案</option>' +
            '<option value="en">English posts</option>' +
            '<option value="ja">日语文案</option>' +
            '<option value="ko">韩语文案</option>' +
            '<option value="de">德语文案</option>' +
            '<option value="fr">法语文案</option>' +
            '<option value="es">西班牙语文案</option>' +
            '<option value="pt">葡萄牙语文案</option>' +
            '<option value="it">意大利语文案</option>' +
            '<option value="ru">俄语文案</option>' +
            '<option value="ar">阿拉伯语文案</option>' +
          '</select>' +
          '<label class="xa-check"><input type="checkbox" id="trending-thread"> ' + t('trendThread') + '</label>' +
          '<button class="xa-btn" type="button" id="btn-gen-trending">' + t('trendGenBtn') + '</button>' +
          '<div class="xa-context">' + t('trendImgContext') + '</div>' +
          '<div class="xa-status" id="trending-status"></div>' +
          '<div id="trending-list"></div>' +
        '</div>' +
      '</div>' +
      '<div class="xa-footer"><span>' + t('footerNote') + '</span><span><span id="xa-version"></span><a class="xa-author-link" href="https://x.com/zj19890730" target="_blank" rel="noopener">' + t('footerContact') + '</a><button type="button" id="btn-options">' + t('footerSettings') + '</button></span></div>';
    shadow.appendChild(panel);

    els = {
      toggle,
      panel,
      collapseBtn: panel.querySelector('.xa-collapse'),
      tabs: Array.from(panel.querySelectorAll('.xa-tab')),
      panes: {
        reply: panel.querySelector('#pane-reply'),
        trending: panel.querySelector('#pane-trending'),
      },
      replyTweet: panel.querySelector('#reply-tweet'),
      replyImageDesc: panel.querySelector('#reply-image-desc'),
      replyLanguage: panel.querySelector('#reply-language'),
      replyHumanFeel: panel.querySelector('#reply-humanfeel'),
      replyGrowth: panel.querySelector('#reply-growth'),
      btnGenReply: panel.querySelector('#btn-gen-reply'),
      replyStatus: panel.querySelector('#reply-status'),
      replyList: panel.querySelector('#reply-list'),
      btnGrabTrending: panel.querySelector('#btn-grab-trending'),
      btnTopics: panel.querySelector('#btn-topics'),
      topicList: panel.querySelector('#topic-list'),
      trendingContext: panel.querySelector('#trending-context'),
      hotwordChips: panel.querySelector('#hotword-chips'),
      hotwordInput: panel.querySelector('#hotword-input'),
      btnAddHotword: panel.querySelector('#btn-add-hotword'),
      trendingStyle: panel.querySelector('#trending-style'),
      trendingHook: panel.querySelector('#trending-hook'),
      trendingLanguage: panel.querySelector('#trending-language'),
      trendingThread: panel.querySelector('#trending-thread'),
      btnGenTrending: panel.querySelector('#btn-gen-trending'),
      trendingStatus: panel.querySelector('#trending-status'),
      trendingList: panel.querySelector('#trending-list'),
      versionEl: panel.querySelector('#xa-version'),
      btnOptions: panel.querySelector('#btn-options'),
    };
    // 面板底部显示版本号（从 manifest 里读，改版本后自动同步）
    try {
      const ver = chrome.runtime.getManifest().version;
      if (els.versionEl) els.versionEl.textContent = 'v' + ver;
    } catch (e) { /* 忽略 */ }

    els.collapseBtn.addEventListener('click', () => setPanelOpen(false));
    els.tabs.forEach((tab) => {
      tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    });
    els.btnGenReply.addEventListener('click', () => generateReplies(false));
    els.btnGrabTrending.addEventListener('click', grabTrending);
    els.btnAddHotword.addEventListener('click', addHotword);
    els.hotwordInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') addHotword(); });
    els.btnGenTrending.addEventListener('click', generateTrending);
    els.replyLanguage.addEventListener('change', () => { panelLanguage = els.replyLanguage.value; els.trendingLanguage.value = panelLanguage; savePanelPrefs(); });
    els.trendingLanguage.addEventListener('change', () => { panelLanguage = els.trendingLanguage.value; els.replyLanguage.value = panelLanguage; savePanelPrefs(); });
    els.replyHumanFeel.addEventListener('change', () => { panelHumanFeel = els.replyHumanFeel.checked; savePanelPrefs(); });
    els.replyGrowth.addEventListener('change', () => { panelGrowthMode = els.replyGrowth.checked; savePanelPrefs(); });
    els.trendingHook.addEventListener('change', () => { panelHook = els.trendingHook.value; savePanelPrefs(); });
    els.trendingThread.addEventListener('change', () => { panelThread = els.trendingThread.checked; savePanelPrefs(); });
    els.btnTopics.addEventListener('click', generateTopics);
    els.btnOptions.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'xAssistantOpenOptions' });
    });
  }

  function isPanelOpen() {
    return els.panel && !els.panel.classList.contains('hidden');
  }

  function setPanelOpen(open) {
    if (!els.panel) return;
    els.panel.classList.toggle('hidden', !open);
    els.toggle.classList.toggle('open', open);
    els.toggle.textContent = open ? t('toggleCollapse') : t('toggleAssistant');
  }

  function switchTab(name) {
    activeTabName = name;
    els.tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    els.panes.reply.classList.toggle('hidden', name !== 'reply');
    els.panes.trending.classList.toggle('hidden', name !== 'trending');
  }

  // 把面板偏好同步到控件上（启动时读完存储后调一次）
  function syncPanelPrefs() {
    if (!els.replyLanguage) return;
    els.replyLanguage.value = panelLanguage;
    els.trendingLanguage.value = panelLanguage;
    els.replyHumanFeel.checked = panelHumanFeel;
    els.replyGrowth.checked = panelGrowthMode;
    els.trendingHook.value = panelHook;
    els.trendingThread.checked = panelThread;
  }

  // 面板偏好存到 chrome.storage.sync（语言和设置页共用同一个 language 键）
  function savePanelPrefs() {
    try {
      chrome.storage.sync.set({ language: panelLanguage, humanFeel: panelHumanFeel, growthMode: panelGrowthMode, hook: panelHook, thread: panelThread });
    } catch (_) { /* 忽略 */ }
  }

  function setStatus(which, text, isError) {
    const el = which === 'reply' ? els.replyStatus : els.trendingStatus;
    el.textContent = text || '';
    el.classList.toggle('error', !!isError);
  }

  // ================= 文案渲染 =================
  // 兜底清洗：万一某条草稿还带着 JSON 痕迹（如 {"drafts":...} 或 "草稿1":"..."），
  // 在显示前把它剥掉，只留正文，面板永远不直接显示原始 JSON。
  // 正常草稿是纯中文，不会以 { 或 [ 开头，所以这步不会动到正常内容。
  function sanitizeDraft(s) {
    let t = String(s || '').trim();
    if (!t) return t;
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try {
        const parsed = JSON.parse(t);
        const arr = Array.isArray(parsed) ? parsed : parsed.drafts;
        if (Array.isArray(arr) && arr.length) return String(arr[0]).trim();
        if (parsed && typeof parsed === 'object') {
          const vals = Object.values(parsed).flatMap((v) => (Array.isArray(v) ? v : [v]));
          if (vals.length) return String(vals[0]).trim();
        }
      } catch { /* 非法 JSON，继续走下面的键值提取 */ }
      // 非法 JSON：提取 "xxx":"yyy" 键值对里的值（如数组里套 "草稿1":"..."）
      const kv = [...t.matchAll(/"[^"\n]*"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').trim()).filter(Boolean);
      if (kv.length) return kv.join('\n');
    }
    // 去掉行首的 "草稿1：" / "1." 这类标签
    return t.replace(/^(草稿\s*\d+|第\s*\d+\s*条|\(\s*\d+\s*\)|\d+\s*[.、）])\s*[:：]?\s*/, '').trim();
  }

  function renderReplyTweet() {
    if (!currentTweet || (!currentTweet.text && !(currentTweet.images && currentTweet.images.length))) {
      els.replyTweet.innerHTML = '<span class="xa-empty">' + t('replyNoTweet') + '</span>';
      return;
    }
    els.replyTweet.innerHTML =
      '<div><span class="xa-author">' + escapeHtml(currentTweet.author || t('replyUnknownAuthor')) + '</span>' +
      (currentTweet.handle ? '<span class="xa-handle">' + escapeHtml(currentTweet.handle) + '</span>' : '') + '</div>' +
      (currentTweet.text
        ? '<div class="xa-text">' + escapeHtml(currentTweet.text) + '</div>'
        : '<div class="xa-text xa-empty">' + t('replyImageOnly') + '</div>');
  }

  // 渲染草稿列表；kind 为 'reply'（带风格标签 + 重新生成）或 'trending'（只有复制）
  function renderDrafts(kind) {
    const list = kind === 'reply' ? els.replyList : els.trendingList;
    const drafts = kind === 'reply' ? replyDrafts : trendingDrafts;
    list.innerHTML = '';
    drafts.forEach((text, i) => {
      const item = document.createElement('div');
      item.className = 'xa-draft';
      // 回复草稿：每条打上风格 + 角度标签（比如“自然口语 · 共鸣”），方便挑
      if (kind === 'reply' && (replyStyles[i] || replyAngles[i])) {
        const tag = document.createElement('span');
        tag.className = 'xa-style-tag';
        tag.textContent = [replyStyles[i], replyAngles[i]].filter(Boolean).join(' · ');
        item.appendChild(tag);
      }
      const body = document.createElement('div');
      body.className = 'xa-draft-text';
      body.textContent = sanitizeDraft(text);
      const actions = document.createElement('div');
      actions.className = 'xa-draft-actions';

      const copyBtn = document.createElement('button');
      copyBtn.className = 'xa-mini';
      copyBtn.type = 'button';
      copyBtn.textContent = t('draftCopy');
      copyBtn.addEventListener('click', () => copyText(text, copyBtn));
      actions.appendChild(copyBtn);

      if (kind === 'reply') {
        const regenBtn = document.createElement('button');
        regenBtn.className = 'xa-mini';
        regenBtn.type = 'button';
        regenBtn.textContent = t('draftRegen');
        regenBtn.addEventListener('click', () => regenerateOne(i, regenBtn));
        actions.appendChild(regenBtn);
      }

      // 热门文案：每条下面可以生成一张配图（按文案内容 + 选中的关键词拼提示词）
      if (kind === 'trending') {
        const imgBtn = document.createElement('button');
        imgBtn.className = 'xa-mini';
        imgBtn.type = 'button';
        imgBtn.textContent = t('draftGenImage');
        imgBtn.addEventListener('click', () => generateImageForDraft(i, imgBtn));
        actions.appendChild(imgBtn);
      }

      item.appendChild(body);
      item.appendChild(actions);
      // 已生成的配图：缩略图 + 复制链接 + 提示词（重新渲染列表时从 trendingImages 里恢复）
      if (kind === 'trending' && trendingImages[i]) {
        const wrap = document.createElement('div');
        wrap.className = 'xa-img-wrap';
        const img = document.createElement('img');
        img.className = 'xa-img-thumb';
        img.src = trendingImages[i].url;
        img.alt = t('draftImgAlt');
        img.addEventListener('click', () => window.open(trendingImages[i].url, '_blank'));
        wrap.appendChild(img);
        const note = document.createElement('div');
        note.className = 'xa-img-note';
        note.textContent = t('draftImgNote');
        wrap.appendChild(note);
        if (trendingImages[i].imagePrompt) {
          const p = document.createElement('div');
          p.className = 'xa-img-prompt';
          p.textContent = t('draftImgPrompt') + trendingImages[i].imagePrompt;
          wrap.appendChild(p);
        }
        const linkBtn = document.createElement('button');
        linkBtn.className = 'xa-mini';
        linkBtn.type = 'button';
        linkBtn.textContent = t('draftCopyImgLink');
        linkBtn.addEventListener('click', () => copyText(trendingImages[i].url, linkBtn));
        wrap.appendChild(linkBtn);
        const copyImgBtn = document.createElement('button');
        copyImgBtn.className = 'xa-mini';
        copyImgBtn.type = 'button';
        copyImgBtn.textContent = t('draftCopyImg');
        copyImgBtn.addEventListener('click', () => copyImage(trendingImages[i].url, copyImgBtn));
        wrap.appendChild(copyImgBtn);
        item.appendChild(wrap);
      }
      list.appendChild(item);
    });
  }

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      // clipboard API 不可用时用传统方式兜底
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (_) { /* 忽略 */ }
      ta.remove();
    }
    const old = btn.textContent;
    btn.textContent = t('draftCopied');
    setTimeout(() => { btn.textContent = old; }, 1500);
  }

  // 复制图片本体到剪贴板（v1.7.3）：后台取图（不受 CORS 限制），再用 ClipboardItem 写图片；只复制，不自动粘贴、不自动发帖
  async function copyImage(url, btn) {
    const old = btn.textContent;
    btn.textContent = t('imgFetching');
    btn.disabled = true;
    const done = (msg, ms) => { btn.textContent = msg; setTimeout(() => { btn.textContent = old; btn.disabled = false; }, ms || 1500); };
    try {
      const res = await chrome.runtime.sendMessage({ type: 'xAssistantFetchImage', url });
      if (!res || !res.ok || !res.dataUrl) { done((res && res.error) || t('imgCopyFail'), 2500); return; }
      let blob = await (await fetch(res.dataUrl)).blob();
      // 剪贴板只接受 png/jpeg；其他格式经 canvas 转成 png（data URL 同源，画布不污染）
      if (blob.type !== 'image/png' && blob.type !== 'image/jpeg') {
        blob = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            try {
              const c = document.createElement('canvas');
              c.width = img.naturalWidth; c.height = img.naturalHeight;
              c.getContext('2d').drawImage(img, 0, 0);
              c.toBlob((b) => (b ? resolve(b) : reject(new Error('convert'))), 'image/png');
            } catch (e) { reject(e); }
          };
          img.onerror = () => reject(new Error('load'));
          img.src = res.dataUrl;
        });
      }
      await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
      done(t('draftCopied'));
    } catch (e) {
      done(t('imgCopyFail'), 2500);
    }
  }

  // ================= AI 调用 =================
  function callGenerate(task, payload, count) {
    const msg = { type: 'xAssistantGenerate', task, payload };
    if (count) msg.count = count;
    return chrome.runtime.sendMessage(msg);
  }

  // 生成回复草稿；auto 为 true 时是点推文后的自动生成（同一条只自动生成一次）
  async function generateReplies(auto) {
    if (!currentTweet || (!currentTweet.text && !(currentTweet.images && currentTweet.images.length))) {
      renderReplyTweet();
      setStatus('reply', t('replyNoTweet'), true);
      return;
    }
    if (auto) {
      const key = tweetKey(currentTweet);
      if (key === lastAutoKey) return; // 同一条推文不重复自动生成
      lastAutoKey = key;
    }
    if (generating) return;
    generating = true;
    els.btnGenReply.disabled = true;
    setStatus('reply', t('replyGenerating'));
    let res = null;
    try {
      // v1.7.3：纯图描述——输入框有内容时用它当推文正文，走文字提供商，不走视觉识别
      const descText = (els.replyImageDesc && els.replyImageDesc.value || '').trim();
      res = await callGenerate('reply', {
        tweet: { author: currentTweet.author, handle: currentTweet.handle, text: descText || currentTweet.text, images: currentTweet.images || [] },
        language: panelLanguage,
        humanFeel: panelHumanFeel,
        growthMode: panelGrowthMode,
      });
    } catch (e) {
      res = null;
    }
    generating = false;
    els.btnGenReply.disabled = false;
    if (!res || !res.ok) {
      setStatus('reply', (res && res.error) || t('errFallback'), true);
      return;
    }
    replyDrafts = res.results;
    replyStyles = Array.isArray(res.styles) ? res.styles : [];
    replyAngles = Array.isArray(res.angles) ? res.angles : [];
    renderDrafts('reply');
    const visionNote = res.vision ? t('replyVisionNote') : '';
    setStatus('reply', (res.model ? t('replyModel') + res.model : t('replyDone')) + visionNote);
  }

  // 单条重新生成：只请求 1 条，替换对应位置
  async function regenerateOne(index, btn) {
    if (!currentTweet || (!currentTweet.text && !(currentTweet.images && currentTweet.images.length)) || generating) return;
    generating = true;
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = t('draftRegenerating');
    let res = null;
    try {
      // 单条重新生成：用这条原来对应的风格和角度，保持三条各不相同
      // v1.7.3：纯图描述——沿用输入框里的描述当推文正文
      const descText = (els.replyImageDesc && els.replyImageDesc.value || '').trim();
      res = await callGenerate('reply', {
        tweet: { author: currentTweet.author, handle: currentTweet.handle, text: descText || currentTweet.text, images: currentTweet.images || [] },
        style: replyStyles[index] || undefined,
        angle: replyAngles[index] || undefined,
        language: panelLanguage,
        humanFeel: panelHumanFeel,
        growthMode: panelGrowthMode,
      }, 1);
    } catch (e) {
      res = null;
    }
    generating = false;
    btn.disabled = false;
    btn.textContent = old;
    if (!res || !res.ok) {
      setStatus('reply', (res && res.error) || t('errFallback'), true);
      return;
    }
    if (res.results && res.results.length) {
      replyDrafts[index] = res.results[0];
      if (Array.isArray(res.styles) && res.styles[0]) replyStyles[index] = res.styles[0];
      if (Array.isArray(res.angles) && res.angles[0]) replyAngles[index] = res.angles[0];
      renderDrafts('reply');
    }
  }

  // 渲染热词 chips：上面是刚抓到的热搜话题，下面是用户自己加的热词。
  // 点一下选中 / 取消选中；自己加的热词带 ×，点 × 删掉。
  function renderHotwordChips() {
    const box = els.hotwordChips;
    if (!box) return;
    box.innerHTML = '';
    const addChip = (word, isCustom, isSuggested) => {
      const chip = document.createElement('button');
      chip.className = 'xa-chip' + (selectedHotWords.has(word) ? ' selected' : '') + (isSuggested ? ' suggested' : '');
      chip.type = 'button';
      chip.textContent = word;
      if (isCustom) {
        const x = document.createElement('span');
        x.className = 'xa-chip-x';
        x.textContent = '×';
        x.title = t('trendDelHotword');
        x.addEventListener('click', (e) => {
          e.stopPropagation();
          customHotWords = customHotWords.filter((w) => w !== word);
          selectedHotWords.delete(word);
          try { chrome.storage.sync.set({ customHotWords }); } catch (_) { /* 忽略 */ }
          renderHotwordChips();
        });
        chip.appendChild(x);
      }
      chip.addEventListener('click', () => {
        if (selectedHotWords.has(word)) selectedHotWords.delete(word);
        else selectedHotWords.add(word);
        renderHotwordChips();
      });
      box.appendChild(chip);
    };
    scrapedTopics.slice(0, 10).forEach((w) => addChip(w, false));
    suggestedTopics.forEach((w) => addChip(w, false, true));
    customHotWords.forEach((w) => addChip(w, true));
    if (!scrapedTopics.length && !customHotWords.length && !suggestedTopics.length) {
      box.innerHTML = '<span class="xa-empty">' + t('trendNoHotwords') + '</span>';
    }
  }

  // 添加热词：保存到 chrome.storage.sync，下次打开还在
  function addHotword() {
    const word = (els.hotwordInput.value || '').trim();
    if (!word) return;
    if (!customHotWords.includes(word)) {
      customHotWords.push(word);
      try { chrome.storage.sync.set({ customHotWords }); } catch (_) { /* 忽略 */ }
    }
    selectedHotWords.add(word);
    els.hotwordInput.value = '';
    renderHotwordChips();
  }

  // 抓取热门：抓热搜话题（按帖子数排，最热在前）+ 高互动推文，再从推文里提关键词，
  // 一起展示成可点的热词，不直接生成；等用户选好热词、选好风格，再点“生成文案”。
// 热门缓存：上次成功抓到的热词存在 chrome.storage.local（带时间戳），24 小时内有效。
// 抓取失败时用它顶上，不至于静默空白；存取失败不影响本次抓取。
const TRENDING_CACHE_KEY = 'xaTrendingCache';
const TRENDING_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function saveTrendingCache(topics, keywords, top) {
  try {
    const payload = {};
    payload[TRENDING_CACHE_KEY] = { topics: topics || [], keywords: keywords || [], tweets: top || [], savedAt: Date.now() };
    chrome.storage.local.set(payload, () => {});
  } catch (e) { /* 忽略 */ }
}

function loadTrendingCache(cb) {
  try {
    chrome.storage.local.get([TRENDING_CACHE_KEY], (items) => {
      const c = items && items[TRENDING_CACHE_KEY];
      cb(c && Array.isArray(c.topics) && c.savedAt ? c : null);
    });
  } catch (e) { cb(null); }
}

// 同步读一次页面：热搜话题 + 时间线高互动推文 + 推文关键词
function scrapeTrendingOnce() {
  const topics = extractTrendingTopics();
  const top = extractTopTweets(TRENDING_TOP_N);
  const keywords = extractKeywordsFromTweets(top, 8).filter((w) => !topics.some((t) => t.toLowerCase() === String(w).toLowerCase()));
  return { topics, keywords, top };
}

// 用抓到的内容渲染面板（新抓到和缓存恢复共用）
function applyTrendingResult(topics, keywords, top, statusText) {
  trendingContext = { topics, tweets: top };
  scrapedTopics = [...topics, ...keywords];
  let ctx = '';
  if (top.length) {
    ctx += '<div>' + t('trendTopTweets', { n: top.length, max: formatCount(top[0].score) }) + '</div>';
  }
  els.trendingContext.innerHTML = ctx;
  // 默认把抓到的前 3 个热搜话题选上，自己加的热词也默认选中，用户可以再点着改
  selectedHotWords = new Set(topics.slice(0, 3));
  customHotWords.forEach((w) => selectedHotWords.add(w));
  renderHotwordChips();
  setStatus('trending', statusText);
}

// 抓到热门后的成功提示文案
function trendingSuccessStatus(topics, keywords) {
  return topics.length
    ? (keywords.length ? t('trendGrabbed', { n: topics.length, k: keywords.length }) : t('trendGrabbedNoKw', { n: topics.length }))
    : t('trendNoTopics');
}

// 抓取热门：页面抓取失败时自动重试一次；仍失败则用 24 小时内的缓存；
// 缓存也没有或已过期，才显示明确的失败状态，不静默空白。
function grabTrending() {
  if (generating) return;
  const first = scrapeTrendingOnce();
  if (first.topics.length || first.top.length) {
    saveTrendingCache(first.topics, first.keywords, first.top);
    applyTrendingResult(first.topics, first.keywords, first.top, trendingSuccessStatus(first.topics, first.keywords));
    return;
  }
  // 第一次没抓到：页面可能还在加载，等 1.5 秒再试一次
  setStatus('trending', t('trendRetrying'));
  setTimeout(() => {
    const second = scrapeTrendingOnce();
    if (second.topics.length || second.top.length) {
      saveTrendingCache(second.topics, second.keywords, second.top);
      applyTrendingResult(second.topics, second.keywords, second.top, trendingSuccessStatus(second.topics, second.keywords));
      return;
    }
    // 两次都没抓到：用 24 小时内的缓存顶上
    loadTrendingCache((cached) => {
      const fresh = cached && (Date.now() - (cached.savedAt || 0)) < TRENDING_CACHE_TTL_MS
        && ((cached.topics && cached.topics.length) || (cached.tweets && cached.tweets.length));
      if (fresh) {
        const when = new Date(cached.savedAt);
        const stamp = String(when.getHours()).padStart(2, '0') + ':' + String(when.getMinutes()).padStart(2, '0');
        applyTrendingResult(cached.topics || [], cached.keywords || [], cached.tweets || [],
          t('trendCacheUsed', { time: stamp }));
        return;
      }
      trendingContext = { topics: [], tweets: [] };
      scrapedTopics = [];
      els.trendingContext.innerHTML = '';
      renderHotwordChips();
      setStatus('trending', t('trendGrabFail'), true);
    });
  }, 1500);
}

  // 今日选题：根据已抓的热点话题 + 高互动推文，让 AI 给出今天值得写的 3 个选题。
  // 没抓过热点时先自动抓一次。点一个选题就把它加进热词，再点“生成文案”。
  async function generateTopics() {
    if (generating) return;
    if (!trendingContext) grabTrending();
    const topics = scrapedTopics.slice(0, 10);
    const top = trendingContext ? trendingContext.tweets : [];
    if (!topics.length && !top.length) {
      setStatus('trending', t('topicsNeedGrab'), true);
      return;
    }
    generating = true;
    els.btnTopics.disabled = true;
    setStatus('trending', t('topicsThinking'));
    let res = null;
    try {
      res = await callGenerate('topics', {
        topics,
        tweets: (top || []).map((t) => ({ text: t.text, likes: t.likes })),
        language: panelLanguage,
      });
    } catch (e) {
      res = null;
    }
    generating = false;
    els.btnTopics.disabled = false;
    if (!res || !res.ok) {
      setStatus('trending', (res && res.error) || t('errFallback'), true);
      return;
    }
    topicSuggestions = res.results || [];
    renderTopics();
    setStatus('trending', t('topicsDone'));
  }

  // 渲染今日选题列表：每条是“一句话选题 + 为什么值得写”，点一下加进热词
  function renderTopics() {
    const box = els.topicList;
    if (!box) return;
    box.innerHTML = '';
    topicSuggestions.forEach((raw) => {
      const text = sanitizeDraft(raw);
      if (!text) return;
      // 拆成标题和原因：原因行以“为什么值得写”或 "Why it is worth writing" / "Why" 开头
      // （非中英语言的原因行统一以 "Why: " 开头，见 background.js 的 reasonLabel）
      const m = text.match(/^[\s\S]*?\n\s*(为什么值得写|Why it is worth writing|Why)\s*[:：]?\s*([\s\S]*)$/);
      const title = (m ? text.slice(0, text.indexOf('\n')) : text).replace(/^(选题\s*\d+|Topic\s*\d+)\s*[:：]\s*/, '').trim();
      const reason = m ? m[2].trim() : '';
      if (!title) return;
      const item = document.createElement('div');
      item.className = 'xa-topic';
      const titleEl = document.createElement('div');
      titleEl.className = 'xa-topic-title';
      titleEl.textContent = title;
      item.appendChild(titleEl);
      if (reason) {
        const reasonEl = document.createElement('div');
        reasonEl.className = 'xa-topic-reason';
        // 原因前缀：中文/英文用对应标签，其他语言不加前缀（原因本身已是目标语言）
        reasonEl.textContent = (panelLanguage === 'zh' ? '为什么值得写：' : panelLanguage === 'en' ? 'Why: ' : '') + reason;
        item.appendChild(reasonEl);
      }
      item.addEventListener('click', () => {
        if (!suggestedTopics.includes(title)) suggestedTopics.push(title);
        selectedHotWords.add(title);
        renderHotwordChips();
        setStatus('trending', t('topicsAdded', { title }));
        if (els.btnGenTrending) els.btnGenTrending.scrollIntoView({ block: 'nearest' });
      });
      box.appendChild(item);
    });
  }

  // 生成热门文案：用选中的热词 + 选中的风格 + 高互动推文作参考
  async function generateTrending() {
    if (generating) return;
    const topics = [...selectedHotWords];
    const top = trendingContext ? trendingContext.tweets : [];
    if (!topics.length && !top.length) {
      setStatus('trending', t('trendNeedWords'), true);
      return;
    }
    generating = true;
    els.btnGenTrending.disabled = true;
    setStatus('trending', t('replyGenerating'));
    let res = null;
    try {
      res = await callGenerate('trending', {
        topics,
        keywords: [...selectedHotWords],
        tweets: (top || []).map((t) => ({ text: t.text, likes: t.likes })),
        style: els.trendingStyle ? els.trendingStyle.value : undefined,
        language: panelLanguage,
        hook: panelHook,
        thread: panelThread,
      });
    } catch (e) {
      res = null;
    }
    generating = false;
    els.btnGenTrending.disabled = false;
    if (!res || !res.ok) {
      setStatus('trending', (res && res.error) || t('errFallback'), true);
      return;
    }
    trendingDrafts = res.results;
    renderDrafts('trending');
    setStatus('trending', (res.model ? t('trendModel', { model: res.model }) : '') + (panelThread ? t('trendDoneThread', { n: trendingDrafts.length }) : t('trendDone')));
  }

  // 给一条热门文案生成配图：提示词按文案内容 + 选中的关键词拼，调 GLM 免费图片模型。
  // 图片链接约 1 小时后失效，生成后尽快右键保存或点开原图另存。
  async function generateImageForDraft(index, btn) {
    const draft = trendingDrafts[index];
    if (!draft || generating) return;
    generating = true;
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = t('imgGenBtn');
    setStatus('trending', t('imgGenStatus'));
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({
        type: 'xAssistantGenerateImage',
        draft,
        keywords: [...selectedHotWords],
        style: els.trendingStyle ? els.trendingStyle.value : undefined,
        language: panelLanguage,
      });
    } catch (e) {
      res = null;
    }
    generating = false;
    btn.disabled = false;
    btn.textContent = old;
    if (!res || !res.ok) {
      setStatus('trending', (res && res.error) || t('errFallback'), true);
      return;
    }
    trendingImages[index] = { url: res.url, imagePrompt: res.imagePrompt || '' };
    renderDrafts('trending');
    setStatus('trending', t('imgDone'));
  }

  // ================= 捕获触发 =================
  // 收到一条新推文：更新面板，打开面板，自动生成回复
  function onTweetCaptured(tweet, auto) {
    currentTweet = tweet;
    if (els.replyImageDesc) els.replyImageDesc.value = '';
    renderReplyTweet();
    setPanelOpen(true);
    switchTab('reply');
    if (auto) generateReplies(true);
  }

  // 点击推文：忽略点赞/转发/收藏等操作按钮上的点击，只抓推文本体
  function onDocumentClick(e) {
    if (e.target.closest('[data-testid="like"], [data-testid="retweet"], [data-testid="bookmark"]')) return;
    const article = e.target.closest ? e.target.closest('article[data-testid="tweet"]') : null;
    if (!article) return;
    const tweet = extractTweet(article);
    if (tweet && (tweet.text || (tweet.images && tweet.images.length))) onTweetCaptured(tweet, true);
  }

  // 详情页加载后（SPA 跳转无整页刷新），延迟抓主推文
  function captureDetailDelayed() {
    if (!isStatusPage()) return;
    setTimeout(() => {
      if (!isStatusPage()) return;
      const tweet = getDetailMainTweet();
      if (tweet && (tweet.text || (tweet.images && tweet.images.length))) {
        // 只在推文变了时才重新生成
        if (!currentTweet || tweetKey(tweet) !== tweetKey(currentTweet)) {
          onTweetCaptured(tweet, true);
        }
      }
    }, 900);
  }

  // 监听 SPA 路由变化：patch pushState/replaceState + popstate
  function watchUrlChanges() {
    const origPush = history.pushState.bind(history);
    const origReplace = history.replaceState.bind(history);
    history.pushState = (...args) => { origPush(...args); captureDetailDelayed(); };
    history.replaceState = (...args) => { origReplace(...args); captureDetailDelayed(); };
    window.addEventListener('popstate', captureDetailDelayed);
  }

  // MutationObserver 兜底：详情页异步加载出主推文后补抓一次
  function watchDomChanges() {
    let timer = null;
    const observer = new MutationObserver(() => {
      if (!isStatusPage()) return;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        if (!isStatusPage()) return;
        const tweet = getDetailMainTweet();
        if (tweet && (tweet.text || (tweet.images && tweet.images.length)) && (!currentTweet || tweetKey(tweet) !== tweetKey(currentTweet))) {
          onTweetCaptured(tweet, true);
        }
      }, 600);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ================= 启动 =================
  buildPanel();
  document.addEventListener('click', onDocumentClick, true);
  watchUrlChanges();
  watchDomChanges();
  // 直接打开就是推文详情页的情况
  captureDetailDelayed();
})();
