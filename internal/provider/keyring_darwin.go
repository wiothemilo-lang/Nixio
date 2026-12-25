//go:build darwin

package provider

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
)

type darwinKeychainBackend struct {
	binPath string
}

func newPlatformKeyringBackend() keyringBackend {
	p, err := exec.LookPath("security")
	if err != nil {
		return nil
	}
	return &darwinKeychainBackend{binPath: p}
}

func (b *darwinKeychainBackend) Name() string { return "macos-keychain" }

func (b *darwinKeychainBackend) Probe(ctx context.Context) error {
	cmd := exec.CommandContext(ctx, b.binPath, "default-keychain")
	if err := cmd.Run(); err != nil {
		return ErrKeyringUnavailable
	}
	return nil
}

func (b *darwinKeychainBackend) Set(ctx context.Context, account, payload string) error {
	// Pass the command through `security -i` stdin so payload bytes never appear in process argv.
	// Payload is base64-encoded ASCII ("b64:...") with no quotes or control characters.
	line := fmt.Sprintf("add-generic-password -U -s %s -a %s -w %s\n", keyringServiceName, account, payload)
	cmd := exec.CommandContext(ctx, b.binPath, "-i")
	cmd.Stdin = strings.NewReader(line)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil || strings.Contains(stderr.String(), "SecKeychain") {
		return ErrKeyringUnavailable
	}
	return nil
}

func (b *darwinKeychainBackend) Get(ctx context.Context, account string) (string, error) {
	cmd := exec.CommandContext(ctx, b.binPath, "find-generic-password", "-s", keyringServiceName, "-a", account, "-w")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		// Exit code 44 is errSecItemNotFound on macOS security CLI.
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 44 {
			return "", ErrCredentialMissing
		}
		if strings.Contains(strings.ToLower(stderr.String()), "could not be found") {
			return "", ErrCredentialMissing
		}
		return "", ErrKeyringUnavailable
	}
	val := strings.TrimSpace(stdout.String())
	if val == "" {
		return "", ErrCredentialMissing
	}
	return val, nil
}

func (b *darwinKeychainBackend) Delete(ctx context.Context, account string) error {
	cmd := exec.CommandContext(ctx, b.binPath, "delete-generic-password", "-s", keyringServiceName, "-a", account)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 44 {
			return ErrCredentialMissing
		}
		return ErrKeyringUnavailable
	}
	return nil
}
