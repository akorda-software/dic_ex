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
  await browser.page.evaluate(entries => {
    browserHarness.roll(entries, "bundled-animation")
    browserHarness.watchLanding()
  }, entries)
  await browser.page.waitForFunction(() => browserHarness.reports.length > 0, null, { timeout: 20_000 })
  await browser.page.waitForTimeout(420)
  const motion = await browser.page.evaluate(() => browserHarness.landing())
  assert.ok(motion.frames > 5 && motion.turns > 1)
  assert.equal(motion.presentations, 0)
  assert.equal(motion.changedAfterRest, 0)
  assertVisible(await browser.page.evaluate(() => browserHarness.snapshot()), entries, "bundled-animation")
  assert.deepEqual(browser.errors, [])
})

test("the bundle reads percentile pairs once and commits kept flags without turning either die", async () => {
  const { page } = browser
  await mount({ bundled: true, width: 380, height: 310 })
  const hand = [{ sides: 100, value: 94 }, { sides: 10, value: 10 }, { sides: 100, value: 100 }]
  const result = await simulate(hand, "percentile")
  assert.equal(result.renderer, "3d")
  assert.deepEqual(result.reports, [{ event: "dic_ex:landed:roller", payload: { nonce: "percentile", values: [94, 10, 100] } }])
  assert.deepEqual(result.dice.map(d => d.face), [90, 4, 10, 0, 0])
  assert.ok(result.dice.every(d => d.settled && d.alignment > 0.99999))
  const updated = await page.evaluate(entries => {
    browserHarness.theme("frost")
    browserHarness.result(entries, "percentile")
    return browserHarness.snapshot()
  }, hand.map((d, i) => ({ ...d, kept: i !== 0 })))
  assert.deepEqual(updated.dice.map(d => d.orientation), result.dice.map(d => d.orientation))
  assert.deepEqual(updated.dice.map(d => d.materials[0].opacity), [0.35, 0.35, 1, 1, 1])
  assert.equal(updated.reports.length, 1)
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

const fireball = Array.from({ length: 8 }, (_, i) => ({ sides: 6, value: (i * 3) % 6 + 2 }))
const stage = "[data-dicex-stage]"
const release = "[data-dicex-release]"
const manual = { roll_mode: "manual", manual_timeout_ms: 0 }
const localized = { ...manual, cup_hint: "Agita y baja para lanzar", release_label: "Lanzar dados" }
const dimensions = { width: 350, height: 320, bundled: true }

async function loadCup(entries, nonce, authoritative, options = manual) {
  await browser.page.evaluate(({ entries, nonce, authoritative, options }) => {
    browserHarness.roll(entries, nonce, authoritative, options)
  }, { entries, nonce, authoritative, options })
  await browser.page.locator(release).waitFor({ state: "visible", timeout: 5000 })
}

async function finish() {
  await browser.page.waitForFunction(() => browserHarness.reports.length > 0, null, { timeout: 15_000 })
  return browser.page.evaluate(() => browserHarness.snapshot())
}

async function watchParent() {
  await browser.page.evaluate(() => {
    window.outerEvents = []
    const parent = document.querySelector("#roller")
    for (const type of ["pointerdown", "click", "keydown"]) {
      parent.addEventListener(type, () => window.outerEvents.push(type))
    }
  })
}

test("shipped manual 3D shakes 8d6, tips on a downward gesture and reports physical normals once", async () => {
  const { page } = browser
  await mount({ ...dimensions, theme: "obsidian" })
  await watchParent()
  await loadCup(fireball, "manual-real", false, localized)
  assert.equal(await page.locator(release).textContent(), "Lanzar dados")
  assert.equal(await page.locator("[data-dicex-hint]").textContent(), localized.cup_hint)
  const loaded = await page.evaluate(() => browserHarness.snapshot())
  assert.equal(loaded.cup, "loaded")
  assert.equal(loaded.dice.length, 8)
  assert.deepEqual(loaded.reports, [])
  assert.ok(loaded.dice.every(die => !die.settled && !die.forced))
  await page.mouse.move(170, 117)
  await page.mouse.down()
  await page.mouse.move(268, 124, { steps: 4 })
  await page.waitForFunction(() => browserHarness.cupState().center[0] > 2)
  await page.mouse.move(70, 38, { steps: 4 })
  await page.waitForFunction(() => browserHarness.cupState().center[2] < -1.5)
  const held = await page.evaluate(() => browserHarness.snapshot())
  assert.equal(held.cup, "dragging")
  assert.equal(held.reports.length, 0)
  assert.notDeepEqual(held.dice[0].orientation, loaded.dice[0].orientation)
  await page.mouse.move(80, 235)
  await page.waitForFunction(() => browserHarness.cupState().center[2] > 1.6)
  assert.equal(await page.locator(stage).getAttribute("data-dicex-cup"), "dragging")
  await page.mouse.move(100, 300)
  assert.equal(await page.locator(stage).getAttribute("data-dicex-cup"), "pouring")
  await page.mouse.up()
  const result = await finish()
  assert.equal(result.cup, null)
  assert.deepEqual(result.reports, [{ event: "dic_ex:landed:roller",
    payload: { values: result.dice.map(d => d.face), nonce: "manual-real" } }])
  assert.ok(result.dice.every(d => !d.forced && d.settled && d.face >= 1 && d.face <= 6))
  const commit = result.dice.map((die, index) => ({ sides: 6, value: die.face, kept: index !== 0 }))
  const updated = await page.evaluate(entries => {
    browserHarness.result(entries, "manual-real")
    return browserHarness.snapshot()
  }, commit)
  assert.deepEqual(updated.dice.map(d => d.orientation), result.dice.map(d => d.orientation))
  assert.equal(updated.reports.length, 1)
  assert.ok(updated.dice[0].materials.every(m => m.opacity < 1))
  assert.deepEqual(await page.evaluate(() => window.outerEvents), [])
  assert.deepEqual(browser.errors, [])
})

test("the bundled physical hook pours 100 mixed dice from the side of a wide tray", async () => {
  const { page } = browser
  await mount({ ...dimensions, width: 720, height: 260 })
  const entries = Array.from({ length: 100 }, (_, i) => ({ sides: [4, 6, 8, 10, 12, 20][i % 6], value: 1 }))
  await loadCup(entries, "wide-100", false)
  await page.mouse.move(350, 105)
  await page.mouse.down()
  await page.mouse.move(690, 45, { steps: 4 })
  await page.waitForFunction(() => browserHarness.cupState().center[0] > 4.1)
  assert.equal(await page.locator(stage).getAttribute("data-dicex-cup"), "dragging")
  await page.mouse.up()
  const result = await page.evaluate(() => browserHarness.simulate())
  assert.equal(result.cup, null)
  assert.deepEqual(result.reports, [{ event: "dic_ex:landed:roller",
    payload: { values: result.dice.map(d => d.face), nonce: "wide-100" } }])
  assert.deepEqual(result.dice.map(d => d.sides), entries.map(e => e.sides))
  assert.ok(result.dice.every(d => d.settled && !d.forced && d.alignment > 0.99))
  assert.deepEqual(browser.errors, [])
})

test("manual 3D accepts keyboard, timeout, click and replacement without replaying old nonces", async () => {
  const { page } = browser
  await mount(dimensions)
  await watchParent()
  await loadCup(fireball, "replace-me", false, { ...manual, manual_timeout_ms: 800 })
  const mixed = [4, 6, 8, 10, 12, 20].map(sides => ({ sides, value: sides }))
  await loadCup(mixed, "new-cup", true, { ...manual, manual_timeout_ms: null })
  await page.waitForTimeout(900)
  assert.equal(await page.locator(release).count(), 1)
  assert.deepEqual(await page.evaluate(() => browserHarness.reports), [])
  await page.locator(release).press("Space")
  const keyboard = await page.evaluate(() => browserHarness.simulate())
  assertVisible(keyboard, mixed, "new-cup")
  assert.ok(keyboard.dice.every(d => d.forced))
  await loadCup(fireball, "click", true)
  await page.locator(release).click()
  assertVisible(await page.evaluate(() => browserHarness.simulate()), fireball, "click")
  await loadCup(mixed, "auto-release", true, { ...manual, manual_timeout_ms: 300 })
  await page.waitForFunction(() => browserHarness.cupState().released)
  assertVisible(await page.evaluate(() => browserHarness.simulate()), mixed, "auto-release")
  assert.deepEqual(await page.evaluate(() => window.outerEvents), [])
  assert.deepEqual(browser.errors, [])
})

test("manual 2D handles touch, inertial travel, cancellation and an exact compact 8d6 reveal", async () => {
  const { page } = browser
  await mount({ ...dimensions, width: 280, height: 150, engine: "2d" })
  await watchParent()
  const cdp = await page.context().newCDPSession(page)
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type,
    touchPoints: x == null ? [] : [{ x, y }] })
  try {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 })
    await loadCup(fireball, "mobile", true, localized)
    const loaded = await page.evaluate(() => browserHarness.cupState())
    assert.equal(loaded.dice.length, 8)
    await touch("touchStart", 140, 50)
    await touch("touchMove", 165, 55)
    await touch("touchCancel")
    assert.equal(await page.locator(stage).getAttribute("data-dicex-cup"), "loaded")
    await touch("touchStart", 150, 40)
    await touch("touchMove", 68, 12)
    await page.waitForFunction(() => browserHarness.cupState().pose.x < 80)
    await touch("touchMove", 214, 110)
    await page.waitForFunction(() => browserHarness.cupState().pose.y > 97)
    const shaken = await page.evaluate(() => browserHarness.cupState())
    assert.equal(shaken.state, "dragging")
    assert.equal(shaken.released, false)
    assert.notDeepEqual(shaken.dice, loaded.dice)
    await touch("touchEnd")
    await page.waitForFunction(() => browserHarness.cupState().inTray)
    const flight = await page.evaluate(() => browserHarness.cupState())
    assert.notDeepEqual(shaken.dice, flight.dice)
    assert.equal(flight.dice.length, 8)
    const result = await finish()
    assert.equal(result.cup, null)
    assert.deepEqual(result.reports, [{ event: "dic_ex:settled:roller", payload: { nonce: "mobile" } }])
    assert.deepEqual(result.tiles.map(tile => tile.value), fireball.map(entry => entry.value))
    assert.ok(await page.evaluate(() => {
      const area = document.querySelector("[data-dicex-stage]").getBoundingClientRect()
      return [...document.querySelectorAll("[data-dicex-die]")].every(die => {
        const r = die.getBoundingClientRect()
        return r.top >= area.top && r.left >= area.left && r.right <= area.right && r.bottom <= area.bottom
      })
    }))
    assert.deepEqual(await page.evaluate(() => window.outerEvents), [])
    assert.deepEqual(browser.errors, [])
  } finally {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false })
    await cdp.detach()
  }
})

