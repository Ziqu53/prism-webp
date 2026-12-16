"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

/**
 * Реестр хранится в uploads/manifest.json (новые записи первыми).
 * Изменения выполняются последовательно в одном процессе и пишутся атомарно:
 * временный файл → rename, чтобы читатель не увидел наполовину записанный JSON.
 */
function createImageRegistry(uploadsDir) {
  const manifestPath = path.join(uploadsDir, "manifest.json");
  let tail = Promise.resolve();

  function enqueue(task) {
    const result = tail.then(task, task);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async function readList() {
    try {
      const raw = await fs.readFile(manifestPath, "utf8");
      const data = JSON.parse(raw);
      if (!Array.isArray(data)) throw new Error("uploads/manifest.json должен содержать JSON-массив");
      return data;
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  async function writeList(list) {
    await fs.mkdir(uploadsDir, { recursive: true });
    const temporary = path.join(uploadsDir, `.manifest-${process.pid}-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, `${JSON.stringify(list, null, 2)}\n`, "utf8");
      await fs.rename(temporary, manifestPath);
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
  }

  return {
    manifestPath,
    list() {
      return enqueue(async () => {
        const list = await readList();
        return list.map((record) => ({ ...record }));
      });
    },
    add(record) {
      return enqueue(async () => {
        const list = await readList();
        list.unshift(record);
        await writeList(list);
        return { ...record };
      });
    },
    remove(id) {
      return enqueue(async () => {
        const list = await readList();
        const index = list.findIndex((record) => record.id === id);
        if (index === -1) return null;
        const [removed] = list.splice(index, 1);
        await writeList(list);
        return { ...removed };
      });
    },
  };
}

module.exports = { createImageRegistry };
