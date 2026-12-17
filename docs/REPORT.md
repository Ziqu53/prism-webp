# Практическая работа №4.2. Безопасная загрузка файлов, magic bytes и медиа-пайплайн (multer + sharp)

**Проект:** `node-media-pipeline`. **Среда:** Node.js 24.22.3, npm 11.19.1, Windows. **Стек:** Express 5.3.0, Multer 2.5.0, Sharp 0.35.6, встроенные `node:crypto`, `node:fs`, `node:stream`.  
**Результаты исходного запуска:** `npm test` — 13/13 pass; `npm audit --omit=dev` — 0 уязвимостей; загрузка, fake.jpg → 400, >5 МиБ → 413, галерея, водяной знак, автоповорот и удаление проверены в Chrome; три обязательных скриншота приложены.

## 1. Архитектура

```text
node-media-pipeline/
├── server.js                  # Express + multer + error middleware; только маршруты/очистка
├── utils/
│   ├── magicBytes.js          # detectImageFormat(buffer): jpeg | png | webp | null
│   └── httpError.js           # HttpError(status, message, code)
├── services/
│   ├── mediaService.js        # processImage(): rotate, raw, WebP 300×300 и ≤1200, SVG composite
│   └── imageRegistry.js       # manifest.json: очередь операций, атомарная запись, новые сверху
├── public/index.html, styles.css, app.js, favicon.ico
├── samples/
│   ├── sunset.jpg             # 1800×1200 JPEG, EXIF Make/Model/Artist/DateTime, GPS IFD (7 тегов)
│   ├── lagoon.png             # 1600×1200 PNG
│   ├── portrait-rotated.jpg   # 1600×1200 на диске, EXIF Orientation=6; после rotate() 1200×1600
│   └── fake.jpg               # обычный текст с расширением .jpg
├── tests/api.test.js          # 13 интеграционных тестов node:test
├── docs/                      # REPORT.md/.pdf, screenshots/, logs/
├── uploads/                   # .gitignore; создаётся сервером, здесь WebP + manifest.json
├── package.json / package-lock.json
└── .gitignore                 # node_modules/, uploads/, *.log, .env …
```

`uploads/` создаётся через `fs.mkdirSync(uploadsDir,{recursive:true})` в `createApp()` при каждом старте. В Git папка не входит; `.gitignore` проверен `git check-ignore`. На диск сохраняются только сгенерированные сервером имена `${uuid}-thumb.webp`, `${uuid}-full.webp` и `manifest.json`; исходное `req.file.originalname` нигде не используется как путь и не сохраняется в реестре. Для тестов `createApp({uploadsDir})` принимает изолированную временную папку.

## 2. Multer: memoryStorage, лимиты, MulterError

```js
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 2, fieldNameSize: 100, fieldSize: 1024, parts: 4 },
});
app.post("/api/images", upload.single("image"), async (req, res) => { ... });
```

Файл целиком принимается в Buffer в памяти, но не более 5 МиБ. `upload.single("image")` выполняется **до** обработчика маршрута. `MulterError` приходит не в `try/catch` обработчика, а в отдельный Express error-handling middleware с четырьмя аргументами `(error, req, res, next)`:

```js
if (error instanceof multer.MulterError) {
  if (error.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: "Файл превышает лимит 5 МБ", code: "LIMIT_FILE_SIZE" });
  }
  return res.status(400).json({ error: `Ошибка загрузки: ${error.code}`, code: error.code });
}
```

Проверено: файл 5 242 881 байт → **413** `{error:"Файл превышает лимит 5 МБ",code:"LIMIT_FILE_SIZE"}`, реестр и число WebP не изменились. Лишний файл/неверное имя поля → `400 LIMIT_UNEXPECTED_FILE`. `HttpError` других статусов → JSON с кодом; неизвестные ошибки → 500 без stack trace клиенту.

## 3. Magic bytes — `utils/magicBytes.js`

```js
function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpeg";
  const png = [0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a];
  if (png.every((byte, i) => buffer[i] === byte)) return "png";
  if (buffer.subarray(0,4).toString("ascii") === "RIFF" &&
      buffer.subarray(8,12).toString("ascii") === "WEBP") return "webp";
  return null;
}
```