test("a manual 3D roll survives context loss before and after the gesture without a second cup", async () => {
  const { page } = browser
  for (const poured of [false, true]) {
    const nonce = "context-" + poured
    await mount(dimensions)
    await loadCup(fireball, nonce, false, localized)
    if (poured) await page.locator(release).press("Enter")
    await page.evaluate(() => browserHarness.loseContext())
    await page.waitForFunction(() => browserHarness.snapshot().renderer === "2d")
    if (!poured) {
      assert.equal(await page.locator(release).textContent(), localized.release_label)
      assert.equal(await page.locator(release).count(), 1)
      await page.locator(release).press("Enter")
    } else assert.equal(await page.locator(release).count(), 0)
    const result = await finish()
    assert.deepEqual(result.reports, [{ event: "dic_ex:settled:roller", payload: { nonce } }])
    assert.deepEqual(result.tiles.map(tile => tile.value), fireball.map(entry => entry.value))
  }
  assert.deepEqual(browser.errors, [])
})

test("manual and physics-decided percentiles retain their single 2D die and settled event", async () => {
  const { page } = browser
  await mount(dimensions)
  const entries = [{ sides: 100, value: 17 }]
  for (const nonce of ["manual", "physical"]) {
    if (nonce === "manual") {
      await loadCup(entries, nonce, true)
      assert.equal(await page.locator(".dicex-cup-canvas").count(), 1)
      await page.locator(release).press("Enter")
    } else {
      await page.evaluate(entries => browserHarness.roll(entries, "physical", false), entries)
    }
    const flat = await finish()
    assert.equal(flat.renderer, "2d")
    assert.deepEqual(flat.tiles.map(tile => tile.value), [17])
    assert.deepEqual(flat.reports, [{ event: "dic_ex:settled:roller", payload: { nonce } }])
  }
  const automatic = await simulate(entries, "automatic")
  assert.equal(automatic.renderer, "3d")
  assert.deepEqual(automatic.dice.map(d => d.face), [10, 7])
  assert.deepEqual(automatic.reports, [{ event: "dic_ex:landed:roller", payload: { nonce: "automatic", values: [17] } }])
  assert.deepEqual(browser.errors, [])
})

