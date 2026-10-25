import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as THREE from "three"
import Hook from "../src/hook.js"
import Hook2D from "../src/hook_2d.js"
import { DiceScene } from "../src/scene.js"
import { buildDie } from "../src/dice_factory.js"
import { animationMode } from "../src/preferences.js"

const frames = new Map(), timers = new Map()
let next = 1
globalThis.requestAnimationFrame = fn => { const id = next++; frames.set(id, fn); return id }
globalThis.cancelAnimationFrame = id => frames.delete(id)
globalThis.setTimeout = fn => { const id = next++; timers.set(id, fn); return id }
globalThis.clearTimeout = id => timers.delete(id)

const context = new Proxy({}, { get: (_, key) => key === "canvas" ? {} : () => {} })
function element() {
  const node = { dataset: {}, style: {}, children: [], classList: { add() {} },
    appendChild(child) { this.children.push(child) },
    remove() { this.removed = true },
    getContext() { return context },
    querySelector(selector) { return ["canvas", ":scope > canvas"].includes(selector) ? this.children.find(c => c.tag === "canvas" && !c.removed) : null },
    querySelectorAll() { return this.children.filter(c => c.dataset?.dicexDie && !c.removed) }
  }
  return node
}
globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {},
  createElement(tag) { return Object.assign(element(), { tag }) } }
globalThis.window = { addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1 }

function host() {
  const stage = element(), el = element(), events = []
  el.id = "dice"
  el.querySelector = selector => selector === "[data-dicex-stage]" ? stage : null
  const hook = Object.assign(Object.create(Hook), { el, _id: el.id, _destroyed: false,
    pushEventTo(...args) { events.push(args) } })
  return { hook, stage, events }
}
const payload = value => ({ authoritative: true, groups: [{ sides: 20, rolls: [{ value }] }] })

test("repeated 2D face paints allocate once per distinct face and keep the cache bounded", () => {
  const hook = Object.assign(Object.create(Hook2D), { _theme: "obsidian" })
  const targets = Array.from({ length: 100 }, () => element())
  const create = document.createElement
  let canvases = 0
  document.createElement = tag => {
    if (tag === "canvas") canvases++
    return create(tag)
  }
  try {
    for (let frame = 0; frame < 120; frame++) {
      for (let die = 0; die < targets.length; die++) hook._paint(targets[die], (frame + die) % 6 + 1, 6)
    }
    assert.equal(canvases, 6) // previously one new source canvas for each of 12,000 paints
    const oldFace = hook._faceCache.values().next().value
    for (let face = 0; face < 300; face++) hook._paint(targets[0], face, "custom")
    assert.equal(hook._faceCache.size, 128)
    assert.equal(oldFace.width, 0)
    assert.equal(oldFace.height, 0)
    const cached = [...hook._faceCache.values()]
    hook.destroyed()
    assert.equal(hook._faceCache.size, 0)
    assert.ok(cached.every(face => face.width === 0 && face.height === 0))
  } finally {
    document.createElement = create
  }
})

test("face caches belong to their hook and are invalidated when its palette changes", () => {
  const first = Object.assign(Object.create(Hook2D), { _theme: "obsidian" })
  const second = Object.assign(Object.create(Hook2D), { _theme: "arcane" })
  const a = first._cachedFace(6, 6), b = second._cachedFace(6, 6)
  assert.notEqual(a, b)
  first._setTheme("neon")
  assert.equal(a.width, 0)
  assert.equal(b.width, 64)
  assert.notEqual(first._cachedFace(6, 6), a)
  first.destroyed()
  second.destroyed()
})

test("hidden 2D rolls pause frame scheduling, then reveal the original nonce on resume", () => {
  const { hook, events } = host()
  document.hidden = true
  try {
    hook._roll({ groups: [{ sides: 100, rolls: [{ value: 43 }] }], nonce: "hidden-roll" })
    assert.equal(frames.size, 0)
    assert.equal(events.length, 0)
    const flat = hook._flat
    document.hidden = false
    flat._visibilityHandler()
    flat._visibilityHandler()
    assert.equal(frames.size, 1)
    document.hidden = true
    flat._visibilityHandler()
    assert.equal(frames.size, 0)
    document.hidden = false
    flat._visibilityHandler()
    const [id, finish] = frames.entries().next().value
    frames.delete(id); finish(flat._tumbleStart + 1600)
    assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: "hidden-roll" }])
    assert.equal(frames.size, 0)
    hook.destroyed()
    flat._visibilityHandler()
    flat._roll(payload(18))
    assert.equal(frames.size, 0)
    assert.equal(events.length, 1)
  } finally {
    document.hidden = false
    hook.destroyed()
  }
})

