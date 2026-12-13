import test from "node:test"
import assert from "node:assert/strict"
import { createOnboardingProgress, normalizeOnboarding, onboardingStorageKey, tutorialEditEvent } from "../src/onboarding-progress.js"

test("only onboarding metadata is persisted and it resumes from local storage", () => {
  const values = new Map()
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) }
  const progress = createOnboardingProgress(storage)
  progress.set({
    current: { path: "practice-first", step: "practice-type" },
    completed: ["workspace", "workspace"], dismissed: ["first-page"], article: "practice-offline",
    goal: "translate", level: "beginner", tips: false, dialogue: "Not progress", apiKey: "Not progress",
  })
  assert.deepEqual(createOnboardingProgress(storage).get(), progress.get())
  assert.equal(values.get(onboardingStorageKey).includes("Not progress"), false)
  assert.deepEqual(progress.get().completed, ["workspace"])
})

test("corrupt and unknown-version progress fail cleanly and unavailable storage still works in memory", () => {
  const corrupt = createOnboardingProgress({ getItem: () => "{broken" })
  assert.deepEqual(corrupt.get(), normalizeOnboarding())
  assert.deepEqual(normalizeOnboarding({ version: 99, completed: ["first-page"] }), normalizeOnboarding())
  const denied = () => { throw new Error("Storage unavailable") }
  const volatile = createOnboardingProgress({ getItem: denied, setItem: denied })
  volatile.set({ goal: "ocr", current: { path: "practice-first", step: "<script>" }, tips: false })
  assert.equal(volatile.get().goal, "ocr")
  assert.equal(volatile.get().current, null)
  assert.equal(volatile.get().tips, false)
})

test("tutorial edits must change a property of the same live box", () => {
  const box = { id: "a", text: "", size: 18, font: "Arial", align: "center", geometry: "0,0,.2,.2" }
  assert.equal(tutorialEditEvent(box, { ...box }), null)
  assert.equal(tutorialEditEvent(box, { ...box, id: "b", text: "Hi!" }), null)
  assert.equal(tutorialEditEvent(box, { ...box, text: "  " }), null)
  assert.equal(tutorialEditEvent(box, { ...box, text: "Hi!" }), "text-entered")
  assert.equal(tutorialEditEvent(box, { ...box, size: 22 }), "typography-changed")
  assert.equal(tutorialEditEvent(box, { ...box, geometry: ".1,0,.2,.2" }), "layout-changed")
})
