# Prism · Студия WebP

Практическая работа №4.2: **безопасная загрузка изображений, magic bytes и медиа-пайплайн multer + sharp**.

Express-сервис принимает изображение в память (не более 5 МБ), проверяет реальную сигнатуру байтов, перекодирует через sharp с автоповоротом и удалением EXIF, создаёт квадратное WebP-превью 300×300 и основную WebP-версию шириной до 1200 px с необязательным SVG-водяным знаком. Реестр хранится в `uploads/manifest.json`, галерея и форма — в `public/index.html`.

![Студия Prism](docs/screenshots/05-studio.png)

## Работа со студией

1. Перетащите изображение в область загрузки или нажмите «Выбрать пример» в пустой галерее. Пример загружает иллюстрацию из `samples/lagoon.png` по адресу `/example.png`.
2. Задайте качество WebP и при желании добавьте текст водяного знака. Нажмите «Загрузить и обработать».
3. В галерее откройте полную версию или скачайте её. Можно переключаться между плиткой и списком и фильтровать результаты по исходному формату. Статистика учитывает видимые файлы и сравнивает оригиналы с полными версиями WebP без учёта миниатюр.

[Мобильный вид](docs/screenshots/06-mobile.png) · [Пример ошибки](docs/screenshots/07-error.png) · [Отчёт PDF](docs/REPORT.pdf)

## Запуск

Для sharp 0.35.6 нужен Node.js 20.9 или новее. Для запуска проекта подойдёт Node.js 24.

```bash
npm install
npm start          # http://localhost:3000, папка uploads/ создаётся автоматически
npm run dev        # nodemon
npm test           # 13 интеграционных тестов API + sharp
```

Порт: `PORT=4000 npm start` (PowerShell: `$env:PORT=4000; npm start`). Временные `uploads/` и `node_modules/` в Git не входят.

## Структура

```text
node-media-pipeline/
├── server.js                    # Express: multer, маршруты, error middleware (4 аргумента)
├── utils/
│   ├── magicBytes.js            # detectImageFormat(buffer): jpeg / png / webp / null
│   └── httpError.js             # HttpError(status, message, code)
├── services/
│   ├── mediaService.js          # processImage(): rotate, raw-декодирование, 300×300, ≤1200, SVG composite
│   └── imageRegistry.js         # manifest.json: последовательные атомарные операции, новые сверху
├── public/
│   ├── index.html               # форма fetch+FormData, ошибки без alert, галерея
│   ├── styles.css               # адаптивное оформление Prism Media Pipeline
│   ├── app.js                   # загрузка, вывод ошибок 400/413, карточки, удаление
│   └── favicon.ico
├── samples/                     # тестовые исходники (не uploads!)
│   ├── sunset.jpg               # 1800×1200 JPEG, EXIF Make/Model/Artist/GPS
│   ├── lagoon.png               # 1600×1200 PNG
│   ├── portrait-rotated.jpg     # 1600×1200 на диске + EXIF Orientation=6 → после rotate 1200×1600
│   └── fake.jpg                 # обычный текст, переименованный в .jpg
├── tests/api.test.js            # 13 тестов node:test
├── docs/                        # REPORT.md/.pdf, screenshots/, logs/
├── uploads/                     # .gitignore; создаётся сервером, содержит WebP и manifest.json
└── package.json / package-lock.json
```

## API

| Метод | Путь | Ответ |
|---|---|---|
| POST | `/api/images` | `multipart/form-data`: обязательное файловое поле `image`, необязательные `watermark` (≤30 символов) и `quality` (целое 30…95, по умолчанию 80). Успех — `201` JSON с метаданными. |
| GET | `/api/images` | Массив записей из `uploads/manifest.json`, новые сверху. |
| DELETE | `/api/images/:id` | `200 {deleted:true,id}`; удаляет `${id}-thumb.webp`, `${id}-full.webp`, запись реестра. Неизвестный/невалидный id — `404`. |
| GET | `/uploads/{id}-thumb.webp`, `/uploads/{id}-full.webp` | Статика `image/webp` с `X-Content-Type-Options: nosniff`. `manifest.json` через статику не отдаётся (404). |

Ошибки JSON: `400 INVALID_IMAGE` (fake.jpg или битое изображение), `400 INVALID_QUALITY`, `400 INVALID_WATERMARK`, `400 FILE_REQUIRED`, `400 LIMIT_UNEXPECTED_FILE`, **`413 LIMIT_FILE_SIZE`** («Файл превышает лимит 5 МБ»), `404 IMAGE_NOT_FOUND`, `500` внутренние ошибки.

### Метаданные записи

```json
{
  "id": "UUID v4",
  "originalFormat": "jpeg",
  "originalSize": 208041,
  "finalSize": 18868,
  "thumbSize": 3364,
  "compressionPercent": 90.9,
  "width": 1200, "height": 800,
  "sourceWidth": 1800, "sourceHeight": 1200,
  "originalWidth": 1800, "originalHeight": 1200,
  "autoRotated": false,
  "quality": 80,
  "watermarkText": "Медиа Lab",
  "createdAt": "2026-12-16T14:24:56.491Z",
  "thumbUrl": "/uploads/{id}-thumb.webp",
  "fullUrl": "/uploads/{id}-full.webp"
}
```

## Безопасность и пайплайн

