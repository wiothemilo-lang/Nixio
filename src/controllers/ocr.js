import { defaultTranslate } from "../i18n.js"
import { imagePixels, runNativeTask } from "../native.js"
import { makeBox } from "../canvas.js"
import { overlapScore, toCoordinates, toRectangle } from "../placement.js"
import { groupOcrLines, mapOcrBox } from "../ocr.js"
import { announce } from "../live-region.js"

export function setupOcr({
  state,
  byId,
  status,
  checkpoint,
  renderPages,
  render,
  selectedPage,
  selectedBox,
  projectBusy,
  notifyOverflowIfAny,
  t = defaultTranslate,
}) {
  let review
  const dialog = byId("ocr-review")

  function panelSettings() {
    return {
      scale: Number(byId("ocr-scale").value),
      denoise: byId("ocr-denoise").checked,
      language: byId("local-ocr-language").value,
      psm: Number(byId("local-ocr-layout").value),
      rotation: Number(byId("ocr-rotation").value),
      direction: byId("direction").value,
      group: byId("ocr-group").checked,
    }
  }

  // The panel and the agent read text through this one native pipeline, so both see the same lines.
  async function recognize(page, region, settings) {
    const sample = imagePixels(page.image, region)
    const { result } = await runNativeTask("ocr", {
      width: sample.width,
      height: sample.height,
      scale: settings.scale,
      denoise: settings.denoise,
      language: settings.language,
      psm: settings.psm,
      rotation: settings.rotation,
    }, sample.pixels)
    const lines = result.lines.map((line) => ({ ...line, box: mapOcrBox(line.box, sample, page.image) }))
    return groupOcrLines(lines, { vertical: settings.psm === 5, direction: settings.direction, group: settings.group })
  }

  // The agent gets lines only; placing them goes through its reviewed write tools, never a direct apply.
  async function recognizeForAgent({ page, region = null, language = "", psm = null } = {}) {
    const languages = [...(byId("local-ocr-language").options ?? [])].map((option) => option.value)
    if (!languages.length) throw new Error("OCR_UNAVAILABLE")
    if (language && !languages.includes(language)) throw new Error("OCR_LANGUAGE_UNAVAILABLE")
    if (!page?.image || projectBusy()) throw new Error("OCR_BUSY")
    const settings = { ...panelSettings(), ...(language && { language }), ...(psm !== null && { psm }) }
    if (!settings.language) settings.language = languages[0]
    state.processingNative = true
    renderPages()
    try {
      return { language: settings.language, psm: settings.psm, lines: await recognize(page, region, settings) }
    } finally {
      state.processingNative = false
      render()
    }
  }

  async function localProcessing(preview) {
    const page = selectedPage()
    if (!page || projectBusy()) return
    const crop = byId("ocr-crop").checked ? selectedBox() : null
    if (byId("ocr-crop").checked && !crop)
      return status(t("status.ocr.needCrop"), true)
    const projectId = state.projectId
    const sourceImage = page.image
    state.processingNative = true
    renderPages()
    status(preview ? t("status.ocr.preprocessing") : t("status.ocr.recognizing"))
    try {
      const settings = panelSettings()
      if (preview) {
        const sample = imagePixels(page.image, crop)
        const { result, data } = await runNativeTask("preprocess", {
          width: sample.width,
          height: sample.height,
          scale: settings.scale,
          denoise: settings.denoise,
          language: settings.language,
          psm: settings.psm,
          rotation: settings.rotation,
        }, sample.pixels)
        if (state.projectId !== projectId || selectedPage() !== page || page.image !== sourceImage) return
        const canvas = byId("ocr-preview-canvas")
        canvas.width = result.width
        canvas.height = result.height
        canvas
          .getContext("2d")
          .putImageData(
            new ImageData(
              new Uint8ClampedArray(data),
              result.width,
              result.height,
            ),
            0,
            0,
          )
        byId("ocr-preview").showModal()
        status(t("status.ocr.previewReady"))
        // Nixio #107: the modal makes the status line inert, so the result is announced separately.
        announce("Đã tạo ảnh tiền xử lý OCR.")
      } else {
        const lines = await recognize(page, crop, settings)
        if (state.projectId !== projectId || selectedPage() !== page || page.image !== sourceImage) return
        review = { page, lines }
        byId("ocr-review-lines").replaceChildren(
          ...review.lines.map((line, index) => {
            const row = document.createElement("label")
            row.className = "field"
            row.textContent =
              "Vùng " +
              (index + 1) +
              " · độ tin cậy " +
              Math.round(line.confidence) +
              "%"
            const text = document.createElement("textarea")
            text.value = line.text
            text.rows = 3
            text.oninput = () => {
              line.text = text.value
            }
            const thumbnail = document.createElement("canvas")
            const [left, top, right, bottom] = line.box
            const width = ((right - left) / 1000) * page.image.naturalWidth
            const height = ((bottom - top) / 1000) * page.image.naturalHeight
            const ratio = Math.min(1, 320 / width, 120 / height)
            thumbnail.width = Math.max(1, Math.round(width * ratio))
            thumbnail.height = Math.max(1, Math.round(height * ratio))
            thumbnail.setAttribute("aria-label", "Ảnh vùng OCR " + (index + 1))
            thumbnail
              .getContext("2d")
              .drawImage(
                page.image,
                (left / 1000) * page.image.naturalWidth,
                (top / 1000) * page.image.naturalHeight,
                width,
                height,
                0,
                0,
                thumbnail.width,
                thumbnail.height,
              )
            row.append(thumbnail, text)
            return row
          }),
        )
        byId("ocr-review-summary").textContent = review.lines.length
          ? "Sửa nội dung trước khi đặt. Xóa nội dung để bỏ qua vùng."
          : "Không tìm được chữ trong vùng này."
        dialog.showModal()
        // Nixio #107: the review dialog takes the rest of the page inert, so the count is announced
        // here instead of only on the status line behind the dialog.
        announce(
          review.lines.length
            ? `Đã nhận dạng ${review.lines.length} vùng chữ trên máy. Sửa nội dung trước khi đặt lên trang.`
            : "Không tìm thấy chữ trong vùng này.",
        )
      }
    } catch (error) {
      status(error.message, true)
    } finally {
      state.processingNative = false
      render()
    }
  }

  byId("apply-ocr").onclick = () => {
    if (!review || projectBusy() || !state.pages.includes(review.page)) return
    const nonEmpty = []
    for (const line of review.lines) {
      line.text = line.text.trim()
      if (line.text) nonEmpty.push(line)
    }
    if (nonEmpty.length) {
      checkpoint(undefined, { label: `Đặt ${nonEmpty.length} dòng OCR lên trang`, kind: "ocr" })
    }
    let applied = 0
    for (const line of nonEmpty) {
      const overlapping = review.page.boxes.find(
        (box) => overlapScore(toCoordinates(box), line.box) > 0.5,
      )
      if (overlapping) {
        if (
          overlapping.text !== line.text &&
          !review.page.unplaced.some((item) => item.text === line.text)
        )
          review.page.unplaced.push(line)
      } else {
        const box = makeBox(review.page, toRectangle(line.box), line.text, state.defaultFont)
        box.fill = false
        review.page.boxes.push(box)
      }
      applied++
    }
    const appliedPage = review.page
    dialog.close()
    render()
    status(
      `Đã áp dụng ${applied} vùng OCR. Vùng chồng khung có sẵn được đưa vào Chưa đặt.`,
    )
    if (applied > 0) notifyOverflowIfAny?.(appliedPage, "sau khi áp dụng OCR")
  }
  byId("cancel-ocr").onclick = () => dialog.close()
  dialog.addEventListener("close", () => {
    review = null
  })
  byId("preview-ocr").onclick = () => localProcessing(true)
  byId("run-local-ocr").onclick = () => localProcessing(false)
  return { recognize: recognizeForAgent }
}
