// Phoenix LiveView hook: the 2D dice "engine". Same contract as the 3D hook
// (assets/src/hook.js) — it owns the .dicex-stage element, listens for the
// "dic_ex:roll" event pushed by DicExWeb.DiceRoller, tumbles the dice in 2D,
// and pushes "dic_ex:settled" back once every die stops so the LiveComponent
// reveals the authoritative Elixir result in sync.
//
// Both automatic flips and the interactive cup land on the host's values.

import { drawDieFaceCanvas, FACE_PX } from "./pixel_textures.js"
import { animationMode, readPalette } from "./preferences.js"
import { CanvasCup, trayLayout } from "./cup_2d.js"
import { cupControls } from "./cup_controls.js"

const TUMBLE_MS = 1500 // total spin; tuned to feel like the 3D physical settle
const FACE_CACHE_LIMIT = 64 // at most 16 MiB of RGBA face pixels per hook

function diceOf(payload) {
  const dice = []
  for (const group of payload.groups || []) {
    if (!group.sides) continue
    for (const roll of group.rolls || []) {
      dice.push({ sides: group.sides, value: roll.value, kept: roll.kept !== false, label: roll.label,
        displayValue: typeof roll.display_value === "string" ? roll.display_value : roll.value })
    }
  }
  return dice
}

