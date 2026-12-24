using System.Buffers;
using System.Runtime.InteropServices;
using System.Text.Json.Nodes;

internal static class ImageDiff
{
    private const int MaxPixels = 28_000_000;
    private const int MaxHeatmapDim = 512;
    private const int MaxTopTiles = 64;

    private static double JsRound(double value) => Math.Floor(value + 0.5);
    private static double Round2(double value) => JsRound(value * 100.0) / 100.0;
    private static double Round4(double value) => JsRound(value * 10000.0) / 10000.0;

    private readonly record struct TileSummary(
        int Tx, int Ty, int X, int Y, int W, int H,
        int ChangedPixels, double ChangedRatio, double MeanDiff, byte MaxDiff);

    private static int ReadExactInt(JsonNode? node, int fallback)
    {
        if (node is JsonValue value && value.TryGetValue<double>(out var num) && double.IsFinite(num) && Math.Truncate(num) == num && num >= int.MinValue && num <= int.MaxValue)
            return (int)num;
        return fallback;
    }

    private static int ReadClampedInt(JsonNode? node, int fallback, int min, int max)
    {
        if (node is JsonValue value && value.TryGetValue<double>(out var num) && double.IsFinite(num))
            return Math.Clamp((int)Math.Clamp(Math.Truncate(num), int.MinValue, int.MaxValue), min, max);
        return Math.Clamp(fallback, min, max);
    }

    private static bool ReadBoolStrict(JsonNode? node)
    {
        return node is JsonValue value && value.TryGetValue<bool>(out var b) && b;
    }

