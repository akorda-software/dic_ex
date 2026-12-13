import * as THREE from "three"
import RAPIER from "@dimforge/rapier3d-compat"
import SourceHook from "../src/hook.js"
import SourceHook2D from "../src/hook_2d.js"
import { buildDie } from "../src/dice_factory.js"
import { THEMES } from "../src/pixel_textures.js"

let hook
const reports = []
const handlers = new Map()

function mount({ width = 720, height = 360, theme = "arcane", bundled = false, engine = "3d",
  animation = "full", palette = null } = {}) {
  hook?.destroyed()
  reports.length = 0
  handlers.clear()
  document.body.innerHTML = `<div id="roller" class="dicex-roller"><div class="dicex-stage" data-dicex-stage></div></div>`
  const el = document.getElementById("roller")
  el.style.width = `${width}px`
  el.classList.add(`dicex-theme-${theme}`, `dicex-engine-${engine}`)
  el.style.setProperty("--dicex-stage-h", `${height}px`)
  el.dataset.animation = animation
  el.dataset.palette = JSON.stringify(palette || THEMES[theme])
  const source = engine === "2d" ? SourceHook2D : SourceHook
  const shipped = engine === "2d" ? window.DicExHooks.DiceRoller2D : window.DicExHooks.DiceRoller
  hook = Object.assign(Object.create(bundled ? shipped : source), {
    el, handleEvent(name, callback) { handlers.set(name, callback) },
    pushEventTo(_el, event, payload) { reports.push({ event, payload }) }
  })
  hook.mounted()
}

function roll(entries, nonce = 1, authoritative = true, options = {}) {
  reports.length = 0
  handlers.get("dic_ex:roll:roller")({ nonce, authoritative, ...options, groups: entries.map(({ sides, value, kept = true, ...extra }) => ({
    sides, rolls: [{ value, kept, ...extra }]
  })) })
}

function simulate(steps = 600) {
  const scene = hook._scene
  if (!scene) throw new Error("3D scene not initialized")
  scene.stop()
  for (let i = 0; i < steps && scene.dice.some(die => !die.settled || die.presentation); i++) {
    scene._stepPhysics(1 / 60)
    scene._syncMeshes(1 / 60)
  }
  scene.renderer.render(scene.scene, scene.camera)
  return snapshot()
}

// Observe real rendered frames, including the camera zoom after landing.
// The synchronous simulate() helper intentionally skips presentation animation.
function watchLanding() {
  const scene = hook._scene
  const last = scene.dice.map(d => d.mesh.quaternion.clone())
  const stats = { frames: 0, presentations: 0, changedAfterRest: 0, turns: 0 }
  const render = scene.renderer.render.bind(scene.renderer)
  const present = scene._present.bind(scene)
  scene._present = (...args) => { stats.presentations++; return present(...args) }
  scene.renderer.render = (...args) => {
    stats.frames++
    scene.dice.forEach((d, i) => {
      if (d.settled && !last[i].equals(d.mesh.quaternion)) stats.changedAfterRest++
      stats.turns += last[i].angleTo(d.mesh.quaternion) / (Math.PI * 2)
      last[i].copy(d.mesh.quaternion)
    })
    return render(...args)
  }
  window.browserHarness.landing = () => stats
}

function snapshot() {
  const scene = hook._scene
  return {
    reports: reports.slice(),
    renderer: hook.el.dataset.renderer || (hook._stage ? "2d" : "3d"),
    cup: hook.el.querySelector("[data-dicex-stage]").dataset.dicexCup || null,
    dice: (scene?.dice || []).map(die => {
      die.mesh.updateMatrixWorld(true)
      const bounds = new THREE.Box3().setFromObject(die.mesh, true)
      const projected = die.mesh.position.clone().project(scene.camera)
      const vertices = die.mesh.geometry.attributes.position
      const screen = new THREE.Box3()
      for (let i = 0; i < vertices.count; i++) {
        screen.expandByPoint(new THREE.Vector3().fromBufferAttribute(vertices, i)
          .applyMatrix4(die.mesh.matrixWorld).project(scene.camera))
      }
      const face = die.faces && [...die.faces].sort((a, b) => {
        const ay = a.normal.clone().applyQuaternion(die.mesh.quaternion).y
        const by = b.normal.clone().applyQuaternion(die.mesh.quaternion).y
        return die.sides === 4 ? ay - by : by - ay
      })[0]
      return {
        sides: die.sides, value: die.value, face: face?.value, settled: die.settled, percentile: die.percentile,
        alignment: face && Math.abs(face.normal.clone().applyQuaternion(die.mesh.quaternion).y),
        orientation: die.mesh.quaternion.toArray(), forced: !!die.finalQuaternion,
        bottom: bounds.min.y, top: bounds.max.y,
        screenMin: screen.min.toArray(), screenMax: screen.max.toArray(),
        projected: projected.toArray(),
        position: die.mesh.position.toArray(),
        materials: (Array.isArray(die.mesh.material) ? die.mesh.material : [die.mesh.material])
          .map(material => ({ opacity: material.opacity, transparent: material.transparent }))
      }
    }),
    tiles: [...hook.el.querySelectorAll("[data-dicex-die]")].map(tile => ({
      value: tile.querySelector("canvas")._dicexValue,
      sides: tile.dataset.sides,
      label: tile.dataset.label,
      text: tile.textContent
    }))
  }
}

