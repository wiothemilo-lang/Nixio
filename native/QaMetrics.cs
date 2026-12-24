using System.Text.Json.Nodes;

internal static class QaMetrics
{
    private const int MaxRois = 256;
    private const int DarkInkThreshold = 90;
    private const int LightPaperThreshold = 210;

    private static double JsRound(double value) => Math.Floor(value + 0.5);
    private static double Round1(double value) => JsRound(value * 10.0) / 10.0;
    private static double Round4(double value) => JsRound(value * 10000.0) / 10000.0;

    internal static int PremultipliedLuminanceOverWhite(byte r, byte g, byte b, byte a)
    {
        var lum = (r * 77 + g * 150 + b * 29 + 128) >> 8;
        if (a >= 255) return lum;
        if (a == 0) return 255;
        return (lum * a + 255 * (255 - a) + 127) / 255;
    }

    private readonly record struct RoiSpec(string Id, int X, int Y, int W, int H, bool Valid);

    private sealed class RoiMetricResult
    {
        public required string Id { get; init; }
        public int SampleCount { get; init; }
        public int RingSampleCount { get; init; }
        public double TransparentRatio { get; init; }
        public double DarkRatio { get; init; }
        public double LightRatio { get; init; }
        public int InkCount { get; init; }
        public double InsideMean { get; init; }
        public double RingMean { get; init; }
        public double BorderDelta { get; init; }
        public double InteriorStdDev { get; init; }
        public double EdgeResidual { get; init; }
        public double TonalMismatch { get; init; }
        public double ScreentoneScore { get; init; }
        public bool ResidueFlag { get; init; }
        public bool SeamFlag { get; init; }
        public double Confidence { get; init; }
        public bool Incomplete { get; init; }
    }

    internal static (JsonObject, byte[]) Execute(JsonObject options, byte[] data)
    {
        var (width, height) = NativeImaging.Dimensions(options, data.Length);
        if (options["rois"] is not JsonArray rawRois)
            throw new InvalidDataException("ROIs must be an array.");
        if (rawRois.Count > MaxRois)
            throw new InvalidDataException($"ROI count exceeds maximum of {MaxRois}.");

        var pad = ReadClampedInt(options["pad"], 3, 1, 16);
        var maxAxisSamples = ReadClampedInt(options["maxAxisSamples"], 64, 8, 128);
        var seamDeltaThreshold = ReadFiniteDouble(options["seamDeltaThreshold"], 28.0);
        var seamStdDevThreshold = ReadFiniteDouble(options["seamStdDevThreshold"], 55.0);
        var residueStdDevThreshold = ReadFiniteDouble(options["residueStdDevThreshold"], 18.0);

        var rois = new RoiSpec[rawRois.Count];
        for (var i = 0; i < rawRois.Count; i++)
        {
            rois[i] = ParseRoi(rawRois[i] as JsonObject, width, height, i);
        }

        var results = new RoiMetricResult[rois.Length];
        if (rois.Length >= 4)
        {
            var parallelOptions = new ParallelOptions { MaxDegreeOfParallelism = Math.Clamp(Environment.ProcessorCount, 1, 4) };
            Parallel.For(0, rois.Length, parallelOptions, i =>
            {
                results[i] = EvaluateRoi(data, width, height, rois[i], pad, maxAxisSamples,
                    seamDeltaThreshold, seamStdDevThreshold, residueStdDevThreshold);
            });
        }
        else
        {
            for (var i = 0; i < rois.Length; i++)
            {
                results[i] = EvaluateRoi(data, width, height, rois[i], pad, maxAxisSamples,
                    seamDeltaThreshold, seamStdDevThreshold, residueStdDevThreshold);
            }
        }

        var metricsArray = new JsonArray();
        var flaggedArray = new JsonArray();
        var measuredRois = 0;
        var incompleteRois = 0;
        var maxBorderDelta = 0.0;
        var maxInteriorStdDev = 0.0;

        foreach (var item in results)
        {
            if (item.Incomplete) incompleteRois++;
            else measuredRois++;
            if (item.BorderDelta > maxBorderDelta) maxBorderDelta = item.BorderDelta;
            if (item.InteriorStdDev > maxInteriorStdDev) maxInteriorStdDev = item.InteriorStdDev;
            if (item.ResidueFlag || item.SeamFlag) flaggedArray.Add((JsonNode?)JsonValue.Create(item.Id));

            metricsArray.Add((JsonNode)new JsonObject
            {
                ["id"] = item.Id,
                ["sampleCount"] = item.SampleCount,
                ["ringSampleCount"] = item.RingSampleCount,
                ["transparentRatio"] = item.TransparentRatio,
                ["darkRatio"] = item.DarkRatio,
                ["lightRatio"] = item.LightRatio,
                ["inkCount"] = item.InkCount,
                ["insideMean"] = item.InsideMean,
                ["ringMean"] = item.RingMean,
                ["borderDelta"] = item.BorderDelta,
                ["interiorStdDev"] = item.InteriorStdDev,
                ["edgeResidual"] = item.EdgeResidual,
                ["tonalMismatch"] = item.TonalMismatch,
                ["screentoneScore"] = item.ScreentoneScore,
                ["residueFlag"] = item.ResidueFlag,
                ["seamFlag"] = item.SeamFlag,
                ["confidence"] = item.Confidence,
                ["incomplete"] = item.Incomplete,
            });
        }

        var reply = new JsonObject
        {
            ["width"] = width,
            ["height"] = height,
            ["metrics"] = metricsArray,
            ["aggregate"] = new JsonObject
            {
                ["totalRois"] = rois.Length,
                ["measuredRois"] = measuredRois,
                ["incompleteRois"] = incompleteRois,
                ["maxBorderDelta"] = maxBorderDelta,
                ["maxInteriorStdDev"] = maxInteriorStdDev,
                ["flaggedRoiIds"] = flaggedArray,
            },
        };
        return (reply, []);
    }

