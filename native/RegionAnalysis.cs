using System.Buffers;
using System.Runtime.CompilerServices;
using System.Text.Json.Nodes;

internal static class RegionAnalysis
{
    private static double JsRound(double value) => Math.Floor(value + 0.5);
    private static double Round2(double value) => JsRound(value * 100.0) / 100.0;
    private static double Round4(double value) => JsRound(value * 10000.0) / 10000.0;

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static int LumAt(byte[] data, int offset)
    {
        var a = data[offset + 3];
        var lum = (data[offset] * 77 + data[offset + 1] * 150 + data[offset + 2] * 29 + 128) >> 8;
        if (a == 255) return lum;
        if (a == 0) return 255;
        return (lum * a + 255 * (255 - a) + 127) / 255;
    }

    private sealed class StripTotals
    {
        public readonly int[] Histogram = new int[256];
        public readonly int[] BandInk;
        public readonly int[] BandWhite;
        public readonly double[] BandEdge;
        public readonly int[] BandCount;
        public readonly double[] TileSum;
        public readonly int[] TileInk;
        public readonly byte[] TileMin;
        public readonly byte[] TileMax;
        public readonly int[] TileN;
        public long Sampled;
        public long ShadowClip;
        public long HighlightClip;
        public long LaplacianSum;
        public long LaplacianSq;
        public long LaplacianN;
        public long HorizEdgeSum;
        public long VertEdgeSum;

        public StripTotals(int bandCount, int tileCount)
        {
            BandInk = new int[bandCount];
            BandWhite = new int[bandCount];
            BandEdge = new double[bandCount];
            BandCount = new int[bandCount];
            TileSum = new double[tileCount];
            TileInk = new int[tileCount];
            TileMin = new byte[tileCount];
            Array.Fill(TileMin, (byte)255);
            TileMax = new byte[tileCount];
            TileN = new int[tileCount];
        }
    }

    private static int ReadClampedInt(JsonNode? node, int fallback, int min, int max)
    {
        if (node is JsonValue value && value.TryGetValue<double>(out var num) && double.IsFinite(num))
            return Math.Clamp((int)Math.Clamp(Math.Truncate(num), int.MinValue, int.MaxValue), min, max);
        return Math.Clamp(fallback, min, max);
    }