const DiceRoller2DHook = {
  mounted() {
    this._id = this.el.id
    this._setup()
    this.handleEvent(`dic_ex:roll:${this._id}`, (payload) => this._roll(payload))
    this.handleEvent(`dic_ex:result:${this._id}`, (payload) => this._result(payload))
    this.handleEvent(`dic_ex:error:${this._id}`, (payload) => this._error(payload))
    this.handleEvent("dic_ex:theme", (payload) => this._setTheme(payload?.palette || payload?.theme))
  },

  updated() {
    this._controls?.sync()
    this._syncPalette()
    const mode = animationMode(this.el)
    if (this._cup) {
      this._cup.reduced = mode === "reduced"
      if (this._cup.reduced) this._cup.awake = 0
    }
    if ((this._tumble || this._cup) && (mode === "none" || this.el.dataset.showStage === "false")) {
      // Complete the current reveal now, without leaving its scheduled frame
      // alive to run against the cleared tumble state afterwards.
      if (this._raf) cancelAnimationFrame(this._raf)
      this._raf = null
      this._tick(Infinity)
    }
  },

  destroyed() {
    this._destroyed = true
    this._ro?.disconnect()
    this._stopTumble()
    this._clearFaceCache()
    this._clearStage()
    document.removeEventListener("visibilitychange", this._visibilityHandler)
  },

  _setup() {
    this._destroyed = false
    this._faceCache = new Map()
    this._stage =
      this.el.querySelector("[data-dicex-stage]") || this.el
    this._theme = this._readPalette()
    this._paletteRaw = this.el.dataset.palette
    this._tumble = null
    this._raf = null
    // bind the rAF callback once and reuse it. _stopTumble must NOT null this
    // (nulling it then calling .bind again caused the
    // "Cannot read properties of null (reading 'bind')" crash on every roll).
    this._boundTick = this._tick.bind(this)
    this._visibilityHandler = () => {
      if (document.hidden) {
        if (this._raf) cancelAnimationFrame(this._raf)
        this._raf = null
      } else this._scheduleFrame()
    }
    document.addEventListener("visibilitychange", this._visibilityHandler)
    if (typeof ResizeObserver !== "undefined") {
      this._ro = new ResizeObserver(() => {
        this._cup?.resize()
        this._layoutTiles()
      })
      this._ro.observe(this._stage)
    }
    this._spawnIdle()
  },

  // The palette ships from Elixir as JSON in data-palette (a custom theme map
  // or a built-in name). Falls back to "obsidian" if absent.
  _readPalette() {
    return readPalette(this.el)
  },

  _syncPalette() {
    if (this._paletteRaw === this.el.dataset.palette) return
    this._paletteRaw = this.el.dataset.palette
    this._setTheme(this._readPalette())
  },

  _setTheme(theme) {
    if (this._destroyed) return
    this._theme = theme || "obsidian"
    this._clearFaceCache()
    this._cup?.draw()
    for (const wrap of this._stage?.querySelectorAll("[data-dicex-die]") || []) {
      const canvas = wrap.querySelector("canvas")
      if (canvas) this._paint(canvas, canvas._dicexValue, canvas._dicexSides)
    }
  },

  // Static dice placed on the stage before the first roll so it's never empty.
  _spawnIdle() {
    this._clearStage()
    const layout = [
      { sides: 20, value: 20 },
      { sides: 6, value: 6 },
      { sides: 8, value: 8 }
    ]
    for (const entry of layout) this._makeDie(entry.sides, entry.value, true)
    this._layoutTiles()
  },

  _layoutTiles() {
    if (!this._stage?.clientWidth || !this._stage.clientHeight) return
    const tiles = this._stage.querySelectorAll("[data-dicex-die]")
    if (!tiles.length) return
    const labels = this._stage.querySelector("[data-dicex-die][data-label]")
    const { size, gap } = trayLayout(this._stage.clientWidth, this._stage.clientHeight, tiles.length)
    this._stage.style.setProperty("--dicex-die-size", `${labels ? Math.max(32, size - 18) : size}px`)
    this._stage.style.setProperty("--dicex-die-gap", `${gap}px`)
  },

  _clearStage() {
    if (!this._stage) return
    for (const node of this._stage.querySelectorAll("[data-dicex-die]")) {
      const canvas = node.querySelector("canvas")
      if (canvas) canvas.width = canvas.height = 0
      node.remove()
    }
  },

  // Build one die DOM node (a tile wrapping a canvas) and append it.
  _makeDie(sides, value, kept, label) {
    const wrap = document.createElement("div")
    wrap.className = "dicex-die2d"
    wrap.dataset.dicexDie = "1"
    wrap.dataset.sides = String(sides)
    const longValue = String(value).length > 10
    const captionText = longValue ? (typeof label === "string" ? `${label}: ${value}` : String(value)) : label
    if (typeof captionText === "string") wrap.title = captionText
    if (kept === false) wrap.classList.add("dicex-dropped")

    const canvas = document.createElement("canvas")
    canvas.width = FACE_PX
    canvas.height = FACE_PX
    canvas.className = "dicex-die2d-canvas"
    this._paint(canvas, value, sides)
    wrap.appendChild(canvas)
    if (typeof captionText === "string") {
      wrap.dataset.label = captionText
      const caption = document.createElement("span")
      caption.className = "dicex-die-label"
      caption.textContent = captionText
      wrap.appendChild(caption)
    }

    this._stage.appendChild(wrap)
    return { wrap, canvas }
  },

  _paint(canvas, value, sides) {
    canvas._dicexValue = value
    canvas._dicexSides = sides
    // Each die is drawn as its real silhouette (triangle / diamond / hexagon…)
    // so a mixed pool reads as different polyhedrals, not identical tiles.
    // A small tile cannot show an arbitrary-precision integer legibly.
    // Its exact decimal text lives in the tile caption instead of clipping.
    const face = this._cachedFace(value, sides)
    const ctx = canvas.getContext("2d")
    ctx.imageSmoothingEnabled = true
    ctx.clearRect(0, 0, FACE_PX, FACE_PX)
    ctx.drawImage(face, 0, 0)
  },

  _cachedFace(value, sides) {
    this._faceCache ||= new Map()
    if (String(value).length > 10) value = ""
    const key = `${sides}:${value}`
    const cached = this._faceCache.get(key)
    if (cached) {
      // Promote a frequently used face so large custom pools cannot evict all
      // the common d6/d20 faces on every cosmetic flip.
      this._faceCache.delete(key)
      this._faceCache.set(key, cached)
      return cached
    }
    const face = drawDieFaceCanvas(value, sides, this._theme)
    if (this._faceCache.size >= FACE_CACHE_LIMIT) {
      const oldest = this._faceCache.keys().next().value
      const evicted = this._faceCache.get(oldest)
      evicted.width = evicted.height = 0
      this._faceCache.delete(oldest)
    }
    this._faceCache.set(key, face)
    return face
  },

  _clearFaceCache() {
    for (const face of this._faceCache?.values() || []) face.width = face.height = 0
    this._faceCache?.clear()
  },

  _randomFace(sides, finalValue) {
    if (sides === "fate") return Math.floor(Math.random() * 3) - 1
    if (!Number.isInteger(sides) || sides < 1) return finalValue
    return 1 + Math.floor(Math.random() * sides)
  },

  // Restore already-settled results after a WebGL context loss without
  // emitting a second completion event or animating a committed result.
  _display(payload) {
    if (this._destroyed) return
    this._syncPalette()
    this._stopTumble()
    this._clearStage()
    this._nonce = payload.nonce
    for (const entry of diceOf(payload)) {
      const { wrap } = this._makeDie(entry.sides, entry.displayValue, entry.kept, entry.label)
      wrap.classList.add("dicex-resting")
    }
    this._layoutTiles()
  },

  _result(payload) {
    if (this._destroyed || payload.nonce !== this._nonce) return
    this._display(payload)
  },

  _roll(payload) {
    if (this._destroyed) return
    this._syncPalette()
    this._stopTumble()
    this._clearStage()
    delete this.el.dataset.error
    this._nonce = payload.nonce

    const dice = diceOf(payload)
    const mode = animationMode(this.el)
    this._tumbleDuration = mode === "reduced" ? 180 : TUMBLE_MS
    if (mode === "none" || this.el.dataset.showStage === "false" || dice.length === 0) {
      this._display(payload)
      this.pushEventTo(this.el, `dic_ex:settled:${this._id}`, { nonce: this._nonce })
      return
    }

    if (payload.roll_mode === "manual") {
      this._cupPayload = payload
      this._cup = new CanvasCup(this._stage, dice, (value, sides) => this._cachedFace(value, sides),
        entry => this._randomFace(entry.sides, entry.displayValue), mode === "reduced")
      this._controls = cupControls(this.el, this._stage, payload,
        motion => {
          this._cup.move(motion)
          this._scheduleFrame()
        },
        gesture => {
          this._cup.release(gesture)
          this._scheduleFrame()
        })
      return
    }

    this._tumble = dice.map((entry, i) => {
      const staticFace = mode === "reduced" || String(entry.displayValue).length > 10
      const { canvas } = this._makeDie(entry.sides, staticFace ? entry.displayValue : 1, entry.kept, entry.label)
      return {
        sides: entry.sides,
        value: entry.value,
        displayValue: entry.displayValue,
        canvas,
        done: false,
        // small per-die phase offset so a pool doesn't flip in lockstep
        nextFlipAt: staticFace ? Infinity : performance.now() + i * 30
      }
    })

    this._tumbleStart = performance.now()
    this._layoutTiles()
    this._scheduleFrame()
  },

  _tick(now) {
    this._raf = null
    if (this._destroyed || (document.hidden && now !== Infinity)) return
    if (this._cup) {
      if (this._cup.tick(now)) {
        this._display(this._cupPayload)
        this.pushEventTo(this.el, `dic_ex:settled:${this._id}`, { nonce: this._nonce })
      } else this._scheduleFrame()
      return
    }
    if (!this._tumble) return
    const t = Math.min(1, (now - this._tumbleStart) / this._tumbleDuration)
    const settled = t >= 1

    for (const d of this._tumble) {
      if (d.done) continue
      if (settled) {
        // final face is always the authoritative value from Elixir
        this._paint(d.canvas, d.displayValue, d.sides)
        d.done = true
      } else if (now >= d.nextFlipAt) {
        this._paint(d.canvas, this._randomFace(d.sides, d.displayValue), d.sides)
        // ease-out: flips are frequent at first, then space out (shedding spin)
        const gap = 45 + 300 * t * t + Math.random() * 40
        d.nextFlipAt = now + gap
      }
    }

    if (this._tumble.every((d) => d.done)) {
      this._raf = null
      this._tumble = null
      // tell the LiveComponent every die has stopped -> reveal the result
      // the nonce lets the server ignore a report from a superseded roll
      this.pushEventTo(this.el, `dic_ex:settled:${this._id}`, { nonce: this._nonce })
      return
    }
    this._scheduleFrame()
  },

  _scheduleFrame() {
    const animating = this._tumble || this._cup?.released || this._cup?.awake > 0
    if (!this._destroyed && animating && !this._raf && !document.hidden) {
      this._raf = requestAnimationFrame(this._boundTick)
    }
  },

  _stopTumble() {
    this._controls?.destroy()
    this._controls = null
    this._cup?.dispose()
    this._cup = null
    this._cupPayload = null
    if (this._raf) cancelAnimationFrame(this._raf)
    this._raf = null
    this._tumble = null
  },

  _error(payload) {
    this.el.dataset.error = payload?.message || "invalid"
  }
}

export default DiceRoller2DHook
