//go:build windows

package provider

import (
	"context"
	"syscall"
	"unsafe"
)

const (
	winCredTypeGeneric         = 1
	winCredPersistLocalMachine = 2
	winErrorNotFound           = syscall.Errno(1168)
)

type winCredential struct {
	Flags              uint32
	Type               uint32
	TargetName         *uint16
	Comment            *uint16
	LastWritten        syscall.Filetime
	CredentialBlobSize uint32
	CredentialBlob     *byte
	Persist            uint32
	AttributeCount     uint32
	Attributes         uintptr
	TargetAlias        *uint16
	UserName           *uint16
}

type windowsCredManBackend struct {
	credWrite  *syscall.LazyProc
	credRead   *syscall.LazyProc
	credDelete *syscall.LazyProc
	credFree   *syscall.LazyProc
}

func newPlatformKeyringBackend() keyringBackend {
	dll := syscall.NewLazyDLL("advapi32.dll")
	return &windowsCredManBackend{
		credWrite:  dll.NewProc("CredWriteW"),
		credRead:   dll.NewProc("CredReadW"),
		credDelete: dll.NewProc("CredDeleteW"),
		credFree:   dll.NewProc("CredFree"),
	}
}

func (b *windowsCredManBackend) Name() string { return "windows-credential-manager" }

func (b *windowsCredManBackend) targetName(account string) string {
	return keyringServiceName + ":" + account
}

func (b *windowsCredManBackend) Probe(ctx context.Context) error {
	if err := b.credRead.Find(); err != nil {
		return ErrKeyringUnavailable
	}
	if err := b.credWrite.Find(); err != nil {
		return ErrKeyringUnavailable
	}
	// Verify CredReadW responds with ERROR_NOT_FOUND (or success) on a harmless probe key.
	_, err := b.Get(ctx, "__nixio_probe__")
	if err == nil || err == ErrCredentialMissing {
		return nil
	}
	return ErrKeyringUnavailable
}

func (b *windowsCredManBackend) Set(_ context.Context, account, payload string) error {
	targetPtr, err := syscall.UTF16PtrFromString(b.targetName(account))
	if err != nil {
		return ErrKeyringUnavailable
	}
	userPtr, err := syscall.UTF16PtrFromString(account)
	if err != nil {
		return ErrKeyringUnavailable
	}
	blob := []byte(payload)
	var blobPtr *byte
	if len(blob) > 0 {
		blobPtr = &blob[0]
	}
	cred := winCredential{
		Type:               winCredTypeGeneric,
		TargetName:         targetPtr,
		CredentialBlobSize: uint32(len(blob)),
		CredentialBlob:     blobPtr,
		Persist:            winCredPersistLocalMachine,
		UserName:           userPtr,
	}
	r1, _, _ := b.credWrite.Call(uintptr(unsafe.Pointer(&cred)), 0)
	if r1 == 0 {
		return ErrKeyringUnavailable
	}
	return nil
}

func (b *windowsCredManBackend) Get(_ context.Context, account string) (string, error) {
	targetPtr, err := syscall.UTF16PtrFromString(b.targetName(account))
	if err != nil {
		return "", ErrKeyringUnavailable
	}
	var credPtr *winCredential
	r1, _, callErr := b.credRead.Call(
		uintptr(unsafe.Pointer(targetPtr)),
		uintptr(winCredTypeGeneric),
		0,
		uintptr(unsafe.Pointer(&credPtr)),
	)
	if r1 == 0 {
		if callErr == winErrorNotFound {
			return "", ErrCredentialMissing
		}
		return "", ErrKeyringUnavailable
	}
	defer b.credFree.Call(uintptr(unsafe.Pointer(credPtr)))
	if credPtr == nil || credPtr.CredentialBlob == nil || credPtr.CredentialBlobSize == 0 {
		return "", ErrCredentialMissing
	}
	raw := unsafe.Slice(credPtr.CredentialBlob, credPtr.CredentialBlobSize)
	out := make([]byte, len(raw))
	copy(out, raw)
	return string(out), nil
}

func (b *windowsCredManBackend) Delete(_ context.Context, account string) error {
	targetPtr, err := syscall.UTF16PtrFromString(b.targetName(account))
	if err != nil {
		return ErrKeyringUnavailable
	}
	r1, _, callErr := b.credDelete.Call(
		uintptr(unsafe.Pointer(targetPtr)),
		uintptr(winCredTypeGeneric),
		0,
	)
	if r1 == 0 {
		if callErr == winErrorNotFound {
			return ErrCredentialMissing
		}
		return ErrKeyringUnavailable
	}
	return nil
}
