package storage

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestReviewedHandoffCannotBeRetargetedToAnotherValidPackage(t *testing.T) {
	p, _ := buildMultiPageProject(t, 2)
	dir := t.TempDir()
	path := filepath.Join(dir, "chapter.zip")
	opts := HandoffOptions{Kind: "reviewer", Extras: HandoffExtras{QA: json.RawMessage(`{"open":1,"total":2}`)}}
	if _, err := WriteHandoffAtomic(t.Context(), path, p, opts); err != nil {
		t.Fatal(err)
	}
	review, err := ReviewHandoff(t.Context(), path, nil)
	if err != nil || review.PageCount() != 2 {
		t.Fatalf("inventory: %v", err)
	}
	view := review.Manifest()
	opts.Extras.QA = json.RawMessage(`{"open":0,"total":2}`)
	replacement, err := WriteHandoffAtomic(t.Context(), path, p, opts)
	if err != nil {
		t.Fatal(err)
	}
	copy(view.Records, replacement.Records)
	if verified, err := ReadHandoff(t.Context(), path, nil); err != nil || !bytes.Equal(verified.Extras.QA, opts.Extras.QA) {
		t.Fatalf("replacement must be valid: %v", err)
	}
	if got, err := review.ReadProject(t.Context()); !errors.Is(err, ErrHandoffChanged) || got.Pages != nil {
		t.Fatalf("retargeted chapter despite changed QA: %v", err)
	}
	if err := review.SaveAs(t.Context(), "qa.json", filepath.Join(dir, "out.json"), ""); !errors.Is(err, ErrHandoffChanged) {
		t.Fatalf("saved unreviewed bytes: %v", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 {
		t.Fatalf("left a partial file: %v %v", entries, err)
	}
}

func TestReviewedHandoffCopiesOnlyTheSelectedEntryAndNeverOverwrites(t *testing.T) {
	p, _ := buildMultiPageProject(t, 2)
	dir := t.TempDir()
	path := filepath.Join(dir, "配送.zip")
	art := makeTestPNG(t, 41, 23, 1)
	p.Pages[0].ComicLayout = &domain.ComicLayout{Width: 1200, Height: 1800, Panels: []domain.ComicPanel{
		{X: 1, Y: 1, Width: 200, Height: 150, Artwork: &domain.ArtworkMeta{Name: "art.png", Type: "image/png", Payload: art}},
	}}
	script, err := HandoffScript(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := WriteHandoffAtomic(t.Context(), path, p, HandoffOptions{Kind: "translator", Extras: HandoffExtras{Script: script}, CreateOnly: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteHandoffAtomic(t.Context(), path, p, HandoffOptions{Kind: "redrawer", CreateOnly: true}); !errors.Is(err, os.ErrExist) {
		t.Fatalf("overwrite on create: %v", err)
	}
	review, err := ReviewHandoff(t.Context(), path, func(context.Context, string) ([]byte, error) {
		t.Fatal("a no-font package must work offline")
		return nil, nil
	})
	if err != nil || len(review.Manifest().Records) != 2 {
		t.Fatalf("review: %v", err)
	}
	if raw, err := json.Marshal(review); err != nil || string(raw) != "{}" {
		t.Fatalf("ticket escaped: %s %v", raw, err)
	}
	if _, err := (HandoffReview{}).ReadProject(t.Context()); !errors.Is(err, ErrHandoffChanged) {
		t.Fatalf("empty ticket accepted: %v", err)
	}
	for _, name := range []string{"../chapter.khungthoai", "qa.json", "manifest.json", "chapter.khungthoai"} {
		if err := review.SaveAs(t.Context(), name, filepath.Join(dir, "out.invalid"), p.ProjectID); err == nil {
			t.Fatalf("accepted invalid choice %q", name)
		}
	}
	dest := filepath.Join(dir, "script.json")
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := review.SaveAs(ctx, "script.json", dest, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled save: %v", err)
	}
	if err := review.SaveAs(t.Context(), "script.json", dest, ""); err != nil {
		t.Fatal(err)
	}
	if err := review.SaveAs(t.Context(), "script.json", dest, ""); !errors.Is(err, os.ErrExist) {
		t.Fatalf("overwrote destination: %v", err)
	}
	if raw, err := os.ReadFile(dest); err != nil || !bytes.Equal(raw, script) {
		t.Fatalf("wrong script: %v", err)
	}
	newID := newCatalogUUID()
	copyPath := filepath.Join(dir, "copy.khungthoai")
	if err := review.SaveAs(t.Context(), handoffProjectName, copyPath, p.ProjectID); err == nil {
		t.Fatal("a copy must not retain the original project ID")
	}
	if err := review.SaveAs(t.Context(), handoffProjectName, copyPath, newID); err != nil {
		t.Fatal(err)
	}
	copy, err := ReadProjectFile(copyPath, false)
	if err != nil || copy.ProjectID != newID || !bytes.Equal(copy.Pages[0].ComicLayout.Panels[0].Artwork.Payload, art) || !bytes.Equal(copy.Pages[1].ImageBytes, p.Pages[1].ImageBytes) {
		t.Fatalf("detached project lost artwork: %v", err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 3 {
		t.Fatalf("unexpected output: %v %v", entries, err)
	}
}

func TestReviewedHandoffChecksAllAssetsBeforeSavingOne(t *testing.T) {
	p, _ := buildMultiPageProject(t, 1)
	dir := t.TempDir()
	path := filepath.Join(dir, "with-font.zip")
	load := BundledHandoffFonts(handoffFontDir(t, "../../src/assets/fonts"))
	names := HandoffFontNames([]string{"Patrick Hand"})
	if _, err := WriteHandoffAtomic(t.Context(), path, p, HandoffOptions{Kind: "letterer", LoadAsset: load, AssetNames: names}); err != nil {
		t.Fatal(err)
	}
	missing := false
	review, err := ReviewHandoff(t.Context(), path, func(ctx context.Context, name string) ([]byte, error) {
		if missing && name == names[len(names)-1] {
			return nil, os.ErrNotExist
		}
		return load(ctx, name)
	})
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(dir, names[0])
	missing = true
	if err := review.SaveAs(t.Context(), names[0], dest, ""); !errors.Is(err, ErrInvalidHandoff) {
		t.Fatalf("published before checking all resources: %v", err)
	}
	missing = false
	if err := review.SaveAs(t.Context(), names[0], dest, ""); err != nil {
		t.Fatal(err)
	}
	want, err := load(t.Context(), names[0])
	if err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(dest); err != nil || !bytes.Equal(want, raw) {
		t.Fatalf("incorrect selected font: %v", err)
	}
}
