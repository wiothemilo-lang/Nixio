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

// CompileOpenAITools converts generic tool definitions into OpenAI chat.completions function tool entries.
func CompileOpenAITools(defs []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, len(defs))
	for _, td := range defs {
		out = append(out, map[string]any{
			"type":     "function",
			"function": td,
		})
	}
	return out
}

// CompileGeminiTools strips fields rejected by Gemini's functionDeclarations schema (e.g. additionalProperties, maxLength).
func CompileGeminiTools(defs []map[string]any) []map[string]any {
	decls := make([]map[string]any, 0, len(defs))
	for _, td := range defs {
		cp := map[string]any{
			"name":        td["name"],
			"description": td["description"],
		}
		if params, ok := td["parameters"].(map[string]any); ok {
			cp["parameters"] = sanitizeGeminiSchema(params)
		}
		decls = append(decls, cp)
	}
	return []map[string]any{{"functionDeclarations": decls}}
}

func sanitizeGeminiSchema(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		if k == "additionalProperties" || k == "maxLength" {
			continue
		}
		if k == "properties" {
			if pm, ok := v.(map[string]any); ok {
				np := make(map[string]any, len(pm))
				for pk, pv := range pm {
					if pvm, ok := pv.(map[string]any); ok {
						np[pk] = sanitizeGeminiSchema(pvm)
					} else {
						np[pk] = pv
					}
				}
				out[k] = np
				continue
			}
		}
		out[k] = v
	}
	return out
}

// CompileAnthropicTools converts generic tool definitions into Anthropic Messages API tool definitions (`input_schema`).
func CompileAnthropicTools(defs []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, len(defs))
	for _, td := range defs {
		params, _ := td["parameters"].(map[string]any)
		if params == nil {
			params = map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false}
		}
		out = append(out, map[string]any{
			"name":         td["name"],
			"description":  td["description"],
			"input_schema": params,
		})
	}
	return out
}
