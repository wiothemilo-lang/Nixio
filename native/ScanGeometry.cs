using System.Text.Json.Nodes;

internal static class ScanGeometry
{
    internal static (JsonObject, byte[]) Execute(JsonObject options, byte[] data)
    {
        var (width, height) = NativeImaging.Dimensions(options, data.Length);
        var outputWidth = (int?)options["outputWidth"] ?? 0;
        var outputHeight = (int?)options["outputHeight"] ?? 0;
        if (outputWidth <= 0 || outputHeight <= 0 || (long)outputWidth * outputHeight > 28_000_000 ||
            options["quad"] is not JsonArray { Count: 4 } quad) throw new InvalidDataException("Invalid scan geometry.");

        var points = new (double X, double Y)[4];
        for (var i = 0; i < points.Length; i++)
        {
            if (quad[i] is not JsonArray { Count: 2 } point) throw new InvalidDataException("Invalid scan corner.");
            var x = (double?)point[0] ?? double.NaN;
            var y = (double?)point[1] ?? double.NaN;
            if (!double.IsFinite(x) || !double.IsFinite(y) || x is < 0 or > 1 || y is < 0 or > 1)
                throw new InvalidDataException("Invalid scan corner.");
            points[i] = (x, y);
        }
        for (var i = 0; i < points.Length; i++)
        {
            var a = points[i];
            var b = points[(i + 1) % 4];
            var c = points[(i + 2) % 4];
            if ((b.X - a.X) * (c.Y - b.Y) - (b.Y - a.Y) * (c.X - b.X) <= 1e-7)
                throw new InvalidDataException("Invalid scan corners.");
        }

        var (x0, y0) = points[0];
        var (x1, y1) = points[1];
        var (x2, y2) = points[2];
        var (x3, y3) = points[3];
        var dx1 = x1 - x2; var dx2 = x3 - x2; var dx3 = x0 - x1 + x2 - x3;
        var dy1 = y1 - y2; var dy2 = y3 - y2; var dy3 = y0 - y1 + y2 - y3;
        var determinant = dx1 * dy2 - dx2 * dy1;
        var g = (dx3 * dy2 - dx2 * dy3) / determinant;
        var h = (dx1 * dy3 - dx3 * dy1) / determinant;
        var aX = x1 - x0 + g * x1; var bX = x3 - x0 + h * x3;
        var aY = y1 - y0 + g * y1; var bY = y3 - y0 + h * y3;
        var result = new byte[outputWidth * outputHeight * 4];
        static byte Round(double value) => (byte)Math.Round(Math.Clamp(value, 0, 255), MidpointRounding.ToEven);

        // The inverse transform visits each output pixel once, with independent rows.
        Parallel.For(0, outputHeight, j =>
        {
            var v = (j + .5) / outputHeight;
            for (var i = 0; i < outputWidth; i++)
            {
                var u = (i + .5) / outputWidth;
                var z = g * u + h * v + 1;
                var x = Math.Clamp((aX * u + bX * v + x0) / z * width - .5, 0, width - 1);
                var y = Math.Clamp((aY * u + bY * v + y0) / z * height - .5, 0, height - 1);
                var left = (int)x; var top = (int)y;
                var f = x - left; var e = y - top;
                var p = (top * width + left) * 4;
                var q = p + (left + 1 < width ? 4 : 0);
                var r = p + (top + 1 < height ? width * 4 : 0);
                var s = r + q - p;
                var w0 = (1 - f) * (1 - e) * data[p + 3];
                var w1 = f * (1 - e) * data[q + 3];
                var w2 = (1 - f) * e * data[r + 3];
                var w3 = f * e * data[s + 3];
                var alpha = w0 + w1 + w2 + w3;
                var offset = (j * outputWidth + i) * 4;
                result[offset + 3] = Round(alpha);
                if (result[offset + 3] == 0) continue;
                for (var channel = 0; channel < 3; channel++)
                    result[offset + channel] = Round((w0 * data[p + channel] + w1 * data[q + channel] +
                        w2 * data[r + channel] + w3 * data[s + channel]) / alpha);
            }
        });
        return (new JsonObject(), result);
    }
}