- **multer memoryStorage:** `fileSize: 5*1024*1024`, `files:1`, `fields:2`, `parts:4`, `fieldSize:1024`. Ошибка `LIMIT_FILE_SIZE` перехватывается Express error middleware `(err, req, res, next)` и превращается в 413; остальные `MulterError` — в 400.
- **magic bytes:** JPEG `FF D8 FF`; PNG `89 50 4E 47 0D 0A 1A 0A`; WebP требует одновременно `RIFF` в байтах 0..3 и `WEBP` в 8..11. WAV/AVI не проходят. Буферы короче 12 байт, не-Buffer, пустые и текст → `null` → 400 до записи на диск.
- **Путь на диске:** только `crypto.randomUUID()`, имена `${id}-thumb.webp` и `${id}-full.webp`; исходное `originalname` не используется и не сохраняется. `uploads/` игнорируется Git.
- **sharp:** `failOn: "error"`, `limitInputPixels: 40_000_000`, `.rotate()` без аргументов физически применяет EXIF Orientation; `.raw().toBuffer()` декодирует и очищает EXIF/GPS. Затем один финальный WebP-энкод. Битая картинка с валидным заголовком → 400 и удаление возможных частичных файлов.
- **Версии:** thumb — `.resize(300,300,{fit:"cover"}).webp({quality:75})`; full — `.resize({width:1200,withoutEnlargement:true}).webp({quality})`.
- **SVG-водяной знак:** текст экранируется `& < > ' "`; длина ≤30; canvas SVG = `min(width,416) × min(height,60)`, то есть гарантированно не больше итогового растра (внутренний прямоугольник с прозрачными полями 16×12). `composite([{input:svgBuf, gravity:"southeast"}])` — только на full-версии, только при непустом тексте.
- **Реестр:** `uploads/manifest.json` читается/пишется только через последовательную очередь; запись атомарная (temp → rename). `GET /api/images` читает его каждый раз, поэтому список переживает перезапуск. `sharp.cache(false)` и повторные попытки `unlink` для `EBUSY/EPERM` на Windows не дают «зависшим» дескрипторам мешать удалению.
- **Клиент:** `FormData` + `fetch('/api/images',{method:'POST',body:formData})` без ручного `Content-Type`; ошибки сервера показываются текстом в `#uploadError` (без `alert`); кнопка «Удалить» вызывает `DELETE`.

## Результаты исходного запуска в Chrome

Загружены три файла через форму, качество и водяной знак переданы полями:

| Исходник | Исходный формат | Было | Стало (full WebP) | Экономия | Итоговый размер | Watermark |
|---|---|---:|---:|---:|---|---|
| `sunset.jpg` | jpeg (magic) | 208 041 Б | 18 868 Б | −90,9% | 1200×800 | «Медиа Lab», q80 |
| `lagoon.png` | png (magic, filename .png) | 123 537 Б | 27 858 Б | −77,4% | 1200×900 | «Лагуна · 2026», q78 |
| `portrait-rotated.jpg` | jpeg, EXIF Orientation=6 | 273 611 Б | 45 492 Б | −83,4% | **1200×1600** (было на диске 1600×1200) | «Портрет 2026», q80 |

- `fake.jpg` (текст, MIME `image/jpeg`, имя .jpg) → **400 INVALID_IMAGE**, карточек 0, `uploads/` пуст. В интерфейсе — красная плашка «Файл отклонён · HTTP 400»; в DevTools Network строка `images` со статусом **400**.
- 5 242 881 байт (>5 МиБ) → **413 LIMIT_FILE_SIZE**, в интерфейсе «Файл слишком большой · HTTP 413».
- `GET /api/images` после трёх загрузок вернул новые сверху: portrait, lagoon, sunset; удаление из UI уменьшило галерею 3→2 и физически удалило оба WebP; повторная загрузка получила новый UUID.
- Выходные WebP: `thumbnail 300×300, format webp, exif undefined`; `full` нужных размеров, `exif undefined`, `orientation undefined`.

## Отчёт и снимки исходного запуска

- [`docs/REPORT.pdf`](docs/REPORT.pdf) / [`docs/REPORT.md`](docs/REPORT.md) — отчёт и ответы на вопросы самопроверки.
- `docs/screenshots/01-fake-400.png` — реальное окно Chrome: ошибка fake.jpg в интерфейсе и DevTools Network со статусом 400.
- `docs/screenshots/02-gallery.png` — галерея трёх обработанных изображений (и полный снимок страницы `02-gallery-full.png`).
- `docs/screenshots/03-full-watermark.png` — открытая в браузере full WebP 1200×800 с водяным знаком «Медиа Lab».
- `docs/screenshots/04-rotated-portrait.png` — открытый в браузере portrait 1200×1600 с водяным знаком «Портрет 2026»: автоповорот сработал.
- `docs/logs/test.txt` — **13/13 pass**; `docs/logs/browser-check.txt` — подробная браузерная проверка; `docs/logs/api-http.txt` — фактические ответы; `docs/logs/manifest.snapshot.json` — снимок реестра после загрузок.

## Проверки

```bash
npm test            # 13 tests, 13 pass, 0 fail
npm audit --omit=dev
```

Тесты используют изолированный временный uploads и проверяют: все сигнатуры и короткие буферы; XML-экранирование и размеры SVG; fake.jpg и битый JPEG; отсутствие файла/неверные поля/quality/watermark; 201 и метаданные; 300×300 и 1200×800; EXIF/GPS отсутствие; PNG→png по magic; Orientation=6 → 1200×1600; порядок manifest и новый экземпляр реестра; статику и закрытый manifest; 413 для >5 МиБ; DELETE файлов, реестра и 404.

Исходный проект и тестовые иллюстрации — [oen23/finish](https://github.com/oen23/finish), коммит `0167da8`. Скриншоты 01–04 и журналы относятся к исходному запуску, 05–07 показывают обновлённый интерфейс.