test("unsupported geometry uses a real 2D cup and returns to 3D on the next throw", async () => {
  const { page } = browser
  await mount(dimensions)
  const entries = [{ sides: 100, value: 94 }, { sides: "fate", value: -1 },
    { sides: "custom", value: 9007199254740993, label: "Exact", display_value: "9007199254740993" }]
  await loadCup(entries, "flat-cup", true)
  assert.equal(await page.locator(".dicex-cup-canvas").count(), 1)
  await page.evaluate(() => browserHarness.theme("neon"))
  await page.locator(stage).click({ position: { x: 120, y: 120 } })
  const flat = await finish()
  assert.deepEqual(flat.tiles.map(tile => tile.value), [94, -1, "9007199254740993"])
  assert.deepEqual(flat.reports, [{ event: "dic_ex:settled:roller", payload: { nonce: "flat-cup" } }])
  assertVisible(await simulate(fireball, "3d-again"), fireball, "3d-again")
  assert.equal(await page.locator(".dicex-cup-canvas").count(), 0)
  assert.deepEqual(browser.errors, [])
})

test("result, motion changes and teardown clean up manual controls and stale timers", async () => {
  const { page } = browser
  for (const engine of ["2d", "3d"]) {
    await mount({ ...dimensions, engine })
    await loadCup(fireball, "server", true, { ...manual, manual_timeout_ms: 500 })
    await page.evaluate(entries => {
      browserHarness.result(entries, "other")
      if (browserHarness.cupState().state !== "loaded") throw new Error("stale commit closed the cup")
      browserHarness.result(entries, "server")
    }, fireball)
    assert.equal(await page.locator(release).count(), 0)
    assert.equal(await page.locator(".dicex-cup-canvas").count(), 0)
    const result = await page.evaluate(() => browserHarness.snapshot())
    assert.equal(result.reports.length, 0)
    assert.equal(result.cup, null)
    assert.deepEqual(engine === "2d" ? result.tiles.map(t => t.value) : result.dice.map(d => d.face),
      fireball.map(d => d.value))
    await loadCup(fireball, "disable", true, manual)
    await page.evaluate(() => browserHarness.mode("none"))
    const disabled = await finish()
    assert.deepEqual(disabled.reports, [{ event: "dic_ex:settled:roller", payload: { nonce: "disable" } }])
    assert.equal(disabled.cup, null)
    await page.evaluate(() => browserHarness.mode("full"))
    await loadCup(fireball, "destroy", true, { ...manual, manual_timeout_ms: 500 })
    await page.evaluate(() => browserHarness.destroy())
    await page.waitForTimeout(600)
    assert.equal(await page.locator(stage + " > *").count(), 0)
    assert.deepEqual(await page.evaluate(() => browserHarness.reports), [])
  }
  assert.deepEqual(browser.errors, [])
})

