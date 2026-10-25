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
  for (const sides of [4, 6, 8, 10, 12, 20]) {
    const size = await page.evaluate(sides => browserHarness.atlas(sides), sides)
    await page.setViewportSize({ width: Math.max(360, size.width), height: size.height })
    await page.screenshot({ path: resolve(output, `d${sides}.png`) })
  }
  if (errors.length) throw new Error(errors.join("; "))
  console.log(`Screenshots saved to ${output}`)
} finally { await close() }
