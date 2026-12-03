import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import test from "node:test"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))

async function jobs() {
  const yaml = await readFile(path.join(root, ".github/workflows/release.yml"), "utf8")
  const blocks = new Map()
  let current = null
  for (const line of yaml.split("\n")) {
    const header = /^ {2}([a-z0-9-]+):\s*$/.exec(line)
    if (header) {
      current = header[1]
      blocks.set(current, [])
      continue
    }
    if (current) blocks.get(current).push(line)
  }
  return blocks
}

const joined = (blocks, name) => (blocks.get(name) ?? []).join("\n")

test("every release build job checks out the commit the release tag points at", async () => {
  const blocks = await jobs()
  for (const name of ["build-linux", "build-windows", "build-macos", "verify-linux-repro"]) {
    const job = joined(blocks, name)
    assert.ok(job, `${name} must exist`)
    assert.match(
      job,
      /uses: actions\/checkout@v\d+\n\s+with:\n(?:\s+#[^\n]*\n)?\s+ref: \$\{\{ needs\.meta\.outputs\.tag \}\}/,
      `${name} must check out needs.meta.outputs.tag, or it packages the dispatching commit with the tag's version`,
    )
  }

  // The metadata job has to read package.json from the dispatching ref: pinning it to a tag would
  // make `ref` depend on its own output.
  assert.doesNotMatch(joined(blocks, "meta"), /ref: \$\{\{ needs\.meta\.outputs\.tag \}\}/)
})

test("the release notes take the RPM file name from the artifacts and every name they mention exists", async () => {
  const blocks = await jobs()
  const publish = joined(blocks, "publish")
  // The RPM file name splits a prerelease version (1.2.0-beta.1 => nixio-1.2.0-0.1.beta.1...),
  // so a name rewritten from the tag does not exist on prereleases.
  assert.doesNotMatch(publish, /nixio-\$\{VER\}-1\.x86_64\.rpm/)
  // A failing `ls` inside $( ) aborts a bash -eo pipefail step before its own guard can explain
  // what was missing, so the glob is read without the `cd` and its exit code cannot leak.
  // The basename is what an artifact is actually called: a path prefix would slip past the check and
  // become a dead link in the notes (#144).
  assert.match(publish, /RPM_FILE=\$\(basename "\$\(ls release-assets\/\*\.rpm 2>\/dev\/null \| head -n 1 \|\| true\)"\)/)
  assert.doesNotMatch(publish, /cd release-assets && ls/)
  assert.match(publish, /\| \*\*Fedora Linux \(x64\)\*\* \| \\`\$\{RPM_FILE\}\\` \|/)
  // And the notes are not published until their file names are checked against the assets.
  assert.match(publish, /node scripts\/check-release-notes\.mjs release-notes\.md release-assets/)
})

test("the lightweight-update sentence only appears when a core package was built", async () => {
  const blocks = await jobs()
  const publish = joined(blocks, "publish")
  // The core package is only produced when the tag matches package.json, so the paragraph cannot be
  // hardcoded: it would promise a download the release does not carry.
  assert.match(publish, /if ls release-assets\/\*\.nxupdate >\/dev\/null 2>&1; then/)
  assert.match(publish, /CORE_NOTE='Trên Windows\/macOS\/Linux/)
  assert.match(publish, /^\s{10}\$CORE_NOTE$/m)
  // The claim about a signature is only made when the package was actually signed.
  assert.match(publish, /SIGNED=yes/)
  assert.match(publish, /Gói nhẹ của bản này chưa được ký/)

  // Both shapes of the guard, run under the same shell options as the publish step.
  const { spawnSync } = await import("node:child_process")
  // A Windows temp path reaches the shell with backslashes, which it would read as escapes.
  const shellPath = (directory) => JSON.stringify(String(directory).replace(/\\/g, "/"))
  const run = (directory) => spawnSync("bash", ["-eo", "pipefail", "-c", [
    'CORE_NOTE=""',
    `if ls ${shellPath(directory)}/*.nxupdate >/dev/null 2>&1; then`,
    "  CORE_NOTE='lightweight update'",
    "fi",
    "cat << EOF",
    "Body",
    "$CORE_NOTE",
    "## Downloads",
    "EOF",
  ].join("\n")], { encoding: "utf8" })
  const empty = run("/nonexistent-dir")
  assert.equal(empty.status, 0, empty.stderr)
  assert.doesNotMatch(empty.stdout, /lightweight update/)

  const folder = await mkdtemp(path.join(os.tmpdir(), "nixio-core-note-"))
  await writeFile(path.join(folder, "Nixio-1.2.0-win-x64-core-e45.5.0.nxupdate"), "x")
  const built = run(folder)
  await rm(folder, { recursive: true, force: true })
  assert.equal(built.status, 0, built.stderr)
  assert.match(built.stdout, /lightweight update/)
})

test("core packages are signed with the release key before the checksums are collected", async () => {
  const blocks = await jobs()
  const publish = joined(blocks, "publish")
  assert.match(publish, /NXUPDATE_SIGNING_KEY: \$\{\{ secrets\.NXUPDATE_SIGNING_KEY \}\}/)
  assert.match(publish, /node scripts\/sign-release\.mjs release-assets/)
  // Signatures are assets too, so they have to be hashed.
  assert.ok(publish.indexOf("scripts/sign-release.mjs") < publish.indexOf("sha256sum * > SHA256SUMS.txt"),
    "signing must run before SHA256SUMS.txt is generated")
  // Without the secret the release still ships, and the notes say what that means.
  assert.match(publish, /if \[ -z "\$NXUPDATE_SIGNING_KEY" \]/)
})

test("a missing RPM artifact still prints why the notes were refused (#review)", { skip: process.platform === "win32" ? "The release publish step runs in bash." : undefined }, async () => {
  // The publish step runs under bash -eo pipefail. Reading the glob through $( ) with a `cd` made a
  // failing `ls` abort the step before its own guard could say what was missing; this runs the
  // shape the workflow uses now and checks the message survives.
  const { spawnSync } = await import("node:child_process")
  const script = [
    'RPM_FILE=$(ls /nonexistent-dir/*.rpm 2>/dev/null | head -n 1 || true)',
    'if [ -z "$RPM_FILE" ]; then',
    '  echo "No .rpm artifact was uploaded."',
    '  exit 1',
    'fi',
    '',
  ].join("\n")
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", script], { encoding: "utf8" })
  assert.equal(result.status, 1)
  assert.match(result.stdout + result.stderr, /No \.rpm artifact was uploaded/)
})

test("the notes heredoc escapes every backtick it prints", async () => {
  // The heredoc is unquoted so ${TAG} and friends interpolate, which makes a bare backtick a command
  // substitution: ``.sig`` and ``SHA256SUMS.txt`` both vanished from the v1.4.2 release page.
  const yaml = await readFile(path.join(root, ".github/workflows/release.yml"), "utf8")
  const start = yaml.indexOf("cat << EOF > release-notes.md")
  const body = yaml.slice(start, yaml.indexOf("\n          EOF", start)).split("\n").slice(1)
  assert.ok(body.length > 10, "the notes heredoc must exist")
  for (const line of body) {
    assert.equal(line.split("\\`").length - 1, line.split("`").length - 1, `unescaped backtick: ${line.trim()}`)
  }
})

test("the rendered notes keep every asset name and substitute every variable", async () => {
  const yaml = await readFile(path.join(root, ".github/workflows/release.yml"), "utf8")
  const start = yaml.indexOf("cat << EOF > release-notes.md")
  const raw = yaml.slice(start, yaml.indexOf("\n          EOF", start)).split("\n").slice(1)
  const notes = raw.join("\n").replace(/\\`/g, "`")
  // Only the variables bash fills in may survive in the heredoc.
  const leftovers = [...notes.matchAll(/\$CORE_NOTE|\$\{?[A-Z_]+\}?/g)].map((match) => match[0])
  assert.deepEqual([...new Set(leftovers)].sort(), ["$CORE_NOTE", "${RPM_FILE}", "${TAG}", "${VER}"])
  // A backticked name bash replaces has to reach the published text, so the guide's table keeps it.
  assert.match(notes.replace(/\$\{VER\}/g, "1.4.2"), /`Nixio-1\.4\.2-win-x64-setup\.exe`/)
})
