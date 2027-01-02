package ui

import (
	"context"
	"path/filepath"
	"runtime"
	"slices"
	"syscall"
	"unicode/utf16"
	"unsafe"

	"gioui.org/app"
)

func nativeDialogOwner(e app.ViewEvent) uintptr {
	if win, ok := e.(app.Win32ViewEvent); ok {
		return win.HWND
	}
	return 0
}

// Keep the pointer fields typed: the Win32 dialog can run a nested message
// loop and trigger collections before it returns its UTF-16 selection.
type openFileName struct {
	size                           uint32
	owner, instance                uintptr
	filter, custom                 *uint16
	customSize, index              uint32
	file                           *uint16
	fileSize                       uint32
	fileTitle                      *uint16
	fileTitleSize                  uint32
	initialDir, title              *uint16
	flags                          uint32
	offset, extensionOffset        uint16
	defaultExtension               *uint16
	data, hook, template, reserved uintptr
	reservedSize, flagsEx          uint32
}

func dialogSelections(buf []uint16) ([]string, error) {
	var parts []string
	for {
		n := slices.Index(buf, uint16(0))
		if n < 0 {
			return nil, errFileDialog
		}
		if n == 0 {
			break
		}
		name := syscall.UTF16ToString(buf[:n])
		if len(parts) > 0 && (!filepath.IsLocal(name) || filepath.Base(name) != name || name == ".") {
			return nil, errFileDialog
		}
		parts = append(parts, name)
		buf = buf[n+1:]
	}
	if len(parts) == 0 || !filepath.IsAbs(parts[0]) {
		return nil, errFileDialog
	}
	if len(parts) == 1 {
		return parts, nil
	}
	for i := 1; i < len(parts); i++ {
		parts[i] = filepath.Join(parts[0], parts[i])
	}
	return parts[1:], nil
}

func pickNativeFiles(ctx context.Context, opts fileDialogOptions) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if opts.owner == 0 {
		return nil, errFileDialog
	}
	const (
		noChangeDir     = 0x8
		fileMustExist   = 0x1000
		pathMustExist   = 0x800
		explorer        = 0x80000
		multiSelect     = 0x200
		noRecent        = 0x2000000
		overwritePrompt = 0x2
		selectionUnits  = 65536
	)
	// Load the system copy explicitly. Do not look up a library next to the
	// user's working files or change the process-wide current directory.
	var system [syscall.MAX_PATH]uint16
	getSystemDir := syscall.NewLazyDLL("kernel32.dll").NewProc("GetSystemDirectoryW")
	n, _, _ := getSystemDir.Call(uintptr(unsafe.Pointer(&system[0])), uintptr(len(system)))
	if n == 0 || n >= uintptr(len(system)) {
		return nil, errFileDialog
	}
	dll, err := syscall.LoadDLL(filepath.Join(syscall.UTF16ToString(system[:]), "comdlg32.dll"))
	if err != nil {
		return nil, errFileDialog
	}
	defer dll.Release()
	proc := "GetOpenFileNameW"
	flags := uint32(noChangeDir | pathMustExist | explorer | noRecent)
	if opts.save {
		proc = "GetSaveFileNameW"
		flags |= overwritePrompt
	} else {
		flags |= fileMustExist
		if opts.multiple {
			flags |= multiSelect
		}
	}
	choose, err := dll.FindProc(proc)
	if err != nil {
		return nil, errFileDialog
	}
	lastError, err := dll.FindProc("CommDlgExtendedError")
	if err != nil {
		return nil, errFileDialog
	}
	buf := make([]uint16, selectionUnits)
	filter := utf16.Encode([]rune(opts.title + "\x00" + opts.pattern + "\x00\x00"))
	title, err := syscall.UTF16PtrFromString(opts.title)
	if err != nil {
		return nil, errFileDialog
	}
	entry := openFileName{owner: opts.owner, flags: flags, index: 1, filter: &filter[0], file: &buf[0], fileSize: uint32(len(buf)), title: title}
	entry.size = uint32(unsafe.Sizeof(entry))
	if opts.extension != "" {
		entry.defaultExtension, err = syscall.UTF16PtrFromString(opts.extension)
		if err != nil {
			return nil, errFileDialog
		}
	}
	// CommDlgExtendedError is local to the OS thread making the call.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ok, _, _ := choose.Call(uintptr(unsafe.Pointer(&entry)))
	runtime.KeepAlive(entry)
	if ok == 0 {
		code, _, _ := lastError.Call()
		if code == 0 {
			return nil, context.Canceled
		}
		return nil, errFileDialog
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return dialogSelections(buf)
}
