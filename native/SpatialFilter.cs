using System.Text.Json.Nodes;

internal static class SpatialFilter
{
    internal static (JsonObject, byte[]) Execute(JsonObject options, byte[] data)
    {
        var (width, height) = NativeImaging.Dimensions(options, data.Length);
        var mode = (string?)options["mode"];
        var radius = (double?)options["radius"] ?? 8;
        var amount = (double?)options["amount"] ?? 100;
        var noise = (double?)options["noiseThreshold"] ?? 5;
        var k = (double?)options["adaptiveK"] ?? .2;
        if (mode is not ("unsharp" or "adaptive-threshold") || !double.IsFinite(radius) || radius != Math.Floor(radius) || radius < 1 || radius > 32 ||
            !double.IsFinite(amount) || amount < 0 || amount > 300 || !double.IsFinite(noise) || noise < 0 || noise > 64 || !double.IsFinite(k) || k < .05 || k > .5)
            throw new InvalidDataException("Invalid spatial filter options.");
        var reach = (int)radius;
        var output = (byte[])data.Clone();
        var sums = new double[width]; var squares = new double[width];
        int ClampX(int x) => Math.Clamp(x, 0, width - 1);
        double Luma(int x, int y)
        {
            var i = (Math.Clamp(y, 0, height - 1) * width + x) * 4;
            var value = (54 * data[i] + 183 * data[i + 1] + 19 * data[i + 2]) / 256.0;
            return (value * data[i + 3] + 255 * (255 - data[i + 3])) / 255;
        }
        var count = (reach * 2 + 1) * (reach * 2 + 1);
        for (var x = 0; x < width; x++) for (var dy = -reach; dy <= reach; dy++)
        {
            var value = Luma(x, dy); sums[x] += value; squares[x] += value * value;
        }
        for (var y = 0; y < height; y++)
        {
            if (y > 0) for (var x = 0; x < width; x++)
            {
                var before = Luma(x, y - reach - 1); var after = Luma(x, y + reach);
                sums[x] += after - before; squares[x] += after * after - before * before;
            }
            double sum = 0, square = 0;
            for (var dx = -reach; dx <= reach; dx++) { sum += sums[ClampX(dx)]; square += squares[ClampX(dx)]; }
            for (var x = 0; x < width; x++)
            {
                if (x > 0) { sum += sums[ClampX(x + reach)] - sums[ClampX(x - reach - 1)]; square += squares[ClampX(x + reach)] - squares[ClampX(x - reach - 1)]; }
                var i = (y * width + x) * 4;
                if (data[i + 3] == 0) continue;
                var mean = sum / count; var value = Luma(x, y);
                if (mode == "adaptive-threshold")
                {
                    var deviation = Math.Sqrt(Math.Max(0, square / count - mean * mean));
                    var threshold = mean * (1 + k * (deviation / 128 - 1));
                    output[i] = output[i + 1] = output[i + 2] = value <= threshold ? (byte)0 : (byte)255;
                }
                else
                {
                    var difference = value - mean;
                    if (Math.Abs(difference) < noise) continue;
                    for (var c = 0; c < 3; c++) output[i + c] = (byte)Math.Round(Math.Clamp(data[i + c] + difference * amount / 100, 0, 255), MidpointRounding.ToEven);
                }
            }
        }
        return (new JsonObject(), output);
    }
}
