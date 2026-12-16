"use strict";

/**
 * Определяет реальный формат растрового изображения по первым байтам.
 * Не доверяет расширению, originalname или Content-Type от клиента.
 * @param {unknown} buffer
 * @returns {"jpeg"|"png"|"webp"|null}
 */
function detectImageFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpeg";

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((byte, index) => buffer[index] === byte)) return "png";

  // WebP — это RIFF-контейнер. Проверяем оба тега: RIFF в 0..3 и WEBP в 8..11.
  // WAV (RIFF....WAVE) и AVI (RIFF....AVI ) поэтому не пройдут проверку.
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }

  return null;
}

module.exports = { detectImageFormat };
