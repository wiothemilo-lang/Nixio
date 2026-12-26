package provider

import (
	"errors"
	"strings"
	"testing"
)

func TestOpenAISSEAssemblerMultiIndexInterleavedFragments(t *testing.T) {
	asm := newOpenAIStreamAssembler()
	chunks := []string{
		`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_0","type":"function","function":{"name":"update_","arguments":"{\"boxId\":"}}]}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_1","type":"function","function":{"name":"list_boxes","arguments":"{}"}}]}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"box","arguments":"\"b1\",\"text\":\"Xin chào\"}"}}]}}]}`,
		`{"choices":[{"finish_reason":"tool_calls","delta":{}}],"usage":{"prompt_tokens":42,"completion_tokens":19,"total_tokens":61}}`,
	}
	for _, ch := range chunks {
		if err := asm.consume(SSEEvent{Data: ch}, nil); err != nil {
			t.Fatal(err)
		}
	}
	reply, err := asm.finalize()
	if err != nil {
		t.Fatal(err)
	}
	if len(reply.ToolCalls) != 2 {
		t.Fatalf("expected 2 assembled tool calls, got %d", len(reply.ToolCalls))
	}
	if reply.ToolCalls[0].Name != "update_box" || reply.ToolCalls[0].Args["text"] != "Xin chào" {
		t.Fatalf("tool 0 assembly mismatch: %+v", reply.ToolCalls[0])
	}
	if reply.ToolCalls[1].Name != "list_boxes" {
		t.Fatalf("tool 1 assembly mismatch: %+v", reply.ToolCalls[1])
	}
	if !reply.HasUsage || reply.Usage.TotalTokens != 61 {
		t.Fatalf("expected terminal usage 61, got %+v", reply.Usage)
	}
}

func TestOpenAISSEAssemblerUnicodeSplitAcrossChunks(t *testing.T) {
	asm := newOpenAIStreamAssembler()
	// Split a Vietnamese + Japanese string across three separate JSON delta chunks
	chunks := []string{
		`{"choices":[{"delta":{"content":"Xin "}}]}`,
		`{"choices":[{"delta":{"content":"chào 日本語 "}}]}`,
		`{"choices":[{"delta":{"content":"🎌!"},"finish_reason":"stop"}]}`,
	}
	var streamed strings.Builder
	for _, ch := range chunks {
		if err := asm.consume(SSEEvent{Data: ch}, func(txt, _ string) {
			streamed.WriteString(txt)
		}); err != nil {
			t.Fatal(err)
		}
	}
	reply, err := asm.finalize()
	if err != nil {
		t.Fatal(err)
	}
	want := "Xin chào 日本語 🎌!"
	if reply.Text != want || streamed.String() != want {
		t.Fatalf("expected %q, got reply=%q streamed=%q", want, reply.Text, streamed.String())
	}
}

func TestOpenAISSEAssemblerEmptyStreamAndCorruptJSONChunks(t *testing.T) {
	asm := newOpenAIStreamAssembler()
	if err := asm.consume(SSEEvent{Data: "{not valid json"}, nil); err == nil {
		t.Fatalf("expected error on corrupt JSON SSE chunk")
	}
	// Streamed JSON null tool arguments must be flagged with ArgsError and non-nil map!
	nullAsm := newOpenAIStreamAssembler()
	_ = nullAsm.consume(SSEEvent{
		Data: `{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_null","function":{"name":"update_box","arguments":"null"}}]},"finish_reason":"tool_calls"}]}`,
	}, nil)
	nullRep, err := nullAsm.finalize()
	if err != nil || len(nullRep.ToolCalls) != 1 || nullRep.ToolCalls[0].ArgsError == "" || nullRep.ToolCalls[0].Args == nil {
		t.Fatalf("expected null tool args flagged with ArgsError and non-nil map, got %+v err=%v", nullRep.ToolCalls, err)
	}

	empty := newOpenAIStreamAssembler()
	reply, err := empty.finalize()
	if err != nil {
		t.Fatalf("empty stream without tool calls should finalize cleanly: %v", err)
	}
	if reply.Text != "" || len(reply.ToolCalls) != 0 {
		t.Fatalf("expected empty reply, got %+v", reply)
	}
}

func TestOpenAISSEAssemblerTruncatedToolCallExecutesZeroTools(t *testing.T) {
	asm := newOpenAIStreamAssembler()
	_ = asm.consume(SSEEvent{
		Data: `{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"delete_box","arguments":"{\"boxId\":\"b1\""}}]}}]}`,
	}, nil)
	// Abrupt EOF with no finish_reason!
	reply, err := asm.finalize()
	if !errors.Is(err, ErrStreamTruncated) {
		t.Fatalf("expected ErrStreamTruncated, got %v", err)
	}
	if len(reply.ToolCalls) != 0 {
		t.Fatalf("truncated stream must return 0 executable tool calls")
	}
}

// FuzzOpenAISSEAssembler verifies malformed/arbitrary SSE chunks never panic or hang (Section X.3).
func FuzzOpenAISSEAssembler(f *testing.F) {
	f.Add(`{"choices":[{"index":0,"delta":{"content":"Xin chào"}}]}`)
	f.Add(`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"update_box","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`)
	f.Add(`{bad json`)
	f.Fuzz(func(t *testing.T, data string) {
		asm := newOpenAIStreamAssembler()
		_ = asm.consume(SSEEvent{Data: data}, nil)
		_, _ = asm.finalize()
	})
}
