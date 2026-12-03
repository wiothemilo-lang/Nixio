using System.Text.Json.Nodes;

internal static class MaskFilters
{
    internal static byte[] Wand(JsonObject options, byte[] rgba)
    {
        var (width, height) = NativeImaging.Dimensions(options, rgba.Length);
        var sx = (double?)options["seedX"] ?? -1;
        var sy = (double?)options["seedY"] ?? -1;
        var tolerance = (double?)options["tolerance"] ?? 32;
        if (!double.IsFinite(sx) || !double.IsFinite(sy) || !double.IsFinite(tolerance)) throw new InvalidDataException("Invalid wand options.");
        var count = width * height;
        var coverage = new float[count];
        var invert = (bool?)options["invert"] ?? false;
        var x = (int)Math.Floor(sx);
        var y = (int)Math.Floor(sy);
        if (x < 0 || y < 0 || x >= width || y >= height) return Output(false);
        var seed = y * width + x;
        var target = rgba.AsSpan(seed * 4, 4).ToArray();
        var limit = (int)Math.Floor(Math.Clamp(tolerance, 0, 255) + 1e-3);
        bool Matches(int index)
        {
            var offset = index * 4;
            if (rgba[offset + 3] == 0 && target[3] == 0) return true;
            for (var c = 0; c < 4; c++) if (Math.Abs(rgba[offset + c] - target[c]) > limit) return false;
            return true;
        }
        if ((bool?)options["contiguous"] ?? true)
        {
            var stack = new int[count];
            var top = 0;
            stack[top++] = seed;
            coverage[seed] = 1;
            void Visit(int index)
            {
                if (coverage[index] != 0 || !Matches(index)) return;
                coverage[index] = 1;
                stack[top++] = index;
            }
            while (top > 0)
            {
                var index = stack[--top];
                var column = index % width;
                if (column > 0) Visit(index - 1);
                if (column + 1 < width) Visit(index + 1);
                if (index >= width) Visit(index - width);
                if (index + width < count) Visit(index + width);
            }
        }
        else for (var i = 0; i < count; i++) if (Matches(i)) coverage[i] = 1;
        if ((bool?)options["antiAlias"] ?? true)
        {
            var selected = (float[])coverage.Clone();
            for (var i = 0; i < count; i++)
            {
                if (selected[i] != 0) continue;
                var column = i % width;
                var row = i / width;
                var touches = false;
                for (var dy = -1; dy <= 1 && !touches; dy++)
                for (var dx = -1; dx <= 1; dx++)
                {
                    var nx = column + dx;
                    var ny = row + dy;
                    if ((dx != 0 || dy != 0) && nx >= 0 && ny >= 0 && nx < width && ny < height && selected[ny * width + nx] > 0) { touches = true; break; }
                }
                if (!touches) continue;
                var offset = i * 4;
                var spread = Math.Max(Math.Abs(rgba[offset] - target[0]), Math.Max(Math.Abs(rgba[offset + 1] - target[1]), Math.Abs(rgba[offset + 2] - target[2])));
                var alpha = Math.Min(rgba[offset + 3], target[3]) / 255.0;
                coverage[i] = (float)(Math.Floor(Math.Clamp(1 - Math.Max(spread - limit, 0) / 216.0, 0, 1) * alpha * 255 + 0.5) / 255);
            }
        }
        return Output(invert);
        byte[] Output(bool inverse)
        {
            var output = new byte[rgba.Length];
            for (var i = 0; i < count; i++)
            {
                output[i * 4] = output[i * 4 + 1] = output[i * 4 + 2] = 255;
                var value = inverse ? (float)(1 - coverage[i]) : coverage[i];
                output[i * 4 + 3] = (byte)Math.Clamp(Math.Floor(value * 255.0 + 0.5), 0, 255);
            }
            return output;
        }
    }

    internal static byte[] Feather(byte[] mask, int width, int height, double sigma)
    {
        if (!double.IsFinite(sigma) || sigma < 0 || sigma > 250) throw new InvalidDataException("Invalid mask feather.");
        if (sigma < 0.1) return mask;
        var reach = (int)Math.Ceiling(sigma * 3);
        var kernel = new double[reach * 2 + 1];
        double total = 0;
        for (var i = -reach; i <= reach; i++) total += kernel[i + reach] = Math.Exp(-(i * i) / (2 * sigma * sigma));
        for (var i = 0; i < kernel.Length; i++) kernel[i] /= total;
        var horizontal = new float[mask.Length];
        var output = new byte[mask.Length];
        void Horizontal(int y)
        {
            var offset = y * width;
            for (var x = 0; x < width; x++)
            {
                double sum = 0;
                for (var source = Math.Max(0, x - reach); source <= Math.Min(width - 1, x + reach); source++)
                    sum += (float)(mask[offset + source] / 255.0) * kernel[source - x + reach];
                horizontal[offset + x] = (float)sum;
            }
        }
        void Vertical(int x)
        {
            for (var y = 0; y < height; y++)
            {
                double sum = 0;
                for (var source = Math.Max(0, y - reach); source <= Math.Min(height - 1, y + reach); source++)
                    sum += horizontal[source * width + x] * kernel[source - y + reach];
                // Match Float32 mask storage followed by JS Math.round, including the zero floor.
                var value = (float)(Math.Abs(sum) < 1e-7 ? 0 : sum);
                output[y * width + x] = (byte)Math.Clamp(Math.Floor(value * 255.0 + 0.5), 0, 255);
            }
        }
        if (mask.Length >= 65_536) { Parallel.For(0, height, Horizontal); Parallel.For(0, width, Vertical); }
        else { for (var y = 0; y < height; y++) Horizontal(y); for (var x = 0; x < width; x++) Vertical(x); }
        return output;
    }
}