test("disabling motion while the page is hidden still completes the pending reveal", () => {
  const { hook, events } = host()
  hook._roll({ groups: [{ sides: 100, rolls: [{ value: 43 }] }], nonce: "hidden-none" })
  document.hidden = true
  try {
    hook._flat._visibilityHandler()
    hook.el.dataset.animation = "none"
    hook.updated()
    assert.equal(frames.size, 0)
    assert.equal(events.length, 1)
    assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: "hidden-none" }])
  } finally {
    document.hidden = false
    hook.destroyed()
  }
})

test("engine teardown releases owned canvas and tiles before a replacement hook mounts", () => {
  const { hook, stage } = host()
  const canvas = document.createElement("canvas")
  stage.appendChild(canvas)
  hook._canvas = canvas
  hook._scene = { clear() {}, stop() {}, dispose() {} }
  hook._roll({ groups: [{ sides: 100, rolls: [{ value: 17 }] }] })
  const tile = stage.querySelectorAll()[0]
  const tileCanvas = tile.querySelector("canvas")
  assert.equal(frames.size, 1)
  hook.destroyed()
  assert.equal(frames.size, 0)
  assert.equal(tileCanvas.width, 0)
  assert.ok(stage.children.every(child => child.removed))

  const replacement = Object.assign(Object.create(Hook2D), { el: hook.el })
  replacement._setup()
  assert.equal(stage.children.filter(child => !child.removed).length, 3)
  assert.equal(stage.querySelector(":scope > canvas"), undefined)
  replacement.destroyed()
  assert.ok(stage.children.every(child => child.removed))
})

test("loading coalesces to the latest roll without growing the retry queue", () => {
  const { hook } = host(), rolls = []
  hook._roll(payload(3)); hook._roll(payload(18))
  assert.equal(timers.size, 1)
  hook._scene = { spawnRoll(dice, options) { rolls.push({ dice, options }) }, dispose() {} }
  const [id, run] = timers.entries().next().value
  timers.delete(id); run()
  assert.deepEqual(rolls, [{ dice: [{ sides: 20, value: 18, kept: true }], options: { authoritative: true } }])
  assert.equal(timers.size, 0)
  hook.destroyed()
})

test("destroying during loading cancels retries and ignores late roll events", () => {
  const { hook } = host()
  hook._roll(payload(3)); hook.destroyed(); hook._roll(payload(18))
  assert.equal(timers.size, 0)
  assert.equal(hook._pending, null)
})

test("unsupported geometry rolls once in 2D with the exact value, then 3D resumes", () => {
  const { hook, stage, events } = host()
  const canvas = { style: {} }, spawned = []
  hook._canvas = canvas
  let disposed = 0, cleared = 0
  hook._scene = { dispose() { disposed++ }, clear() { cleared++ }, stop() {}, resize() {},
    spawnRoll(dice, options) { spawned.push({ dice, options }) } }
  hook.el.dataset.error = "old"
  hook._roll({ authoritative: true, nonce: 4, groups: [{ sides: 100, rolls: [{ value: 17 }] }] })
  assert.equal(disposed, 0)
  assert.equal(cleared, 1)
  assert.equal(canvas.style.display, "none")
  assert.equal(hook.el.dataset.renderer, "2d")
  assert.equal(hook.el.dataset.error, undefined)
  assert.equal(hook._flat._tumble[0].value, 17)
  assert.equal(stage.children.filter(c => !c.removed).length, 1)
  const [id, finish] = frames.entries().next().value
  frames.delete(id); finish(hook._flat._tumbleStart + 1600)
  assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: 4 }])

  hook._roll({ ...payload(9), nonce: 5 })
  assert.equal(canvas.style.display, "block")
  assert.equal(hook.el.dataset.renderer, undefined)
  assert.equal(stage.children.filter(c => !c.removed).length, 0)
  assert.equal(spawned.length, 1)
  assert.equal(hook._nonce, 5)
  hook.destroyed()
  assert.equal(frames.size, 0)
})