- Пустые, не-Buffer и слишком короткие (<12 байт) значения возвращают `null` без исключения.
- JPEG определяется по `FF D8 FF`, PNG — по всем 8 байтам, WebP — по **обоим** тегам `RIFF` (0..3) и `WEBP` (8..11).
- RIFF-контейнеры `WAV` (`…WAVE`) и `AVI` (`…AVI `) отвергаются; это отдельно покрыто тестами. `RIFFxxxxWEB` без последней `P` тоже отклоняется.
- Решение принимается только по Buffer. Пример: `lagoon.png` с именем `renamed-as-jpg.jpg` и MIME `image/jpeg` получил `originalFormat:"png"`; `sunset.jpg` с MIME `application/octet-stream` принят как `jpeg`.
- `fake.jpg`: 241 байт текста, браузер отправляет MIME `image/jpeg` по расширению → `detectImageFormat` возвращает `null` → **400 INVALID_IMAGE**, до `sharp` и до записи файлов. В `uploads/` ничего не появилось.
- Дополнительно: Buffer с корректным началом `FF D8 FF`, но мусором после него, проходит сигнатуру, однако sharp не может декодировать → **400 INVALID_IMAGE**, частично созданные файлы подчищаются.

## 4. Медиа-пайплайн `services/mediaService.js`

`processImage(inputBuffer, {watermarkText, quality, uploadsDir})`:

1. Повторно проверяет сигнатуру через `detectImageFormat`; генерирует `id = crypto.randomUUID()`, формирует только серверные пути `${id}-thumb.webp` / `${id}-full.webp`.
2. Валидирует `quality`: целое **30…95**, по умолчанию **80**; иначе `400 INVALID_QUALITY`. Водяной знак нормализуется (пробелы), ограничен **30 символами**, иначе `400 INVALID_WATERMARK`.
3. Создаёт Sharp-пайплайн с `{failOn:"error", limitInputPixels:40_000_000}` и вызывает `.rotate()` без аргументов. Сначала `await sharp(inputBuffer).rotate().metadata()` — например, для портрета возвращает исходные `width:1600,height:1200,orientation:6`; затем `.rotate().raw().toBuffer({resolveWithObject:true})` физически поворачивает пиксели и полностью декодирует файл. Для портрета получаются `info.width:1200, info.height:1600`. Ошибка декодирования → `HttpError(400,"Не удалось декодировать изображение…","INVALID_IMAGE")`.
4. `sharp(raw,{raw:rawOptions}).resize(300,300,{fit:"cover"}).webp({quality:75}).toFile(thumbPath)` — квадратное превью 300×300 WebP. EXIF не передаётся.
5. `sharp(raw).resize({width:1200,withoutEnlargement:true}).raw().toBuffer({resolveWithObject:true})` — ширина не больше 1200 px, маленькие изображения не увеличиваются; `info` даёт точные итоговые width/height.
6. Если `watermarkText` непустой, создаётся SVG Buffer (экранирование `& < > ' "`), `mainPipeline.composite([{input: svg, gravity:"southeast"}])`. Размеры SVG: `canvasWidth = min(imageWidth, 416)`, `canvasHeight = min(imageHeight, 60)`; внутренний прямоугольник меньше canvas за счёт прозрачных полей. При ширине/высоте итогового растра меньше 416/60 SVG уменьшается пропорционально ограничению и **никогда не превышает** растр. Жирный текст Arial/DejaVu Sans с белой заливкой на полупрозрачной тёмной плашке.
7. `await mainPipeline.webp({quality}).toFile(fullPath)`; `fs.stat` обоих файлов; расчёт `compressionPercent = ((originalSize − finalSize) / originalSize × 100).toFixed(1)`.
8. Возвращает `id, originalFormat, originalSize, finalSize, thumbSize, compressionPercent, width, height, sourceWidth, sourceHeight, originalWidth, originalHeight, autoRotated, quality, watermarkText, createdAt, thumbUrl, fullUrl`.

**Очистка EXIF.** Исходники созданы программно и содержат управляемые метаданные: у `sunset.jpg` — Make `PixelLab`, Model `SecureCam X1`, Artist `Media Lab Student`, даты, UserComment и GPS IFD (7 тегов, в том числе широта/долгота); у Portrait — EXIF Orientation=6 и GPS. `sharp(...).rotate().raw().toBuffer()` декодирует пиксели и по умолчанию не переносит метаданные; финальный WebP создаётся из raw без `withMetadata`. Тест проверяет `metadata().exif === undefined` у обоих выходов и `orientation === undefined`. У `.rotate()` без аргументов есть смысл именно из-за EXIF Orientation: без него после удаления метаданных портрет остался бы лежать на боку.

**Защита от переполнения SVG.** `createWatermarkSvg(text, imageWidth, imageHeight)` гарантирует `width <= imageWidth` и `height <= imageHeight`; тест проверяет размеры для `(10,7)`, `(300,300)`, `(1200,800)`, `(50,1600)`. Текст `Медиа <Lab> & "тест"'` превращается в валидные XML-сущности; в SVG нет сырого пользовательского тега. Поэтому `Image to composite must have same dimensions or smaller` не возникает; watermark накладывается успешно даже на портрет и маленькую картинку.

