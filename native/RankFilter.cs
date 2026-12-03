internal static class RankFilter
{
    internal static byte[] Median(byte[] source, int width, int height, int radius)
    {
        if (radius == 0) return source;
        var output = (byte[])source.Clone();
        var spans = new int[2 * radius + 1];
        for (var row = 0; row < spans.Length; row++)
            spans[row] = (int)Math.Floor(Math.Sqrt(radius * radius + radius - Math.Pow(row - radius, 2)));
        var target = (spans.Sum(span => 2 * span + 1) - 1) / 2;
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
