using System.IO.Compression;
using System.Text.Json.Nodes;

internal sealed class WebtoonImaging : IDisposable
{
    private const int MaxEdge = 16_384;
    private const int MaxPixels = 25_000_000;
    private const int MaxProbePixels = 4_000_000;
    private const int MaxSessions = 4;
    private const int StripRows = 64;
    private const long MaxCompressedBytes = 256L * 1024 * 1024;
    private const int MinTargetRows = 4;
    private const int MinSliceRows = 2;
    private const int MinWindowRows = 2;

    private readonly Dictionary<string, StreamSession> _sessions = new();

    private sealed class StreamSession : IDisposable
    {
        public int Width { get; }
        public int Height { get; }
        public (byte R, byte G, byte B)? Background { get; }
        public MemoryStream Compressed { get; } = new();
        public ZLibStream ZLib { get; }
        public int WrittenRows { get; set; }
        public bool Damaged { get; set; }
        private bool _zlibClosed;

        public StreamSession(int width, int height, (byte R, byte G, byte B)? background)
        {
            Width = width;
            Height = height;
            Background = background;
            ZLib = new ZLibStream(Compressed, CompressionLevel.Fastest, true);
        }

        public byte[] FinishIdat()
        {
            if (!_zlibClosed)
            {
                ZLib.Dispose();
                _zlibClosed = true;
            }
            return Compressed.ToArray();
        }

        public void Dispose()
        {
            if (!_zlibClosed)
            {
                ZLib.Dispose();
                _zlibClosed = true;
            }
            Compressed.Dispose();
        }
    }

    internal (JsonObject, byte[]) Execute(JsonObject options, byte[] data)
    {
        var action = (string?)options["action"] ?? "";
        return action switch
        {
            "find_cuts" => FindCuts(options, data),
            "encode_png" => EncodePng(options, data),
            "stream_begin" => StreamBegin(options),
            "stream_band" => StreamBand(options, data),
            "stream_finish" => StreamFinish(options),
            "stream_cancel" => StreamCancel(options),
            _ => throw new InvalidDataException("Invalid webtoon action."),
        };
    }

    public void Dispose()
    {
        foreach (var session in _sessions.Values) session.Dispose();
        _sessions.Clear();
    }

    private static int JsRoundPositive(double value) => (int)Math.Floor(value + 0.5);

    private static double PositiveOption(JsonObject options, string key, double fallback)
    {
        if (options[key] is not JsonValue node) return fallback;
        if (!node.TryGetValue<double>(out var value)) return fallback;
        return double.IsFinite(value) && value > 0 ? value : fallback;
    }

    private static (byte R, byte G, byte B)? ParseBackground(JsonObject options)
    {
        var node = options["background"];
        if (node is null) return null;
        if (node is not JsonArray { Count: 3 } array)
            throw new InvalidDataException("Invalid webtoon background color.");
        Span<byte> rgb = stackalloc byte[3];
        for (var i = 0; i < 3; i++)
        {
            if (array[i] is not JsonValue value || !value.TryGetValue<int>(out var channel) || channel is < 0 or > 255)
                throw new InvalidDataException("Invalid webtoon background color.");
            rgb[i] = (byte)channel;
        }
        return (rgb[0], rgb[1], rgb[2]);
    }

    private static void ValidateOutputSize(int width, int height)
    {
        if (width <= 0 || height <= 0 || width > MaxEdge || height > MaxEdge || (long)width * height > MaxPixels)
            throw new InvalidDataException("Invalid webtoon output dimensions.");
    }

