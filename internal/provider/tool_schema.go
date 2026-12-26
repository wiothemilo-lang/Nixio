package provider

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
