"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const sharp = require("sharp");
const { createApp, MAX_FILE_SIZE } = require("../server");
const { detectImageFormat } = require("../utils/magicBytes");
const { createWatermarkSvg, escapeXml, MAX_WATERMARK_LENGTH } = require("../services/mediaService");
const { createImageRegistry } = require("../services/imageRegistry");

const ROOT = path.resolve(__dirname, "..");
const SAMPLES = path.join(ROOT, "samples");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const state = { server: null, base: "", uploadsDir: "", sunset: null, lagoon: null, portrait: null };

const buffers = {};
before(async () => {
  state.uploadsDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "node-media-pipeline-test-"));
  const app = createApp({ uploadsDir: state.uploadsDir });
  state.server = app.listen(0, "127.0.0.1");
  await once(state.server, "listening");
  state.base = `http://127.0.0.1:${state.server.address().port}`;
  for (const name of ["sunset.jpg", "lagoon.png", "portrait-rotated.jpg", "fake.jpg"]) {
    buffers[name] = await fs.promises.readFile(path.join(SAMPLES, name));
  }
});

after(async () => {
  if (state.server) {
    state.server.closeAllConnections?.();
    await new Promise((resolve) => state.server.close(resolve));
  }
  if (state.uploadsDir) await fs.promises.rm(state.uploadsDir, { recursive: true, force: true });
});

async function upload(buffer, { filename = "photo.jpg", type = "image/jpeg", watermark, quality, field = "image" } = {}) {
  const form = new FormData();
  if (buffer) form.append(field, new Blob([buffer], { type }), filename);
  if (watermark !== undefined) form.append("watermark", String(watermark));
  if (quality !== undefined) form.append("quality", String(quality));
  const response = await fetch(`${state.base}/api/images`, { method: "POST", body: form });
  const body = await response.json();
  return { response, status: response.status, headers: response.headers, body };
}

async function listImages() {
  const response = await fetch(`${state.base}/api/images`);
  assert.equal(response.status, 200);
  return response.json();
}

async function uploadFiles() {
  return (await fs.promises.readdir(state.uploadsDir)).filter((name) => name.endsWith(".webp")).sort();
}

test("detectImageFormat: JPEG, PNG, WebP и отсечение RIFF WAV/AVI, коротких буферов и текста", () => {
  assert.equal(detectImageFormat(buffers["sunset.jpg"]), "jpeg");
  assert.equal(detectImageFormat(buffers["lagoon.png"]), "png");
  assert.equal(detectImageFormat(Buffer.from("524946460000000057454250", "hex")), "webp");
  assert.equal(detectImageFormat(Buffer.from("524946460000000057415645", "hex")), null, "WAV не WebP");
  assert.equal(detectImageFormat(Buffer.from("524946460000000041564920", "hex")), null, "AVI не WebP");
  assert.equal(detectImageFormat(Buffer.from("RIFFxxxxAVI ")), null);
  assert.equal(detectImageFormat(Buffer.from([0xff, 0xd8, 0xff])), null, "короче 12 байт");
  assert.equal(detectImageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), null);
  assert.equal(detectImageFormat(Buffer.alloc(0)), null);
  assert.equal(detectImageFormat(Buffer.from("RIFFxxxxWEB")), null, "нет P");
  assert.equal(detectImageFormat(buffers["fake.jpg"]), null, "текст с расширением .jpg");
  assert.equal(detectImageFormat("not a buffer"), null);
  assert.equal(detectImageFormat(null), null);
});

test("createWatermarkSvg: XML-экранирование и размеры SVG не больше итогового изображения", () => {
  assert.equal(escapeXml(`<&>"'`), "&lt;&amp;&gt;&quot;&apos;");
  const normal = createWatermarkSvg(`Медиа <Lab> & "тест"'`, 1200, 800).toString("utf8");
  assert.match(normal, /^<svg[^>]+width="416" height="60"/);
  assert.ok(normal.includes("Медиа &lt;Lab&gt; &amp; &quot;тест&quot;&apos;"));
  assert.ok(!normal.includes("<Lab>"));
  for (const [w, h] of [[10, 7], [300, 300], [1200, 800], [50, 1600]]) {
    const svg = createWatermarkSvg("Очень длинный водяной знак 12345", w, h).toString("utf8");
    const width = Number(svg.match(/width="(\d+)"/)[1]);
    const height = Number(svg.match(/height="(\d+)"/)[1]);
    assert.ok(width >= 1 && width <= w, `${width} <= ${w}`);
    assert.ok(height >= 1 && height <= h, `${height} <= ${h}`);
  }
});

test("GET /api/images: пустая галерея до первой загрузки", async () => {
  assert.deepEqual(await listImages(), []);
  assert.deepEqual(await fs.promises.readdir(state.uploadsDir), []);
});