    private static (JsonObject, byte[]) FindCuts(JsonObject options, byte[] data)
    {
        var (width, height) = NativeImaging.Dimensions(options, data.Length, MaxProbePixels);
        var target = Math.Max(MinTargetRows, JsRoundPositive(PositiveOption(options, "targetHeight", 1600)));
        var defaultMinH = JsRoundPositive(target * 0.45);
        var minH = Math.Min(target, Math.Max(MinSliceRows, JsRoundPositive(PositiveOption(options, "minSliceHeight", defaultMinH))));
        var slices = new JsonArray();

        if (height <= target + minH * 0.35)
        {
            slices.Add((JsonNode)new JsonObject { ["top"] = 0, ["bottom"] = height, ["height"] = height });
            return (new JsonObject { ["slices"] = slices }, []);
        }

        // Compute per-row horizontal edge and luminance variance matching JS findSmartSliceCuts.
        var strideX = Math.Max(1, width / 256);
        var rowEnergy = new float[height];
        for (var y = 0; y < height; y++)
        {
            var rowOff = y * width * 4;
            var prevLuma = -1;
            double diffSum = 0;
            double lumaSum = 0;
            double lumaSqSum = 0;
            var samples = 0;
            for (var x = 0; x < width; x += strideX)
            {
                var o = rowOff + x * 4;
                var luma = (data[o] * 77 + data[o + 1] * 150 + data[o + 2] * 29) >> 8;
                if (prevLuma >= 0) diffSum += Math.Abs(luma - prevLuma);
                prevLuma = luma;
                lumaSum += luma;
                lumaSqSum += luma * luma;
                samples++;
            }
            if (samples > 1)
            {
                var mean = lumaSum / samples;
                var variance = Math.Max(0.0, lumaSqSum / samples - mean * mean);
                var avgEdge = diffSum / (samples - 1);
                rowEnergy[y] = (float)(avgEdge * 2.0 + Math.Sqrt(variance));
            }
        }

        // 5-row vertical smoothing so a 1px horizontal gap inside lettering is not picked as a gutter.
        var smooth = new float[height];
        for (var y = 0; y < height; y++)
        {
            double sum = 0;
            var count = 0;
            for (var dy = -2; dy <= 2; dy++)
            {
                var ny = y + dy;
                if (ny >= 0 && ny < height)
                {
                    sum += rowEnergy[ny];
                    count++;
                }
            }
            smooth[y] = (float)(sum / Math.Max(1, count));
        }

        var defaultWindow = JsRoundPositive(target * 0.25);
        var window = Math.Max(MinWindowRows, JsRoundPositive(PositiveOption(options, "searchWindow", defaultWindow)));
        var top = 0;
        while (top < height)
        {
            var remaining = height - top;
            if (remaining <= target + minH * 0.35)
            {
                slices.Add((JsonNode)new JsonObject { ["top"] = top, ["bottom"] = height, ["height"] = remaining });
                break;
            }
            var ideal = top + target;
            var lo = Math.Max(top + minH, ideal - window);
            var hi = Math.Min(height - minH, ideal + window);
            if (hi <= lo)
            {
                var cut = Math.Min(height, ideal);
                slices.Add((JsonNode)new JsonObject { ["top"] = top, ["bottom"] = cut, ["height"] = cut - top });
                top = cut;
                continue;
            }
            var bestY = ideal;
            var bestScore = double.PositiveInfinity;
            for (var y = lo; y <= hi; y++)
            {
                var distPenalty = (Math.Abs(y - ideal) / (double)Math.Max(1, window)) * 0.35;
                var score = smooth[y] + distPenalty;
                if (score < bestScore)
                {
                    bestScore = score;
                    bestY = y;
                }
            }
            slices.Add((JsonNode)new JsonObject { ["top"] = top, ["bottom"] = bestY, ["height"] = bestY - top });
            top = bestY;
        }

        return (new JsonObject { ["slices"] = slices }, []);
    }

    private static (JsonObject, byte[]) EncodePng(JsonObject options, byte[] data)
    {
        var (sourceWidth, sourceHeight) = NativeImaging.Dimensions(options, data.Length, MaxPixels);
        var destWidth = (int?)options["destWidth"] ?? sourceWidth;
        var destHeight = (int?)options["destHeight"] ?? sourceHeight;
        ValidateOutputSize(destWidth, destHeight);
        var background = ParseBackground(options);

        using var session = new StreamSession(destWidth, destHeight, background);
        WriteBand(session, data, sourceWidth, sourceHeight, sourceHeight, 0, destHeight, 0, destHeight);
        var png = NativeImaging.BuildPng(destWidth, destHeight, session.FinishIdat());
        return (new JsonObject { ["width"] = destWidth, ["height"] = destHeight }, png);
    }

    private (JsonObject, byte[]) StreamBegin(JsonObject options)
    {
        if (_sessions.Count >= MaxSessions)
            throw new InvalidDataException("Too many active webtoon sessions.");
        var width = (int?)options["width"] ?? 0;
        var height = (int?)options["height"] ?? 0;
        ValidateOutputSize(width, height);
        var background = ParseBackground(options);
        var sessionId = Guid.NewGuid().ToString("N");
        _sessions[sessionId] = new StreamSession(width, height, background);
        return (new JsonObject { ["sessionId"] = sessionId }, []);
    }