test("the 3D landed report carries the roll nonce", () => {
  const { hook, events } = host()
  hook._scene = { spawnRoll() {}, readLandedValues: () => [9], dispose() {} }
  hook._roll({ ...payload(9), nonce: 7 })
  hook._reportLanded()
  assert.deepEqual(events[0].slice(1), ["dic_ex:landed:dice", { values: [9], nonce: 7 }])
  hook.destroyed()
})

test("a die that never comes to rest is locked after the settle cap", () => {
  const s = scene()
  s.Rapier = { RigidBodyType: { Fixed: 1 } }
  const moving = { x: 3, y: 0, z: 0 }
  const die = { settled: false, mesh: { quaternion: new THREE.Quaternion() }, finalQuaternion: null,
    body: { linvel: () => moving, angvel: () => moving, setLinvel() {}, setAngvel() {}, setBodyType() {} } }
  for (let i = 0; i < 60 * 4; i++) s._maybeSettle(die, 1 / 60)
  assert.equal(die.settled, false)
  for (let i = 0; i < 60; i++) s._maybeSettle(die, 1 / 60)
  assert.equal(die.settled, true)
})

test("invalid palette recovers and initialization failure drains the pending roll", () => {
  const { hook } = host()
  hook.el.dataset.palette = "{broken"
  hook._initFailed = true
  hook._roll(payload(18))
  assert.equal(hook._fallback._theme, "obsidian")
  assert.equal(hook._fallback._tumble[0].value, 18)
  assert.equal(timers.size, 0)
  hook.destroyed()
  assert.equal(frames.size, 0)
  assert.equal(Hook2D._readPalette.call({ el: hook.el }), "obsidian")
})

test("motion preferences default to the OS and explicit modes take precedence", () => {
  const { hook } = host()
  window.matchMedia = () => ({ matches: true })
  assert.equal(animationMode(hook.el), "reduced")
  hook.el.dataset.animation = "full"
  assert.equal(animationMode(hook.el), "full")
  hook.el.dataset.animation = "none"
  assert.equal(animationMode(hook.el), "none")
  delete window.matchMedia
})

test("disabled animation renders exact Fate values and settles without scheduling a frame", () => {
  const { hook, stage, events } = host()
  hook.el.dataset.animation = "none"
  hook._roll({ authoritative: true, nonce: "fate-1",
    groups: [{ sides: "fate", rolls: [{ value: -1 }, { value: 0 }, { value: 1, kept: false }] }] })
  assert.equal(frames.size, 0)
  const dice = stage.children.filter(c => !c.removed)
  assert.deepEqual(dice.map(d => d.querySelector("canvas")._dicexValue), [-1, 0, 1])
  assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: "fate-1" }])
  hook.destroyed()
})

test("reduced motion shows final faces immediately and settles after a brief static reveal", () => {
  const { hook, stage, events } = host()
  hook.el.dataset.animation = "reduced"
  hook._roll({ ...payload(18), nonce: 12 })
  assert.equal(stage.children.filter(c => !c.removed)[0].querySelector("canvas")._dicexValue, 18)
  assert.equal(hook._flat._tumble[0].nextFlipAt, Infinity)
  const [id, finish] = frames.entries().next().value
  frames.delete(id); finish(hook._flat._tumbleStart + 200)
  assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: 12 }])
  assert.equal(frames.size, 0)
  hook.destroyed()
})

test("disabling animation during a roll cancels its frame and settles exactly once", () => {
  const { hook, stage, events } = host()
  hook._roll({ authoritative: true, nonce: "motion-change",
    groups: [{ sides: 100, rolls: [{ value: 17 }] }] })
  assert.equal(frames.size, 1)
  const lateFrame = frames.values().next().value

  hook.el.dataset.animation = "none"
  hook.updated()
  assert.equal(frames.size, 0)
  for (const [id, frame] of frames) {
    frames.delete(id)
    assert.doesNotThrow(() => frame(Infinity))
  }
  assert.doesNotThrow(() => lateFrame(Infinity))
  hook.updated()
  assert.equal(hook._flat._tumble, null)
  assert.equal(stage.children.filter(c => !c.removed)[0].querySelector("canvas")._dicexValue, 17)
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: "motion-change" }])
  hook.destroyed()
})