test("POST /api/images: fake.jpg (текст, заявленный как image/jpeg) → 400 и ничего не записано", async () => {
  const { status, body, headers } = await upload(buffers["fake.jpg"], { filename: "fake.jpg", type: "image/jpeg", watermark: "Не пройдёт" });
  assert.equal(status, 400);
  assert.match(headers.get("content-type"), /^application\/json/);
  assert.equal(body.code, "INVALID_IMAGE");
  assert.match(body.error, /не является допустимым изображением/i);
  assert.deepEqual(await uploadFiles(), []);
  assert.deepEqual(await listImages(), []);
  assert.equal(fs.existsSync(path.join(state.uploadsDir, "manifest.json")), false);
});

test("POST /api/images: битые байты с валидной сигнатурой JPEG отклоняются sharp → 400", async () => {
  const damaged = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 0x41)]);
  const { status, body } = await upload(damaged, { filename: "damaged.jpg", type: "image/jpeg" });
  assert.equal(status, 400);
  assert.equal(body.code, "INVALID_IMAGE");
  assert.deepEqual(await uploadFiles(), []);
});

test("POST /api/images: нет файла / неверное поле / неверные quality и watermark → 400", async () => {
  let result = await upload(null, { watermark: "Без файла" });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, "FILE_REQUIRED");

  result = await upload(buffers["sunset.jpg"], { field: "photo" });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, "LIMIT_UNEXPECTED_FILE");

  for (const quality of ["29", "96", "abc", "80.5"]) {
    result = await upload(buffers["sunset.jpg"], { quality });
    assert.equal(result.status, 400, `quality=${quality}`);
    assert.equal(result.body.code, "INVALID_QUALITY");
  }
  result = await upload(buffers["sunset.jpg"], { watermark: "x".repeat(MAX_WATERMARK_LENGTH + 1) });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, "INVALID_WATERMARK");
  assert.deepEqual(await uploadFiles(), []);
});

test("POST /api/images: sunset.jpg → 201 JPEG→WebP, watermark, EXIF удалён, 300×300 и 1200×800", async () => {
  const { status, body } = await upload(buffers["sunset.jpg"], {
    filename: "../../evil name.jpg",
    type: "application/octet-stream",
    watermark: "  Медиа <Lab> & тест  ",
    quality: "82",
  });
  assert.equal(status, 201);
  assert.match(body.id, UUID);
  assert.equal(body.originalFormat, "jpeg");
  assert.equal(body.originalSize, buffers["sunset.jpg"].length);
  assert.equal(body.originalSize, 208041);
  assert.ok(body.finalSize > 0 && body.finalSize < body.originalSize);
  assert.ok(body.compressionPercent > 0);
  assert.equal(body.compressionPercent, Number((((body.originalSize - body.finalSize) / body.originalSize) * 100).toFixed(1)));
  assert.equal(body.width, 1200);
  assert.equal(body.height, 800);
  assert.equal(body.sourceWidth, 1800);
  assert.equal(body.sourceHeight, 1200);
  assert.equal(body.autoRotated, false);
  assert.equal(body.quality, 82);
  assert.equal(body.watermarkText, "Медиа <Lab> & тест");
  assert.equal(body.thumbUrl, `/uploads/${body.id}-thumb.webp`);
  assert.equal(body.fullUrl, `/uploads/${body.id}-full.webp`);
  assert.ok(Math.abs(Date.now() - Date.parse(body.createdAt)) < 120000);
  state.sunset = body;

  const names = await uploadFiles();
  assert.deepEqual(names, [`${body.id}-full.webp`, `${body.id}-thumb.webp`]);
  assert.ok(!names.some((name) => name.includes("evil")));
  const thumb = await sharp(path.join(state.uploadsDir, `${body.id}-thumb.webp`)).metadata();
  const full = await sharp(path.join(state.uploadsDir, `${body.id}-full.webp`)).metadata();
  assert.deepEqual([thumb.format, thumb.width, thumb.height], ["webp", 300, 300]);
  assert.deepEqual([full.format, full.width, full.height], ["webp", 1200, 800]);
  assert.equal(thumb.exif, undefined, "EXIF не должен сохраняться в thumb");
  assert.equal(full.exif, undefined, "EXIF не должен сохраняться в full");
  assert.equal(full.orientation, undefined);
  assert.equal(full.hasAlpha, false);
  assert.equal((await fs.promises.stat(path.join(state.uploadsDir, `${body.id}-thumb.webp`))).size, body.thumbSize);
  assert.equal((await fs.promises.stat(path.join(state.uploadsDir, `${body.id}-full.webp`))).size, body.finalSize);
});

test("POST /api/images: PNG с именем .jpg определяется как png; quality по умолчанию 80, без watermark", async () => {
  const { status, body } = await upload(buffers["lagoon.png"], { filename: "renamed-as-jpg.jpg", type: "image/jpeg" });
  assert.equal(status, 201);
  assert.match(body.id, UUID);
  assert.equal(body.originalFormat, "png");
  assert.equal(body.originalSize, buffers["lagoon.png"].length);
  assert.equal(body.quality, 80);
  assert.equal(body.watermarkText, null);
  assert.deepEqual([body.width, body.height], [1200, 900]);
  assert.deepEqual([body.sourceWidth, body.sourceHeight], [1600, 1200]);
  assert.equal(body.autoRotated, false);
  const full = await sharp(path.join(state.uploadsDir, `${body.id}-full.webp`)).metadata();
  assert.equal(full.exif, undefined);
  assert.equal(full.width, 1200);
  state.lagoon = body;
});

