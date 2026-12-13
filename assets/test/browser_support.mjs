import { chromium } from "playwright"
import * as esbuild from "esbuild"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

export async function startBrowser() {
  const assets = fileURLToPath(new URL("..", import.meta.url))
  const built = await esbuild.build({ entryPoints: [resolve(assets, "test/browser_fixture.js")],
    bundle: true, write: false, format: "iife", define: { "process.env.NODE_ENV": '"production"' } })
  const server = createServer(async (request, response) => {
    try {
      if (request.url === "/fixture.js") {
        response.setHeader("content-type", "text/javascript"); response.end(built.outputFiles[0].contents)
      } else if (request.url === "/bundle.js" || request.url === "/standalone.js") {
        response.setHeader("content-type", "text/javascript")
        const file = request.url === "/standalone.js" ? "dic_ex_2d.min.js" : "dic_ex.min.js"
        response.end(await readFile(resolve(assets, "../priv/static", file)))
      } else if (request.url === "/style.css") {
        response.setHeader("content-type", "text/css")
        response.end(await readFile(resolve(assets, "../priv/static/dic_ex.css")))
      } else if (request.url === "/favicon.ico") {
        response.writeHead(204); response.end()
      } else {
        response.setHeader("content-type", "text/html")
        const bundle = request.url === "/standalone" ? "standalone" : "bundle"
        response.end(`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><style>body{margin:0;background:#eee}</style><script src="/${bundle}.js"></script><script src="/fixture.js"></script>`)
      }
    } catch (error) { response.writeHead(500); response.end(error.message) }
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  let browser
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.DIC_EX_CHROME || undefined,
      args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] })
    const page = await browser.newPage({ viewport: { width: 1280, height: 1100 }, deviceScaleFactor: 1 })
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()) })
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    return { page, errors, async close() {
      await browser.close()
      await new Promise(resolve => server.close(resolve))
    } }
  } catch (error) {
    await browser?.close()
    await new Promise(resolve => server.close(resolve))
    throw error
  }
}