for (const preference of ["none", "reduced", "hidden"]) {
  test(`active 3D rolls switch to ${preference} without losing the result or settling twice`, () => {
    const { hook, stage, events } = host()
    let stopped = 0, cleared = 0, spawned = 0
    hook._canvas = { style: {} }
    hook._scene = {
      spawnRoll() { spawned++ }, stop() { stopped++ }, clear() { cleared++ },
      resize() {}, dispose() {}, readLandedValues: () => [9]
    }
    hook._roll({ ...payload(17), nonce: "changing" })
    if (preference === "hidden") hook.el.dataset.showStage = "false"
    else hook.el.dataset.animation = preference
    hook.updated()
    assert.equal(stopped, 1)
    assert.equal(cleared, 1)
    assert.equal(hook._activePayload, null)
    assert.equal(stage.children.filter(c => !c.removed)[0].querySelector("canvas")._dicexValue, 17)
    if (preference === "reduced") {
      const [id, finish] = frames.entries().next().value
      frames.delete(id); finish(hook._flat._tumbleStart + 200)
    }
    hook.updated()
    hook._reportLanded() // late callback from the interrupted 3D animation
    assert.equal(frames.size, 0)
    assert.equal(events.length, 1)
    assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: "changing" }])

    hook.el.dataset.showStage = "true"
    hook.el.dataset.animation = "full"
    hook._roll({ ...payload(9), nonce: "resumed" })
    assert.equal(spawned, 2)
    assert.equal(hook._canvas.style.display, "block")
    hook._reportLanded()
    assert.equal(events.length, 2)
    assert.deepEqual(events[1].slice(1), ["dic_ex:landed:dice", { values: [9], nonce: "resumed" }])
    hook.destroyed()
  })
}

test("stage visibility follows the patched root attribute, never an ignored hidden attribute", () => {
  const css = readFileSync(new URL("../../priv/static/dic_ex.css", import.meta.url), "utf8")
  assert.match(css, /\.dicex-roller\[data-show-stage="false"\] \.dicex-stage\s*\{\s*display:\s*none;/)
  assert.doesNotMatch(css, /\.dicex-stage\[hidden\]/)
})

test("constant-only rolls settle immediately instead of waiting for the server timeout", () => {
  const { hook, events } = host()
  hook._roll({ groups: [{ sides: null, subtotal: 5, rolls: [] }], nonce: "constant" })
  assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: "constant" }])
  assert.equal(frames.size, 0)
  hook.destroyed()
})

test("clamped and penetrating values outside physical faces are rendered exactly in 2D", () => {
  const { hook, stage } = host()
  hook._roll({ groups: [{ sides: 6, rolls: [{ value: 0 }, { value: 9 }] }] })
  assert.equal(hook.el.dataset.renderer, "2d")
  const [id, finish] = frames.entries().next().value
  frames.delete(id); finish(hook._flat._tumbleStart + 1600)
  assert.deepEqual(stage.children.filter(c => !c.removed).map(d => d.querySelector("canvas")._dicexValue), [0, 9])
  hook.destroyed()
})

test("reduced-motion mounting avoids WebGL and accepts existing global theme events", () => {
  const { hook } = host(), handlers = new Map()
  hook.el.dataset.animation = "reduced"
  hook.handleEvent = (event, callback) => handlers.set(event, callback)
  hook.mounted()
  assert.equal(hook._lazy3D, true)
  assert.equal(hook._scene, undefined)
  handlers.get("dic_ex:theme")({ palette: { face: "#abcdef" } })
  assert.equal(hook._flat._theme.face, "#abcdef")
  assert.equal(frames.size, 0)
  hook.destroyed()
})