**Надёжность и очистка.** При ошибке после записи thumb оба возможных файла удаляются. На Windows Sharp мог удерживать файл через кэш → установлено `sharp.cache(false)` и добавлен `unlinkWithRetry` для временных `EBUSY/EPERM`. Если запись в manifest не удалась после обработки, сервер сам удаляет созданные WebP.

## 5. API и реестр

### POST /api/images

Поля multipart: `image` (обязательный файл), `watermark` (необязательная строка ≤30), `quality` (необязательная строка с целым 30…95). После `processImage` запись добавляется в реестр и клиенту возвращается **201** с метаданными. При ошибке валидации/размера/декодирования — 400/413 JSON, карточка не создаётся.

### GET /api/images и хранение

`createImageRegistry(uploadsDir)` хранит массив в `uploads/manifest.json`. Новые записи `unshift` → новые сверху. Все `list/add/remove` выполняются по очереди промисов, чтобы параллельные загрузки не потеряли запись. Запись атомарная: `writeFile(.manifest-<pid>-<uuid>.tmp)` → `rename(manifest.json)`. `GET /api/images` каждый раз читает файл, поэтому реестр переживает перезапуск. Тест создаёт новый экземпляр реестра над той же папкой и получает тот же порядок; `manifest.json` через `/uploads/manifest.json` намеренно не отдаётся (404), только через API.

### DELETE /api/images/:id

1. `id` должен соответствовать UUID v4 из `randomUUID()` и существовать в реестре, иначе **404**.
2. Удаляются оба файла с именами из доверенного id: `${id}-thumb.webp`, `${id}-full.webp`; отсутствие файла (`ENOENT`) не мешает убрать запись.
3. Из manifest удаляется запись, ответ `200 {deleted:true,id}`. Повторный DELETE →404. Пути не строятся из произвольной строки без проверки; id с `..%2F..` →404.

Проверено: после DELETE `lagoon` обоих WebP нет на диске, они исчезли из `GET /api/images` и manifest; остальные файлы не тронуты. В UI кнопка «Удалить» вызывает DELETE и после 200 перерисовывает галерею 3→2.

## 6. Веб-интерфейс `public/index.html`

Prism — светлая студия для преобразования изображений в WebP. Слева пользователь выбирает файл, задаёт качество и добавляет водяной знак. Справа галерея показывает число и размер результатов. В ней можно отфильтровать изображения по исходному формату и скачать готовый WebP. Кнопка «Как это работает» открывает описание этапов обработки.

- `<form id="uploadForm" enctype="multipart/form-data">` с `input type="file" name="image"` (accept JPEG/PNG/WebP — только подсказка диалогу), `input name="watermark" maxlength="30"`, `input type="range" name="quality" min="30" max="95" step="1" value="80"` с динамическим `<output>80</output>`, кнопка «Загрузить и обработать». Drag&drop также поддерживается.
- JavaScript формирует `FormData`, добавляет `image`, `watermark`, `quality`, вызывает `fetch("/api/images",{method:"POST",body:formData})` **без ручного заголовка Content-Type**. Браузер сам ставит `multipart/form-data; boundary=…`.
- Ошибки показываются на странице в красной плашке `role="alert"` текстом сервера и статусом: «Файл отклонён · HTTP 400» / «Файл слишком большой · HTTP 413»; `alert()`/`confirm()` не используются. Успех — зелёная плашка с `JPEG → WebP`, «было → стало», размером и экономией.
- Галерея из `GET /api/images`: `thumbUrl` (300×300), бейдж исходного формата по magic bytes → WebP, итоговые width×height, «Было 203,2 КБ → Стало 18,4 КБ», зелёный `−90,9%`, строка `WebP q80 · водяной знак «Медиа Lab»`, ссылки «Открыть полную ↗»/«Полная версия ↗» на `fullUrl` в новой вкладке и кнопка «Удалить».
- Все пользовательские строки (имя файла, watermark, error) вставляются через `textContent`, не `innerHTML`. Интерфейс адаптивен.

## 7. Результаты исходного запуска в Chrome

Playwright запускал реальный Chrome против production-режима (`node server.js`). Для скриншота fake.jpg дополнительно использовано headed-окно Chrome с открытым DevTools.

