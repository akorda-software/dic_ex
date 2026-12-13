import * as THREE from "three"
import RAPIER from "@dimforge/rapier3d-compat"
import { DiceScene } from "./scene.js"
import DiceRoller2DHook from "./hook_2d.js"
import { animationMode, readPalette } from "./preferences.js"
import { cupControls } from "./cup_controls.js"

// Phoenix LiveView hook. Register it in your app's hooks object:
//   import DiceRollerHook from "dic_ex"
//   const hooks = { DiceRoller: DiceRollerHook }
//   let liveSocket = new LiveSocket("/live", Socket, { hooks, ... })
//
// The hook owns a <canvas> (the `.dicex-stage` element) and listens for the
// "dic_ex:roll:<id>" event pushed by the DicExWeb.DiceRoller component.

// The physical and manual contracts use one body per entry. Only automatic
// server throws can expand a percentile into a pair of ten-sided bodies.
const PHYSICAL_SIDES = [4, 6, 8, 10, 12, 20]

function diceOf(payload) {
  const dice = []
  for (const group of payload.groups || []) {
    if (!group.sides) continue
    for (const r of group.rolls || []) {
      dice.push({ sides: group.sides, value: r.value, kept: r.kept !== false })
    }
  }
  return dice
}

let rapierReady
function loadRapier() {
  // Multiple components mount together. Share WASM initialization, while
  // allowing a later mount to retry a failed initialization.
  rapierReady ||= RAPIER.init().then(() => RAPIER).catch(error => {
    rapierReady = null
    throw error
  })
  return rapierReady
}