test("standalone 2D hooks support runtime theme events and immediate exact reveals", () => {
  const { hook: hostHook, stage, events } = host(), handlers = new Map()
  const hook = Object.assign(Object.create(Hook2D), {
    el: hostHook.el, pushEventTo: hostHook.pushEventTo,
    handleEvent(event, callback) { handlers.set(event, callback) }
  })
  hook.el.dataset.animation = "none"
  hook.mounted()
  handlers.get("dic_ex:theme")({ palette: { face: "#123456" } })
  handlers.get("dic_ex:roll:dice")({ ...payload(12), nonce: "external" })
  assert.equal(hook._theme.face, "#123456")
  assert.equal(stage.children.filter(c => !c.removed)[0].querySelector("canvas")._dicexValue, 12)
  assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: "external" }])
  hook.destroyed()
})

test("custom face tables retain labels and never generate NaN cosmetic faces", () => {
  const { hook, stage } = host()
  hook._roll({ authoritative: true, nonce: "custom",
    groups: [{ sides: "custom", rolls: [{ value: -4, label: "Setback" }] }] })
  assert.equal(hook._flat._randomFace("custom", -4), -4)
  assert.equal(stage.children.filter(c => !c.removed)[0].title, "Setback")
  assert.equal(stage.children.filter(c => !c.removed)[0].children[1].textContent, "Setback")
  const [id, finish] = frames.entries().next().value
  frames.delete(id); finish(hook._flat._tumbleStart + 1600)
  assert.equal(stage.children.filter(c => !c.removed)[0].querySelector("canvas")._dicexValue, -4)
  hook.destroyed()
})

test("unsafe integers retain every decimal digit in a readable caption", () => {
  for (const animation of ["full", "none"]) {
    const { hook, stage, events } = host()
    hook.el.dataset.animation = animation
    const exact = "-90071992547409931234567890"
    hook._roll({ authoritative: true, nonce: "exact", groups: [{ sides: "custom", rolls: [
      { value: Number(exact), display_value: exact, label: "Damage" }
    ] }] })
    const tile = stage.querySelectorAll()[0]
    assert.equal(tile.children[1].textContent, `Damage: ${exact}`)
    if (animation === "full") {
      const [id, finish] = frames.entries().next().value
      frames.delete(id); finish(hook._flat._tumbleStart + 1600)
    }
    assert.equal(tile.querySelector("canvas")._dicexValue, exact)
    assert.equal(events.length, 1)
    hook.destroyed()
  }
})

function contextHost() {
  const fixture = host(), listeners = new Map()
  const canvas = Object.assign(element(), {
    addEventListener(name, fn) { listeners.set(name, fn) },
    removeEventListener(name) { listeners.delete(name) }
  })
  fixture.hook._canvas = canvas
  fixture.hook._watchContext(canvas)
  fixture.hook._scene = {
    spawnRoll() {}, clear() {}, stop() {}, resize() {}, dispose() {}, readLandedValues: () => [14]
  }
  return { ...fixture, canvas, listeners }
}

test("context loss mid-roll keeps exact faces and nonce and completes only once", () => {
  const { hook, stage, events, listeners } = contextHost()
  hook._roll({ ...payload(7), nonce: "context-active" })
  hook.el.dataset.animation = "none"
  const lost = listeners.get("webglcontextlost")
  let prevented = 0
  lost({ preventDefault() { prevented++ } })
  assert.equal(prevented, 1)
  assert.equal(listeners.size, 0)
  assert.equal(stage.querySelectorAll()[0].querySelector("canvas")._dicexValue, 7)
  assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: "context-active" }])
  lost({ preventDefault() {} })
  assert.equal(events.length, 1)
  hook.destroyed()
})

test("context loss after physics settles preserves actual landed faces without another event", () => {
  const { hook, stage, events, listeners } = contextHost()
  hook._roll({ ...payload(7), authoritative: false, nonce: "context-committed" })
  hook._reportLanded()
  assert.equal(events.length, 1)
  listeners.get("webglcontextlost")({ preventDefault() {} })
  assert.equal(stage.querySelectorAll()[0].querySelector("canvas")._dicexValue, 14)
  assert.equal(events.length, 1)
  assert.equal(frames.size, 0)
  hook.destroyed()
})

