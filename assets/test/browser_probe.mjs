import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { startBrowser } from "./browser_support.mjs"

const output = process.env.DIC_EX_SCREENSHOTS || "/tmp/dic_ex_browser"
await mkdir(output, { recursive: true })
const { page, errors, close } = await startBrowser()
try {
  await page.evaluate(() => {
    browserHarness.seed(42)
    browserHarness.mount({ width: 720, height: 360 })
  })
  await page.waitForFunction(() => browserHarness.ready())
  await page.evaluate(() => browserHarness.roll([4, 6, 8, 10, 12, 20].map(sides => ({ sides, value: sides }))))
  const snapshot = await page.evaluate(() => browserHarness.simulate())
  console.log(JSON.stringify({ snapshot, errors }, null, 2))
  await page.locator("#roller").screenshot({ path: resolve(output, "mixed.png") })
  await page.evaluate(() => {
    browserHarness.resize(354, 320)
    browserHarness.roll(Array.from({ length: 100 }, (_, i) => {
      const sides = [4, 6, 8, 10, 12, 20][i % 6]
      return { sides, value: i % sides + 1 }
    }))
    browserHarness.simulate()
  })
  await page.locator("#roller").screenshot({ path: resolve(output, "mobile-100.png") })
  for (const engine of ["3d", "2d"]) {
    await page.evaluate(engine => {
      browserHarness.seed(47)
      browserHarness.mount({ engine, width: 360, height: engine === "3d" ? 320 : 220,
        bundled: true, theme: "obsidian" })
    }, engine)
    await page.waitForFunction(() => browserHarness.ready())
    await page.evaluate(() => browserHarness.roll(
      Array.from({ length: 8 }, (_, i) => ({ sides: 6, value: i % 6 + 1 })),
      "cup", true, { roll_mode: "manual", manual_timeout_ms: 0 }))
    await page.locator("[data-dicex-release]").waitFor()
    await page.locator("#roller").screenshot({ path: resolve(output, `cup-${engine}.png`) })
    await page.mouse.move(180, 90)
    await page.mouse.down()
    await page.mouse.move(73, 142, { steps: 6 })
    await page.waitForFunction(() => {
      const { center, pose } = browserHarness.cupState()
      return center ? center[0] < -1.9 : pose.x < 104
    })
    await page.locator("#roller").screenshot({ path: resolve(output, `shake-${engine}.png`) })
    await page.mouse.up()
    if (engine === "3d") await page.evaluate(() => browserHarness.simulate(76))
    else {
      await page.waitForFunction(() => browserHarness.cupState().inTray)
      await page.waitForTimeout(280)
    }
    await page.locator("#roller").screenshot({ path: resolve(output, `flight-${engine}.png`) })
    if (engine === "3d") await page.evaluate(() => browserHarness.simulate())
    await page.waitForFunction(() => browserHarness.reports.length === 1)
    await page.locator("#roller").screenshot({ path: resolve(output, `8d6-${engine}.png`) })
  }
  await page.evaluate(() => browserHarness.mount({ width: 420, height: 300, bundled: true }))
  await page.waitForFunction(() => browserHarness.ready())
  for (const [sides, value] of [[4, 3], [20, 19]]) {
    await page.evaluate(({ sides, value }) => {
      browserHarness.roll([{ sides, value }])
      browserHarness.simulate()
    }, { sides, value })
    await page.locator("#roller").screenshot({ path: resolve(output, `landed-d${sides}.png`) })
  }
  for (const sides of [4, 6, 8, 10, 12, 20]) {
    const size = await page.evaluate(sides => browserHarness.atlas(sides), sides)
    await page.setViewportSize({ width: Math.max(360, size.width), height: size.height })
    await page.screenshot({ path: resolve(output, `d${sides}.png`) })
  }
  if (errors.length) throw new Error(errors.join("; "))
  console.log(`Screenshots saved to ${output}`)
} finally { await close() }
