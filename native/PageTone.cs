using System.Text.Json.Nodes;

internal static class PageTone
{
    private static int Luma(byte r, byte g, byte b) => (54 * r + 183 * g + 19 * b + 128) / 256;
    private static double Parameter(JsonObject options, string key, double fallback, double min, double max)
    {
        var value = (double?)options[key] ?? fallback;
        if (!double.IsFinite(value) || value < min || value > max) throw new InvalidDataException("Invalid tone parameter.");
        return value;
    }
    internal static (JsonObject, byte[]) Execute(JsonObject options, byte[] data)
    {
        var (width, height) = NativeImaging.Dimensions(options, data.Length);
        var mode = (string?)options["mode"];
        if (mode is not ("levels" or "brightness-contrast" or "threshold" or "auto-threshold" or "contrast" or "grayscale" or "invert" or "curves" or "posterize"))
            throw new InvalidDataException("Invalid tone mode.");
        var histogram = new int[256];
        var samples = 0;
        if (mode is "contrast" or "auto-threshold")
            for (var i = 0; i < data.Length; i += 4)
            {
                if (data[i + 3] == 0) continue;
                histogram[Luma(data[i], data[i + 1], data[i + 2])]++;
                samples++;
            }
        var threshold = 128.0;
        var lookup = new byte[256];
        for (var i = 0; i < 256; i++) lookup[i] = (byte)i;
        if (mode == "levels")
        {
            var black = Parameter(options, "black", 0, 0, 254);
            var white = Parameter(options, "white", 255, 1, 255);
            var gamma = Parameter(options, "gamma", 1, 0.1, 10);
            if (black >= white) throw new InvalidDataException("Invalid tone range.");
            for (var i = 0; i < 256; i++) lookup[i] = ClampByte(255 * Math.Pow(Math.Clamp((i - black) / (white - black), 0, 1), 1 / gamma));
        }
        else if (mode == "brightness-contrast")
        {
            var brightness = Parameter(options, "brightness", 0, -100, 100) * 255 / 100;
            var contrast = Parameter(options, "contrast", 0, -100, 100);
            var factor = 259 * (contrast + 255) / (255 * (259 - contrast));
            for (var i = 0; i < 256; i++) lookup[i] = ClampByte(factor * (i - 127.5) + 127.5 + brightness);
        }
        else if (mode == "curves")
        {
            double[] points = [0, Parameter(options, "curveShadows", 64, 0, 255),
                Parameter(options, "curveMidtones", 128, 0, 255), Parameter(options, "curveHighlights", 192, 0, 255), 255];
            for (var i = 0; i < 256; i++)
            {
                var segment = i / 64;
                var step = segment == 3 ? 63 : 64;
                lookup[i] = ClampByte(points[segment] + (points[segment + 1] - points[segment]) * (i - segment * 64) / step);
            }
        }
        else if (mode == "posterize")
        {
            var levels = Parameter(options, "posterizeLevels", 4, 2, 255);
            if (levels % 1 != 0) throw new InvalidDataException("Invalid posterize level count.");
            var intervals = levels - 1;
            for (var i = 0; i < 256; i++) lookup[i] = ClampByte(Math.Round(i * intervals / 255) * 255 / intervals);
        }
        else if (mode == "contrast")
        {
            var low = 0;
            var high = 255;
            var below = 0;
            var above = 0;
            var tail = samples / 100;
            while (low < high && below + histogram[low] <= tail) below += histogram[low++];
            while (high > low && above + histogram[high] <= tail) above += histogram[high--];
            if (high > low) for (var i = 0; i < 256; i++) lookup[i] = ClampByte((i - low) * 255.0 / (high - low));
        }
        else if (mode == "threshold") threshold = Parameter(options, "threshold", 128, 0, 255);
        else if (mode == "auto-threshold")
        {
            double sum = 0, darkSum = 0, best = -1;
            var darkCount = 0;
            for (var i = 0; i < 256; i++) sum += (double)i * histogram[i];
            for (var i = 0; i < 255; i++)
            {
                darkCount += histogram[i];
                darkSum += (double)i * histogram[i];
                var lightCount = samples - darkCount;
                if (darkCount == 0 || lightCount == 0) continue;
                var difference = darkSum / darkCount - (sum - darkSum) / lightCount;
                var variance = (double)darkCount * lightCount * difference * difference;
                if (variance > best) { best = variance; threshold = i + 1; }
            }
        }
        void Row(int y)
        {
            for (var i = y * width * 4; i < (y + 1) * width * 4; i += 4)
            {
                if (data[i + 3] == 0) continue;
                if (mode == "invert") { data[i] = (byte)(255 - data[i]); data[i + 1] = (byte)(255 - data[i + 1]); data[i + 2] = (byte)(255 - data[i + 2]); }
                else if (mode is "grayscale" or "threshold" or "auto-threshold")
                {
                    var value = Luma(data[i], data[i + 1], data[i + 2]);
                    data[i] = data[i + 1] = data[i + 2] = mode == "grayscale" ? (byte)value : value >= threshold ? (byte)255 : (byte)0;
                }
                else { data[i] = lookup[data[i]]; data[i + 1] = lookup[data[i + 1]]; data[i + 2] = lookup[data[i + 2]]; }
            }
        }
        if (width * height >= 65_536) Parallel.For(0, height, Row);
        else for (var y = 0; y < height; y++) Row(y);
        return (new JsonObject { ["width"] = width, ["height"] = height }, data);
    }
    private static byte ClampByte(double value) => (byte)Math.Round(Math.Clamp(value, 0, 255), MidpointRounding.ToEven);
}