test("shipped standalone 2D honours localization, manual timeout and reduced motion", async () => {
  const { page } = browser
  const url = page.url()
  try {
    await page.goto(new URL("/standalone", url).href)
    assert.deepEqual(await page.evaluate(() => Object.keys(window.DicExHooks)), ["DiceRoller2D"])
    await mount({ ...dimensions, engine: "2d", animation: "reduced" })
    await page.evaluate(() => {
      const root = document.querySelector("#roller")
      root.dataset.cupHint = "Mueve el cubilete"
      root.dataset.releaseLabel = "Soltar"
    })
    await loadCup(fireball, "slow", true, { ...manual, manual_timeout_ms: null })
    assert.equal(await page.locator(release).textContent(), "Soltar")
    assert.equal(await page.locator("[data-dicex-hint]").textContent(), "Mueve el cubilete")
    await page.waitForTimeout(270)
    assert.equal(await page.locator(stage).getAttribute("data-dicex-cup"), "loaded")
    await page.locator(release).press("Enter")
    const reduced = await finish()
    assert.deepEqual(reduced.tiles.map(t => t.value), fireball.map(d => d.value))
    await page.evaluate(() => browserHarness.mode("full"))
    await loadCup(fireball, "auto", true, { ...localized, manual_timeout_ms: 450 })
    assert.equal(await page.locator(release).textContent(), localized.release_label)
    const timeout = await finish()
    assert.deepEqual(timeout.reports, [{ event: "dic_ex:settled:roller", payload: { nonce: "auto" } }])
    await loadCup(fireball, "pending", true, { ...manual, manual_timeout_ms: 400 })
    await loadCup(fireball.slice(0, 2), "replacement", true)
    await page.waitForTimeout(550)
    assert.equal(await page.locator(release).count(), 1)
    assert.equal((await page.evaluate(() => browserHarness.cupState())).dice.length, 2)
    assert.deepEqual(await page.evaluate(() => browserHarness.reports), [])
    await page.locator(release).press("Space")
    const replaced = await finish()
    assert.equal(replaced.tiles.length, 2)
    assert.deepEqual(replaced.reports, [{ event: "dic_ex:settled:roller", payload: { nonce: "replacement" } }])
    assert.deepEqual(browser.errors, [])
  } finally { await page.goto(url) }
})

