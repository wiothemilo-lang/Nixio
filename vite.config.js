import { defineConfig } from "vite"

export default defineConfig({
  base: "./",
  // Benchmarks and locally provisioned SDKs can contain thousands of files.
  // None of these generated trees participates in renderer hot reload.
  server: { watch: { ignored: ["**/artifacts/**", "**/desktop-dist/**", "**/native/bin/**", "**/native/obj/**"] } },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "agent",
              test: /[\\/]src[\\/](?:agent-|tool-registry|token-accounting|web-search|controllers[\\/](?:chat|replay|usage))/,
            },
            {
              name: "providers",
              test: /[\\/]src[\\/](?:provider-|gemini|openai-compat|credential-settings|llm-|translation|terminology-graph|incremental-translation|controllers[\\/]translation)/,
            },
            {
              name: "locales",
              test: /[\\/]locales[\\/]/,
            },
          ],
        },
      },
    },
  },
})
