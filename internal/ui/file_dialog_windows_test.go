package ui

import (
	"reflect"
	"testing"
	"unicode/utf16"
	"unsafe"

	"gioui.org/app"
)

func TestWindowsFileDialogPreservesUnicodeAndRejectsUnsafeNames(t *testing.T) {
	if nativeDialogOwner(app.Win32ViewEvent{HWND: 17}) != 17 || nativeDialogOwner(app.Win32ViewEvent{}) != 0 {
		t.Fatal("invalid dialog owner")
	}
	if got := unsafe.Sizeof(openFileName{}); (unsafe.Sizeof(uintptr(0)) == 8 && got != 152) || (unsafe.Sizeof(uintptr(0)) == 4 && got != 88) {
		t.Fatalf("OPENFILENAMEW layout: %d", got)
	}
	for _, tc := range []struct {
		input string
		want  []string
	}{
		{"C:\\my chapter\\１２ 猫.zip\x00\x00", []string{`C:\my chapter\１２ 猫.zip`}},
		{"C:\\my chapter\x00Đẹp.png\x00表紙.jpg\x00\x00", []string{`C:\my chapter\Đẹp.png`, `C:\my chapter\表紙.jpg`}},
		{"C:\\pages\x00..\\other.png\x00\x00", nil},
		{"C:\\pages\x00D:\\other.png\x00\x00", nil},
		{"C:\\pages\x00dangling.png", nil},
		{"relative.png\x00\x00", nil},
		{"\x00\x00", nil},
	} {
		got, err := dialogSelections(utf16.Encode([]rune(tc.input)))
		if (err != nil) != (tc.want == nil) || !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("selection %q = %#v, %v", tc.input, got, err)
		}
	}
}
