"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const express = require("express");
const multer = require("multer");
const { detectImageFormat } = require("./utils/magicBytes");
const { HttpError } = require("./utils/httpError");
const { processImage, DEFAULT_UPLOADS_DIR } = require("./services/mediaService");
const { createImageRegistry } = require("./services/imageRegistry");

const MAX_FILE_SIZE = 5 * 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function unlinkWithRetry(filePath, attempts = 6) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await fs.promises.unlink(filePath);
      return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      // Windows: sharp/антивирус/индексатор могут на мгновение удерживать файл.
      if ((error.code === "EBUSY" || error.code === "EPERM") && attempt < attempts) {
        await delay(40 * attempt);
        continue;
      }
      throw error;
    }
  }
}

function createApp({ uploadsDir = DEFAULT_UPLOADS_DIR, publicDir = path.join(__dirname, "public") } = {}) {
  // Гарантированно создаём uploads/ при старте (папка игнорируется Git).
  fs.mkdirSync(uploadsDir, { recursive: true });
  const registry = createImageRegistry(uploadsDir);
  const app = express();
  app.disable("x-powered-by");
  app.locals.uploadsDir = uploadsDir;
  app.locals.registry = registry;

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_FILE_SIZE,
      files: 1,
      fields: 2,
      fieldNameSize: 100,
      fieldSize: 1024,
      parts: 4,
    },
  });

  app.use(express.json({ limit: "16kb" }));

  app.get("/api/images", async (req, res) => {
    res.json(await registry.list());
  });

  // upload.single() выполняется ДО обработчика. LIMIT_FILE_SIZE приходит в error middleware.
  app.post("/api/images", upload.single("image"), async (req, res) => {
    if (!req.file?.buffer) {
      throw new HttpError(400, "Файл не выбран. Передайте изображение в поле image", "FILE_REQUIRED");
    }

    // Ни originalname, ни req.file.mimetype не используются для решения о формате.
    const detected = detectImageFormat(req.file.buffer);
    if (!detected) {
      throw new HttpError(400, "Файл не является допустимым изображением JPEG, PNG или WebP", "INVALID_IMAGE");
    }

    const record = await processImage(req.file.buffer, {
      uploadsDir,
      quality: req.body?.quality ?? undefined,
      watermarkText: req.body?.watermark ?? "",
    });

    try {
      await registry.add(record);
    } catch (error) {
      // Не оставляем файлы без записи в реестре, если запись manifest не удалась.
      await Promise.all([record.thumbUrl, record.fullUrl].map(async (url) => {
        await fs.promises.unlink(path.join(uploadsDir, path.basename(url))).catch(() => {});
      }));
      throw error;
    }

    console.log(`[upload] ${record.originalFormat} → webp id=${record.id} ${record.originalSize}→${record.finalSize} байт`);
    res.status(201).json(record);
  });

  app.delete("/api/images/:id", async (req, res) => {
    const id = String(req.params.id || "").toLowerCase();
    if (!UUID_PATTERN.test(id)) throw new HttpError(404, "Изображение не найдено", "IMAGE_NOT_FOUND");

    const records = await registry.list();
    const existing = records.find((record) => record.id === id);
    if (!existing) throw new HttpError(404, "Изображение не найдено", "IMAGE_NOT_FOUND");

    // Файлы созданы сервером под randomUUID(); id проверен и найден в доверенном реестре.
    const files = [`${id}-thumb.webp`, `${id}-full.webp`];
    const results = await Promise.allSettled(
      files.map((name) => unlinkWithRetry(path.join(uploadsDir, name))),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }

    const removed = await registry.remove(id);
    if (!removed) throw new HttpError(404, "Изображение не найдено", "IMAGE_NOT_FOUND");
    console.log(`[delete] ${id}`);
    res.json({ deleted: true, id: removed.id });
  });

  app.use("/uploads/manifest.json", (req, res) => {
    res.status(404).json({ error: "Реестр доступен только через /api/images" });
  });

  app.use("/uploads", express.static(uploadsDir, {
    index: false,
    fallthrough: true,
    dotfiles: "deny",
    setHeaders(res) {
      res.setHeader("X-Content-Type-Options", "nosniff");
    },
  }));

  // Единственная демонстрационная картинка для пустой галереи.
  app.get("/example.png", (req, res) => {
    res.sendFile(path.join(__dirname, "samples", "lagoon.png"));
  });

  app.use(express.static(publicDir, { index: "index.html", extensions: ["html"] }));

  app.use("/api", (req, res) => {
    res.status(404).json({ error: "API-маршрут не найден", code: "API_NOT_FOUND" });
  });

  app.use((req, res) => {
    res.status(404).type("text/plain; charset=utf-8").send("404 — страница не найдена");
  });

  // Обязательно 4 аргумента. MulterError (включая LIMIT_FILE_SIZE) ловим здесь.
  app.use((error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        res.status(413).json({ error: "Файл превышает лимит 5 МБ", code: "LIMIT_FILE_SIZE" });
        return;
      }
      res.status(400).json({ error: `Ошибка загрузки: ${error.code}`, code: error.code });
      return;
    }

    const status = error instanceof HttpError ? error.status : Number(error.status) || 500;
    if (status >= 500) console.error("[server error]", error);
    res.status(status).json({
      error: status >= 500 ? "Внутренняя ошибка сервера" : error.message,
      ...(error.code ? { code: error.code } : {}),
    });
  });

  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "127.0.0.1";
  const app = createApp();
  const server = app.listen(port, host, () => {
    console.log(`node-media-pipeline: http://${host === "127.0.0.1" ? "localhost" : host}:${port}`);
    console.log("uploads/: создана; лимит файла 5 МБ; JPEG/PNG/WebP → WebP 300×300 + до 1200 px");
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { createApp, MAX_FILE_SIZE, unlinkWithRetry };