    internal static (JsonObject, byte[]) Execute(JsonObject options, byte[] data)
    {
        var (width, height) = NativeImaging.Dimensions(options, data.Length);
        var pixels = (long)width * height;

        var defaultBands = Math.Min(64, Math.Max(8, (int)Math.Ceiling(height / 120.0)));
        var bandCount = ReadClampedInt(options["bands"], defaultBands, 4, 128);
        var tileCols = ReadClampedInt(options["tileCols"], 8, 1, 32);
        var defaultTileRows = Math.Min(24, Math.Max(4, (int)JsRound((double)height / width * tileCols)));
        var tileRows = ReadClampedInt(options["tileRows"], defaultTileRows, 1, 64);
        var defaultStride = Math.Max(1, (int)Math.Floor(Math.Sqrt(pixels / 600_000.0)));
        var stride = ReadClampedInt(options["stride"], defaultStride, 1, 8);

        var tileCount = checked(tileCols * tileRows);
        var sampledRows = (height + stride - 1) / stride;
        var sampledCols = (width + stride - 1) / stride;

        byte[]? lumGrid = null;
        int[]? tcLut = null;
        try
        {
            // Precompute a compact sampled luminance grid once (1 byte/sample) in parallel,
            // avoiding 5x redundant RGBA-to-luminance conversions in the 4-neighbor Laplacian stencil.
            lumGrid = ArrayPool<byte>.Shared.Rent(checked(sampledRows * sampledCols));
            tcLut = ArrayPool<int>.Shared.Rent(sampledCols);
            for (var sx = 0; sx < sampledCols; sx++)
                tcLut[sx] = Math.Min(tileCols - 1, (int)((long)(sx * stride) * tileCols / width));
            var maxDop = Math.Clamp(Environment.ProcessorCount, 1, 4);
            var parallelOptions = new ParallelOptions { MaxDegreeOfParallelism = maxDop };

            if (sampledRows >= 32 && (long)sampledRows * sampledCols >= 65_536)
            {
                Parallel.For(0, sampledRows, parallelOptions, sy =>
                {
                    var y = sy * stride;
                    var rowBase = y * width;
                    var gridRow = sy * sampledCols;
                    for (var sx = 0; sx < sampledCols; sx++)
                    {
                        lumGrid[gridRow + sx] = (byte)LumAt(data, (rowBase + sx * stride) * 4);
                    }
                });
            }
            else
            {
                for (var sy = 0; sy < sampledRows; sy++)
                {
                    var y = sy * stride;
                    var rowBase = y * width;
                    var gridRow = sy * sampledCols;
                    for (var sx = 0; sx < sampledCols; sx++)
                    {
                        lumGrid[gridRow + sx] = (byte)LumAt(data, (rowBase + sx * stride) * 4);
                    }
                }
            }

            var strips = sampledRows >= 64 && (long)sampledRows * sampledCols >= 131_072 ? maxDop : 1;
            var partials = new StripTotals[strips];
            for (var p = 0; p < strips; p++) partials[p] = new StripTotals(bandCount, tileCount);

            void ProcessStrip(int stripIndex)
            {
                var syStart = stripIndex * sampledRows / strips;
                var syEnd = (stripIndex + 1) * sampledRows / strips;
                var acc = partials[stripIndex];
                var hist = acc.Histogram;
                var bInk = acc.BandInk;
                var bWhite = acc.BandWhite;
                var bEdge = acc.BandEdge;
                var bCount = acc.BandCount;
                var tSum = acc.TileSum;
                var tInk = acc.TileInk;
                var tMin = acc.TileMin;
                var tMax = acc.TileMax;
                var tN = acc.TileN;

                var hasInteriorCols = sampledCols >= 3 && (sampledCols - 2) * stride + stride < width;
                for (var sy = syStart; sy < syEnd; sy++)
                {
                    var y = sy * stride;
                    var band = Math.Min(bandCount - 1, (int)((long)y * bandCount / height));
                    var tr = Math.Min(tileRows - 1, (int)((long)y * tileRows / height));
                    var tileRowBase = tr * tileCols;
                    var gridRow = sy * sampledCols;
                    var rowInteriorY = y >= stride && y + stride < height;
                    var prevGridRow = (sy > 0 ? sy - 1 : 0) * sampledCols;
                    var nextGridRow = (sy + 1 < sampledRows ? sy + 1 : sampledRows - 1) * sampledCols;

                    int rowInk = 0;
                    int rowWhite = 0;
                    long rowEdge2 = 0;

                    for (var sx = 0; sx < sampledCols; sx++)
                    {
                        var lum = lumGrid[gridRow + sx];
                        hist[lum]++;
                        if (lum < 12) acc.ShadowClip++;
                        if (lum > 243) acc.HighlightClip++;
                        if (lum < 96) rowInk++;
                        if (lum > 235) rowWhite++;

                        var tIdx = tileRowBase + tcLut[sx];
                        tN[tIdx]++;
                        tSum[tIdx] += lum;
                        if (lum < 96) tInk[tIdx]++;
                        if (lum < tMin[tIdx]) tMin[tIdx] = lum;
                        if (lum > tMax[tIdx]) tMax[tIdx] = lum;

                        if (rowInteriorY && hasInteriorCols && sx > 0 && sx + 1 < sampledCols)
                        {
                            var x = sx * stride;
                            if (x + stride < width)
                            {
                                var lumL = lumGrid[gridRow + sx - 1];
                                var lumR = lumGrid[gridRow + sx + 1];
                                var lumU = lumGrid[prevGridRow + sx];
                                var lumD = lumGrid[nextGridRow + sx];
                                var gx = Math.Abs(lumR - lumL);
                                var gy = Math.Abs(lumD - lumU);
                                acc.HorizEdgeSum += gx;
                                acc.VertEdgeSum += gy;
                                rowEdge2 += gx + gy;
                                var lap = lumL + lumR + lumU + lumD - 4 * lum;
                                acc.LaplacianSum += lap;
                                acc.LaplacianSq += (long)lap * lap;
                                acc.LaplacianN++;
                            }
                        }
                    }

                    acc.Sampled += sampledCols;
                    bCount[band] += sampledCols;
                    bInk[band] += rowInk;
                    bWhite[band] += rowWhite;
                    bEdge[band] += rowEdge2 * 0.5;
                }
            }

            if (strips > 1) Parallel.For(0, strips, parallelOptions, ProcessStrip);
            else ProcessStrip(0);

            // Deterministic reduction in strip index order
            var histogram = new int[256];
            var bandInk = new int[bandCount];
            var bandWhite = new int[bandCount];
            var bandEdge = new double[bandCount];
            var bandCountArr = new int[bandCount];
            var tileSum = new double[tileCount];
            var tileInk = new int[tileCount];
            var tileMin = new byte[tileCount];
            Array.Fill(tileMin, (byte)255);
            var tileMax = new byte[tileCount];
            var tileN = new int[tileCount];

            long sampled = 0, shadowClip = 0, highlightClip = 0;
            long laplacianSum = 0, laplacianSq = 0, laplacianN = 0;
            long horizEdgeSum = 0, vertEdgeSum = 0;

            for (var p = 0; p < strips; p++)
            {
                var acc = partials[p];
                sampled += acc.Sampled;
                shadowClip += acc.ShadowClip;
                highlightClip += acc.HighlightClip;
                laplacianSum += acc.LaplacianSum;
                laplacianSq += acc.LaplacianSq;
                laplacianN += acc.LaplacianN;
                horizEdgeSum += acc.HorizEdgeSum;
                vertEdgeSum += acc.VertEdgeSum;
                for (var i = 0; i < 256; i++) histogram[i] += acc.Histogram[i];
                for (var b = 0; b < bandCount; b++)
                {
                    bandInk[b] += acc.BandInk[b];
                    bandWhite[b] += acc.BandWhite[b];
                    bandEdge[b] += acc.BandEdge[b];
                    bandCountArr[b] += acc.BandCount[b];
                }
                for (var t = 0; t < tileCount; t++)
                {
                    tileSum[t] += acc.TileSum[t];
                    tileInk[t] += acc.TileInk[t];
                    if (acc.TileMin[t] < tileMin[t]) tileMin[t] = acc.TileMin[t];
                    if (acc.TileMax[t] > tileMax[t]) tileMax[t] = acc.TileMax[t];
                    tileN[t] += acc.TileN[t];
                }
            }

            int Percentile(double fraction)
            {
                var target = sampled * fraction;
                long acc = 0;
                for (var i = 0; i < 256; i++)
                {
                    acc += histogram[i];
                    if (acc >= target) return i;
                }
                return 255;
            }

            var p05 = Percentile(0.05);
            var p50 = Percentile(0.5);
            var p95 = Percentile(0.95);
            var lapMean = laplacianN > 0 ? (double)laplacianSum / laplacianN : 0.0;
            var lapVariance = laplacianN > 0 ? Math.Max(0.0, (double)laplacianSq / laplacianN - lapMean * lapMean) : 0.0;
            var edgeRatio = vertEdgeSum > 0 ? (double)horizEdgeSum / vertEdgeSum : 1.0;

            var bands = new JsonArray();
            for (var b = 0; b < bandCount; b++)
            {
                var n = Math.Max(1, bandCountArr[b]);
                var inkRatio = (double)bandInk[b] / n;
                var whiteRatio = (double)bandWhite[b] / n;
                var edgeEnergy = bandEdge[b] / n;
                bands.Add((JsonNode)new JsonObject
                {
                    ["index"] = b,
                    ["yStart"] = Round4((double)b / bandCount),
                    ["yEnd"] = Round4((double)(b + 1) / bandCount),
                    ["inkRatio"] = Round4(inkRatio),
                    ["whiteRatio"] = Round4(whiteRatio),
                    ["edgeEnergy"] = Round2(edgeEnergy),
                    ["isGutter"] = whiteRatio >= 0.92 && inkRatio <= 0.015 && edgeEnergy < 4.0,
                });
            }

            var tiles = new JsonArray();
            for (var tr = 0; tr < tileRows; tr++)
            {
                for (var tc = 0; tc < tileCols; tc++)
                {
                    var idx = tr * tileCols + tc;
                    var n = tileN[idx];
                    tiles.Add((JsonNode)new JsonObject
                    {
                        ["col"] = tc,
                        ["row"] = tr,
                        ["meanLuminance"] = n > 0 ? Round2(tileSum[idx] / n) : 255.0,
                        ["minLuminance"] = n > 0 ? tileMin[idx] : 255,
                        ["maxLuminance"] = n > 0 ? tileMax[idx] : 255,
                        ["inkRatio"] = n > 0 ? Round4((double)tileInk[idx] / n) : 0.0,
                    });
                }
            }

            var sharpness = Math.Sqrt(lapVariance);
            var reply = new JsonObject
            {
                ["width"] = width,
                ["height"] = height,
                ["stride"] = stride,
                ["sampledPixels"] = sampled,
                ["ocrQuality"] = new JsonObject
                {
                    ["sharpnessScore"] = Round2(sharpness),
                    ["contrastSpread"] = p95 - p05,
                    ["p05"] = p05,
                    ["p50"] = p50,
                    ["p95"] = p95,
                    ["shadowClipRatio"] = Round4((double)shadowClip / Math.Max(1L, sampled)),
                    ["highlightClipRatio"] = Round4((double)highlightClip / Math.Max(1L, sampled)),
                    ["hvEdgeRatio"] = Round4(edgeRatio),
                    ["lowContrastWarning"] = p95 - p05 < 60,
                    ["blurWarning"] = laplacianN > 16 && sharpness < 12.0,
                },
                ["bands"] = bands,
                ["tiles"] = tiles,
                ["tileCols"] = tileCols,
                ["tileRows"] = tileRows,
            };
            return (reply, []);
        }
        finally
        {
            if (lumGrid is not null) ArrayPool<byte>.Shared.Return(lumGrid);
            if (tcLut is not null) ArrayPool<int>.Shared.Return(tcLut);
        }
    }
}
