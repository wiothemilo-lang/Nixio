using System.IO.Compression;
using System.Text.Json.Nodes;

internal sealed class ProjectStorage : IDisposable
{
    private const int MaximumPages = 50;
    private const int MaximumProfileSlices = 65_534;
    private const int MaximumManifestBytes = 16 * 1024 * 1024;
    private const string ManifestName = "manifest.json";
    private static readonly DateTimeOffset ArchiveDate = new(1980, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private static readonly byte[] PngSignature = [137, 80, 78, 71, 13, 10, 26, 10];

    private sealed record Transfer(string Path, string Temporary, FileStream Stream, bool Backup, ZipArchive? Zip)
    {
        internal int Pages { get; set; }
        internal string? Damage { get; set; }
        internal Dictionary<string, int>? ProfileSlices { get; init; }
        internal bool ManifestWritten { get; set; }
    }

    private readonly Dictionary<string, Transfer> transfers = [];
    private readonly Dictionary<string, FileStream> readers = [];

    internal (JsonObject, byte[]) Execute(string operation, JsonObject options, byte[] data)
    {
        switch (operation)
        {
            case "fileBegin":
            case "zipBegin":
            case "zipProfileBegin":
            {
                var path = Path.GetFullPath((string)options["path"]!);
                if (Path.GetDirectoryName(path) is { Length: > 0 } directory)
                    Directory.CreateDirectory(directory);
                var temporary = path + "." + Guid.NewGuid() + ".tmp";
                var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write);
                var id = Guid.NewGuid().ToString();
                var zip = operation != "fileBegin" ? new ZipArchive(stream, ZipArchiveMode.Create, true) : null;
                transfers.Add(id, new Transfer(path, temporary, stream, (bool?)options["backup"] ?? false, zip)
                {
                    ProfileSlices = operation == "zipProfileBegin" ? new(StringComparer.Ordinal) : null
                });
                return (new JsonObject { ["id"] = id }, []);
            }
            case "fileOpen":
            {
                var stream = new FileStream((string)options["path"]!, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                var id = Guid.NewGuid().ToString();
                readers.Add(id, stream);
                return (new JsonObject { ["id"] = id, ["size"] = stream.Length }, []);
            }
            case "fileReadNext":
            {
                if (!readers.TryGetValue((string)options["id"]!, out var stream)) throw new InvalidDataException("Unknown reader.");
                var bytes = new byte[(int)Math.Min(4 * 1024 * 1024, stream.Length - stream.Position)];
                stream.ReadExactly(bytes);
                return (new JsonObject { ["size"] = stream.Length }, bytes);
            }
            case "fileClose":
            {
                if (readers.Remove((string)options["id"]!, out var stream)) stream.Dispose();
                return (new JsonObject(), []);
            }
            case "fileRead":
            {
                using var stream = File.OpenRead((string)options["path"]!);
                var offset = (long?)options["offset"] ?? 0;
                if (offset < 0 || offset > stream.Length) throw new InvalidDataException("Invalid project size or offset.");
                stream.Position = offset;
                var bytes = new byte[(int)Math.Min(4 * 1024 * 1024, stream.Length - offset)];
                stream.ReadExactly(bytes);
                return (new JsonObject { ["size"] = stream.Length }, bytes);
            }
            case "fileAppend":
            {
                var item = Get(options);
                if (item.Zip != null) throw new InvalidDataException("Invalid project transfer.");
                if (item.Damage is { } damage) throw new InvalidDataException(damage);
                try { item.Stream.Write(data); }
                catch (Exception error)
                {
                    item.Damage = "The temporary file is incomplete.";
                    throw new InvalidDataException("Could not write the project file.", error);
                }
                return (new JsonObject(), []);
            }
            case "zipAppend":
            case "zipPage":
            {
                var item = Get(options);
                if (item.Zip == null || item.ProfileSlices != null) throw new InvalidDataException("Expected a PNG ZIP transfer.");
                if (item.Damage is { } damage) throw new InvalidDataException(damage);
                var name = (string)options["name"]!;
                if (name != Path.GetFileName(name) || name.Contains('\\') || !name.EndsWith(".png", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Invalid ZIP page name.");
                if (item.Pages >= MaximumPages) throw new InvalidDataException("Invalid ZIP page count.");
                // Compose and validate the page before the archive or the page count changes, so a
                // rejected page leaves no empty entry and never consumes the page limit.
                var png = operation == "zipPage" ? NativeImaging.CompositePng(options, data) : data;
                if (png.Length < PngSignature.Length || !png.AsSpan(0, PngSignature.Length).SequenceEqual(PngSignature))
                    throw new InvalidDataException("Invalid PNG page.");
                WriteArchiveEntry(item, name, png);
                item.Pages++;
                return (new JsonObject(), []);
            }
            case "zipProfileEntry":
            {
                var item = Get(options);
                var slices = item.ProfileSlices ?? throw new InvalidDataException("Expected a profile ZIP transfer.");
                if (item.Damage is { } damage) throw new InvalidDataException(damage);
                if (item.ManifestWritten) throw new InvalidDataException("The profile manifest must be the last entry.");
                var name = (string?)options["name"] ?? "";
                if (name == ManifestName)
                {
                    VerifyProfileManifest(slices, data);
                    WriteArchiveEntry(item, name, data);
                    item.ManifestWritten = true;
                    return (new JsonObject(), []);
                }

                if (name.Length is < 1 or > 150 || name.Any(char.IsControl) ||
                    name.IndexOfAny(['<', '>', ':', '"', '/', '\\', '|', '?', '*']) >= 0 ||
                    slices.Count >= MaximumProfileSlices || slices.ContainsKey(name))
                    throw new InvalidDataException("Invalid profile slice name or count.");
                var validImage = name.EndsWith(".png", StringComparison.Ordinal) ? data.AsSpan().StartsWith(PngSignature)
                    : name.EndsWith(".jpg", StringComparison.Ordinal) && data.Length >= 5 &&
                      data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff && data[^2] == 0xff && data[^1] == 0xd9;
                if (!validImage) throw new InvalidDataException("Invalid profile slice image.");
                WriteArchiveEntry(item, name, data);
                slices.Add(name, slices.Count + 1);
                return (new JsonObject(), []);
            }
            case "fileCommit":
            {
                var id = (string)options["id"]!;
                if (!transfers.Remove(id, out var item)) throw new InvalidDataException("Unknown transfer.");
                return (Commit(item), []);
            }
            case "fileCancel":
            {
                var id = (string)options["id"]!;
                if (transfers.Remove(id, out var item)) Delete(item);
                return (new JsonObject(), []);
            }
            default: throw new InvalidDataException("Unknown native operation: " + operation);
        }
    }

    private static void WriteArchiveEntry(Transfer item, string name, byte[] data)
    {
        try
        {
            var entry = item.Zip!.CreateEntry(name, CompressionLevel.NoCompression);
            entry.LastWriteTime = ArchiveDate;
            using var stream = entry.Open();
            stream.Write(data);
        }
        catch (Exception error)
        {
            item.Damage = "The temporary archive is incomplete.";
            throw new InvalidDataException(item.ProfileSlices != null ? "Could not write the ZIP entry." : "Could not write the ZIP page.", error);
        }
    }

    private static void VerifyProfileManifest(Dictionary<string, int> entries, byte[] data)
    {
        if (data.Length is 0 or > MaximumManifestBytes)
            throw new InvalidDataException("Invalid profile manifest size.");
        try
        {
            var manifest = JsonNode.Parse(data);
            if ((int?)manifest?["version"] != 1 || (string?)manifest?["app"] != "nixio" ||
                (int?)manifest?["sliceCount"] != entries.Count ||
                manifest?["slices"] is not JsonArray slices || slices.Count != entries.Count)
                throw new InvalidDataException("The profile manifest does not match the archive.");
            for (var i = 0; i < slices.Count; i++)
            {
                var name = (string?)slices[i]?["file"] ?? "";
                if (!entries.TryGetValue(name, out var order) || order != i + 1 || (int?)slices[i]?["order"] != order)
                    throw new InvalidDataException("The profile manifest does not match the archive.");
            }
        }
        catch (Exception error) when (error is System.Text.Json.JsonException or InvalidOperationException or FormatException)
        {
            throw new InvalidDataException("Invalid profile manifest.", error);
        }
    }

    // The primary is published only after the temporary file is complete and a ZIP transfer
    // reads back. The backup copy of the current primary is staged beside the temporary file,
    // then published after the primary. A failure before the primary publish leaves the
    // destination and its backup untouched; a failed backup publish keeps the older backup.
    private static JsonObject Commit(Transfer item)
    {
        var staged = item.Temporary + ".bak";
        try
        {
            if (item.Damage is { } damage) throw new InvalidDataException(damage);
            if (item.ProfileSlices != null && !item.ManifestWritten) throw new InvalidDataException("Missing profile manifest.");
            Seal(item);
            if (item.Zip != null) VerifyArchive(item);
            var backup = false;
            if (item.Backup && File.Exists(item.Path))
            {
                try
                {
                    File.Copy(item.Path, staged);
                    using var copy = new FileStream(staged, FileMode.Open, FileAccess.ReadWrite);
                    copy.Flush(true);
                }
                catch (Exception error)
                {
                    throw new InvalidDataException("Could not prepare the backup copy.", error);
                }
                backup = true;
            }
            try { ReplaceCommittedFile(item.Temporary, item.Path); }
            catch (Exception error) { throw new InvalidDataException("Could not replace the destination file.", error); }
            if (!backup) return new JsonObject { ["backup"] = "none" };
            try
            {
                ReplaceCommittedFile(staged, item.Path + ".bak");
                return new JsonObject { ["backup"] = "written" };
            }
            catch (Exception)
            {
                // The new primary is already published. Keep the older backup instead of
                // deleting data, and report that the backup is older than the primary.
                return new JsonObject { ["backup"] = "kept" };
            }
        }
        finally
        {
            Delete(item);
            Discard(staged);
        }
    }

    private static void Seal(Transfer item)
    {
        try
        {
            item.Zip?.Dispose();
            item.Stream.Flush(true);
            item.Stream.Dispose();
        }
        catch (Exception error)
        {
            throw new InvalidDataException("Could not finish the temporary file.", error);
        }
    }

    private static void VerifyArchive(Transfer item)
    {
        int entries;
        try
        {
            using var archive = ZipFile.OpenRead(item.Temporary);
            entries = archive.Entries.Count;
        }
        catch (Exception error) when (error is InvalidDataException or IOException)
        {
            throw new InvalidDataException("The temporary archive is incomplete.", error);
        }
        if (entries != (item.ProfileSlices is { } slices ? slices.Count + 1 : item.Pages)) throw new InvalidDataException("The temporary archive is incomplete.");
    }

    private static void ReplaceCommittedFile(string source, string destination)
    {
        // ReplaceFile preserves open readers on Windows. MoveFileEx overwrite can deny access
        // even when those readers explicitly share deletion.
        if (OperatingSystem.IsWindows() && File.Exists(destination))
            File.Replace(source, destination, null);
        else
            File.Move(source, destination, true);
    }

    private Transfer Get(JsonObject options) => transfers.TryGetValue((string)options["id"]!, out var item)
        ? item : throw new InvalidDataException("Unknown transfer.");

    // Cleanup never fails a request: the temporary file is our own uniquely named copy and the
    // destination is not touched here.
    private static void Delete(Transfer item)
    {
        try { item.Zip?.Dispose(); } catch (Exception) { }
        try { item.Stream.Dispose(); } catch (Exception) { }
        Discard(item.Temporary);
    }

    private static void Discard(string path)
    {
        try { File.Delete(path); } catch (Exception) { }
    }

    public void Dispose()
    {
        foreach (var item in transfers.Values) Delete(item);
        transfers.Clear();
        foreach (var reader in readers.Values) reader.Dispose();
        readers.Clear();
    }
}