test("context loss while the transient 2D layer rolls does not cancel its completion", () => {
  const { hook, events, listeners } = contextHost()
  hook._roll({ nonce: "flat-context", groups: [{ sides: 100, rolls: [{ value: 43 }] }] })
  listeners.get("webglcontextlost")({ preventDefault() {} })
  assert.equal(events.length, 0)
  const [id, finish] = frames.entries().next().value
  frames.delete(id); finish(hook._fallback._tumbleStart + 1600)
  assert.deepEqual(events[0].slice(1), ["dic_ex:settled:dice", { nonce: "flat-context" }])
  assert.equal(frames.size, 0)
  hook.destroyed()
})

test("committed result events update matching rolls without animation or duplicate reports", () => {
  const { hook, stage, events, listeners } = contextHost(), updates = []
  hook._scene.updateResult = dice => { updates.push(dice); return true }
  hook._roll({ ...payload(7), authoritative: false, nonce: "commit" })
  hook._reportLanded()
  hook._result({ nonce: "older", groups: [{ sides: 20, rolls: [{ value: 1, kept: false }] }] })
  assert.equal(updates.length, 0)
  hook._result({ nonce: "commit", groups: [{ sides: 20, rolls: [{ value: 14, kept: false }] }] })
  assert.deepEqual(updates, [[{ sides: 20, value: 14, kept: false }]])
  assert.equal(events.length, 1)
  assert.equal(frames.size, 0)
  listeners.get("webglcontextlost")({ preventDefault() {} })
  assert.equal(stage.querySelectorAll()[0].querySelector("canvas")._dicexValue, 14)
  assert.equal(events.length, 1)
  hook.destroyed()
})

test("updated palettes repaint existing 2D dice without changing values or reporting another roll", () => {
  const { hook, stage, events } = host()
  hook.el.dataset.animation = "none"
  hook._roll(payload(7))
  const flat = hook._flat
  hook.el.dataset.palette = JSON.stringify({ face: "#ffffff", pip: "#000000" })
  hook.updated()
  assert.equal(flat._theme.face, "#ffffff")
  assert.equal(stage.children.filter(c => !c.removed)[0].querySelector("canvas")._dicexValue, 7)
  assert.equal(events.length, 1)
  hook._setTheme({ face: "#123456" })
  hook._roll(payload(9))
  assert.equal(flat._theme.face, "#123456")
  hook.destroyed()
})

test("3D palette refresh preserves dice poses and releases replaced GPU textures", () => {
  const s = scene()
  const built = buildDie(6, [1, 2, 3, 4, 5, 6], "obsidian", THREE)
  const body = {}, pose = built.mesh.quaternion.clone()
  s.dice = [{ sides: 6, mesh: built.mesh, body, settled: true }]
  let released = 0, renders = 0
  const materials = Array.isArray(built.mesh.material) ? built.mesh.material : [built.mesh.material]
  for (const material of materials) material.map?.addEventListener("dispose", () => released++)
  s.renderer = { render() { renders++ } }
  s.setTheme({ face: "#ffffff" })
  assert.equal(s.dice[0].body, body)
  assert.ok(built.mesh.quaternion.equals(pose))
  assert.equal(released, materials.filter(m => m.map).length)
  assert.equal(renders, 1)
  s._disposeMesh(built.mesh)
})

function scene() {
  return Object.assign(Object.create(DiceScene.prototype), {
    THREE,
    canvas: { clientWidth: 300, clientHeight: 200 }, clock: { start() {}, getDelta() { return 1 / 60 } },
    dice: [], _loop() {}, _raf: null
  })
}

test("idle, hidden and zero-size scenes schedule no animation; an active roll wakes once", () => {
  const s = scene()
  s.start(); assert.equal(frames.size, 0)
  s.dice = [{ settled: false }]
  s.canvas.clientWidth = 0; s.start(); assert.equal(frames.size, 0)
  s.canvas.clientWidth = 300; document.hidden = true; s.start(); assert.equal(frames.size, 0)
  document.hidden = false; s.start(); s.start(); assert.equal(frames.size, 1)
  s.stop(); assert.equal(frames.size, 0)
})

test("the frame that settles a roll is the last frame", () => {
  const s = scene()
  s._stepPhysics = () => {}
  s._syncMeshes = () => { s.dice[0].settled = true }
  let renders = 0
  s.renderer = { render() { renders++ } }
  s.dice = [{ settled: false }]
  DiceScene.prototype._loop.call(s)
  assert.equal(renders, 1)
  assert.equal(frames.size, 0)
})