| Исходник (samples/) | magic bytes | Было | Стало full WebP | Экономия | Размер full | Параметры |
|---|---|---:|---:|---:|---|---|
| `sunset.jpg` 1800×1200 | jpeg | 208 041 Б (203,2 КБ) | **18 868 Б (18,4 КБ)** | **−90,9%** | 1200×800 | q80, «Медиа Lab» |
| `lagoon.png` 1600×1200 | png | 123 537 Б (120,6 КБ) | **27 858 Б (27,2 КБ)** | **−77,4%** | 1200×900 | q78, «Лагуна · 2026» |
| `portrait-rotated.jpg` stored 1600×1200, Orientation=6 | jpeg | 273 611 Б (267,2 КБ) | **45 492 Б (44,4 КБ)** | **−83,4%** | **1200×1600** | q80, «Портрет 2026», autoRotated=true |

- Три загрузки через форму → **201**, галерея 3 карточки с превью `naturalWidth === 300`, порядок в `GET /api/images` и manifest: portrait (последний), lagoon, sunset (первый). В логе браузера зафиксированы суммы и проценты; `docs/logs/browser-check.txt`.
- `fake.jpg` → в интерфейсе плашка **«Файл отклонён · HTTP 400»**, текст «Файл не является допустимым изображением JPEG, PNG или WebP · INVALID_IMAGE»; на скриншоте DevTools Network строка `images` красная со статусом **400**. Галерея не изменилась.
- Файл на 5 242 881 байт через тот же UI → плашка **«Файл слишком большой · HTTP 413»**, «Файл превышает лимит 5 МБ · LIMIT_FILE_SIZE»; запись не добавилась.
- Кнопка «Удалить» → DELETE 200, карточек 3→2, оба WebP отсутствуют на диске, сообщение в галерее. Затем lagoon загружен заново — новый UUID, снова 3 записи.
- Полная версия открыта в браузере: `/uploads/<uuid>-full.webp` → HTTP 200, `Content-Type: image/webp`, `X-Content-Type-Options: nosniff`, natural size 1200×800; watermark «Медиа Lab» в правом нижнем углу. Portrait full открыт — 1200×1600, надпись «Портрет 2026» внизу справа; горизонт горизонтален, значит автоповорот сработал.
- Ошибок `pageerror` нет; сетевая консоль содержит ожидаемые браузером сообщения о HTTP 400/413 от проверочных запросов, которые UI обработал без исключений.

## 8. Скриншоты проекта

### Обновлённая студия Prism

- `docs/screenshots/05-studio.png` — настольная версия с панелью загрузки и галереей.
- `docs/screenshots/06-mobile.png` — мобильная версия студии.
- `docs/screenshots/07-error.png` — сообщение об ошибке загрузки.

### Скриншоты исходного запуска (01–04)

1. **`docs/screenshots/01-fake-400.png`** — реальный снимок окна headed Chrome (1600×1000): слева выбрана `fake.jpg` (241 Б · image/jpeg), красная ошибка «Файл отклонён · HTTP 400» с текстом; справа активна вкладка DevTools **Network**, строка `images` со статусом **400**. Внизу видна галерея из предыдущих валидных загрузок. Сделан средствами ОС из нашего Chrome-окна, без монтажа.
2. **`docs/screenshots/02-gallery.png`** — скриншот раздела галереи 1192×678 из браузера: три карточки с превью, JPEG/PNG→WEBP, размеры, «БЫЛО → СТАЛО», −83,4%/−77,4%/−90,9%, водяные знаки, полные версии и «Удалить». Дополнительно `02-gallery-full.png` — вся страница.
3. **`docs/screenshots/03-full-watermark.png`** — открытая в браузере ссылка на full-версию sunset: 1200×800 WebP на тёмном фоне просмотрщика, в правом нижнем углу читаемая плашка **«Медиа Lab»**.

Дополнительно: `04-rotated-portrait.png` — full-версия портрета 1200×1600 с watermark «Портрет 2026» (иллюстрация автоповорота); `docs/logs/manifest.snapshot.json` — фактический реестр после загрузок; `docs/logs/api-http.txt` — реальные ответы API.

## 9. Тесты

`npm test` → `node --test tests/api.test.js`: **13 tests, 13 pass, 0 fail**, ~2.3 с. Тесты изолированы: `fs.mkdtemp` во временной папке, `createApp({uploadsDir})`, сервер на случайном порту, после `after` папка удаляется. В логе есть строки `[upload] …` из сервера и итоговая таблица; полный текст — `docs/logs/test.txt`.

