using System.Text.Json.Nodes;

internal static class RankFilter
{
    internal static byte[] Median(byte[] source, int width, int height, int radius)
        => Apply(source, width, height, radius, "disc", 50);

    internal static (JsonObject, byte[]) Execute(JsonObject options, byte[] data)
    {
        var (width, height) = NativeImaging.Dimensions(options, data.Length);
        var radius = (double?)options["radius"] ?? 1;
        var percentile = (double?)options["percentile"] ?? 50;
        var shape = (string?)options["shape"] ?? "disc";
        if (!double.IsFinite(radius) || radius < 0 || radius > 16 || radius % 1 != 0 ||
            !double.IsFinite(percentile) || percentile < 0 || percentile > 100 ||
            shape is not ("disc" or "square" or "diamond")) throw new InvalidDataException("Invalid rank filter options.");
        return (new JsonObject { ["width"] = width, ["height"] = height }, Apply(data, width, height, (int)radius, shape, percentile));
    }

    private static byte[] Apply(byte[] source, int width, int height, int radius, string shape, double percentile)
    {
        if (radius == 0) return source;
        var output = (byte[])source.Clone();
        var spans = new int[2 * radius + 1];
        for (var row = 0; row < spans.Length; row++)
        {
            var distance = Math.Abs(row - radius);
            spans[row] = shape == "square" ? radius : shape == "diamond" ? radius - distance
                : (int)Math.Floor(Math.Sqrt(radius * radius + radius - distance * distance));
        }
        var target = (int)Math.Floor((spans.Sum(span => 2 * span + 1) - 1) * percentile / 100);
        void Row(int y)
        {
            var histogram = new int[256];
            for (var channel = 0; channel < 3; channel++)
            {
                Array.Clear(histogram);
                var threshold = 0;
                var below = 0;
                for (var row = 0; row < spans.Length; row++)
                {
                    var sy = Math.Clamp(y + row - radius, 0, height - 1);
                    for (var dx = -spans[row]; dx <= spans[row]; dx++)
                        histogram[source[(sy * width + Math.Clamp(dx, 0, width - 1)) * 4 + channel]]++;
                }
                for (var x = 0; x < width; x++)
                {
                    if (x > 0)
                    {
                        for (var row = 0; row < spans.Length; row++)
                        {
                            var sy = Math.Clamp(y + row - radius, 0, height - 1) * width;
                            var remove = source[(sy + Math.Clamp(x - spans[row] - 1, 0, width - 1)) * 4 + channel];
                            var add = source[(sy + Math.Clamp(x + spans[row], 0, width - 1)) * 4 + channel];
                            histogram[remove]--;
                            histogram[add]++;
                            if (remove < threshold) below--;
                            if (add < threshold) below++;
                        }
                    }
                    while (below > target) below -= histogram[--threshold];
                    while (below + histogram[threshold] <= target) below += histogram[threshold++];
                    output[(y * width + x) * 4 + channel] = (byte)threshold;
                }
            }
        }
        if (width * height >= 65_536) Parallel.For(0, height, Row);
        else for (var y = 0; y < height; y++) Row(y);
        return output;
    }
}