test("disposing releases the physics world and WebGL context exactly once", () => {
  const s = scene(), released = []
  s.clear = () => {}; s._disposeMesh = () => {}
  s.renderer = { dispose() { released.push("renderer") }, forceContextLoss() { released.push("context") } }
  s.world = { free() { released.push("physics") } }
  s.dispose(); s.dispose()
  assert.deepEqual(released, ["renderer", "context", "physics"])
  assert.equal(s.world, null)
})

for (const phase of ["context", "renderer", "physics", "table", "cleanup"]) {
  const title = phase === "cleanup"
    ? "a cleanup error preserves the initialization error and releases the remaining resources"
    : `failed ${phase} initialization releases every resource already allocated`
  test(title, () => {
    const failure = new Error(`failed ${phase}`), allocated = [], released = []
    const track = resource => allocated.push(resource)
    class Renderer {
      constructor() {
        if (phase === "context") throw failure
        track("renderer"); track("context"); this.shadowMap = {}
      }
      setPixelRatio() { if (phase === "renderer") throw failure }
      setSize() {}
      dispose() {
        released.push("renderer")
        if (phase === "cleanup") throw new Error("Renderer cleanup failed")
      }
      forceContextLoss() { released.push("context") }
    }
    class PhysicsWorld {
      constructor() { track("physics") }
      createRigidBody() { if (phase === "physics") throw failure; return {} }
      createCollider() {}
      free() { released.push("physics") }
    }
    class PlatformGeometry extends THREE.BoxGeometry {
      constructor(...args) {
        super(...args); track("platform geometry")
        this.addEventListener("dispose", () => released.push("platform geometry"))
      }
    }
    class PlatformMaterial extends THREE.MeshStandardMaterial {
      constructor(...args) {
        super(...args); track("platform material")
        this.addEventListener("dispose", () => released.push("platform material"))
      }
    }
    const graphics = { ...THREE, WebGLRenderer: Renderer, BoxGeometry: PlatformGeometry,
      MeshStandardMaterial: PlatformMaterial,
      GridHelper: class { constructor() { throw failure } }
    }
    const physics = { World: PhysicsWorld,
      RigidBodyDesc: { fixed: () => ({ setTranslation() { return this } }) },
      ColliderDesc: { cuboid: () => ({}) }
    }
    assert.throws(() => new DiceScene({ clientWidth: 300, clientHeight: 200 },
      graphics, physics, "obsidian"), error => error === failure)
    assert.deepEqual(released.sort(), allocated.sort())
    assert.equal(frames.size, 0)
  })
}

test("all supported faces present the requested value using outward face normals", () => {
  for (const sides of [4, 6, 8, 10, 12, 20]) {
    const built = buildDie(sides, Array.from({ length: sides }, (_, i) => i + 1), "obsidian", THREE)
    assert.equal(built.faces.length, sides)
    const target = new THREE.Vector3(0, sides === 4 ? -1 : 1, 0)
    for (const value of Array.from({ length: sides }, (_, i) => i + 1)) {
      const q = built.quaternionForValue(value)
      const visible = built.faces.reduce((best, face) => {
        const height = face.normal.clone().applyQuaternion(q).dot(target)
        return !best || height > best.height ? { value: face.value, height } : best
      }, null)
      assert.equal(visible.value, value, `d${sides} value ${value}`)
    }
    built.mesh.geometry.dispose()
    built.mesh.material.forEach(m => { m.map.dispose(); m.dispose() })
  }
})

test("authoritative settling aligns body and mesh while default physics preserves orientation", () => {
  const s = scene()
  s.Rapier = { RigidBodyType: { Fixed: 1 } }
  const rotations = []
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 1)
  const die = { mesh: { quaternion: new THREE.Quaternion() }, finalQuaternion: q, value: 18,
    body: { setRotation(q) { rotations.push(q) }, setLinvel() {}, setAngvel() {}, setBodyType() {} } }
  s._lockAtRest(die)
  assert.deepEqual(die.mesh.quaternion, q)
  assert.deepEqual(rotations, [q])
  s.dice = [die]; assert.deepEqual(s.readLandedValues(), [18])
  die.finalQuaternion = null
  s._lockAtRest(die)
  assert.equal(rotations.length, 1)
})
