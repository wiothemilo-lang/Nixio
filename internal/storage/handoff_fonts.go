package storage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// Pin the exact src/assets/fonts bytes, including the LF license notices.
// Neither the package manifest nor the resource folder defines trust.
var handoffFontPins = map[string]struct {
	family string
	size   int64
	digest string
}{
	"baloo-2-600-latin-ext.woff2":         {"Baloo 2", 15984, "1a4100568582c032adae7c27ca2096557a0d381277d1efad7874721ec22ad397"},
	"baloo-2-600-latin.woff2":             {"Baloo 2", 19496, "ffc22b431dcb01372be1986bc472bd400bbcb56b712a863c3abec7f8302e1bdd"},
	"baloo-2-600-vietnamese.woff2":        {"Baloo 2", 5392, "52b23f6b65d0fb8f756f954d5a5e735eb1b9971e1cf5bb6711f4b15a550def07"},
	"baloo-2-800-latin-ext.woff2":         {"Baloo 2", 15068, "d73eb61f07d8895ca21f6c334630fc2ba889ad84d61e0401ea24b5d8b1928d0d"},
	"baloo-2-800-latin.woff2":             {"Baloo 2", 18632, "3e36c57e37bda5b5f28cf10636d6d3aed4de5250df923f1b203b64ad857c79a7"},
	"baloo-2-800-vietnamese.woff2":        {"Baloo 2", 4796, "0f2643dd6a34fcdcf98cc339757dd3e8c801129aef82da7d7513d59fbf35cf40"},
	"baloo2-OFL.txt":                      {"Baloo 2", 4384, "ad09b05dc8bc678c9daf7c4c5f7ef1f55e5726127f4330b2e98e40b9dffcb860"},
	"be-vietnam-pro-400-latin-ext.woff2":  {"Be Vietnam Pro", 13056, "f7a2811e471c2973a1179ce39da3ad6bb8082381aa8d1535ccfcbc3d6d78a052"},
	"be-vietnam-pro-400-latin.woff2":      {"Be Vietnam Pro", 21168, "03d1b589cff172e1a670b3573e731d3380bc326f80cf83b0d3504e3188e2e074"},
	"be-vietnam-pro-400-vietnamese.woff2": {"Be Vietnam Pro", 11532, "dc085e2fba3414e5c5bf1e6172f921a9f81c5859946a4ed3d63c1e470d96a9e2"},
	"be-vietnam-pro-700-latin-ext.woff2":  {"Be Vietnam Pro", 13852, "33d57e5bd840b03921568e08d2be1082d453e55f1ba55f421e41a1aa54e12601"},
	"be-vietnam-pro-700-latin.woff2":      {"Be Vietnam Pro", 22152, "a193dd87699bd2e18ddf72dc271493ea82a23dad9f5c334d9f2a257b1e05fc30"},
	"be-vietnam-pro-700-vietnamese.woff2": {"Be Vietnam Pro", 12468, "4f58af2d1c3e28a9ba14c51c82db2751d78344b75bdcb34de24a1031ebe59da6"},
	"bevietnampro-OFL.txt":                {"Be Vietnam Pro", 4397, "6b7f8f73609a25ea78c891e34cf37b06f8a676b7ea986e941e43b009110f2a85"},
	"mali-400-latin-ext.woff2":            {"Mali", 15116, "68436fded4e2a4d67fbeba53a20d9de61abccaf411a4cd9050acc557fbac0243"},
	"mali-400-latin.woff2":                {"Mali", 18220, "0a740b9e76eda6bfd02c373e351a09ed0c5cd324e5dbd1db112ccd382e26e612"},
	"mali-400-vietnamese.woff2":           {"Mali", 5344, "bf103ebeaa5a4bc2a2a5330f8d67d956a2a29ac7883fe924283e941426625060"},
	"mali-600-latin-ext.woff2":            {"Mali", 15404, "2241cbf4504b83d2bba491f450ea94ee1b017a67ae453177289ee831f9718e14"},
	"mali-600-latin.woff2":                {"Mali", 18328, "577bddaf44fbcd2e274cba6d1c30997cff49e82ab15520c875ca5d846626f693"},
	"mali-600-vietnamese.woff2":           {"Mali", 5496, "6850a6a2ab4e88e8232d4379006ebc9c0ca2c9227faee1be85921c068aa40508"},
	"mali-OFL.txt":                        {"Mali", 4381, "bc1175730d609233043cde47e48f69831f012e85537c5ec1a2cf4836757c1540"},
	"patrick-hand-400-latin-ext.woff2":    {"Patrick Hand", 20112, "c16846bad9501534b8402172c18f87e927146c4e63af2942f1fa8ad8ba7e6e70"},
	"patrick-hand-400-latin.woff2":        {"Patrick Hand", 23944, "ac5bc9033b2572bf84d39f7150c1634e37ed16e8dbee632d6d0bceac0bbf0199"},
	"patrick-hand-400-vietnamese.woff2":   {"Patrick Hand", 11572, "7813e19e2d80efee8ace1de69517c99a0eb3059917336c4c8fccddbd8c838a9e"},
	"patrickhand-OFL.txt":                 {"Patrick Hand", 4376, "377f4f9c19e935228552478eb68cc2ed82910988a60ba60e2ac73b09f32d02d1"},
}

