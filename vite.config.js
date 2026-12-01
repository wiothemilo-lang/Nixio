import { defineConfig } from "vite"

export default defineConfig({
  base: "./",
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