test("dialog focus, LiveView data patches and a switch back from a reduced cup keep the correct stage", async () => {
  const { page } = browser
  await mount({ ...dimensions, animation: "reduced" })
  await page.evaluate(() => {
    const input = document.body.appendChild(document.createElement("input"))
    input.focus()
    const dialog = document.body.appendChild(document.createElement("section"))
    dialog.setAttribute("role", "dialog")
    dialog.setAttribute("aria-modal", "true")
    dialog.tabIndex = -1
    dialog.append(document.querySelector("#roller"))
  })
  await loadCup(fireball, "flat-first", true)
  assert.ok(await page.locator(release).evaluate(button => document.activeElement === button))
  await page.evaluate(() => {
    // LiveView merges data-* even on the ignored stage. A parent patch can
    // remove client-only attributes while preserving the cup's child nodes.
    delete document.querySelector("#roller").dataset.renderer
    delete document.querySelector("[data-dicex-stage]").dataset.dicexCup
    document.querySelector("#roller").dataset.cupHint = "Nueva pista"
    browserHarness.theme("frost")
  })
  assert.equal(await page.locator(stage).getAttribute("data-dicex-cup"), "loaded")
  assert.equal(await page.locator("#roller").getAttribute("data-renderer"), "2d")
  assert.equal(await page.locator("[data-dicex-hint]").textContent(), "Nueva pista")
  await page.evaluate(entries => {
    browserHarness.mode("full")
    browserHarness.roll(entries, "back-to-3d", true, { roll_mode: "manual", manual_timeout_ms: null })
  }, fireball)
  await page.waitForFunction(() => !!browserHarness.cupState().center)
  assert.equal(await page.locator(".dicex-cup-canvas").count(), 0)
  assert.equal(await page.locator(release).count(), 1)
  await page.keyboard.press("Enter")
  assertVisible(await page.evaluate(() => browserHarness.simulate()), fireball, "back-to-3d")
  assert.deepEqual(browser.errors, [])
})

