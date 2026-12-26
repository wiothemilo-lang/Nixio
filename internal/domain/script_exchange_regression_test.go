package domain

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
)

func TestScriptCSVQuotedFields(t *testing.T) {
	for _, tc := range []struct {
		name, csv string
		want      [][]string
	}{
		{"BOM and CRLF", "\uFEFFa,b\r\nc,d\r\n", [][]string{{"a", "b"}, {"c", "d"}}},
		{"quoted separator", `"a,b",c`, [][]string{{"a,b", "c"}}},
		{"escaped quote", `"a""b",c`, [][]string{{`a"b`, "c"}}},
		{"quoted line break", "\"a\r\nb\",c", [][]string{{"a\r\nb", "c"}}},
		{"empty quoted field", `a,""`, [][]string{{"a", ""}}},
		{"trailing comma", "a,", [][]string{{"a", ""}}},
		{"spaces inside quotes", `" a ",b`, [][]string{{" a ", "b"}}},
		{"spreadsheet padding", "\"a\" \t,b", [][]string{{"a", "b"}}},
		{"padding before end", "\"a\"  ", [][]string{{"a"}}},
		{"data after closing quote", `"a"x,b`, nil},
		{"data after padded closing quote", `"a" x,b`, nil},
		{"quote inside unquoted text", `a"b,c`, nil},
		{"unterminated quote", `"a,b`, nil},
		{"column limit", "a,b,c,d", nil},
		{"row limit", "a\nb\nc\nd", nil},
		{"Unicode cell limit", "猫猫猫猫猫", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParseCSVStrict(tc.csv, 3, 3, 4)
			if tc.want == nil {
				if !errors.Is(err, ErrInvalidScript) {
					t.Fatalf("accepted malformed or oversized CSV: %q, %v", got, err)
				}
				return
			}
			if err != nil || !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("parsed %q, %v; expected %q", got, err, tc.want)
			}
		})
	}
}

func TestDialogueExchangePreservesTextAndMetadata(t *testing.T) {
	for _, tc := range []struct {
		name, line string
	}{
		{"Vietnamese combining marks", "Tie\u0302\u0301ng Vie\u0323\u0302t"},
		{"Japanese punctuation", "「ありがとう！」"},
		{"comma and quotes", `She said, "yes."`},
		{"multiline dialogue", "one\r\ntwo\nthree"},
		{"formula equals", "=1+1"},
		{"formula with whitespace", "  +1"},
		{"leading apostrophe", "'a"},
		{"at sign", "@speaker"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const project = "73df6b6b-b2ec-4b51-a28f-d8687bdf0a6a"
			const page = "ae92d4cf-0d6d-4fc1-8cb9-fc370dea892a"
			const box = "61f8bfb3-1070-485d-bd87-09cfaa714585"
			row := ScriptRow{ID: box, Page: page, Order: 1, Source: "原文", Base: "previous", Text: tc.line, Speaker: "Linh", Status: "translated", Notes: "review, please"}
			row.Revision = ScriptRowRevision(row)
			doc := ScriptDoc{Version: 1, Project: project, Rows: []ScriptRow{row}}
			csv, err := ExportScriptCSV(doc)
			if err != nil {
				t.Fatal(err)
			}
			data, err := json.Marshal(doc)
			if err != nil {
				t.Fatal(err)
			}
			for _, format := range []struct {
				isCSV bool
				raw   string
			}{{true, csv}, {false, string(data)}} {
				got, err := ParseScript("\uFEFF"+format.raw, format.isCSV)
				if err != nil || !reflect.DeepEqual(got, doc) {
					t.Fatalf("CSV=%t round trip: %+v, %v", format.isCSV, got, err)
				}
			}
		})
	}
}