    private static int ReadClampedInt(JsonNode? node, int fallback, int min, int max)
    {
        if (node is JsonValue value && value.TryGetValue<double>(out var num) && double.IsFinite(num))
            return Math.Clamp((int)Math.Clamp(Math.Truncate(num), int.MinValue, int.MaxValue), min, max);
        return Math.Clamp(fallback, min, max);
    }

    private static string? ReadString(JsonNode? node)
    {
        return node is JsonValue value && value.TryGetValue<string>(out var s) ? s : null;
    }

    private static double ReadFiniteDouble(JsonNode? node, double fallback)
    {
        if (node is JsonValue value && value.TryGetValue<double>(out var num) && double.IsFinite(num))
            return num;
        return fallback;
    }

    private static RoiSpec ParseRoi(JsonObject? obj, int width, int height, int index)
    {
        var rawId = ReadString(obj?["id"]);
        var id = !string.IsNullOrWhiteSpace(rawId)
            ? rawId.Trim()[..Math.Min(120, rawId.Trim().Length)]
            : "roi-" + index;
        var space = ReadString(obj?["space"]) == "pixels" ? "pixels" : "normalized";
        if (obj is null ||
            obj["x"] is not JsonValue vx || !vx.TryGetValue<double>(out var rx) || !double.IsFinite(rx) ||
            obj["y"] is not JsonValue vy || !vy.TryGetValue<double>(out var ry) || !double.IsFinite(ry) ||
            obj["w"] is not JsonValue vw || !vw.TryGetValue<double>(out var rw) || !double.IsFinite(rw) ||
            obj["h"] is not JsonValue vh || !vh.TryGetValue<double>(out var rh) || !double.IsFinite(rh) ||
            rw <= 0 || rh <= 0)
        {
            return new RoiSpec(id, 0, 0, 0, 0, false);
        }

        var rawX = space == "pixels" ? Math.Floor(rx) : Math.Floor(rx * width);
        var rawY = space == "pixels" ? Math.Floor(ry) : Math.Floor(ry * height);
        var rawRight = space == "pixels" ? Math.Ceiling(rx + rw) : Math.Ceiling((rx + rw) * width);
        var rawBottom = space == "pixels" ? Math.Ceiling(ry + rh) : Math.Ceiling((ry + rh) * height);

        var x = Math.Clamp((int)Math.Clamp(rawX, int.MinValue, int.MaxValue), 0, width);
        var y = Math.Clamp((int)Math.Clamp(rawY, int.MinValue, int.MaxValue), 0, height);
        var right = Math.Clamp((int)Math.Clamp(rawRight, int.MinValue, int.MaxValue), 0, width);
        var bottom = Math.Clamp((int)Math.Clamp(rawBottom, int.MinValue, int.MaxValue), 0, height);
        var w = Math.Max(0, right - x);
        var h = Math.Max(0, bottom - y);
        return new RoiSpec(id, x, y, w, h, w >= 2 && h >= 2);
    }

