import { writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"

const root = fileURLToPath(new URL("..", import.meta.url))
const source = path.join(root, "desktop/assets/icon-source.png")

function png(size) {
  const result = spawnSync("magick", [source, "-resize", size + "x" + size, "-strip", "PNG32:-"], {
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.toString())
  return result.stdout
}

const sizes = [16, 32, 48, 64, 128, 256, 512, 1024]
const images = new Map(sizes.map((size) => [size, png(size)]))
writeFileSync(path.join(root, "desktop/assets/icon.png"), images.get(512))
writeFileSync(path.join(root, "public/assets/nixio-icon.png"), images.get(256))

const windowsSizes = sizes.filter((size) => size <= 256)
const header = Buffer.alloc(6 + windowsSizes.length * 16)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(windowsSizes.length, 4)
let offset = header.length
windowsSizes.forEach((size, index) => {
  const entry = 6 + index * 16
  const data = images.get(size)
  header[entry] = size === 256 ? 0 : size
  header[entry + 1] = header[entry]
  header.writeUInt16LE(1, entry + 4)
  header.writeUInt16LE(32, entry + 6)
  header.writeUInt32LE(data.length, entry + 8)
  header.writeUInt32LE(offset, entry + 12)
  offset += data.length
})
writeFileSync(path.join(root, "desktop/assets/icon.ico"), Buffer.concat([header, ...windowsSizes.map((size) => images.get(size))]))

const macTypes = new Map([[16, "icp4"], [32, "icp5"], [64, "icp6"], [128, "ic07"], [256, "ic08"], [512, "ic09"], [1024, "ic10"]])
const chunks = [...macTypes].map(([size, type]) => {
  const bytes = images.get(size)
  const chunk = Buffer.alloc(8)
  chunk.write(type)
  chunk.writeUInt32BE(bytes.length + 8, 4)
  return Buffer.concat([chunk, bytes])
})
const macHeader = Buffer.alloc(8)
macHeader.write("icns")
macHeader.writeUInt32BE(8 + chunks.reduce((total, chunk) => total + chunk.length, 0), 4)
writeFileSync(path.join(root, "desktop/assets/icon.icns"), Buffer.concat([macHeader, ...chunks]))
console.log("Generated PNG, ICO and ICNS icons from the Nixio source artwork.")
