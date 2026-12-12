import path from "node:path"
import { build } from "vite"

// Replace the development re-export in the staged app because the packager excludes src/.
export async function bundleModelConfig({ buildPath }) {
  await build({
    configFile: false,
    publicDir: false,
    logLevel: "warn",
    build: {
      outDir: path.join(buildPath, "desktop"),
      emptyOutDir: false,
      lib: {
        entry: path.resolve(import.meta.dirname, "../../desktop/model-config-core.mjs"),
        formats: ["es"],
        fileName: () => "model-config-core.mjs",
      },
    },
  })
}
