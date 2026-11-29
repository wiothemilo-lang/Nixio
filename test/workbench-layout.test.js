import assert from "node:assert/strict"
import test from "node:test"
import {
  AGENT_OVERLAY_BELOW,
  WORKBENCH_BOUNDS,
  activateView,
  clampSize,
  fitBottomHeight,
  fitPropertiesHeight,
  fitWorkbench,
  pickOption,
  resizePanel,
  sashKeyDelta,
  shouldAutoOpenBottom,
} from "../src/workbench-layout.js"

test("clampSize keeps sizes inside their bounds and falls back on garbage", () => {
  assert.equal(clampSize(50, 100, 200), 100)
  assert.equal(clampSize(250, 100, 200), 200)
  assert.equal(clampSize(150.6, 100, 200), 151)
  assert.equal(clampSize("nope", 100, 200, 140), 140)
  assert.equal(pickOption("thumbs", ["list", "thumbs"]), "thumbs")
  assert.equal(pickOption("grid", ["list", "thumbs"]), "list")
})

test("splitter keys move 8px, 32px with Shift, jump with Home/End and ignore the cross axis", () => {
  assert.equal(sashKeyDelta("ArrowRight"), 8)
  assert.equal(sashKeyDelta("ArrowLeft", { shift: true }), -32)
  assert.equal(sashKeyDelta("ArrowUp"), 0, "a vertical splitter leaves up/down to scrolling")
  assert.equal(sashKeyDelta("ArrowUp", { orientation: "horizontal" }), -8)
  assert.equal(sashKeyDelta("Home"), -Infinity)
  assert.equal(sashKeyDelta("End"), Infinity)
  assert.equal(sashKeyDelta("a"), 0)
})

test("resizePanel grows towards the canvas for the left sidebar and away from it for the agent", () => {
  const bounds = { min: 200, max: 400 }
  assert.equal(resizePanel(260, 20, { ...bounds, direction: 1 }), 280)
  assert.equal(resizePanel(260, 20, { ...bounds, direction: -1 }), 240)
  assert.equal(resizePanel(260, 999, { ...bounds, direction: 1 }), 400)
  assert.equal(resizePanel(260, Infinity, { ...bounds, direction: 1 }), 400)
  assert.equal(resizePanel(260, Infinity, { ...bounds, direction: -1 }), 200, "End on the agent sash shrinks it to its minimum")
})

test("a 1366px laptop docks both panels with a usable canvas; narrower windows float the agent", () => {
  const laptop = fitWorkbench({ viewportWidth: 1366, sidebarOpen: true, agentOpen: true })
  assert.equal(laptop.agentMode, "dock")
  assert.ok(AGENT_OVERLAY_BELOW > 1100 && AGENT_OVERLAY_BELOW <= 1280)
  assert.equal(fitWorkbench({ viewportWidth: 1100, agentOpen: true }).agentMode, "overlay")
  assert.ok(laptop.canvasWidth >= WORKBENCH_BOUNDS.canvasMin)

  const wide = fitWorkbench({ viewportWidth: 1920, sidebarOpen: true, agentOpen: true })
  assert.equal(wide.agentMode, "dock")
  assert.equal(wide.sidebarWidth, WORKBENCH_BOUNDS.sidebarDefault)
  assert.equal(wide.agentWidth, WORKBENCH_BOUNDS.agentDefault)
  assert.equal(wide.canvasWidth, 1920 - 40 - 264 - 380)
})

test("docked panels shrink to their minimum before the canvas drops under its floor", () => {
  const tight = fitWorkbench({ viewportWidth: 1240, sidebarWidth: 480, agentWidth: 700, sidebarOpen: true, agentOpen: true })
  assert.equal(tight.agentMode, "dock")
  assert.ok(tight.agentWidth >= WORKBENCH_BOUNDS.agentMin && tight.agentWidth < 700)
  assert.ok(tight.canvasWidth >= WORKBENCH_BOUNDS.canvasMin || tight.sidebarWidth === WORKBENCH_BOUNDS.sidebarMin)
  const zen = fitWorkbench({ viewportWidth: 1366, zen: true })
  assert.equal(zen.canvasWidth, 1366)
})

test("the properties pane and the bottom panel keep room for the content they share space with", () => {
  assert.equal(fitPropertiesHeight(9999, 700), 560)
  assert.equal(fitPropertiesHeight(10, 700), WORKBENCH_BOUNDS.propertiesMin)
  assert.equal(fitBottomHeight(9999, 600), 360)
  assert.equal(fitBottomHeight(undefined, 900), WORKBENCH_BOUNDS.bottomDefault)
})

test("background work opens the bottom panel only on tall windows the user has not dismissed", () => {
  assert.equal(shouldAutoOpenBottom({ viewportHeight: 1080, collapsed: true }), true)
  assert.equal(shouldAutoOpenBottom({ viewportHeight: 768, collapsed: true }), false)
  assert.equal(shouldAutoOpenBottom({ viewportHeight: 1080, collapsed: true, dismissedThisSession: true }), false)
  assert.equal(shouldAutoOpenBottom({ viewportHeight: 1080, collapsed: false }), false)
})

test("activating the visible view collapses the sidebar, another view switches and reveals it", () => {
  assert.deepEqual(activateView({ sidebarView: "explorer", sidebarCollapsed: false }, "explorer"), { sidebarView: "explorer", sidebarCollapsed: true })
  assert.deepEqual(activateView({ sidebarView: "explorer", sidebarCollapsed: true }, "explorer"), { sidebarView: "explorer", sidebarCollapsed: false })
  assert.deepEqual(activateView({ sidebarView: "explorer", sidebarCollapsed: true }, "settings"), { sidebarView: "settings", sidebarCollapsed: false })
  assert.deepEqual(activateView({ sidebarView: "glossary", sidebarCollapsed: false }, "bogus"), { sidebarView: "glossary", sidebarCollapsed: true })
})
