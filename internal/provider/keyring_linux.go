//go:build linux

package provider

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
)

type linuxSecretToolBackend struct {
	binPath string
}

func newPlatformKeyringBackend() keyringBackend {
	p, err := exec.LookPath("secret-tool")
	if err != nil {
		return nil
	}
	return &linuxSecretToolBackend{binPath: p}
}

func (b *linuxSecretToolBackend) Name() string { return "freedesktop-secret-service" }

func (b *linuxSecretToolBackend) Probe(ctx context.Context) error {
	if strings.TrimSpace(os.Getenv("DBUS_SESSION_BUS_ADDRESS")) == "" {
		return ErrKeyringUnavailable
	}
	cmd := exec.CommandContext(ctx, b.binPath, "lookup", "service", keyringServiceName, "account", "__nixio_probe__")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err == nil {
		return nil
	}
	// Exit status 1 with empty stderr means Secret Service answered "item not found" — daemon is healthy.
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 && strings.TrimSpace(stderr.String()) == "" {
		return nil
	}
	return ErrKeyringUnavailable
}

func (b *linuxSecretToolBackend) Set(ctx context.Context, account, payload string) error {
	// secret-tool reads the secret exclusively from stdin (never argv).
	cmd := exec.CommandContext(ctx, b.binPath, "store",
		"--label=Nixio Provider Credential",
		"service", keyringServiceName,
		"account", account,
	)
	cmd.Stdin = strings.NewReader(payload)
	if err := cmd.Run(); err != nil {
		return ErrKeyringUnavailable
	}
	return nil
}

func (b *linuxSecretToolBackend) Get(ctx context.Context, account string) (string, error) {
	cmd := exec.CommandContext(ctx, b.binPath, "lookup", "service", keyringServiceName, "account", account)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 && strings.TrimSpace(stderr.String()) == "" {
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

func (b *linuxSecretToolBackend) Delete(ctx context.Context, account string) error {
	cmd := exec.CommandContext(ctx, b.binPath, "clear", "service", keyringServiceName, "account", account)
	if err := cmd.Run(); err != nil {
		return ErrKeyringUnavailable
	}
	return nil
}
