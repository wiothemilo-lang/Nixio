package agent

import (
	"sort"

	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

// CompileToolSchema compiles a canonical ToolSpec's ParamRule map into a provider-compatible JSON Schema (H03).
// OpenAI & Anthropic receive closed schemas (additionalProperties: false); Gemini receives the supported OpenAPI subset.
func CompileToolSchema(spec ToolSpec, prov provider.ProviderID) map[string]any {
	props := make(map[string]any, len(spec.Params))
	var required []string

	names := make([]string, 0, len(spec.Params))
	for k := range spec.Params {
		names = append(names, k)
	}
	sort.Strings(names)

	for _, name := range names {
		rule := spec.Params[name]
		t := rule.Type
		if t == "" {
			t = "string"
		}
		prop := map[string]any{"type": t}
		if len(rule.Enum) > 0 {
			prop["enum"] = append([]string(nil), rule.Enum...)
		}
		if rule.Min != nil && (t == "number" || t == "integer") {
			prop["minimum"] = *rule.Min
		}
		if rule.Max != nil && (t == "number" || t == "integer") {
			prop["maximum"] = *rule.Max
		}
		if rule.MaxLen > 0 && t == "string" && prov != provider.ProviderGemini {
			prop["maxLength"] = rule.MaxLen
		}
		if t == "array" {
			prop["items"] = map[string]any{"type": "string"}
		}
		props[name] = prop
		if rule.Required {
			required = append(required, name)
		}
	}

	schema := map[string]any{
		"type":       "object",
		"properties": props,
	}
	if len(required) > 0 {
		schema["required"] = required
	}
	if prov != provider.ProviderGemini {
		schema["additionalProperties"] = false
	}
	return schema
}

// CompileOpenAITools preserves the public tool schema helper.
func CompileOpenAITools(defs []map[string]any) []map[string]any {
	return provider.CompileOpenAITools(defs)
}

// CompileGeminiTools preserves the public tool schema helper.
func CompileGeminiTools(defs []map[string]any) []map[string]any {
	return provider.CompileGeminiTools(defs)
}

// CompileAnthropicTools preserves the public tool schema helper.
func CompileAnthropicTools(defs []map[string]any) []map[string]any {
	return provider.CompileAnthropicTools(defs)
}