function atlas(sides, theme = "arcane") {
  hook?.destroyed()
  hook = null
  document.body.innerHTML = ""
  const width = 240, height = 230, columns = Math.min(sides, 5)
  const atlas = document.createElement("canvas")
  atlas.width = width * columns
  atlas.height = height * Math.ceil(sides / columns)
  document.body.appendChild(atlas)
  const ctx = atlas.getContext("2d")
  ctx.fillStyle = "#e8dfca"; ctx.fillRect(0, 0, atlas.width, atlas.height)
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
  renderer.setSize(width, height - 30)
  const scene = new THREE.Scene()
  scene.background = new THREE.Color("#e8dfca")
  scene.add(new THREE.AmbientLight(0xffffff, 2))
  const light = new THREE.DirectionalLight(0xffffff, 3)
  light.position.set(3, 7, 5); scene.add(light)
  const camera = new THREE.PerspectiveCamera(40, width / (height - 30), 0.1, 50)
  camera.position.set(0, 3.5, 4); camera.lookAt(0, 0, 0)
  for (let value = 1; value <= sides; value++) {
    const die = buildDie(sides, Array.from({ length: sides }, (_, i) => i + 1), theme, THREE)
    die.mesh.quaternion.copy(die.quaternionForValue(value))
    scene.add(die.mesh)
    renderer.render(scene, camera)
    const x = (value - 1) % columns * width, y = Math.floor((value - 1) / columns) * height
    ctx.drawImage(renderer.domElement, x, y)
    ctx.fillStyle = "#181522"; ctx.font = "bold 16px monospace"; ctx.textAlign = "center"
    ctx.fillText(`d${sides}: ${value}`, x + width / 2, y + height - 10)
    scene.remove(die.mesh)
    die.mesh.geometry.dispose()
    for (const material of die.mesh.material) { material.map.dispose(); material.dispose() }
  }
  renderer.dispose(); renderer.forceContextLoss()
  return { width: atlas.width, height: atlas.height }
}

window.browserHarness = {
  mount, roll, simulate, snapshot, atlas, reports, watchLanding,
  destroy() { hook.destroyed() },
  cupState() {
    const scene = hook._scene
    const flat = hook._cup || hook._flat?._cup || hook._fallback?._cup
    return {
      state: hook.el.querySelector("[data-dicex-stage]").dataset.dicexCup,
      dice: flat ? flat.dice.map(d => [d.x, d.y, d.angle]) : [],
      pose: flat?.pose(),
      center: scene?._cup?.group.position.toArray(),
      released: flat?.released || scene?._cup?.released || false,
      inTray: flat?.inTray || false
    }
  },
  result(entries, nonce) {
    handlers.get("dic_ex:result:roller")?.({ nonce, authoritative: true,
      groups: entries.map(({ sides, ...roll }) => ({ sides, rolls: [roll] })) })
  },
  loseContext() { hook._scene.renderer.getContext().getExtension("WEBGL_lose_context").loseContext() },
  seed(value) {
    let state = value >>> 0
    Math.random = () => { state = (1664525 * state + 1013904223) >>> 0; return state / 4294967296 }
  },
  ready: () => Boolean(hook?._scene || hook?._stage || hook?._flat || hook?._fallback),
  theme(name) { hook.el.dataset.palette = JSON.stringify(THEMES[name]); hook.updated() },
  mode(value) { hook.el.dataset.animation = value; hook.updated() },
  resize(width, height) {
    hook.el.style.width = `${width}px`
    hook.el.style.setProperty("--dicex-stage-h", `${height}px`)
    hook._scene?.resize()
  },
  async init() { await RAPIER.init() }
}