// HandoffFontNames selects all faces and OFL notices for exact bundled family
// names. Callers with inventory metadata should pass only source=bundled rows.
func HandoffFontNames(families []string) []string {
	var names []string
	for name, pin := range handoffFontPins {
		if slices.Contains(families, pin.family) && handoffAssetName(name) {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	return names
}

// Open each directory relative to its parent handle. OpenRoot alone would
// follow a link in the supplied root path, including an ancestor of fonts.
func handoffResourceRoot(ctx context.Context, dir string) (*os.Root, error) {
	volume := filepath.VolumeName(dir)
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir || strings.HasPrefix(volume, `\\`) {
		return nil, ErrInvalidHandoff
	}
	base := volume + string(filepath.Separator)
	root, err := os.OpenRoot(base)
	if err != nil {
		return nil, ErrInvalidHandoff
	}
	for _, part := range strings.Split(strings.TrimPrefix(dir, base), string(filepath.Separator)) {
		if err := ctx.Err(); err != nil {
			root.Close()
			return nil, err
		}
		info, err := root.Lstat(part)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			root.Close()
			return nil, ErrInvalidHandoff
		}
		next, err := root.OpenRoot(part)
		root.Close()
		if err != nil {
			return nil, ErrInvalidHandoff
		}
		root = next
	}
	return root, nil
}

// BundledHandoffFonts returns a lazy offline loader for a canonical absolute
// resource directory. No handles or font buffers survive a request.
func BundledHandoffFonts(dir string) HandoffAssetLoader {
	return func(ctx context.Context, name string) ([]byte, error) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		pin, ok := handoffFontPins[name]
		if !ok || !handoffAssetName(name) || pin.size <= 0 || pin.size > HandoffAssetLimit {
			return nil, ErrInvalidHandoff
		}
		root, err := handoffResourceRoot(ctx, dir)
		if err != nil {
			return nil, err
		}
		defer root.Close()
		before, err := root.Lstat(name)
		if err != nil || !before.Mode().IsRegular() || before.Size() != pin.size {
			return nil, ErrInvalidHandoff
		}
		f, err := root.Open(name)
		if err != nil {
			return nil, ErrInvalidHandoff
		}
		defer f.Close()
		opened, err := f.Stat()
		if err != nil || !opened.Mode().IsRegular() || opened.Size() != pin.size || !os.SameFile(before, opened) {
			return nil, ErrInvalidHandoff
		}
		data, err := io.ReadAll(io.LimitReader(zipContextReader{ctx, f}, pin.size+1))
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err != nil || int64(len(data)) != pin.size {
			return nil, ErrInvalidHandoff
		}
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != pin.digest {
			return nil, ErrInvalidHandoff
		}
		return data, nil
	}
}
