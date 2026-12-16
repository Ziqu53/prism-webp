"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const sharp = require("sharp");
const { detectImageFormat } = require("../utils/magicBytes");
const { HttpError } = require("../utils/httpError");

// Долгоживущий сервис: не держим открытые дескрипторы/большие кэши Sharp,
// иначе на Windows только что обработанный файл нельзя сразу удалить (EBUSY).
sharp.cache(false);

const DEFAULT_UPLOADS_DIR = path.join(__dirname, "..", "uploads");
const THUMB_SIZE = 300;
const MAX_WIDTH = 1200;
const MAX_WATERMARK_LENGTH = 30;
const DEFAULT_QUALITY = 80;
const MIN_QUALITY = 30;
const MAX_QUALITY = 95;

// Ограничение защищает от декомпрессионных бомб (огромные размеры при малом весе файла).
const SHARP_INPUT_OPTIONS = { failOn: "error", limitInputPixels: 40_000_000 };

function escapeXml(value) {
  return String(value).replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&apos;",
    '"': "&quot;",
  })[character]);
}

function normalizeOptions(options = {}) {
  const quality = options.quality === undefined || options.quality === null || options.quality === ""
    ? DEFAULT_QUALITY
    : typeof options.quality === "number" ? options.quality : Number(String(options.quality).trim());

  if (!Number.isInteger(quality) || quality < MIN_QUALITY || quality > MAX_QUALITY) {
    throw new HttpError(400, `Качество должно быть целым числом от ${MIN_QUALITY} до ${MAX_QUALITY}`, "INVALID_QUALITY");
  }

  let watermarkText = "";
  if (options.watermarkText !== undefined && options.watermarkText !== null) {
    if (typeof options.watermarkText !== "string") {
      throw new HttpError(400, "Водяной знак должен быть строкой", "INVALID_WATERMARK");
    }
    watermarkText = options.watermarkText.replace(/\s+/g, " ").trim();
    if (watermarkText.length > MAX_WATERMARK_LENGTH) {
      throw new HttpError(400, `Водяной знак не длиннее ${MAX_WATERMARK_LENGTH} символов`, "INVALID_WATERMARK");
    }
  }

  return { quality, watermarkText };
}

/**
 * Создаёт SVG-слой. Его ширина/высота ВСЕГДА не больше итогового растра:
 * иначе sharp.composite() выбрасывает "Image to composite must have same dimensions or smaller".
 */
function createWatermarkSvg(text, imageWidth, imageHeight) {
  const safeText = escapeXml(text);
  const canvasWidth = Math.max(1, Math.min(imageWidth, 416));
  const canvasHeight = Math.max(1, Math.min(imageHeight, 60));
  // Внутренние поля справа/снизу задаются прозрачной частью SVG, не выходя за его размеры.
  const boxWidth = Math.max(1, canvasWidth - Math.min(16, canvasWidth - 1));
  const boxHeight = Math.max(1, canvasHeight - Math.min(12, canvasHeight - 1));
  const textLength = Math.max(Array.from(text).length, 1);
  const fontByWidth = Math.floor((boxWidth - 24) / (textLength * 0.62));
  const fontSize = Math.max(6, Math.min(18, Math.floor(boxHeight * 0.4), fontByWidth));
  const radius = Math.min(10, boxHeight / 2, boxWidth / 2);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasWidth}" height="${canvasHeight}" viewBox="0 0 ${canvasWidth} ${canvasHeight}">
  <rect x="0" y="0" width="${boxWidth}" height="${boxHeight}" rx="${radius}" ry="${radius}" fill="#0b2522" fill-opacity="0.72"/>
  <text x="${boxWidth / 2}" y="${boxHeight / 2 + 1}" text-anchor="middle" dominant-baseline="middle" font-family="Arial, DejaVu Sans, sans-serif" font-weight="700" font-size="${fontSize}" fill="#ffffff" fill-opacity="0.94">${safeText}</text>