    internal static (JsonObject, byte[]) Execute(JsonObject options, byte[] data)
    {
        var width = ReadExactInt(options["width"], 0);
        var height = ReadExactInt(options["height"], 0);
        var afterWidth = ReadExactInt(options["afterWidth"], width);
        var afterHeight = ReadExactInt(options["afterHeight"], height);
        if (width <= 0 || height <= 0 || afterWidth <= 0 || afterHeight <= 0)
            throw new InvalidDataException("Invalid image dimensions.");

        if (width != afterWidth || height != afterHeight)
        {
            return (new JsonObject
            {
                ["mismatch"] = true,
                ["code"] = "DIMENSION_MISMATCH",
                ["diagnostic"] = $"Image dimensions differ: before {width}x{height} vs after {afterWidth}x{afterHeight}.",
                ["beforeWidth"] = width,
                ["beforeHeight"] = height,
                ["afterWidth"] = afterWidth,
                ["afterHeight"] = afterHeight,
            }, []);
        }

        long pixelCount;
        int singleBytes;
        try
        {
            pixelCount = checked((long)width * height);
            if (pixelCount > MaxPixels) throw new InvalidDataException("Image exceeds maximum pixel limit.");
            singleBytes = checked((int)(pixelCount * 4));
            var expectedTotal = checked(singleBytes * 2L);
            if (data.LongLength != expectedTotal)
                throw new InvalidDataException("Image diff payload must contain two equal-size RGBA buffers.");
        }
        catch (OverflowException)
        {
            throw new InvalidDataException("Image dimensions overflowed.");
        }

        var threshold = ReadClampedInt(options["threshold"], 4, 0, 255);
        var tileSize = ReadClampedInt(options["tileSize"], 64, 16, 256);
        var maxTiles = ReadClampedInt(options["maxTiles"], 24, 1, MaxTopTiles);
        var includeHeatmap = ReadBoolStrict(options["includeHeatmap"]);
        var heatmapMaxDim = ReadClampedInt(options["heatmapMaxDim"], 256, 16, MaxHeatmapDim);

        var tilesX = (width + tileSize - 1) / tileSize;
        var tilesY = (height + tileSize - 1) / tileSize;
        var tileCount = checked(tilesX * tilesY);

        int[]? tileChanged = null;
        double[]? tileDiffSum = null;
        byte[]? tileMaxDiff = null;
        int[]? tilePixels = null;

        var hmWidth = 0;
        var hmHeight = 0;
        double[]? hmSum = null;
        int[]? hmCount = null;
        byte[]? hmMax = null;
        int[]? hmXLut = null;
        var hmSize = 0;

        try
        {
            tileChanged = ArrayPool<int>.Shared.Rent(tileCount);
            tileDiffSum = ArrayPool<double>.Shared.Rent(tileCount);
            tileMaxDiff = ArrayPool<byte>.Shared.Rent(tileCount);
            tilePixels = ArrayPool<int>.Shared.Rent(tileCount);
            Array.Clear(tileChanged, 0, tileCount);
            Array.Clear(tileDiffSum, 0, tileCount);
            Array.Clear(tileMaxDiff, 0, tileCount);
            Array.Clear(tilePixels, 0, tileCount);
            if (includeHeatmap)
            {
                var scale = Math.Min(1.0, (double)heatmapMaxDim / Math.Max(width, height));
                hmWidth = Math.Max(1, (int)JsRound(width * scale));
                hmHeight = Math.Max(1, (int)JsRound(height * scale));
                hmSize = checked(hmWidth * hmHeight);
                hmSum = ArrayPool<double>.Shared.Rent(hmSize);
                hmCount = ArrayPool<int>.Shared.Rent(hmSize);
                hmMax = ArrayPool<byte>.Shared.Rent(hmSize);
                hmXLut = ArrayPool<int>.Shared.Rent(width);
                Array.Clear(hmSum, 0, hmSize);
                Array.Clear(hmCount, 0, hmSize);
                Array.Clear(hmMax, 0, hmSize);
                for (var x = 0; x < width; x++) hmXLut[x] = Math.Min(hmWidth - 1, (int)((long)x * hmWidth / width));
            }

            long changedPixels = 0;
            long alphaDiffPixels = 0;
            double totalDiffSum = 0;
            byte maxAbsDiff = 0;
            var minChangedX = width;
            var minChangedY = height;
            var maxChangedX = -1;
            var maxChangedY = -1;

            var maxDop = Math.Clamp(Environment.ProcessorCount, 1, 4);
            var parallelOptions = new ParallelOptions { MaxDegreeOfParallelism = maxDop };
            var rowTotals = new (long Changed, long AlphaDiff, double DiffSum, byte MaxDiff, int MinX, int MinY, int MaxX, int MaxY)[tilesY];

            if (tilesY >= 2 && pixelCount >= 131_072)
            {
                if (!includeHeatmap)
                {
                    Parallel.For(0, tilesY, parallelOptions, ty =>
                    {
                        rowTotals[ty] = ProcessTileRow(data, singleBytes, width, height, ty, tileSize, tilesX, threshold,
                            tileChanged, tileDiffSum, tileMaxDiff, tilePixels, false, 0, 0, null, null, null, null);
                    });
                }
                else
                {
                    // Partition tile rows into at most maxDop (<= 4) contiguous strips so simultaneous
                    // ArrayPool rentals stay bounded (<= 12 buffers) even on extreme tall webtoons.
                    var strips = Math.Min(maxDop, tilesY);
                    var perStripHmSum = new double[]?[strips];
                    var perStripHmCount = new int[]?[strips];
                    var perStripHmMax = new byte[]?[strips];
                    var perStripHmStart = new int[strips];
                    var perStripHmRows = new int[strips];
                    var stripStartTy = new int[strips];
                    var stripEndTy = new int[strips];
                    try
                    {
                        for (var s = 0; s < strips; s++)
                        {
                            var ty0 = (int)((long)s * tilesY / strips);
                            var ty1 = (int)((long)(s + 1) * tilesY / strips);
                            stripStartTy[s] = ty0;
                            stripEndTy[s] = ty1;
                            var y0 = ty0 * tileSize;
                            var y1 = Math.Min(height, ty1 * tileSize) - 1;
                            var h0 = Math.Min(hmHeight - 1, (int)((long)y0 * hmHeight / height));
                            var h1 = Math.Min(hmHeight - 1, (int)((long)y1 * hmHeight / height));
                            perStripHmStart[s] = h0;
                            perStripHmRows[s] = h1 - h0 + 1;
                            var sliceLen = checked(perStripHmRows[s] * hmWidth);
                            perStripHmSum[s] = ArrayPool<double>.Shared.Rent(sliceLen);
                            perStripHmCount[s] = ArrayPool<int>.Shared.Rent(sliceLen);
                            perStripHmMax[s] = ArrayPool<byte>.Shared.Rent(sliceLen);
                            Array.Clear(perStripHmSum[s]!, 0, sliceLen);
                            Array.Clear(perStripHmCount[s]!, 0, sliceLen);
                            Array.Clear(perStripHmMax[s]!, 0, sliceLen);
                        }
                        Parallel.For(0, strips, parallelOptions, s =>
                        {
                            var sSum = perStripHmSum[s];
                            var sCount = perStripHmCount[s];
                            var sMax = perStripHmMax[s];
                            var hBase = perStripHmStart[s];
                            for (var ty = stripStartTy[s]; ty < stripEndTy[s]; ty++)
                            {
                                rowTotals[ty] = ProcessTileRow(data, singleBytes, width, height, ty, tileSize, tilesX, threshold,
                                    tileChanged, tileDiffSum, tileMaxDiff, tilePixels, true, hmWidth, hmHeight,
                                    sSum, sCount, sMax, hmXLut, hBase);
                            }
                        });
                        for (var s = 0; s < strips; s++)
                        {
                            var baseIdx = perStripHmStart[s] * hmWidth;
                            var sliceLen = perStripHmRows[s] * hmWidth;
                            var sumArr = perStripHmSum[s]!;
                            var countArr = perStripHmCount[s]!;
                            var maxArr = perStripHmMax[s]!;
                            for (var k = 0; k < sliceLen; k++)
                            {
                                hmSum![baseIdx + k] += sumArr[k];
                                hmCount![baseIdx + k] += countArr[k];
                                if (maxArr[k] > hmMax![baseIdx + k]) hmMax[baseIdx + k] = maxArr[k];
                            }
                        }
                    }
                    finally
                    {
                        for (var s = 0; s < strips; s++)
                        {
                            if (perStripHmSum[s] is not null) ArrayPool<double>.Shared.Return(perStripHmSum[s]!);
                            if (perStripHmCount[s] is not null) ArrayPool<int>.Shared.Return(perStripHmCount[s]!);
                            if (perStripHmMax[s] is not null) ArrayPool<byte>.Shared.Return(perStripHmMax[s]!);
                        }
                    }
                }
            }
            else
            {
                for (var ty = 0; ty < tilesY; ty++)
                {
                    rowTotals[ty] = ProcessTileRow(data, singleBytes, width, height, ty, tileSize, tilesX, threshold,
                        tileChanged, tileDiffSum, tileMaxDiff, tilePixels, includeHeatmap, hmWidth, hmHeight, hmSum, hmCount, hmMax, hmXLut);
                }
            }

            for (var ty = 0; ty < tilesY; ty++)
            {
                var r = rowTotals[ty];
                changedPixels += r.Changed;
                alphaDiffPixels += r.AlphaDiff;
                totalDiffSum += r.DiffSum;
                if (r.MaxDiff > maxAbsDiff) maxAbsDiff = r.MaxDiff;
                if (r.MaxX >= 0)
                {
                    if (r.MinX < minChangedX) minChangedX = r.MinX;
                    if (r.MinY < minChangedY) minChangedY = r.MinY;
                    if (r.MaxX > maxChangedX) maxChangedX = r.MaxX;
                    if (r.MaxY > maxChangedY) maxChangedY = r.MaxY;
                }
            }

            var tiles = new List<TileSummary>();
            for (var ty = 0; ty < tilesY; ty++)
            {
                for (var tx = 0; tx < tilesX; tx++)
                {
                    var idx = ty * tilesX + tx;
                    if (tileChanged[idx] == 0) continue;
                    var px = tx * tileSize;
                    var py = ty * tileSize;
                    var pw = Math.Min(tileSize, width - px);
                    var ph = Math.Min(tileSize, height - py);
                    var count = tilePixels[idx];
                    tiles.Add(new TileSummary(
                        tx, ty, px, py, pw, ph,
                        tileChanged[idx],
                        Round4((double)tileChanged[idx] / count),
                        Round2(tileDiffSum[idx] / count),
                        tileMaxDiff[idx]));
                }
            }

            tiles.Sort((a, b) =>
            {
                var c = b.ChangedRatio.CompareTo(a.ChangedRatio);
                if (c != 0) return c;
                c = b.MeanDiff.CompareTo(a.MeanDiff);
                if (c != 0) return c;
                c = a.Ty.CompareTo(b.Ty);
                if (c != 0) return c;
                return a.Tx.CompareTo(b.Tx);
            });

            var topTiles = new JsonArray();
            var limit = Math.Min(maxTiles, tiles.Count);
            for (var i = 0; i < limit; i++)
            {
                var tile = tiles[i];
                topTiles.Add((JsonNode)new JsonObject
                {
                    ["tx"] = tile.Tx,
                    ["ty"] = tile.Ty,
                    ["x"] = tile.X,
                    ["y"] = tile.Y,
                    ["w"] = tile.W,
                    ["h"] = tile.H,
                    ["changedPixels"] = tile.ChangedPixels,
                    ["changedRatio"] = tile.ChangedRatio,
                    ["meanDiff"] = tile.MeanDiff,
                    ["maxDiff"] = tile.MaxDiff,
                });
            }

            byte[] heatmapBytes = [];
            if (includeHeatmap && hmSum is not null && hmCount is not null && hmMax is not null)
            {
                heatmapBytes = new byte[hmSize * 4];
                for (var i = 0; i < hmSize; i++)
                {
                    if (hmCount[i] == 0 || hmMax[i] == 0) continue;
                    var meanIntensity = hmSum[i] / hmCount[i];
                    var intensity = Math.Min(255, (int)JsRound(meanIntensity * 0.65 + hmMax[i] * 0.35));
                    var (r, g, b, a) = HeatmapColor(intensity);
                    var o = i * 4;
                    heatmapBytes[o] = r;
                    heatmapBytes[o + 1] = g;
                    heatmapBytes[o + 2] = b;
                    heatmapBytes[o + 3] = a;
                }
            }

            JsonNode? changedBounds = maxChangedX >= 0
                ? new JsonObject
                {
                    ["x"] = minChangedX,
                    ["y"] = minChangedY,
                    ["w"] = maxChangedX - minChangedX + 1,
                    ["h"] = maxChangedY - minChangedY + 1,
                }
                : null;

            var reply = new JsonObject
            {
                ["width"] = width,
                ["height"] = height,
                ["threshold"] = threshold,
                ["totalPixels"] = pixelCount,
                ["changedPixels"] = changedPixels,
                ["changedRatio"] = Round4((double)changedPixels / pixelCount),
                ["alphaDiffPixels"] = alphaDiffPixels,
                ["meanAbsDiff"] = Round2(totalDiffSum / pixelCount),
                ["maxAbsDiff"] = maxAbsDiff,
                ["changedBounds"] = changedBounds,
                ["changedTileCount"] = tiles.Count,
                ["topTiles"] = topTiles,
                ["heatmapWidth"] = hmWidth,
                ["heatmapHeight"] = hmHeight,
            };
            return (reply, heatmapBytes);
        }
        finally
        {
            if (tileChanged is not null) ArrayPool<int>.Shared.Return(tileChanged);
            if (tileDiffSum is not null) ArrayPool<double>.Shared.Return(tileDiffSum);
            if (tileMaxDiff is not null) ArrayPool<byte>.Shared.Return(tileMaxDiff);
            if (tilePixels is not null) ArrayPool<int>.Shared.Return(tilePixels);
            if (hmSum is not null) ArrayPool<double>.Shared.Return(hmSum);
            if (hmCount is not null) ArrayPool<int>.Shared.Return(hmCount);
            if (hmMax is not null) ArrayPool<byte>.Shared.Return(hmMax);
            if (hmXLut is not null) ArrayPool<int>.Shared.Return(hmXLut);
        }
    }

