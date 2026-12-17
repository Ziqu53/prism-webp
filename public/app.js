"use strict";

(() => {
  const uploadForm = document.getElementById("uploadForm");
  const fileInput = document.getElementById("fileInput");
  const dropzone = document.getElementById("dropzone");
  const dropIdle = document.getElementById("dropIdle");
  const filePicked = document.getElementById("filePicked");
  const filePreview = document.getElementById("filePreview");
  const fileName = document.getElementById("fileName");
  const fileSize = document.getElementById("fileSize");
  const changeFile = document.getElementById("changeFile");
  const watermarkInput = document.getElementById("watermarkInput");
  const qualityInput = document.getElementById("qualityInput");
  const qualityValue = document.getElementById("qualityValue");
  const uploadButton = document.getElementById("uploadButton");
  const uploadButtonText = document.getElementById("uploadButtonText");
  const uploadError = document.getElementById("uploadError");
  const errorTitle = document.getElementById("errorTitle");
  const errorText = document.getElementById("errorText");
  const uploadSuccess = document.getElementById("uploadSuccess");
  const successText = document.getElementById("successText");
  const gallery = document.getElementById("gallery");
  const galleryCount = document.getElementById("galleryCount");
  const galleryMessage = document.getElementById("galleryMessage");

  const formatFilter = document.getElementById("format");
  const help = document.getElementById("help");
  const counter = document.getElementById("length");
  document.getElementById("helpButton").addEventListener("click", () => help.showModal());
  watermarkInput.addEventListener("input", () => {
    counter.textContent = watermarkInput.value.length + " / 30";
  });
  document.querySelectorAll("[data-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      gallery.classList.toggle("list", button.dataset.mode === "list");
      document.querySelectorAll("[data-mode]").forEach((other) =>
        other.setAttribute("aria-pressed", String(button === other))
      );
    });
  });
  formatFilter.addEventListener("change", renderGallery);

  let previewUrl = null;
  let images = [];
  let uploading = false;

  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2).replace(".", ",")} МБ`;
    if (bytes >= 1024) {
      const digits = bytes < 10 * 1024 ? 2 : 1;
      return `${(bytes / 1024).toFixed(digits).replace(".", ",")} КБ`;
    }
    return `${bytes} Б`;
  }

  function formatNumber(value) {
    return Number(value).toLocaleString("ru-RU", { maximumFractionDigits: 1 });
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setUploading(value) {
    uploading = value;
    uploadButton.disabled = value;
    for (const control of [fileInput, changeFile, watermarkInput, qualityInput]) control.disabled = value;
    uploadButtonText.textContent = value ? "Проверяем и обрабатываем…" : "Загрузить и обработать";
  }

  function hideUploadMessages() {
    uploadError.hidden = true;
    uploadSuccess.hidden = true;
  }

  function showError(title, message) {
    uploadSuccess.hidden = true;
    errorTitle.textContent = title;
    errorText.textContent = message;
    uploadError.hidden = false;
  }

  function showSuccess(message) {
    uploadError.hidden = true;
    successText.textContent = message;
    uploadSuccess.hidden = false;
  }

  function clearPreviewUrl() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }

  function clearFileSelection() {
    fileInput.value = "";
    clearPreviewUrl();
    filePreview.removeAttribute("src");
    dropzone.classList.remove("has-file");
    dropIdle.hidden = false;
    filePicked.hidden = true;
  }

  function showPickedFile(file) {
    if (!file) return;
    clearPreviewUrl();
    previewUrl = URL.createObjectURL(file);
    filePreview.hidden = false;
    filePreview.src = previewUrl;
    fileName.textContent = file.name;
    fileSize.textContent = `${formatBytes(file.size)} · ${file.type || "MIME не указан"}`;
    dropzone.classList.add("has-file");
    dropIdle.hidden = true;
    filePicked.hidden = false;
    hideUploadMessages();
  }

  fileInput.addEventListener("change", () => showPickedFile(fileInput.files[0]));
  filePreview.addEventListener("error", () => {
    filePreview.hidden = true;
  });
  changeFile.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    fileInput.click();
  });
  qualityInput.addEventListener("input", () => {
    qualityValue.textContent = qualityInput.value;
  });

  ["dragenter", "dragover"].forEach((eventName) => {
    dropzone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropzone.classList.add("dragging");
    });
  });
  ["dragleave", "drop"].forEach((eventName) => {
    dropzone.addEventListener(eventName, (event) => {
      event.preventDefault();
      dropzone.classList.remove("dragging");
    });
  });
  dropzone.addEventListener("drop", (event) => {
    if (uploading) return;
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    const transfer = new DataTransfer();
    transfer.items.add(file);
    fileInput.files = transfer.files;
    showPickedFile(file);
  });

  function buildGalleryCard(record) {
    const card = element("article", "image-card");
    card.dataset.id = record.id;

    const previewLink = element("a", "card-preview");
    previewLink.href = record.fullUrl;
    previewLink.target = "_blank";
    previewLink.rel = "noopener noreferrer";
    previewLink.setAttribute("aria-label", "Открыть полную версию изображения");
    const img = element("img");
    img.src = record.thumbUrl;
    img.alt = `WebP-превью: ${record.originalFormat.toUpperCase()} → WebP`;
    img.width = 300;
    img.height = 300;
    img.loading = "lazy";
    previewLink.append(img, element("span", "preview-hint", "Открыть полную ↗"));

    const body = element("div", "card-body");
    const top = element("div", "card-top");
    top.append(element("span", "format-badge", `${record.originalFormat.toUpperCase()} → WEBP`));
    top.append(element("span", "dimensions", `${record.width}×${record.height} px`));

    const weights = element("div", "weight-row");
    const before = element("div");
    before.append(element("span", "", "Было"), element("strong", "", formatBytes(record.originalSize)));
    const arrow = element("span", "weight-arrow", "→");
    const after = element("div");
    after.append(element("span", "", "Стало"), element("strong", "", formatBytes(record.finalSize)));
    const saving = element(
      "span",
      `saving${record.compressionPercent < 0 ? " negative" : ""}`,
      `${record.compressionPercent < 0 ? "+" : "−"}${Math.abs(record.compressionPercent).toFixed(1).replace(".", ",")}%`,
    );
    saving.title = record.compressionPercent < 0 ? "Итоговый файл больше исходного" : "Экономия размера относительно оригинала";
    weights.append(before, arrow, after, saving);

    const meta = element(
      "p",
      "card-meta",
      `WebP q${record.quality} · ${record.watermarkText ? `водяной знак «${record.watermarkText}»` : "без водяного знака"}`,
    );
    meta.title = meta.textContent;

    const actions = element("div", "card-actions");
    const view = element("a", "view-full", "Полная версия ↗");
    view.href = record.fullUrl;
    view.target = "_blank";
    view.rel = "noopener noreferrer";
    const remove = element("button", "delete-button", "Удалить");
    remove.type = "button";
    remove.addEventListener("click", () => deleteImage(record.id, remove));
    const download = element("a", "download", "Скачать");
    download.href = record.fullUrl;
    download.download = "prism-" + record.id + ".webp";
    actions.append(view, download, remove);

    body.append(top, weights, meta, actions);
    card.append(previewLink, body);
    return card;
  }

  function renderGallery() {
    const filtered = images.filter((record) =>
      !formatFilter.value || record.originalFormat === formatFilter.value
    );
    galleryCount.textContent = String(filtered.length);
    const original = filtered.reduce((sum, item) => sum + item.originalSize, 0);
    const final = filtered.reduce((sum, item) => sum + item.finalSize, 0);
    document.getElementById("sourceTotal").textContent = formatBytes(original);
    document.getElementById("webpTotal").textContent = formatBytes(final);
    document.getElementById("savingLabel").textContent = original < final ? "Увеличение" : "Экономия";
    document.getElementById("savingTotal").textContent = original
      ? formatNumber(Math.abs(100 * (original - final) / original)) + "%" : "—";
    gallery.replaceChildren();
    if (filtered.length === 0 && formatFilter.value) {
      const empty = element("div", "gallery-empty");
      const reset = element("button", "example-button", "Все форматы");
      reset.type = "button";
      reset.addEventListener("click", () => {
        formatFilter.value = "";
        renderGallery();
      });
      empty.append(element("p", "", "Изображений этого формата нет."), reset);
      gallery.append(empty);
      return;
    }
    if (images.length === 0) {
      const empty = element("div", "gallery-empty");
      const sample = element("img", "sample");
      sample.src = "/example.png";
      sample.alt = "Пример изображения — лагуна и парусник";
      const demo = element("button", "example-button", "Выбрать пример");
      demo.type = "button";
      demo.addEventListener("click", async () => {
        if (uploading) return;
        demo.disabled = true;
        const previous = fileInput.files[0];
        try {
          const response = await fetch(sample.src);
          if (!response.ok) throw new Error();
          const blob = await response.blob();
          if (uploading || previous !== fileInput.files[0]) return;
          const transfer = new DataTransfer();
          transfer.items.add(new File([blob], "lagoon.png", { type: "image/png" }));
          fileInput.files = transfer.files;
          showPickedFile(fileInput.files[0]);
          uploadButton.focus();
        } catch {
          showError("Пример недоступен", "Выберите файл с устройства.");
        } finally {
          demo.disabled = false;
        }
      });
      const copy = element("div", "example-copy");
      copy.append(element("h3", "", "Здесь появятся ваши WebP"),
        element("p", "", "Начните со своего файла или попробуйте обработать иллюстрацию «Лагуна»."), demo);
      empty.append(sample, copy);
      gallery.append(empty);
      return;
    }
    gallery.append(...filtered.map(buildGalleryCard));
  }

  async function loadGallery() {
    try {
      const response = await fetch("/api/images", { headers: { Accept: "application/json" }, cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      images = Array.isArray(data) ? data : [];
      renderGallery();
    } catch (error) {
      console.error("Не удалось загрузить галерею:", error);
      gallery.replaceChildren();
      const empty = element("div", "gallery-empty error", "Не удалось загрузить реестр изображений. Обновите страницу.");
      gallery.append(empty);
      galleryCount.textContent = "!";
    }
  }

  async function deleteImage(id, button) {
    button.disabled = true;
    button.textContent = "Удаляем…";
    galleryMessage.textContent = "";
    galleryMessage.classList.remove("error");
    try {
      const response = await fetch(`/api/images/${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      images = images.filter((record) => record.id !== id);
      renderGallery();
      galleryMessage.textContent = "Изображение удалено: запись убрана из manifest.json, оба WebP-файла удалены с диска.";
    } catch (error) {
      button.disabled = false;
      button.textContent = "Удалить";
      galleryMessage.textContent = `Не удалось удалить изображение: ${error.message}`;
      galleryMessage.classList.add("error");
    }
  }

  uploadForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (uploading) return;
    hideUploadMessages();
    galleryMessage.textContent = "";
    const file = fileInput.files[0];
    if (!file) {
      showError("Файл не выбран", "Выберите изображение на устройстве или перетащите его в область загрузки.");
      return;
    }

    const formData = new FormData();
    formData.append("image", file, file.name);
    formData.append("watermark", watermarkInput.value);
    formData.append("quality", qualityInput.value);
    setUploading(true);

    try {
      // Важно: НЕ задаём Content-Type вручную. Браузер сам добавит multipart boundary.
      const response = await fetch("/api/images", { method: "POST", body: formData });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const title = response.status === 413
          ? "Файл слишком большой · HTTP 413"
          : response.status === 400 ? "Файл отклонён · HTTP 400" : `Ошибка загрузки · HTTP ${response.status}`;
        showError(title, `${data.error || "Сервер отклонил запрос"}${data.code ? ` · ${data.code}` : ""}`);
        return;
      }

      const saving = data.compressionPercent < 0
        ? `+${Math.abs(data.compressionPercent).toFixed(1)}% к размеру`
        : `−${data.compressionPercent.toFixed(1)}% размера`;
      showSuccess(`${data.originalFormat.toUpperCase()} → WebP · ${formatBytes(data.originalSize)} → ${formatBytes(data.finalSize)} · ${saving} · ${data.width}×${data.height} px`);
      clearFileSelection();
      uploadForm.reset();
      counter.textContent = "0 / 30";
      formatFilter.value = "";
      qualityValue.textContent = qualityInput.value;
      await loadGallery();
    } catch (error) {
      console.error("Ошибка сети при загрузке:", error);
      showError("Нет связи с сервером", "Не удалось отправить изображение. Проверьте соединение и повторите попытку.");
    } finally {
      setUploading(false);
    }
  });

  loadGallery();
})();
