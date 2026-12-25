//go:build !linux && !darwin && !windows

package provider

func newPlatformKeyringBackend() keyringBackend { return nil }
