import { makeBox } from "./canvas.js"
import { practiceArtwork, practicePageHeight as height, practicePageWidth as width } from "./practice-art.js"

const dialogue = [
  [
    { rect: [412, 129, 132, 60], text: "Cậu thấy đèn chưa?", size: 19 },
    { rect: [350, 487, 164, 62], text: "Phải đưa chiếc đèn này tới bờ bên kia trước khi trời tối!", size: 42 },
  ],
  [
    { rect: [478, 70, 60, 170], text: "Bật đèn!", size: 16, vertical: true },
    { rect: [366, 538, 196, 60], text: "Hẹn gặp ở Lighthouse!", size: 18 },
  ],
]

async function rasterize(artwork, name) {
  const url = URL.createObjectURL(new Blob([artwork], { type: "image/svg+xml" }))
  let canvas
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    canvas.getContext("2d").drawImage(image, 0, 0)
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))
    if (blob?.type !== "image/png") throw new Error("Practice PNG encoding failed.")
    return new File([blob], name, { type: blob.type })
  } finally {
    URL.revokeObjectURL(url)
    if (canvas) canvas.width = canvas.height = 0
  }
}

/**
 * Create a fresh practice project without changing workspace state. Inject the
 * workspace image opener and releaser; the caller owns the returned pages.
 * Apply these settings only inside the isolated practice project.
 */
export async function createPracticePages({ openImage, releaseImage }) {
  const pages = []
  try {
    for (const [index, artwork] of practiceArtwork.entries()) {
      const page = await openImage(await rasterize(artwork, `nixio-practice-0${index + 1}.png`))
      pages.push(page)
      for (const { rect: [x, y, w, h], text, size, vertical } of dialogue[index]) {
        const box = makeBox(page, { x: x / width, y: y / height, w: w / width, h: h / height }, text)
        page.boxes.push({ ...box, size, fill: false, ...(vertical && { vertical }) })
      }
    }
    return {
      pages,
      settings: {
        "source-language": "English",
        "target-language": "Vietnamese",
        "translation-glossary": "Lighthouse = Hải đăng",
      },
    }
  } catch (error) {
    for (const page of pages) releaseImage(page)
    throw error
  }
}
