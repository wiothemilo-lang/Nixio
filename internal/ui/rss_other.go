//go:build !windows

package ui

import (
	"os"
	"strconv"
	"strings"
)

// Zero is the existing smoke API sentinel for an unavailable measurement.
func readProcessRssMiB() float64 {
	stat, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0
	}
	for line := range strings.SplitSeq(string(stat), "\n") {
		if value, ok := strings.CutPrefix(line, "VmRSS:"); ok {
			parts := strings.Fields(value)
			if len(parts) == 2 && parts[1] == "kB" {
				if kib, err := strconv.ParseUint(parts[0], 10, 64); err == nil {
					return float64(kib) / 1024
				}
			}
		}
	}
	return 0
}
