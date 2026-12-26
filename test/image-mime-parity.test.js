import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { imageMimeType } from '../src/io.js'

const fixtures = JSON.parse(await readFile(new URL('./fixtures/image-mime-parity.json', import.meta.url), 'utf8'))

for (const { name, type, want } of fixtures) {
  test(`image MIME contract for "${name}" and "${type}"`, () => {
    assert.equal(imageMimeType(name, type), want || null)
  })
}
