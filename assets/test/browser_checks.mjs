import { before, after, test } from "node:test"
import assert from "node:assert/strict"
import { startBrowser } from "./browser_support.mjs"

let browser
before(async () => { browser = await startBrowser() })
after(async () => { await browser?.close() })

async function mount(options = {}) {
  await browser.page.evaluate(options => { browserHarness.seed(42); browserHarness.mount(options) }, options)
  await browser.page.waitForFunction(() => browserHarness.ready())
}

async function simulate(entries, nonce, authoritative = true) {
  return browser.page.evaluate(({ entries, nonce, authoritative }) => {
    browserHarness.roll(entries, nonce, authoritative)
    return browserHarness.simulate()
  }, { entries, nonce, authoritative })
}

function assertVisible(result, entries, nonce) {
  assert.equal(result.renderer, "3d")
  assert.equal(result.dice.length, entries.length)
  assert.equal(result.reports.length, 1)
  assert.deepEqual(result.reports[0].payload, { nonce, values: entries.map(entry => entry.value) })
  result.dice.forEach((die, index) => {
    assert.equal(die.face, entries[index].value, `d${die.sides} actual face`)
    assert.equal(die.settled, true)
    assert.ok(Math.abs(die.bottom + 1.2) < 0.025, `d${die.sides} bottom ${die.bottom}`)
    for (const axis of [0, 1]) {
      assert.ok(die.screenMin[axis] >= -1 && die.screenMax[axis] <= 1,
        `d${die.sides} clipped: ${die.screenMin} / ${die.screenMax}`)
    }
  })
}

test("real WebGL/Rapier displays every physical face, including dense mobile pools", { timeout: 60_000 }, async () => {
  const all = [4, 6, 8, 10, 12, 20].flatMap(sides =>
    Array.from({ length: sides }, (_, index) => ({ sides, value: index + 1 })))
  await mount({ width: 720, height: 360 })
  assertVisible(await simulate(all, "all-faces"), all, "all-faces")
  await browser.page.evaluate(() => browserHarness.resize(360, 320))
  const dense = Array.from({ length: 100 }, (_, index) => all[index % all.length])
  assertVisible(await simulate(dense, "dense-mobile"), dense, "dense-mobile")
  assert.deepEqual(browser.errors, [])
})

test("physics-truth reports geometric landed faces, including d4 and d10", async () => {
  await mount()
  const entries = [4, 6, 8, 10, 12, 20].map(sides => ({ sides, value: 1 }))
  const result = await simulate(entries, "physical", false)
  assert.equal(result.reports.length, 1)
  assert.deepEqual(result.reports[0].payload.values, result.dice.map(die => die.face))
  for (const die of result.dice) {
    assert.ok(die.face >= 1 && die.face <= die.sides)
    assert.ok(die.bottom >= -1.23, `physical d${die.sides} below table: ${die.bottom}`)
  }
  assert.deepEqual(browser.errors, [])
})

test("theme updates, dropped dice and 2D fallbacks preserve displayed results", async () => {
  await mount()
  const entries = [{ sides: 20, value: 3, kept: false }, { sides: 20, value: 19 }]
  const first = await simulate(entries, "advantage")
  assertVisible(first, entries, "advantage")
  assert.ok(first.dice[0].materials.every(material => material.opacity < 1), "dropped die is distinct")
  const themed = await browser.page.evaluate(() => { browserHarness.theme("neon"); return browserHarness.snapshot() })
  assert.deepEqual(themed.dice.map(die => [die.face, die.position]), first.dice.map(die => [die.face, die.position]))
  assert.equal(themed.reports.length, 1)
  const fallback = await browser.page.evaluate(() => {
    browserHarness.mode("none")
    browserHarness.roll([{ sides: "fate", value: -1 }, { sides: 100, value: 43 },
      { sides: "custom", value: 9007199254740993, display_value: "9007199254740993", label: "exact" }], "fallback")
    return browserHarness.snapshot()
  })
  assert.equal(fallback.renderer, "2d")
  assert.equal(fallback.tiles[0].value, -1)
  assert.equal(fallback.tiles[1].value, 43)
  assert.ok(fallback.tiles[2].text.includes("9007199254740993"))
  assert.equal(fallback.reports.length, 1)
  await browser.page.evaluate(() => browserHarness.mode("full"))
  const returned = [{ sides: 10, value: 9 }]
  assertVisible(await simulate(returned, "return-3d"), returned, "return-3d")
  assert.deepEqual(browser.errors, [])
})

test("shipped bundle completes an actual animated roll with exact nonce and faces", { timeout: 30_000 }, async () => {
  await mount({ bundled: true })
  const entries = [4, 6, 8, 10, 12, 20].map(sides => ({ sides, value: sides }))
  await browser.page.evaluate(entries => browserHarness.roll(entries, "bundled-animation"), entries)
  await browser.page.waitForFunction(() => browserHarness.reports.length > 0, null, { timeout: 20_000 })
  assertVisible(await browser.page.evaluate(() => browserHarness.snapshot()), entries, "bundled-animation")
  assert.deepEqual(browser.errors, [])
})

test("committed physics results correct dropped flags and survive WebGL context loss", async () => {
  await mount({ bundled: true })
  const physical = await simulate([{ sides: 20, value: 1, kept: false }, { sides: 20, value: 20 }], "commit", false)
  const final = physical.dice.map((die, index) => ({ sides: die.sides, value: die.face, kept: index === 0 }))
  const committed = await browser.page.evaluate(entries => {
    browserHarness.result(entries, "stale")
    browserHarness.result(entries, "commit")
    return browserHarness.snapshot()
  }, final)
  assert.equal(committed.reports.length, 1)
  assert.ok(committed.dice[0].materials.every(material => material.opacity === 1))
  assert.ok(committed.dice[1].materials.every(material => material.opacity < 1))
  assert.deepEqual(committed.dice.map(die => die.face), final.map(die => die.value))
  await browser.page.evaluate(() => browserHarness.loseContext())
  await browser.page.waitForFunction(() => browserHarness.snapshot().renderer === "2d")
  const recovered = await browser.page.evaluate(() => browserHarness.snapshot())
  assert.deepEqual(recovered.tiles.map(tile => tile.value), final.map(die => die.value))
  assert.equal(recovered.reports.length, 1, "recovery must not emit another result")
  assert.deepEqual(browser.errors, [])
})
