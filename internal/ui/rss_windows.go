package ui

import (
	"syscall"
	"unsafe"
)

var processMemoryInfo = syscall.NewLazyDLL("kernel32.dll").NewProc("K32GetProcessMemoryInfo")

// The current working set includes shared pages. It does not include the
// separate C# process, its children or GPU allocations.
func readProcessRssMiB() float64 {
	var info struct {
		Size, PageFaults                                                                             uint32
		PeakWorkingSet, WorkingSet, PeakPaged, Paged, PeakNonpaged, Nonpaged, PageFile, PeakPageFile uintptr
	}
	h, err := syscall.GetCurrentProcess()
	if err != nil || processMemoryInfo.Find() != nil {
		return 0
	}
	info.Size = uint32(unsafe.Sizeof(info))
	ok, _, _ := processMemoryInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&info)), uintptr(info.Size))
	if ok == 0 {
		return 0
	}
	return float64(info.WorkingSet) / mib
}