    private static (long Changed, long AlphaDiff, double DiffSum, byte MaxDiff, int MinX, int MinY, int MaxX, int MaxY)
        ProcessTileRow(
            byte[] data,
            int secondOffset,
            int width,
            int height,
            int ty,
            int tileSize,
            int tilesX,
            int threshold,
            int[] tileChanged,
            double[] tileDiffSum,
            byte[] tileMaxDiff,
            int[] tilePixels,
            bool includeHeatmap,
            int hmWidth,
            int hmHeight,
            double[]? hmSum,
            int[]? hmCount,
            byte[]? hmMax,
            int[]? hmXLut,
            int hmYOffset = 0)
    {
        var yStart = ty * tileSize;
        var yEnd = Math.Min(height, yStart + tileSize);
        var tileRow = ty * tilesX;
        var beforeU32 = MemoryMarshal.Cast<byte, uint>(data.AsSpan(0, secondOffset));
        var afterU32 = MemoryMarshal.Cast<byte, uint>(data.AsSpan(secondOffset, secondOffset));

        long changed = 0;
        long alphaDiff = 0;
        double diffSum = 0;
        byte maxDiff = 0;
        var minX = width;
        var minY = height;
        var maxX = -1;
        var maxY = -1;

        for (var tx = 0; tx < tilesX; tx++)
        {
            var xStart = tx * tileSize;
            var xEnd = Math.Min(width, xStart + tileSize);
            tilePixels[tileRow + tx] = (yEnd - yStart) * (xEnd - xStart);
        }

        for (var y = yStart; y < yEnd; y++)
        {
            var hmY = includeHeatmap ? Math.Min(hmHeight - 1, (int)((long)y * hmHeight / height)) - hmYOffset : 0;
            var hmRow = hmY * hmWidth;
            var rowPixelBase = y * width;

            for (var tx = 0; tx < tilesX; tx++)
            {
                var xStart = tx * tileSize;
                var xEnd = Math.Min(width, xStart + tileSize);
                var tIdx = tileRow + tx;

                // Fast-skip completely identical tile spans when heatmap counts aren't needed per pixel,
                // or quickly accumulate counts when heatmap is enabled.
                if (!includeHeatmap &&
                    beforeU32.Slice(rowPixelBase + xStart, xEnd - xStart)
                        .SequenceEqual(afterU32.Slice(rowPixelBase + xStart, xEnd - xStart)))
                {
                    continue;
                }

                for (var x = xStart; x < xEnd; x++)
                {
                    var pIdx = rowPixelBase + x;
                    if (includeHeatmap && hmCount is not null && hmXLut is not null)
                    {
                        hmCount[hmRow + hmXLut[x]]++;
                    }
                    if (beforeU32[pIdx] == afterU32[pIdx]) continue;

                    var i = pIdx * 4;
                    var j = secondOffset + i;
                    var dr = Math.Abs(data[i] - data[j]);
                    var dg = Math.Abs(data[i + 1] - data[j + 1]);
                    var db = Math.Abs(data[i + 2] - data[j + 2]);
                    var da = Math.Abs(data[i + 3] - data[j + 3]);
                    var pixelMax = Math.Max(Math.Max(dr, dg), Math.Max(db, da));
                    var pixelMean = (dr + dg + db + da) * 0.25;
                    diffSum += pixelMean;
                    if (pixelMax > maxDiff) maxDiff = (byte)pixelMax;
                    if (da > threshold) alphaDiff++;

                    tileDiffSum[tIdx] += pixelMean;
                    if (pixelMax > tileMaxDiff[tIdx]) tileMaxDiff[tIdx] = (byte)pixelMax;
                    if (pixelMax > threshold)
                    {
                        changed++;
                        tileChanged[tIdx]++;
                        if (x < minX) minX = x;
                        if (y < minY) minY = y;
                        if (x > maxX) maxX = x;
                        if (y > maxY) maxY = y;
                        if (includeHeatmap && hmSum is not null && hmMax is not null && hmXLut is not null)
                        {
                            var hIdx = hmRow + hmXLut[x];
                            hmSum[hIdx] += pixelMax;
                            if (pixelMax > hmMax[hIdx]) hmMax[hIdx] = (byte)pixelMax;
                        }
                    }
                }
            }
        }
        return (changed, alphaDiff, diffSum, maxDiff, minX, minY, maxX, maxY);
    }

    private static (byte R, byte G, byte B, byte A) HeatmapColor(int intensity)
    {
        var clamped = Math.Clamp(intensity, 0, 255);
        if (clamped == 0) return (0, 0, 0, 0);
        if (clamped < 85)
        {
            var t = clamped / 85.0;
            return ((byte)JsRound(30 + 30 * t), (byte)JsRound(144 + 70 * t), 255, (byte)JsRound(96 + 90 * t));
        }
        if (clamped < 170)
        {
            var t = (clamped - 85) / 85.0;
            return ((byte)JsRound(60 + 195 * t), (byte)JsRound(214 - 44 * t), (byte)JsRound(255 - 215 * t), (byte)JsRound(186 + 45 * t));
        }
        var t2 = (clamped - 170) / 85.0;
        return (255, (byte)JsRound(170 - 138 * t2), (byte)JsRound(40 - 16 * t2), (byte)JsRound(231 + 24 * t2));
    }
}