    private (JsonObject, byte[]) StreamBand(JsonObject options, byte[] data)
    {
        var sessionId = (string?)options["sessionId"] ?? "";
        if (!_sessions.TryGetValue(sessionId, out var session) || session.Damaged)
            throw new InvalidDataException("Invalid webtoon session.");

        var sourceWidth = (int?)options["sourceWidth"] ?? 0;
        var sourceHeight = (int?)options["sourceHeight"] ?? 0;
        if (sourceWidth <= 0 || sourceHeight <= 0 || sourceWidth > MaxEdge || sourceHeight > MaxEdge ||
            (long)sourceWidth * sourceHeight > MaxPixels || (long)sourceWidth * sourceHeight * 4 != data.Length)
            throw new InvalidDataException("Invalid webtoon band dimensions.");

        var fullSourceHeight = (int?)options["fullSourceHeight"] ?? sourceHeight;
        var sourceRowStart = (int?)options["sourceRowStart"] ?? 0;
        var destRowCount = (int?)options["destRowCount"] ?? 0;
        var fullDestHeight = (int?)options["fullDestHeight"] ?? destRowCount;
        var destRowStart = (int?)options["destRowStart"] ?? 0;

        if (fullSourceHeight <= 0 || sourceRowStart < 0 || (long)sourceRowStart + sourceHeight > fullSourceHeight ||
            destRowCount <= 0 || fullDestHeight <= 0 || destRowStart < 0 ||
            (long)destRowStart + destRowCount > fullDestHeight ||
            (long)session.WrittenRows + destRowCount > session.Height)
            throw new InvalidDataException("Invalid webtoon band range.");

        try
        {
            WriteBand(session, data, sourceWidth, sourceHeight, fullSourceHeight, sourceRowStart, fullDestHeight, destRowStart, destRowCount);
            if (session.Compressed.Length > MaxCompressedBytes)
                throw new InvalidDataException("Webtoon PNG output exceeds memory limit.");
        }
        catch
        {
            session.Damaged = true;
            throw;
        }

        return (new JsonObject { ["writtenRows"] = session.WrittenRows }, []);
    }

    private (JsonObject, byte[]) StreamFinish(JsonObject options)
    {
        var sessionId = (string?)options["sessionId"] ?? "";
        if (!_sessions.Remove(sessionId, out var session))
            throw new InvalidDataException("Invalid webtoon session.");
        using (session)
        {
            if (session.Damaged || session.WrittenRows != session.Height)
                throw new InvalidDataException("Incomplete webtoon stream.");
            var idat = session.FinishIdat();
            if (idat.Length > MaxCompressedBytes)
                throw new InvalidDataException("Webtoon PNG output exceeds memory limit.");
            var png = NativeImaging.BuildPng(session.Width, session.Height, idat);
            return (new JsonObject { ["width"] = session.Width, ["height"] = session.Height }, png);
        }
    }

    private (JsonObject, byte[]) StreamCancel(JsonObject options)
    {
        var sessionId = (string?)options["sessionId"] ?? "";
        var removed = _sessions.Remove(sessionId, out var session);
        session?.Dispose();
        return (new JsonObject { ["cancelled"] = removed }, []);
    }

