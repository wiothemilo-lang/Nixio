using System.Text.Json.Nodes;

internal static class BubbleDetection
{
    private sealed record Candidate(double X, double Y, double W, double H, int Area);
    private static double Clamp(double value, double min, double max) => Math.Min(max, Math.Max(min, value));
    private static double Value(JsonObject options, string key, double fallback, double min, double max)
    {
        var value = (double?)options[key] ?? fallback;
        if (!double.IsFinite(value) || value < min || value > max) throw new InvalidDataException("Invalid bubble option.");
        return value;
    }
    internal static (JsonObject, byte[]) Execute(JsonObject options, byte[] data)
    {
        var (width, height) = NativeImaging.Dimensions(options, data.Length, 1_000_000);
        var mode = (string?)options["mode"] ?? "batch";
        if (mode is not ("single" or "batch")) throw new InvalidDataException("Invalid bubble mode.");
        var single = mode == "single";
        var minLuma = Value(options, "minLuma", single ? 185 : 195, 0, 255);
        var tolerance = Value(options, "tolerance", single ? 45 : 40, 0, 255);
        var minPixels = Value(options, "minPixels", single ? 80 : 100, 1, 1_000_000);
        var maxFraction = Value(options, "maxAreaFraction", single ? .25 : .22, .001, 1);
        var minFraction = Value(options, "minAreaFraction", .0025, 0, 1);
        var solidity = Value(options, "minSolidRatio", .42, 0, 1);
        var inset = Value(options, "insetRatio", .08, 0, .4);
        var maxBubbles = (int)Value(options, "maxBubbles", 24, 1, 24);
        var total = width * height;
        var visited = new byte[total];
        var queue = new int[total];
        var candidates = new List<Candidate>();
        double Luma(int pixel)
        {
            var o = pixel * 4;
            var luma = (data[o] * 54 + data[o + 1] * 183 + data[o + 2] * 19) / 256.0;
            return data[o + 3] == 255 ? luma : (luma * data[o + 3] + 255 * (255 - data[o + 3])) / 255;
        }
        var minCount = single ? minPixels : Math.Max(minPixels, Math.Floor(total * minFraction));
        var maxCount = Math.Max(minCount, Math.Floor(total * maxFraction));
        var seedX = (int)Clamp(Math.Floor(Value(options, "clickX", .5, 0, 1) * width), 0, width - 1);
        var seedY = (int)Clamp(Math.Floor(Value(options, "clickY", .5, 0, 1) * height), 0, height - 1);
        for (var start = single ? seedY * width + seedX : 0; start < total; start++)
        {
            if (visited[start] != 0) continue;
            if (Luma(start) < minLuma) { visited[start] = 1; if (single) break; continue; }
            var seed = start * 4;
            var head = 0; var tail = 0;
            queue[tail++] = start; visited[start] = 1;
            var minX = width; var maxX = 0; var minY = height; var maxY = 0;
            var count = 0; var borders = 0;
            while (head < tail)
            {
                var index = queue[head++]; count++;
                var x = index % width; var y = index / width;
                minX = Math.Min(minX, x); maxX = Math.Max(maxX, x);
                minY = Math.Min(minY, y); maxY = Math.Max(maxY, y);
                if (x == 0) borders |= 1;
                if (x == width - 1) borders |= 2;
                if (y == 0) borders |= 4;
                if (y == height - 1) borders |= 8;
                void Visit(int next)
                {
                    if (visited[next] != 0 || Luma(next) < minLuma) return;
                    var o = next * 4;
                    for (var c = 0; c < 3; c++) if (Math.Abs(data[o + c] - data[seed + c]) > tolerance) return;
                    visited[next] = 1; queue[tail++] = next;
                }
                if (x > 0) Visit(index - 1);
                if (x + 1 < width) Visit(index + 1);
                if (y > 0) Visit(index - width);
                if (y + 1 < height) Visit(index + width);
            }
            var borderCount = ((borders & 1) != 0 ? 1 : 0) + ((borders & 2) != 0 ? 1 : 0) + ((borders & 4) != 0 ? 1 : 0) + ((borders & 8) != 0 ? 1 : 0);
            var bw = maxX - minX + 1; var bh = maxY - minY + 1;
            var accept = count >= minCount && count <= maxCount && bw >= (single ? 10 : 14) && bh >= (single ? 10 : 14);
            if (single) accept &= !(borderCount >= 2 && count > total * .12);
            else accept &= !(borderCount >= 2 && count > total * .08) && !(borderCount >= 1 && count > total * .14) && bw / (double)bh >= .2 && bw / (double)bh <= 4.5 && count / (double)(bw * bh) >= solidity;
            if (accept)
            {
                var left = Clamp((minX + bw * inset) / width, 0, .97);
                var top = Clamp((minY + bh * inset) / height, 0, .97);
                var right = Clamp((maxX + 1 - bw * inset) / width, left + .03, 1);
                var bottom = Clamp((maxY + 1 - bh * inset) / height, top + .03, 1);
                candidates.Add(new(left, top, Math.Min(right - left, 1 - left), Math.Min(bottom - top, 1 - top), count));
            }
            if (single) break;
        }
        double Overlap(Candidate a, Candidate b)
        {
            var w = Math.Min(a.X + a.W, b.X + b.W) - Math.Max(a.X, b.X);
            var h = Math.Min(a.Y + a.H, b.Y + b.H) - Math.Max(a.Y, b.Y);
            return w <= 0 || h <= 0 ? 0 : w * h / Math.Max(1e-9, Math.Min(a.W * a.H, b.W * b.H));
        }
        var kept = new List<Candidate>();
        foreach (var candidate in candidates.OrderByDescending(c => c.Area))
        {
            if (kept.Any(other => Overlap(other, candidate) > .45)) continue;
            kept.Add(candidate); if (kept.Count >= maxBubbles) break;
        }
        // The renderer applies its shared reading-order comparator to these area-priority regions.
        var rectangles = new JsonArray();
        foreach (var c in kept) rectangles.Add((JsonNode)new JsonObject { ["x"] = c.X, ["y"] = c.Y, ["w"] = c.W, ["h"] = c.H });
        return (new JsonObject { ["rectangles"] = rectangles }, []);
    }
}