</svg>`;
  return Buffer.from(svg, "utf8");
}

async function removeQuietly(filePath) {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") console.error("[cleanup]", error.message);
  }
}

/**
 * Принимает сырой Buffer (memoryStorage multer), проверяет сигнатуру, полностью
 * декодирует и перекодирует изображение, удаляя исходные EXIF/GPS и ориентацию.
 */
async function processImage(inputBuffer, options = {}) {
  const originalFormat = detectImageFormat(inputBuffer);
  if (!originalFormat) {
    throw new HttpError(400, "Файл не является допустимым изображением JPEG, PNG или WebP", "INVALID_IMAGE");
  }

  const { quality, watermarkText } = normalizeOptions(options);
  const uploadsDir = options.uploadsDir || DEFAULT_UPLOADS_DIR;
  const id = randomUUID();
  const thumbPath = path.join(uploadsDir, `${id}-thumb.webp`);
  const fullPath = path.join(uploadsDir, `${id}-full.webp`);
  const createdFiles = [];

  try {
    // 1. Метаданные и .rotate() без аргументов: ориентация EXIF учитывается физически.
    // metadata() возвращает исходные размеры/ориентацию; ниже toBuffer даёт уже oriented пиксели.
    let metadata;
    let normalized;
    try {
      metadata = await sharp(inputBuffer, SHARP_INPUT_OPTIONS).rotate().metadata();
      normalized = await sharp(inputBuffer, SHARP_INPUT_OPTIONS).rotate().raw().toBuffer({ resolveWithObject: true });
    } catch (error) {
      throw new HttpError(400, "Не удалось декодировать изображение: файл повреждён или не является поддерживаемой картинкой", "INVALID_IMAGE");
    }

    const raw = normalized.data;
    const rawOptions = { width: normalized.info.width, height: normalized.info.height, channels: normalized.info.channels };
    await fs.mkdir(uploadsDir, { recursive: true });

    // 2. Превью 300×300 cover, WebP quality 75. EXIF не передаётся.
    await sharp(raw, { raw: rawOptions })
      .resize(THUMB_SIZE, THUMB_SIZE, { fit: "cover" })
      .webp({ quality: 75 })
      .toFile(thumbPath);
    createdFiles.push(thumbPath);

    // 3. Основная версия: ширина не больше 1200 px, маленькие не растягиваем.
    // Промежуточный raw того же размера позволяет узнать финальные width/height до composite.
    const resized = await sharp(raw, { raw: rawOptions })
      .resize({ width: MAX_WIDTH, withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    let mainPipeline = sharp(resized.data, {
      raw: { width: resized.info.width, height: resized.info.height, channels: resized.info.channels },
    });

    if (watermarkText) {
      // Размеры SVG гарантированно <= resized.width × resized.height.
      const svg = createWatermarkSvg(watermarkText, resized.info.width, resized.info.height);
      mainPipeline = mainPipeline.composite([{ input: svg, gravity: "southeast" }]);
    }

    const fullInfo = await mainPipeline.webp({ quality }).toFile(fullPath);
    createdFiles.push(fullPath);
    const [thumbStats, fullStats] = await Promise.all([fs.stat(thumbPath), fs.stat(fullPath)]);
    const originalSize = inputBuffer.length;
    const finalSize = fullStats.size;
    const compressionPercent = Number((((originalSize - finalSize) / originalSize) * 100).toFixed(1));
    const originalWidth = metadata.width;
    const originalHeight = metadata.height;
    const autoRotated = [5, 6, 7, 8].includes(metadata.orientation);

    return {
      id,
      originalFormat,
      originalSize,
      finalSize,
      thumbSize: thumbStats.size,
      compressionPercent,
      width: fullInfo.width,
      height: fullInfo.height,
      sourceWidth: normalized.info.width,
      sourceHeight: normalized.info.height,
      originalWidth,
      originalHeight,
      autoRotated,
      quality,
      watermarkText: watermarkText || null,
      createdAt: new Date().toISOString(),
      thumbUrl: `/uploads/${id}-thumb.webp`,
      fullUrl: `/uploads/${id}-full.webp`,
    };
  } catch (error) {
    // Если запись full не удалась после thumb — не оставляем осиротевший файл.
    await Promise.all(createdFiles.map(removeQuietly));
    throw error;
  }
}

module.exports = {
  DEFAULT_UPLOADS_DIR,
  DEFAULT_QUALITY,
  MIN_QUALITY,
  MAX_QUALITY,
  MAX_WATERMARK_LENGTH,
  THUMB_SIZE,
  MAX_WIDTH,
  escapeXml,
  normalizeOptions,
  createWatermarkSvg,
  processImage,
};