test("an automatic roll stays fully visible when a host adds results below the tray", async () => {
  const { page } = browser
  await mount({ ...dimensions, width: 430 })
  const entries = [{ sides: 4, value: 1 }, { sides: 20, value: 5 }]
  await page.evaluate(entries => {
    const root = document.querySelector("#roller")
    const parent = document.body.appendChild(document.createElement("div"))
    parent.className = "dialog"
    parent.innerHTML = `<style>
      .dialog { height: 330px; display: flex; flex-direction: column; }
      .dialog .dicex-roller { flex: 1 1 auto; min-height: 160px; box-sizing: border-box; }
      .dialog .dicex-stage { flex: 1 1 auto; height: 100%; min-height: var(--dicex-stage-h); }
      .dialog footer { flex: none; height: 170px; }
    </style>`
    parent.appendChild(root)
    browserHarness.roll(entries, "landscape")
  }, entries)
  assertVisible(await page.evaluate(() => browserHarness.simulate()), entries, "landscape")
  const before = await page.evaluate(() => {
    const poses = browserHarness.snapshot().dice.map(d => d.orientation)
    document.querySelector(".dialog").appendChild(document.createElement("footer"))
    return poses
  })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const root = await page.locator("#roller").boundingBox()
  const canvas = await page.locator(stage + " > canvas").boundingBox()
  assert.ok(canvas.height >= 140 && canvas.y + canvas.height <= root.y + root.height)
  const after = await page.evaluate(() => browserHarness.snapshot())
  assertVisible(after, entries, "landscape")
  assert.deepEqual(after.dice.map(d => d.orientation), before)
  assert.deepEqual(browser.errors, [])
})

test("the stage fills a min-height host and keeps translated controls reachable in a short flex dialog", async () => {
  const { page } = browser
  for (const engine of ["3d", "2d"]) {
    await mount({ ...dimensions, engine, width: 220 })
    await page.evaluate(() => {
      const root = document.querySelector("#roller")
      const style = document.createElement("style")
      style.textContent = ".dialog .dicex-stage { flex: 1 1 auto; height: 100%; min-height: var(--dicex-stage-h); }"
      document.body.appendChild(style)
      const parent = document.body.appendChild(document.createElement("div"))
      parent.className = "dialog"
      parent.appendChild(root)
    })
    await loadCup(fireball, "short", true, {
      ...localized, cup_hint: "Agita el cubilete y bájalo para lanzar"
    })
    for (const height of [320, 154, 120]) {
      const ok = await page.evaluate(h => {
        const root = document.querySelector("#roller")
        root.style.height = h + "px"
        const stage = root.querySelector("[data-dicex-stage]")
        const canvas = stage.querySelector("canvas").getBoundingClientRect()
        const bounds = root.getBoundingClientRect()
        const button = root.querySelector("[data-dicex-release]").getBoundingClientRect()
        return Math.abs(canvas.height - stage.clientHeight) < 1 &&
          button.top > bounds.top + h * 0.5 && button.bottom < bounds.bottom &&
          button.left > bounds.left && button.right < bounds.right
      }, height)
      assert.ok(ok, `${engine} at height ${height}`)
    }
    await page.locator(release).press("Enter")
    if (engine === "3d") assertVisible(await page.evaluate(() => browserHarness.simulate()), fireball, "short")
    else assert.equal((await finish()).tiles.length, fireball.length)
    const tray = await page.locator(stage).boundingBox()
    const root = await page.locator("#roller").boundingBox()
    assert.ok(tray.y + tray.height <= root.y + root.height, "tray cropped after removing the cup")
  }
  assert.deepEqual(browser.errors, [])
})