    private static RoiMetricResult EvaluateRoi(
        byte[] data,
        int width,
        int height,
        RoiSpec roi,
        int pad,
        int maxAxisSamples,
        double seamDeltaThreshold,
        double seamStdDevThreshold,
        double residueStdDevThreshold)
    {
        if (!roi.Valid)
        {
            return new RoiMetricResult { Id = roi.Id, Incomplete = true };
        }

        var sx = Math.Max(0, roi.X - pad);
        var sy = Math.Max(0, roi.Y - pad);
        var ex = Math.Min(width, roi.X + roi.W + pad);
        var ey = Math.Min(height, roi.Y + roi.H + pad);
        var sw = ex - sx;
        var sh = ey - sy;
        var step = Math.Max(1, Math.Max(sw, sh) / maxAxisSamples);

        double insideSum = 0;
        double insideSq = 0;
        var insideN = 0;
        var insideTransparent = 0;
        var darkCount = 0;
        var lightCount = 0;
        double edgeSum = 0;
        var edgeN = 0;
        double ringSum = 0;
        double ringSq = 0;
        var ringN = 0;
        var highFreqTransitions = 0;
        var highFreqPairs = 0;

        var rxEnd = roi.X + roi.W;
        var ryEnd = roi.Y + roi.H;

        for (var gy = sy; gy < ey; gy += step)
        {
            var rowBase = gy * width;
            var prevInsideLum = -1;
            for (var gx = sx; gx < ex; gx += step)
            {
                var offset = (rowBase + gx) * 4;
                var a = data[offset + 3];
                var lum = PremultipliedLuminanceOverWhite(data[offset], data[offset + 1], data[offset + 2], a);
                var inside = gx >= roi.X && gx < rxEnd && gy >= roi.Y && gy < ryEnd;
                if (inside)
                {
                    insideSum += lum;
                    insideSq += (double)lum * lum;
                    insideN++;
                    if (a == 0) insideTransparent++;
                    if (lum < DarkInkThreshold) darkCount++;
                    if (lum > LightPaperThreshold) lightCount++;
                    if (prevInsideLum >= 0)
                    {
                        var diff = Math.Abs(lum - prevInsideLum);
                        highFreqPairs++;
                        if (diff >= 24) highFreqTransitions++;
                    }
                    prevInsideLum = lum;
                    var onBoundary = gx - roi.X < step || rxEnd - 1 - gx < step || gy - roi.Y < step || ryEnd - 1 - gy < step;
                    if (onBoundary)
                    {
                        var nx = Math.Min(width - 1, gx + 1);
                        var ny = Math.Min(height - 1, gy + 1);
                        var noffX = (rowBase + nx) * 4;
                        var noffY = (ny * width + gx) * 4;
                        var lumX = PremultipliedLuminanceOverWhite(data[noffX], data[noffX + 1], data[noffX + 2], data[noffX + 3]);
                        var lumY = PremultipliedLuminanceOverWhite(data[noffY], data[noffY + 1], data[noffY + 2], data[noffY + 3]);
                        edgeSum += Math.Abs(lum - lumX) + Math.Abs(lum - lumY);
                        edgeN++;
                    }
                }
                else
                {
                    prevInsideLum = -1;
                    ringSum += lum;
                    ringSq += (double)lum * lum;
                    ringN++;
                }
            }
        }

        if (insideN == 0)
        {
            return new RoiMetricResult { Id = roi.Id, RingSampleCount = ringN, Incomplete = true };
        }

        var insideMean = insideSum / insideN;
        var insideVar = Math.Max(0.0, insideSq / insideN - insideMean * insideMean);
        var interiorStdDev = Math.Sqrt(insideVar);
        var hasRing = ringN > 0;
        var ringMean = hasRing ? ringSum / ringN : insideMean;
        var ringVar = hasRing ? Math.Max(0.0, ringSq / ringN - ringMean * ringMean) : 0.0;
        var ringStdDev = Math.Sqrt(ringVar);
        var borderDelta = hasRing ? Math.Abs(insideMean - ringMean) : 0.0;
        var edgeResidual = edgeN > 0 ? edgeSum / (edgeN * 2) : 0.0;
        var tonalMismatch = hasRing ? Math.Abs(interiorStdDev - ringStdDev) : 0.0;
        var transparentRatio = (double)insideTransparent / insideN;
        var darkRatio = (double)darkCount / insideN;
        var lightRatio = (double)lightCount / insideN;
        var screentoneScore = highFreqPairs > 0 ? (double)highFreqTransitions / highFreqPairs : 0.0;
        var allTransparent = transparentRatio >= 0.999;
        var incomplete = allTransparent || !hasRing;

        var confidence = Math.Min(1.0, insideN / 64.0);
        if (!hasRing) confidence *= 0.5;
        if (allTransparent) confidence = 0.0;
        else if (screentoneScore > 0.35) confidence *= Math.Max(0.35, 1.0 - (screentoneScore - 0.35));

        var residueFlag = !allTransparent && interiorStdDev >= residueStdDevThreshold &&
            lightRatio > 0.7 && darkCount >= 3 && darkRatio < 0.18;
        var seamFlag = !allTransparent && hasRing &&
            (borderDelta >= seamDeltaThreshold || interiorStdDev >= seamStdDevThreshold);

        return new RoiMetricResult
        {
            Id = roi.Id,
            SampleCount = insideN,
            RingSampleCount = ringN,
            TransparentRatio = Round4(transparentRatio),
            DarkRatio = Round4(darkRatio),
            LightRatio = Round4(lightRatio),
            InkCount = darkCount,
            InsideMean = Round1(insideMean),
            RingMean = Round1(ringMean),
            BorderDelta = Round1(borderDelta),
            InteriorStdDev = Round1(interiorStdDev),
            EdgeResidual = Round1(edgeResidual),
            TonalMismatch = Round1(tonalMismatch),
            ScreentoneScore = Round4(screentoneScore),
            ResidueFlag = residueFlag,
            SeamFlag = seamFlag,
            Confidence = Round4(confidence),
            Incomplete = incomplete,
        };
    }
}
