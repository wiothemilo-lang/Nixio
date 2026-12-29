package orchestrator

import (
	"syscall"
	"unsafe"
)

// Some Windows 10 hosts quantize Go 1.24's monotonic clock to a scheduler
// tick. QPC measures short local tasks without changing system timer resolution.
func init() {
	newRunClock = func() func() int64 {
		kernel := syscall.NewLazyDLL("kernel32.dll")
		read := func(proc *syscall.LazyProc) int64 {
			var n int64
			if ok, _, err := proc.Call(uintptr(unsafe.Pointer(&n))); ok == 0 {
				panic(err)
			}
			return n
		}
		frequency := read(kernel.NewProc("QueryPerformanceFrequency"))
		counter := kernel.NewProc("QueryPerformanceCounter")
		start := read(counter)
		return func() int64 {
			delta := read(counter) - start
			return (delta/frequency)*1e9 + (delta%frequency)*1e9/frequency
		}
	}
}