Покрыто: `detectImageFormat` для JPEG/PNG/WebP/WAV/AVI/битых/коротких/текста; `escapeXml` и ограничение размеров SVG; пустой GET; fake.jpg →400 и пустой uploads; битый JPEG с валидной сигнатурой →400; отсутствие файла, неверное поле, quality 29/96/abc/80.5, watermark31 →400; успешный sunset →201, метаданные, расчёт процента, UUID, файлы только с UUID, thumbnail 300×300 WebP, full 1200×800, `exif===undefined`; PNG под именем .jpg → `originalFormat:png`, q80 по умолчанию, watermark null; portrait Orientation6 → исходные 1600×1200, source 1200×1600, full 1200×1600, autoRotated true, exif undefined; порядок manifest и новый экземпляр реестра; статика WebP и 404 для manifest.json; >5 МиБ →413 без роста реестра; DELETE →200, файлы и запись удалены, повторный/неизвестный/invalid id →404.

## 10. Ответы на вопросы самопроверки

1. **Почему нельзя сохранять под `req.file.originalname`?** Имя контролируется клиентом: может содержать `../../`, обратные слэши, абсолютный путь, NUL/управляющие символы, зарезервированные имена Windows, битую кириллицу, пробелы; одинаковые `photo.jpg` перезаписывают чужие файлы, а путь может выйти за uploads (Path Traversal). Расширение/имя могут ввести в заблуждение. Безопаснее не использовать имя вообще: memoryStorage → проверка → UUID-имена на сервере. В проекте исходное имя не попадает ни в путь, ни в реестр.
2. **`req.file.mimetype` vs magic bytes.** MIME приходит от клиента (браузер угадывает по расширению, curl/Postman задают произвольно) и легко подделывается: текст `fake.jpg` отправляется как `image/jpeg`. Magic bytes — фактические первые байты файла: `FF D8 FF`, PNG-сигнатура, `RIFF…WEBP`. Они не зависят от имени/заголовка и отсекают переименованные файлы до тяжёлого декодера. Но и сигнатура не гарантирует валидность всего файла, поэтому нужен второй барьер — sharp.
3. **Зачем перекодирование sharp после magic bytes?** Сигнатура проверяет только несколько байтов; полиглот или файл с корректным JPEG-заголовком и мусором внутри пройдёт её. `sharp` полностью декодирует и заново собирает растровый WebP: битые/недописанные данные отклоняются (400), скрытые в контейнере скрипты/данные не переносятся, EXIF/GPS и прочие метаданные исчезают, размеры нормализуются, а на выходе только контролируемые байты изображения. Это defense in depth.
4. **Зачем `.rotate()` без аргументов?** Он читает EXIF Orientation и физически поворачивает пиксели (и меняет местами width/height для Orientation 5–8). После этого метаданные можно удалить, не получив перевёрнутую картинку. Без вызова смартфонный портрет, сохранённый «на боку» с Orientation=6, после перекодирования без EXIF отобразился бы горизонтально. У нас stored 1600×1200 → full 1200×1600.
5. **Риски хранения EXIF.** Там могут быть точные GPS-координаты дома/работы, модель и серийный номер камеры, ФИО владельца/автора, дата и время съёмки, уникальный идентификатор устройства, миниатюра снимка, комментарии/ПО. Публикация грозит деанонимизацией, слежкой/сталкингом, кражами, раскрытием местоположения и профилированием. Плюс лишние байты. Сервис удаляет EXIF/GPS при перекодировании.
6. **Почему нельзя вручную Content-Type при fetch+FormData?** Граница между частями multipart генерируется браузером случайно и хранится внутри тела как `boundary=…`. Заголовок с `multipart/form-data` без правильного `boundary` (или с чужим) заставит multer/busboy не найти разделители и не разобрать файл. Поэтому установку Content-Type надо оставить браузеру; задавать только method и body=FormData.

## 11. Краткие итоги и ограничения

- Безопасность строится слоями: лимит размера и количества частей в multer memoryStorage → magic bytes → `failOn:"error"` декодирование/перекодирование sharp → только UUID-имена, атомарный реестр, очистка при сбоях → валидация quality/watermark → экранированный ограниченный SVG → понятные JSON-ошибки.
- Три исходных изображения — собственные программные иллюстрации высокого разрешения (1800×1200,1600×1200), а не фотографии пользователя; EXIF/GPS/Orientation расставлены намеренно для проверки очистки/поворота. `fake.jpg` — настоящий текст с расширением .jpg. Так тесты воспроизводимы без внешних файлов.
- `uploads/` после проверок остаётся локально с тремя WebP-парами и manifest.json, но полностью исключён из Git/архива. PDF-отчёт содержит этот текст; исходные скриншоты и логи лежат в `docs/`.