    private static void WriteBand(
        StreamSession session,
        byte[] source,
        int sourceWidth,
        int sourceHeight,
        int fullSourceHeight,
        int sourceRowStart,
        int fullDestHeight,
        int destRowStart,
        int destRowCount)
    {
        var destWidth = session.Width;
        var rowBytes = destWidth * 4;
        var background = session.Background;
        var identity = sourceWidth == destWidth && fullSourceHeight == fullDestHeight;

        // Fast 1:1 alpha-preserving path streams directly from source rows into zlib with zero extra copy.
        if (identity && background is null)
        {
            for (var row = 0; row < destRowCount; row++)
            {
                var srcRow = destRowStart + row - sourceRowStart;
                if (srcRow < 0 || srcRow >= sourceHeight)
                    throw new InvalidDataException("Webtoon source band does not cover destination rows.");
                session.ZLib.WriteByte(0);
                session.ZLib.Write(source, srcRow * rowBytes, rowBytes);
            }
            session.WrittenRows += destRowCount;
            return;
        }

        // Render in bounded horizontal strips so peak scratch allocation stays O(width * StripRows).
        var stripLength = Math.Min(destRowCount, StripRows);
        var strip = new byte[stripLength * rowBytes];
        var scaleX = (double)sourceWidth / destWidth;
        var scaleY = (double)fullSourceHeight / fullDestHeight;
        var downscaleX = scaleX > 1.0;
        var downscaleY = scaleY > 1.0;

        if (!identity)
        {
            var firstGlobalY = downscaleY
                ? (int)Math.Floor(destRowStart * scaleY)
                : (int)Math.Floor(Math.Clamp((destRowStart + 0.5) * scaleY - 0.5, 0.0, fullSourceHeight - 1));
            var lastRow = destRowStart + destRowCount - 1;
            var lastGlobalY = downscaleY
                ? Math.Min(fullSourceHeight - 1, (int)Math.Ceiling((lastRow + 1) * scaleY) - 1)
                : Math.Min(fullSourceHeight - 1, (int)Math.Ceiling(Math.Clamp((lastRow + 0.5) * scaleY - 0.5, 0.0, fullSourceHeight - 1)));
            if (firstGlobalY < sourceRowStart || lastGlobalY >= sourceRowStart + sourceHeight)
                throw new InvalidDataException("Webtoon source band does not cover destination rows.");
        }

        for (var offset = 0; offset < destRowCount; offset += StripRows)
        {
            var rows = Math.Min(StripRows, destRowCount - offset);
            if (identity && background is { } bg)
            {
                Parallel.For(0, rows, r =>
                {
                    var srcRow = destRowStart + offset + r - sourceRowStart;
                    if (srcRow < 0 || srcRow >= sourceHeight)
                        throw new InvalidDataException("Webtoon source band does not cover destination rows.");
                    var srcOffset = srcRow * rowBytes;
                    var dstOffset = r * rowBytes;
                    for (var i = 0; i < rowBytes; i += 4)
                    {
                        var a = source[srcOffset + i + 3];
                        if (a == 255)
                        {
                            strip[dstOffset + i] = source[srcOffset + i];
                            strip[dstOffset + i + 1] = source[srcOffset + i + 1];
                            strip[dstOffset + i + 2] = source[srcOffset + i + 2];
                            strip[dstOffset + i + 3] = 255;
                        }
                        else if (a == 0)
                        {
                            strip[dstOffset + i] = bg.R;
                            strip[dstOffset + i + 1] = bg.G;
                            strip[dstOffset + i + 2] = bg.B;
                            strip[dstOffset + i + 3] = 255;
                        }
                        else
                        {
                            var inv = 255 - a;
                            strip[dstOffset + i] = (byte)((source[srcOffset + i] * a + bg.R * inv + 127) / 255);
                            strip[dstOffset + i + 1] = (byte)((source[srcOffset + i + 1] * a + bg.G * inv + 127) / 255);
                            strip[dstOffset + i + 2] = (byte)((source[srcOffset + i + 2] * a + bg.B * inv + 127) / 255);
                            strip[dstOffset + i + 3] = 255;
                        }
                    }
                });
            }
            else if (!downscaleX && !downscaleY)
            {
                // Premultiplied bilinear sampling matches ScanGeometry and avoids dark halos on transparent edges.
                Parallel.For(0, rows, r =>
                {
                    var dy = destRowStart + offset + r;
                    var syGlobal = Math.Clamp((dy + 0.5) * scaleY - 0.5, 0.0, fullSourceHeight - 1);
                    var syLocal = Math.Clamp(syGlobal - sourceRowStart, 0.0, sourceHeight - 1);
                    var top = (int)syLocal;
                    var bottom = Math.Min(sourceHeight - 1, top + 1);
                    var fy = syLocal - top;
                    var topRowOffset = top * sourceWidth * 4;
                    var bottomRowOffset = bottom * sourceWidth * 4;
                    var dstRowOffset = r * rowBytes;

                    for (var x = 0; x < destWidth; x++)
                    {
                        var sx = Math.Clamp((x + 0.5) * scaleX - 0.5, 0.0, sourceWidth - 1);
                        var left = (int)sx;
                        var right = Math.Min(sourceWidth - 1, left + 1);
                        var fx = sx - left;

                        var p00 = topRowOffset + left * 4;
                        var p10 = topRowOffset + right * 4;
                        var p01 = bottomRowOffset + left * 4;
                        var p11 = bottomRowOffset + right * 4;

                        var w00 = (1.0 - fx) * (1.0 - fy) * source[p00 + 3];
                        var w10 = fx * (1.0 - fy) * source[p10 + 3];
                        var w01 = (1.0 - fx) * fy * source[p01 + 3];
                        var w11 = fx * fy * source[p11 + 3];
                        var alpha = w00 + w10 + w01 + w11;

                        WriteSampledPixel(
                            strip,
                            dstRowOffset + x * 4,
                            w00 * source[p00] + w10 * source[p10] + w01 * source[p01] + w11 * source[p11],
                            w00 * source[p00 + 1] + w10 * source[p10 + 1] + w01 * source[p01 + 1] + w11 * source[p11 + 1],
                            w00 * source[p00 + 2] + w10 * source[p10 + 2] + w01 * source[p01 + 2] + w11 * source[p11 + 2],
                            alpha,
                            background);
                    }
                });
            }
            else
            {
                // Exact area-weighted box averaging along downscaled axes prevents screentone moire.
                Parallel.For(0, rows, r =>
                {
                    var dy = destRowStart + offset + r;
                    double sy0Global, sy1Global;
                    if (downscaleY)
                    {
                        sy0Global = dy * scaleY;
                        sy1Global = (dy + 1) * scaleY;
                    }
                    else
                    {
                        var center = Math.Clamp((dy + 0.5) * scaleY - 0.5, 0.0, fullSourceHeight - 1);
                        sy0Global = center;
                        sy1Global = center + 1.0;
                    }
                    var yStart = Math.Clamp((int)Math.Floor(sy0Global) - sourceRowStart, 0, sourceHeight - 1);
                    var yEnd = Math.Clamp((int)Math.Ceiling(sy1Global) - 1 - sourceRowStart, yStart, sourceHeight - 1);
                    var dstRowOffset = r * rowBytes;

                    for (var x = 0; x < destWidth; x++)
                    {
                        double sx0, sx1;
                        if (downscaleX)
                        {
                            sx0 = x * scaleX;
                            sx1 = (x + 1) * scaleX;
                        }
                        else
                        {
                            var center = Math.Clamp((x + 0.5) * scaleX - 0.5, 0.0, sourceWidth - 1);
                            sx0 = center;
                            sx1 = center + 1.0;
                        }
                        var xStart = Math.Clamp((int)Math.Floor(sx0), 0, sourceWidth - 1);
                        var xEnd = Math.Clamp((int)Math.Ceiling(sx1) - 1, xStart, sourceWidth - 1);

                        double sumR = 0, sumG = 0, sumB = 0, sumA = 0, totalWeight = 0;
                        for (var sy = yStart; sy <= yEnd; sy++)
                        {
                            var globalY = sy + sourceRowStart;
                            var wy = downscaleY
                                ? Math.Min(sy1Global, globalY + 1.0) - Math.Max(sy0Global, globalY)
                                : 1.0 - Math.Abs(globalY - sy0Global);
                            if (wy <= 0) continue;
                            var srcRowOffset = sy * sourceWidth * 4;
                            for (var sx = xStart; sx <= xEnd; sx++)
                            {
                                var wx = downscaleX
                                    ? Math.Min(sx1, sx + 1.0) - Math.Max(sx0, sx)
                                    : 1.0 - Math.Abs(sx - sx0);
                                if (wx <= 0) continue;
                                var w = wx * wy;
                                var p = srcRowOffset + sx * 4;
                                var wa = w * source[p + 3];
                                sumR += wa * source[p];
                                sumG += wa * source[p + 1];
                                sumB += wa * source[p + 2];
                                sumA += wa;
                                totalWeight += w;
                            }
                        }

                        var norm = totalWeight > 0 ? 1.0 / totalWeight : 0.0;
                        WriteSampledPixel(strip, dstRowOffset + x * 4, sumR * norm, sumG * norm, sumB * norm, sumA * norm, background);
                    }
                });
            }

            for (var r = 0; r < rows; r++)
            {
                session.ZLib.WriteByte(0);
                session.ZLib.Write(strip, r * rowBytes, rowBytes);
            }
            session.WrittenRows += rows;
        }
    }

    private static void WriteSampledPixel(
        byte[] target,
        int offset,
        double premulR,
        double premulG,
        double premulB,
        double alpha,
        (byte R, byte G, byte B)? background)
    {
        if (background is { } bg)
        {
            var inv = Math.Clamp(255.0 - alpha, 0.0, 255.0);
            target[offset] = RoundByte((premulR + bg.R * inv) / 255.0);
            target[offset + 1] = RoundByte((premulG + bg.G * inv) / 255.0);
            target[offset + 2] = RoundByte((premulB + bg.B * inv) / 255.0);
            target[offset + 3] = 255;
            return;
        }
        var outAlpha = RoundByte(alpha);
        target[offset + 3] = outAlpha;
        if (outAlpha == 0 || alpha <= 0)
        {
            target[offset] = target[offset + 1] = target[offset + 2] = 0;
            return;
        }
        target[offset] = RoundByte(premulR / alpha);
        target[offset + 1] = RoundByte(premulG / alpha);
        target[offset + 2] = RoundByte(premulB / alpha);
    }

    private static byte RoundByte(double value) =>
        (byte)Math.Round(Math.Clamp(value, 0.0, 255.0), MidpointRounding.ToEven);
}