const DiceRollerHook = {
  mounted() {
    this._id = this.el.id
    this._destroyed = false
    this._initFailed = false
    this._paletteRaw = this.el.dataset.palette
    this._lazy3D = animationMode(this.el) !== "full" || this.el.dataset.showStage === "false"
    if (this._lazy3D) {
      this._flat = this._make2D()
      this._using2D = true
      this.el.dataset.renderer = "2d"
    } else this._setup()
    this.handleEvent(`dic_ex:roll:${this._id}`, (payload) => this._roll(payload))
    this.handleEvent(`dic_ex:result:${this._id}`, (payload) => this._result(payload))
    this.handleEvent(`dic_ex:error:${this._id}`, (payload) => this._error(payload))
    this.handleEvent("dic_ex:theme", (payload) => this._setTheme(payload?.palette || payload?.theme))
    window.addEventListener("resize", this._resizeHandler = () => this._scene?.resize())
  },

  updated() {
    if (this._using2D) this.el.dataset.renderer = "2d"
    this._controls?.sync()
    this._syncPalette()
    if (this._activePayload && (animationMode(this.el) !== "full" ||
        this.el.dataset.showStage === "false")) {
      this._roll2D(this._controls?.resume(this._activePayload) || this._activePayload)
    }
    this._fallback?.updated()
    this._flat?.updated()
    this._scene?.resize()
  },

  _syncPalette() {
    if (this._paletteRaw === this.el.dataset.palette) return
    this._paletteRaw = this.el.dataset.palette
    this._setTheme(readPalette(this.el))
  },

  _setTheme(theme) {
    this._themeOverride = theme || "obsidian"
    this._scene?.setTheme(this._themeOverride)
    this._fallback?._setTheme(this._themeOverride)
    this._flat?._setTheme(this._themeOverride)
  },

  destroyed() {
    this._destroyed = true
    this._clearControls()
    this._pending = null
    this._activePayload = null
    this._lastPayload = null
    if (this._retryTimer) {
      clearTimeout(this._retryTimer)
      this._retryTimer = null
    }
    window.removeEventListener("resize", this._resizeHandler)
    document.removeEventListener("visibilitychange", this._visibilityHandler)
    this._ro?.disconnect()
    this._detachContextListener()
    this._disposeScene()
    this._fallback?.destroyed()
    this._flat?.destroyed()
    this._canvas?.remove?.()
    this._canvas = null
    this._scene = null
  },

  async _setup() {
    const stage =
      this.el.querySelector("[data-dicex-stage]") ||
      this.el.querySelector("canvas")?.parentElement ||
      this.el

    // create the canvas once; phx-update="ignore" keeps LiveView from touching it
    // Only reuse the stage's own canvas: a transient 2D layer can contain
    // nested face canvases when motion preferences change back to full.
    let canvas = stage.querySelector(":scope > canvas")
    if (!canvas) {
      canvas = document.createElement("canvas")
      canvas.style.width = "100%"
      canvas.style.height = "100%"
      canvas.style.display = "block"
      stage.appendChild(canvas)
    }
    this._canvas = canvas
    this._watchContext(canvas)

    try {
      const rapier = await loadRapier()
      if (this._destroyed || this._fallback) return
      const theme = this._themeOverride || readPalette(this.el)
      this._scene = new DiceScene(canvas, THREE, rapier, theme)
      // tell the LiveComponent exactly when the dice finish settling, so it can
      // reveal the result in sync with the animation (no fixed timer guess).
      this._scene.onSettled = () => this._reportLanded()
      if (!this._using2D) this._scene.spawnIdle()
      else canvas.style.display = "none"

      // robust sizing: canvas can be 0x0 before layout settles
      this._ro = new ResizeObserver(() => this._scene?.resize())
      this._ro.observe(stage)
      this._scene.resize()
      this._visibilityHandler = () => {
        if (document.hidden) this._scene?.stop()
        else this._scene?.start()
      }
      document.addEventListener("visibilitychange", this._visibilityHandler)
    } catch (err) {
      if (this._destroyed) return
      this._initFailed = true
      console.error("[dicEx] scene init failed:", err)
      this._use2D()
    }
  },

  _watchContext(canvas) {
    this._contextLostHandler = event => {
      event.preventDefault()
      if (this._destroyed || this._fallback) return
      const active = this._activePayload || this._pending
      const pending = this._controls?.resume(active) || active
      const flatPending = this._flat?._tumble || this._flat?._cup
      this._pending = pending
      this._use2D()
      if (!pending && !flatPending && this._lastPayload) this._fallback._display(this._lastPayload)
    }
    canvas.addEventListener?.("webglcontextlost", this._contextLostHandler)
  },

  _roll(payload) {
    if (this._destroyed) return
    this._syncPalette()
    delete this.el.dataset.error
    this._lastPayload = payload
    if (this._fallback) return this._fallback._roll(payload)
    this._clearControls()
    this._activePayload = payload
    const dice = diceOf(payload)
    const autoServer = payload.authoritative === true && payload.roll_mode !== "manual"
    if (dice.length === 0 || animationMode(this.el) !== "full" ||
        this.el.dataset.showStage === "false" ||
        dice.some(d => (!PHYSICAL_SIDES.includes(d.sides) && !(autoServer && d.sides === 100)) ||
          (autoServer && !Number.isInteger(d.value)) || d.value < 1 || d.value > d.sides)) {
      return this._roll2D(payload)
    }
    if (this._lazy3D) {
      // The cup canvas has a 2D context and cannot become the WebGL canvas.
      this._flat?._stopTumble()
      this._lazy3D = false
      this._setup()
    }
    if (!this._scene) {
      this._flat?._stopTumble()
      // scene still initialising; schedule a single retry (deduped so multiple
      // roll events during the async Rapier load can't fan out into a timer
      // storm) and bail out once the hook is destroyed.
      this._pending = payload
      if (this._initFailed) return this._use2D()
      if (this._retryTimer) return
      this._retryTimer = setTimeout(() => {
        this._retryTimer = null
        if (this._destroyed) return
        if (this._pending) this._roll(this._pending)
      }, 80)
      return
    }
    this._pending = null
    this._hide2D()
    this._nonce = payload.nonce
    const options = { authoritative: payload.authoritative === true }
    if (payload.roll_mode === "manual") options.manual = true
    this._scene.spawnRoll(dice, options)
    if (options.manual) {
      const stage = this.el.querySelector("[data-dicex-stage]") || this._canvas.parentElement
      this._controls = cupControls(this.el, stage, payload,
        motion => this._scene.moveCup(motion),
        gesture => this._scene.releaseCup(gesture))
    }
  },

  _clearControls() {
    this._controls?.destroy()
    this._controls = null
  },

  // Report the faces that are up. For an authoritative roll these are the
  // server's own values (a plain "settled" signal); in physics mode the server
  // validates them and recomputes the result around them. The nonce lets the
  // server drop reports from a superseded roll.
  _reportLanded() {
    if (!this._activePayload) return
    this._clearControls()
    const values = this._scene.readLandedValues()
    let index = 0
    this._lastPayload = { ...this._activePayload, groups: this._activePayload.groups.map(group =>
      !group.sides ? group : { ...group, rolls: (group.rolls || []).map(roll => ({ ...roll, value: values[index++] })) }) }
    this._activePayload = null
    this.pushEventTo(this.el, `dic_ex:landed:${this._id}`, { values, nonce: this._nonce })
  },

  _result(payload) {
    if (this._destroyed || !this._lastPayload || payload.nonce !== this._lastPayload.nonce) return
    this._clearControls()
    this._lastPayload = payload
    this._activePayload = null
    if (this._fallback) return this._fallback._display(payload)
    if (!this._using2D && this._scene?.updateResult(diceOf(payload))) return
    this._roll2D(payload, true)
  },

  _make2D() {
    const flat = Object.assign(Object.create(DiceRoller2DHook), {
      el: this.el, _id: this._id, pushEventTo: this.pushEventTo.bind(this)
    })
    flat._setup()
    if (this._themeOverride) flat._setTheme(this._themeOverride)
    return flat
  },

  // One-off 2D roll for geometry the 3D engine can't show exactly. The 3D
  // scene stays alive (hidden) so the next standard roll goes back to it.
  _roll2D(payload, displayOnly = false) {
    this._clearControls()
    if (this._retryTimer) clearTimeout(this._retryTimer)
    this._retryTimer = null
    this._pending = null
    this._activePayload = null
    this._scene?.clear()
    this._scene?.stop()
    if (this._canvas) this._canvas.style.display = "none"
    if (!this._flat) this._flat = this._make2D()
    this._using2D = true
    this.el.dataset.renderer = "2d"
    if (displayOnly) this._flat._display(payload)
    else this._flat._roll(payload)
  },

  _hide2D() {
    if (!this._flat) return
    this._flat._stopTumble()
    this._flat._clearStage()
    if (this._canvas) this._canvas.style.display = "block"
    this._using2D = false
    delete this.el.dataset.renderer
    this._scene?.resize()
  },

  _use2D() {
    if (this._destroyed || this._fallback) return
    this._clearControls()
    this._activePayload = null
    if (this._retryTimer) clearTimeout(this._retryTimer)
    this._retryTimer = null
    this._ro?.disconnect()
    this._detachContextListener()
    this._disposeScene()
    this._canvas?.remove()
    // reuse a transient 2D layer if one exists; it becomes the permanent one
    this._fallback = this._flat || this._make2D()
    this._flat = null
    this._using2D = true
    this.el.dataset.renderer = "2d"
    const pending = this._pending
    this._pending = null
    if (pending) this._fallback._roll(pending)
  },

  _detachContextListener() {
    this._canvas?.removeEventListener?.("webglcontextlost", this._contextLostHandler)
    this._contextLostHandler = null
  },

  _disposeScene() {
    try { this._scene?.dispose() }
    catch (error) { console.error("[dicEx] scene cleanup failed:", error) }
    finally { this._scene = null }
  },

  _error(payload) {
    this.el.dataset.error = payload?.message || "invalid"
  }
}

export default DiceRollerHook