test("POST /api/images: portrait-rotated.jpg (EXIF Orientation 6) автоповорачивается в 1200×1600", async () => {
  const original = await sharp(path.join(SAMPLES, "portrait-rotated.jpg")).metadata();
  assert.deepEqual([original.width, original.height, original.orientation], [1600, 1200, 6]);
  const { status, body } = await upload(buffers["portrait-rotated.jpg"], { filename: "portrait-rotated.jpg", watermark: "Портрет 2026", quality: "80" });
  assert.equal(status, 201);
  assert.equal(body.originalFormat, "jpeg");
  assert.equal(body.autoRotated, true);
  assert.deepEqual([body.originalWidth, body.originalHeight], [1600, 1200]);
  assert.deepEqual([body.sourceWidth, body.sourceHeight], [1200, 1600]);
  assert.deepEqual([body.width, body.height], [1200, 1600], "после rotate() портрет стал вертикальным");
  assert.equal(body.watermarkText, "Портрет 2026");
  const full = await sharp(path.join(state.uploadsDir, `${body.id}-full.webp`)).metadata();
  assert.deepEqual([full.width, full.height, full.orientation], [1200, 1600, undefined]);
  assert.equal(full.exif, undefined);
  const thumb = await sharp(path.join(state.uploadsDir, `${body.id}-thumb.webp`)).metadata();
  assert.deepEqual([thumb.width, thumb.height], [300, 300]);
  state.portrait = body;
});

test("GET /api/images и uploads/manifest.json: новые сверху, переживают новый экземпляр реестра", async () => {
  const images = await listImages();
  assert.deepEqual(images.map((image) => image.id), [state.portrait.id, state.lagoon.id, state.sunset.id]);
  const manifestPath = path.join(state.uploadsDir, "manifest.json");
  const onDisk = JSON.parse(await fs.promises.readFile(manifestPath, "utf8"));
  assert.deepEqual(onDisk, images);
  const newRegistry = createImageRegistry(state.uploadsDir);
  assert.deepEqual((await newRegistry.list()).map((image) => image.id), images.map((image) => image.id));
  assert.equal(images.length, 3);
  assert.equal((await uploadFiles()).length, 6);
});

test("Статика /uploads отдаёт WebP и thumb, но manifest.json не публикуется", async () => {
  for (const url of [state.sunset.thumbUrl, state.sunset.fullUrl]) {
    const response = await fetch(state.base + url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/webp");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  }
  const manifest = await fetch(`${state.base}/uploads/manifest.json`);
  assert.equal(manifest.status, 404);
});

test("POST /api/images: файл больше 5 МБ → 413 LIMIT_FILE_SIZE, память и реестр не растут", async () => {
  const tooBig = Buffer.alloc(MAX_FILE_SIZE + 1, 0x61);
  tooBig[0] = 0xff; tooBig[1] = 0xd8; tooBig[2] = 0xff; // даже с сигнатурой JPEG размер важнее
  const before = await listImages();
  const { status, headers, body } = await upload(tooBig, { filename: "too-big.jpg", type: "image/jpeg" });
  assert.equal(status, 413);
  assert.match(headers.get("content-type"), /^application\/json/);
  assert.equal(body.code, "LIMIT_FILE_SIZE");
  assert.match(body.error, /5 МБ/);
  assert.deepEqual(await listImages(), before);
  assert.equal((await uploadFiles()).length, 6);
});

test("DELETE /api/images/:id удаляет оба WebP и запись manifest; повторный/неизвестный id → 404", async () => {
  const id = state.lagoon.id;
  const thumb = path.join(state.uploadsDir, `${id}-thumb.webp`);
  const full = path.join(state.uploadsDir, `${id}-full.webp`);
  assert.ok(fs.existsSync(thumb) && fs.existsSync(full));
  const response = await fetch(`${state.base}/api/images/${id}`, { method: "DELETE" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true, id });
  assert.equal(fs.existsSync(thumb), false);
  assert.equal(fs.existsSync(full), false);
  const remaining = await listImages();
  assert.deepEqual(remaining.map((image) => image.id), [state.portrait.id, state.sunset.id]);
  const manifest = JSON.parse(await fs.promises.readFile(path.join(state.uploadsDir, "manifest.json"), "utf8"));
  assert.ok(!manifest.some((image) => image.id === id));
  assert.equal((await fetch(`${state.base}/api/images/${id}`, { method: "DELETE" })).status, 404);
  assert.equal((await fetch(`${state.base}/api/images/${randomUUID()}`, { method: "DELETE" })).status, 404);
  assert.equal((await fetch(`${state.base}/api/images/..%2F..%2Fserver.js`, { method: "DELETE" })).status, 404);
  assert.ok(fs.existsSync(path.join(state.uploadsDir, `${state.sunset.id}-full.webp`)));
  assert.equal((await uploadFiles()).length, 4);
});
