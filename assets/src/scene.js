// The Three.js scene + Rapier physics world that hosts the dice.
//
// Automatic server rolls display a fixed symmetry of the simulated hull.
// Interactive and physics-truth rolls run in real time.

import { poolBuilder } from "./dice_factory.js"
import { getPalette } from "./pixel_textures.js"
import { RapierCup, cupPacking } from "./cup_3d.js"
import { prepareAutoThrow, sampleAutoThrow } from "./auto_throw.js"
import { readingFace } from "./symmetry.js"

// --- tweakable scene config -------------------------------------------------
// Edit these values first when tuning the 3D view. After changes, rebuild the
// package bundle and copy it into the demo (commands in the assistant summary).

const RENDERER = {
  antialias: true,
  alpha: true,
  maxPixelRatio: 2
}

const CAMERA = {
  fov: 40,
  near: 0.1,
  far: 100,
  position: [0, 11.6, 5.3],
  lookAt: [0, -1.2, -0.25]
}

const FOG = {
  color: 0x14101f,
  near: 12,
  far: 26
}

const LIGHTS = {
  key: {
    color: 0xfff2d9,
    intensity: 2.45,
    position: [-4, 8, 4],
    shadowMapSize: 1024,
    shadowCamera: { near: 1, far: 30, left: -8, right: 8, top: 8, bottom: -8 }
  },
  fill: { color: 0xccddff, intensity: 1.6, position: [6, 2, -5] },
  ambient: { color: 0xfff4ea, intensity: 0.45 },
  hemi: { sky: 0xfff9f3, ground: 0x655572, intensity: 0.86 }
}

const PHYSICS = {
  gravity: { x: 0, y: -16, z: 0 },
  fixedDt: 1 / 60,
  maxSubsteps: 5
}

const SETTLE = {
  linSpeed: 0.05, // m/s — below this a die is linearly at rest
  angSpeed: 0.2, // rad/s — below this a die is angularly at rest
  time: 0.12, // seconds of continuous rest before locking
  // Hard cap per die: one balanced on an edge or sliding forever is locked
  // where it is so the roll always finishes (and reports) in bounded time.
  maxTime: 4.5,
  // Includes tipping and withdrawing the cup. Leave time for the report
  // before the component's six-second post-release safety deadline.
  manualTime: 5.35,
  // Extra simulated time reserved for the last wedged body on a slow frame.
  recoveryTime: 4
}

const TABLE = {
  floor: {
    halfExtents: [40, 5, 40],
    position: [0, -6.2, 0] // top surface y = -1.2
  },
  // The playing surface fills the view. Inset walls keep dice on camera.
  arena: 4.6,
  wallThickness: 0.5,
  wallHeight: 9,
  wallY: 3.5,
  platform: {
    size: 80,
    height: 0.4,
    y: -1.4,
    color: 0x241a38,
    roughness: 0.95,
    metalness: 0
  },
  grid: {
    size: 80,
    divisions: 80,
    y: -1.19,
    centerColor: 0xb08a3e,
    gridColor: 0x3b2a63,
    opacity: 0.09
  }
}

const DICE_RENDER = {
  scale: 1.35,
  idleScale: 1.05,
  // Circumscribed radius including the cube's corners (sqrt(3) * 0.7).
  radius: 1.25,
  idle: [
    { sides: 20, value: 20, x: -2.2 },
    { sides: 6, value: 6, x: 0 },
    { sides: 8, value: 8, x: 2.2 }
  ]
}

const THROW = {
  spawnY: 5.6,
  spawnYSpread: 0.7,
  linearVelocityRange: 4.4,
  angularVelocityRange: 24,
  linearDamping: 0.08,
  angularDamping: 0.045,
}

const FLOOR_Y = TABLE.floor.position[1] + TABLE.floor.halfExtents[1]
const FLOOR_GAP = 0.002

const COLLIDER = {
  restitution: 0.52,
  friction: 0.68,
  fallbackBallRadius: 0.5
}

function percentileDice(dice) {
  return dice.flatMap(d => {
    if (d.sides !== 100 || !Number.isInteger(d.value) || d.value < 1 || d.value > 100) return [d]
    return [
      { ...d, percentile: "tens", value: Math.floor((d.value % 100) / 10) * 10 },
      { ...d, percentile: "units", sides: 10, value: d.value % 10 }
    ]
  })
}

export class DiceScene {
  constructor(canvas, THREE, Rapier, theme) {
    this.THREE = THREE
    this.Rapier = Rapier
    this.theme = theme || "obsidian"
    this.dice = []
    this.clock = new THREE.Clock()
    this.onSettled = null // hook sets this; fired once when every rolled die finishes
    this._expectSettle = false
    this._settleReported = false

    try {
      this._initRenderer(canvas)
      this._initScene()
      this._initLights()
      this._initPhysics()
      this._loop = this._loop.bind(this)
    } catch (error) {
      // A throwing constructor never reaches the hook's `_scene` assignment.
      // Release resources owned so far before the hook recovers to 2D, and
      // preserve the initialization error even if cleanup itself fails.
      try { this.dispose() }
      finally { throw error }
    }
  }

  setTheme(theme) {
    this.theme = theme || "obsidian"
    this._applyTableTheme()
    // Repaint existing dice without resetting their pose or physics state.
    const make = poolBuilder(this.theme, this.THREE)
    const released = new Set()
    for (const die of this.dice) {
      const rebuilt = make(die.sides, die.percentile)
      this._disposeResources(die.mesh, released)
      die.mesh.geometry = rebuilt.mesh.geometry
      die.mesh.material = rebuilt.mesh.material
      this._applyDieStyle(die)
    }
    this.renderer?.render(this.scene, this.camera)
  }

  _initRenderer(canvas) {
    const THREE = this.THREE
    this.canvas = canvas
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: RENDERER.antialias,
      alpha: RENDERER.alpha
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, RENDERER.maxPixelRatio))
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFShadowMap
    this.resize()
  }

  _initScene() {
    const THREE = this.THREE
    this.scene = new THREE.Scene()
    const aspect = this.canvas.clientWidth / Math.max(1, this.canvas.clientHeight)
    this.camera = new THREE.PerspectiveCamera(CAMERA.fov, aspect, CAMERA.near, CAMERA.far)
    this.camera.position.set(...CAMERA.position)
    this.camera.lookAt(...CAMERA.lookAt)

    // A subtle falloff beyond the tray gives depth without external assets.
    this.scene.fog = new THREE.Fog(FOG.color, FOG.near, FOG.far)
    this.scene.background = null
    this._fitCamera()
  }

  _initLights() {
    const THREE = this.THREE
    const key = new THREE.DirectionalLight(LIGHTS.key.color, LIGHTS.key.intensity)
    key.position.set(...LIGHTS.key.position)
    key.castShadow = true
    key.shadow.bias = -0.0004
    key.shadow.normalBias = 0.012
    key.shadow.radius = 3.8
    key.shadow.mapSize.set(LIGHTS.key.shadowMapSize, LIGHTS.key.shadowMapSize)
    key.shadow.camera.near = LIGHTS.key.shadowCamera.near
    key.shadow.camera.far = LIGHTS.key.shadowCamera.far
    key.shadow.camera.left = LIGHTS.key.shadowCamera.left
    key.shadow.camera.right = LIGHTS.key.shadowCamera.right
    key.shadow.camera.top = LIGHTS.key.shadowCamera.top
    key.shadow.camera.bottom = LIGHTS.key.shadowCamera.bottom
    this.scene.add(key)

    const fill = new THREE.DirectionalLight(LIGHTS.fill.color, LIGHTS.fill.intensity)
    fill.position.set(...LIGHTS.fill.position)
    this.scene.add(fill)

    this.scene.add(new THREE.AmbientLight(LIGHTS.ambient.color, LIGHTS.ambient.intensity))

    // a hemisphere light lifts the shadows so dark dice stay readable
    const hemi = new THREE.HemisphereLight(LIGHTS.hemi.sky, LIGHTS.hemi.ground, LIGHTS.hemi.intensity)
    this.scene.add(hemi)
  }

  _initPhysics() {
    const { Rapier, THREE } = this
    this.world = new Rapier.World(PHYSICS.gravity)
    // fixed timestep, set once; the loop accumulates real dt and runs whole
    // substeps so the simulation is independent of the display refresh rate.
    this.world.timestep = PHYSICS.fixedDt
    this._fixedDt = PHYSICS.fixedDt
    this._accumulator = 0

    // Static geometry MUST be attached to a fixed rigid body for Rapier to
    // collide with it. A bare createCollider(desc) is not enough here.
    const makeStatic = (hx, hy, hz, x, y, z) => {
      const body = this.world.createRigidBody(
        Rapier.RigidBodyDesc.fixed().setTranslation(x, y, z)
      )
      return this.world.createCollider(Rapier.ColliderDesc.cuboid(hx, hy, hz), body)
    }

    // thick floor: top surface matches the visible platform top
    this._floor = makeStatic(...TABLE.floor.halfExtents, ...TABLE.floor.position)
    // Tall invisible walls contain the dice. The visible platform is larger,
    // but the physical arena is inset so dice cannot settle off-camera.
    this._trayWalls = []
    for (const edge of [TABLE.arena, -TABLE.arena]) {
      this._trayWalls.push(
        makeStatic(TABLE.arena, TABLE.wallHeight, TABLE.wallThickness, 0, TABLE.wallY, edge),
        makeStatic(TABLE.wallThickness, TABLE.wallHeight, TABLE.arena, edge, TABLE.wallY, 0)
      )
    }

    const platform = new THREE.Mesh(
      new THREE.BoxGeometry(TABLE.platform.size, TABLE.platform.height, TABLE.platform.size),
      new THREE.MeshStandardMaterial({
        color: TABLE.platform.color,
        roughness: TABLE.platform.roughness,
        metalness: TABLE.platform.metalness,
        flatShading: true
      })
    )
    platform.position.set(0, TABLE.platform.y, 0)
    platform.receiveShadow = true
    this._platform = platform
    this.scene.add(platform)

    // A quiet tabletop grid gives the eye a reference during the throw.
    const grid = new THREE.GridHelper(
      TABLE.grid.size,
      TABLE.grid.divisions,
      TABLE.grid.centerColor,
      TABLE.grid.gridColor
    )
    grid.position.set(0, TABLE.grid.y, 0)
    grid.material.opacity = TABLE.grid.opacity
    grid.material.transparent = true
    this._grid = grid
    this.scene.add(grid)
    this._applyTableTheme()
  }

  _applyTableTheme() {
    if (!this.THREE) return
    const palette = getPalette(this.theme)
    if (this.scene?.fog) this.scene.fog.color.set(palette.faceEdge)
    if (this._platform) this._platform.material.color.set(palette.faceEdge).multiplyScalar(0.78)
    if (this._grid) {
      this._grid.material.color.set(palette.border)
      this._grid.material.vertexColors = false
      this._grid.material.needsUpdate = true
    }
  }

  // --- spawning -------------------------------------------------------------

  clear() {
    this.stop()
    this._clearCup()
    this._autoThrow = null
    this._percentiles = false
    this._zoom = null
    this._manualElapsed = null
    this._wideView = 0
    this._restAccumulator = 0
    const released = new Set()
    for (const d of this.dice) {
      this._disposeMesh(d.mesh, released)
      if (d.body) this.world.removeRigidBody(d.body)
    }
    this.dice = []
    this._accumulator = 0
    this._expectSettle = false
  }

  _clearCup() {
    this._cup?.dispose()
    this._cup = null
  }

  setTrayWalls(enabled) {
    for (const wall of this._trayWalls) wall.setEnabled(enabled)
  }

  moveCup(motion) {
    this._cup?.move(motion)
    this.start()
  }

  releaseCup(gesture) {
    if (!this._cup || this._cup.released) return
    this._manualElapsed = 0
    this._cup.release(gesture)
    this.start()
  }

  // Dispose a mesh's GPU resources (geometry + every material + its textures).
  // Without this every roll leaks geometry and per-face CanvasTextures, since
  // Three.js does not GC GPU memory on garbage collection.
  _disposeMesh(mesh, released) {
    if (!mesh) return
    this.scene?.remove(mesh)
    this._disposeResources(mesh, released)
  }

  _disposeResources(mesh, released = new Set()) {
    const shared = released.has(mesh.geometry)
    if (!shared) mesh.geometry?.dispose()
    released.add(mesh.geometry)
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const m of mats) {
      if (!shared) m.map?.dispose()
      m.dispose()
    }
  }

  // Static dice placed on the stage so the scene is never empty before the
  // first roll. They have no physics body; _step leaves them where they are.
  spawnIdle() {
    this._expectSettle = false
    const make = poolBuilder(this.theme, this.THREE)

    DICE_RENDER.idle.forEach((entry) => {
      const built = make(entry.sides)
      const mesh = built.mesh
      mesh.scale.setScalar(DICE_RENDER.idleScale)
      mesh.quaternion.copy(built.quaternionForValue(entry.value))
      mesh.position.set(entry.x, FLOOR_Y - this._support(mesh).minY + FLOOR_GAP, 0)
      this.scene.add(mesh)
      const die = { mesh, sides: entry.sides, faces: built.faces, body: null, settled: true, idle: true }
      this._applyDieStyle(die)
      this.dice.push(die)
    })
  }

  // `dice` is [{ sides, value, kept }] — one entry per die to show.
  spawnRoll(dice, { authoritative = false, manual = false } = {}) {
    this.clear()
    const THREE = this.THREE
    this._expectSettle = true
    this._settleReported = false
    this._useSettledGrid = false
    this._percentiles = authoritative && !manual && dice.some(d => d.sides === 100)
    if (this._percentiles) dice = percentileDice(dice)
    const columns = Math.ceil(Math.sqrt(dice.length))
    const maxScale = Math.min(DICE_RENDER.scale,
      (TABLE.arena - TABLE.wallThickness - 0.2) / (columns * 1.35))
    const packing = manual && dice.length ? cupPacking(dice, maxScale) : null
    const scale = packing?.scale || maxScale
    this.world.timestep = this._fixedDt = PHYSICS.fixedDt / (packing ? 2 : 1)
    this.world.integrationParameters.maxCcdSubsteps = packing ? 4 : 1
    if (packing) this._cup = new RapierCup(this, packing, FLOOR_Y, TABLE.arena - TABLE.wallThickness)
    const make = poolBuilder(this.theme, THREE)

    dice.forEach((entry, i) => {
      const built = make(entry.sides, entry.percentile)
      const mesh = built.mesh
      mesh.scale.setScalar(scale)
      mesh.castShadow = true
      this.scene.add(mesh)

      const home = this._spawnPosition(i, dice.length, maxScale)
      const { body: bodyDesc, collider: colliderDesc } = this._makeBody(built, i, dice.length, scale)
      if (packing) this._cup.load(bodyDesc, packing.positions[i])
      const body = this.world.createRigidBody(bodyDesc)
      this.world.createCollider(colliderDesc, body)
      mesh.position.copy(body.translation())
      mesh.quaternion.copy(body.rotation())

      // Physics-truth engine: the die shows whatever face it lands on. We keep
      // the face table + read direction so we can read the landed value back.
      const die = {
        mesh,
        sides: entry.sides,
        percentile: entry.percentile,
        kept: entry.kept !== false,
        home,
        body,
        settled: false,
        restTime: 0,
        faces: built.faces,
        value: entry.value,
        physicalCup: manual && !authoritative,
        finalQuaternion: authoritative ? built.quaternionForValue(entry.value) : null,
        readDown: entry.sides === 4
      }
      this._applyDieStyle(die)
      this.dice.push(die)
    })
    if (authoritative && !manual && dice.length && this.dice.every(d => d.faces.some(f => f.value === d.value))) {
      this._autoThrow = prepareAutoThrow(this, SETTLE, FLOOR_Y + FLOOR_GAP, TABLE.arena - TABLE.wallThickness)
      sampleAutoThrow(this)
    }
    this._fitCamera()
    this.start()
  }

  _makeBody(built, index, total, dieScale = DICE_RENDER.scale) {
    const { Rapier } = this
    const home = this._spawnPosition(index, total, dieScale)
    const velocityScale = dieScale / DICE_RENDER.scale

    // NOTE: in rapier 0.14 setLinvel takes 3 NUMBERS, but setAngvel takes ONE
    // {x,y,z} vector. Passing 3 numbers to setAngvel silently stores
    // {NaN,NaN,NaN} and the first world.step() poisons the whole body.
    const bodyDesc = Rapier.RigidBodyDesc.dynamic()
      .setTranslation(home.x, THROW.spawnY + Math.random() * THROW.spawnYSpread, home.z)
      .setLinvel(
        (Math.random() - 0.5) * THROW.linearVelocityRange * velocityScale,
        0,
        (Math.random() - 0.5) * THROW.linearVelocityRange * velocityScale
      )
      .setAngvel({
        x: (Math.random() - 0.5) * THROW.angularVelocityRange,
        y: (Math.random() - 0.5) * THROW.angularVelocityRange,
        z: (Math.random() - 0.5) * THROW.angularVelocityRange
      })
      .setLinearDamping(THROW.linearDamping)
      .setAngularDamping(THROW.angularDamping)
      .setCcdEnabled(true)

    const colliderDesc = this._colliderFor(built, dieScale)
    return { body: bodyDesc, collider: colliderDesc }
  }

  // Build a collider from the die's actual convex hull so it lands flat on a
  // face and tumbles realistically (a ball collider would spin forever).
  _colliderFor(built, scale) {
    const { Rapier } = this
    const pos = built.mesh.geometry.attributes.position
    const points = new Float32Array(pos.count * 3)

    for (let i = 0; i < pos.count; i++) {
      points[i * 3] = pos.getX(i) * scale
      points[i * 3 + 1] = pos.getY(i) * scale
      points[i * 3 + 2] = pos.getZ(i) * scale
    }

    const desc =
      Rapier.ColliderDesc.convexHull(points) ||
      Rapier.ColliderDesc.ball(COLLIDER.fallbackBallRadius * scale)
    desc.setRestitution(COLLIDER.restitution)
    desc.setFriction(COLLIDER.friction)
    return desc
  }

  _spawnPosition(index, total, scale) {
    const columns = Math.ceil(Math.sqrt(total))
    const rows = Math.ceil(total / columns)
    const spacing = (DICE_RENDER.radius * 2 + 0.2) * scale
    return {
      x: (index % columns - (columns - 1) / 2) * spacing,
      z: (Math.floor(index / columns) - (rows - 1) / 2) * spacing
    }
  }

  _applyDieStyle(die) {
    const kept = die.kept !== false
    die.mesh.userData.kept = kept
    die.mesh.castShadow = kept
    const materials = Array.isArray(die.mesh.material) ? die.mesh.material : [die.mesh.material]
    for (const [i, material] of materials.entries()) {
      // Separate the reading face from the inscription on the near side.
      // Keep all three d4 flanks equally legible. Tint per material instance,
      // never the texture shared with the rest of the pool.
      if (die.settled && die.faces && die.sides !== 4) {
        const height = die.faces[i].normal.clone().applyQuaternion(die.mesh.quaternion).y
        material.color.setScalar(height > 0.98 ? 1 : 0.46)
        material.roughness = height > 0.98 ? 0.46 : 0.7
      }
      material.opacity = kept ? 1 : 0.35
      material.transparent = !kept
      material.depthWrite = kept
      material.needsUpdate = true
    }
  }

  updateResult(dice) {
    if (this._percentiles) dice = percentileDice(dice)
    if (dice.length !== this.dice.length || dice.some((entry, i) =>
      entry.sides !== this.dice[i].sides || entry.percentile !== this.dice[i].percentile ||
      !this.dice[i].faces?.some(face => face.value === entry.value))) return false
    const landed = this._readFaces()
    this.stop()
    this._clearCup()
    this._autoThrow = null
    this._expectSettle = false
    this._settleReported = true
    for (let i = 0; i < dice.length; i++) {
      const die = this.dice[i], entry = dice[i]
      die.value = entry.value
      die.kept = entry.kept !== false
      if (die.presentation || !die.settled || landed[i] !== entry.value) {
        die.presentation = null
        die.symmetry = null
        // Invalid/late physics reports can make the server commit its fallback.
        // Display that result immediately, retaining a valid floor placement.
        die.finalQuaternion = die.faces.find(face => face.value === entry.value).upQuaternion.clone()
        this._lockAtRest(die)
      }
      this._applyDieStyle(die)
    }
    this._fitCamera()
    this.renderer?.render(this.scene, this.camera)
    return true
  }

  // --- simulation -----------------------------------------------------------

  resize() {
    if (!this.canvas) return
    const w = this.canvas.clientWidth
    const h = this.canvas.clientHeight
    if (w <= 0 || h <= 0) {
      this.stop()
      return
    }
    this.renderer.setSize(w, h, false)
    if (this.camera) {
      this.camera.aspect = w / Math.max(1, h)
      this.camera.updateProjectionMatrix()
      this._fitCamera()
    }
    if (this.scene && this.camera) {
      this.renderer.render(this.scene, this.camera)
      this.start()
    }
  }

  _fitCamera(animate = false) {
    if (!(this.camera.aspect > 0) || !Number.isFinite(this.camera.aspect)) return
    const THREE = this.THREE
    const target = new THREE.Vector3(...CAMERA.lookAt)
    const direction = new THREE.Vector3(...CAMERA.position).sub(target).normalize()
    const up = new THREE.Vector3(0, 1, 0).projectOnPlane(direction).normalize()
    const tanY = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))
    const tanX = tanY * this.camera.aspect
    let distance = 0
    const fit = point => {
      point.sub(target)
      const depth = point.dot(direction)
      distance = Math.max(distance, Math.abs(point.x) / tanX + depth, Math.abs(point.dot(up)) / tanY + depth)
    }
    if (this.dice.length && this.dice.every(d => d.settled && !d.presentation)) {
      // Frame the actual landed vertices without moving or turning the dice.
      const bounds = new THREE.Box3()
      for (const die of this.dice) bounds.expandByObject(die.mesh, true)
      bounds.getCenter(target)
      const p = new THREE.Vector3()
      for (const { mesh } of this.dice) {
        const vertices = mesh.geometry.attributes.position
        for (let i = 0; i < vertices.count; i++) {
          fit(p.fromBufferAttribute(vertices, i).applyMatrix4(mesh.matrixWorld))
        }
      }
      distance = Math.max(5.5, distance * (this.dice.length === 1 ? 1.48 : 1.16))
    } else {
      const edge = TABLE.arena - TABLE.wallThickness
      for (const x of [-edge, edge]) {
        for (const z of [-edge, edge]) {
          for (const y of [FLOOR_Y, FLOOR_Y + DICE_RENDER.scale * DICE_RENDER.radius * 2]) {
            fit(new THREE.Vector3(x, y, z))
          }
        }
      }
      distance *= 1.04
      // Start close enough to read the loaded dice. Pull back for the sweep
      // of the cup and the higher flight, without pausing the simulation.
      if (this._cup || this._manualElapsed != null) {
        const short = Math.max(0, Math.min(1, (190 - this.canvas.clientHeight) / 70))
        const wide = this._wideView * this._wideView * (3 - 2 * this._wideView)
        target.addScaledVector(up, 1.3 * wide - 1.6 * short * (1 - wide))
        distance *= 1 + 0.24 * wide + 0.21 * short * (1 - wide)
      }
    }
    this.camera.far = Math.max(CAMERA.far, distance + 30)
    this.camera.updateProjectionMatrix()
    const end = target.clone().addScaledVector(direction, distance)
    this._zoom = animate ? { start: this.camera.position.clone(), end, time: 0 } : null
    this.camera.position.copy(end)
    this.camera.lookAt(target)
    if (this._zoom) this.camera.position.copy(this._zoom.start)
    this.camera.updateMatrixWorld(true)
    this._cup?.setView(this.camera)
    if (this.scene?.fog && !animate) {
      this.scene.fog.near = distance + 4
      this.scene.fog.far = distance + 22
    }
  }

  start() {
    if (this._disposed || this._raf || document.hidden ||
        !this.canvas.clientWidth || !this.canvas.clientHeight ||
        !this._animating()) return
    this.clock.start()
    this._raf = requestAnimationFrame(this._loop)
  }

  _animating() {
    if (this._cup) return this._cup.released || this._cup.awake > 0
    return !!this._zoom || this.dice.some(d => !d.settled || d.presentation)
  }

  stop() {
    if (this._raf) cancelAnimationFrame(this._raf)
    this._raf = null
  }

  dispose() {
    if (this._disposed) return
    this._disposed = true
    this.stop()
    // One failing release must not prevent freeing the context or physics.
    const errors = []
    for (const release of [
      () => this.clear(),
      () => this._disposeMesh(this._platform),
      () => this._disposeMesh(this._grid),
      () => this.renderer?.dispose(),
      // Release GPU memory before the canvas is eventually garbage collected.
      () => this.renderer?.forceContextLoss?.(),
      () => this.world?.free()
    ]) {
      try { release() }
      catch (error) { errors.push(error) }
    }
    this.scene = null
    this.world = null
    if (errors.length) throw errors[0]
  }

  _loop() {
    this._raf = null
    if (this._disposed || document.hidden || !this.canvas.clientWidth || !this.canvas.clientHeight) return
    const elapsed = this.clock.getDelta()
    if (this._zoom) {
      const zoom = this._zoom
      zoom.time += elapsed
      const t = Math.min(1, zoom.time / 0.36)
      this.camera.position.lerpVectors(zoom.start, zoom.end, t * t * (3 - 2 * t))
      if (t >= 1) this._fitCamera()
    } else {
      const manual = this._cup || this._manualElapsed != null
      const limit = manual ? 0.2 : PHYSICS.fixedDt * PHYSICS.maxSubsteps
      this._stepPhysics(this._autoThrow ? elapsed : Math.min(elapsed, limit))
      this._syncMeshes(elapsed, true)
    }
    this.renderer.render(this.scene, this.camera)
    if (this._animating()) this._raf = requestAnimationFrame(this._loop)
  }

  // Fixed-timestep integration with an accumulator: the world always advances
  // in 1/60 s chunks (1/120 for throws from the moving cup), regardless of
  // the display refresh rate. Kinematic targets advance at the same cadence.
  _stepPhysics(dt) {
    if (this._autoThrow) {
      this._accumulator += dt
      const frames = Math.floor(this._accumulator / this._fixedDt)
      this._accumulator -= frames * this._fixedDt
      if (frames) {
        this._autoThrow.frame += frames
        sampleAutoThrow(this)
      }
      return
    }
    // Let long-running spins and cocked dice finish in Rapier before the
    // host's timeout. Advance extra fixed steps only in the tail of a throw.
    const elapsed = this._manualElapsed || 0
    const tail = Math.min(1, Math.max(0, elapsed - 2.8))
    const recovery = Math.min(1, Math.max(0, elapsed - 4.1))
    this._accumulator += dt * (1 + tail * 2.5 + recovery * 5)
    let subs = 0
    const limit = this._cup || this._manualElapsed != null
      ? 24 + Math.ceil(24 * tail + 48 * recovery) : PHYSICS.maxSubsteps
    while (this._accumulator >= this._fixedDt && subs < limit) {
      if (this._cup) {
        const goal = this._cup.active ? 1 : 0
        if (this._wideView !== goal) {
          const change = 6 * this._fixedDt
          this._wideView = goal ? Math.min(1, this._wideView + change) : Math.max(0, this._wideView - change)
          this._fitCamera()
        }
      }
      this._cup?.beforeStep(this._fixedDt)
      this.world.step()
      if (this._cup?.afterStep(this._fixedDt)) this._clearCup()
      if (!this._cup && this.dice[0]?.physicalCup) this._checkPhysicalRest()
      this._accumulator -= this._fixedDt
      subs++
    }
    if (subs >= limit) this._accumulator = 0 // drop backlog after a long stall
    if (!this._cup && this.dice[0]?.physicalCup && !this._settleReported && elapsed + dt >= SETTLE.manualTime) {
      // A late contact can leave one die leaning on an otherwise settled
      // pile. Finish the last hop at the normal fixed timestep in this frame
      // so a delayed display frame cannot cut that hop short.
      for (let t = 0; t < SETTLE.recoveryTime && this.dice.some(d => !d.settled); t += this._fixedDt) {
        this.world.step()
        this._checkPhysicalRest()
      }
      for (const d of this.dice) if (!d.settled) this._lockAtRest(d)
    }
  }

  // Sample physical rests in simulation time. A slow display may show one
  // frame for many contacts, especially late in a roll. The last sample
  // of such a frame alone cannot establish continuous rest.
  _checkPhysicalRest() {
    this._restAccumulator += this._fixedDt
    if (this._restAccumulator < PHYSICS.fixedDt) return
    for (const d of this.dice) {
      if (d.settled) continue
      d.mesh.position.copy(d.body.translation())
      d.mesh.quaternion.copy(d.body.rotation())
      this._maybeSettle(d, this._restAccumulator, false)
    }
    this._restAccumulator = 0
  }

  _syncMeshes(dt, animate = false) {
    if (this._manualElapsed != null) this._manualElapsed += dt
    if (!this._autoThrow) {
      for (const d of this.dice) {
        // Idle dice have no physics body.
        if (!d.body) continue
        d.mesh.position.copy(d.body.translation())
        if (!d.settled) {
          d.mesh.quaternion.copy(d.body.rotation())
          if (!this._cup && !d.physicalCup) this._maybeSettle(d, dt, animate)
        }
        if (d.presentation) this._present(d, dt)
      }
    }

    // once every rolled die has physically settled, hand control back to the
    // hook so it can read the landed faces and report the real outcome.
    if (
      this._expectSettle &&
      !this._settleReported &&
      this.dice.length > 0 &&
      this.dice.every((d) => d.settled && !d.presentation)
    ) {
      this._settleReported = true
      this._autoThrow = null
      this._fitCamera(animate)
      if (this.onSettled) this.onSettled()
    }
  }

  _maybeSettle(d, dt, animate) {
    d.age = (d.age || 0) + dt
    const remaining = this._manualElapsed == null ? SETTLE.maxTime - d.age : SETTLE.manualTime - this._manualElapsed
    if (!d.physicalCup && remaining <= 0) return this._lockAtRest(d, animate)

    const lv = d.body.linvel()
    const av = d.body.angvel()
    const lin = Math.hypot(lv.x, lv.y, lv.z)
    const ang = Math.hypot(av.x, av.y, av.z)

    const still = lin < SETTLE.linSpeed && ang < SETTLE.angSpeed
    d.restTime = still ? (d.restTime || 0) + dt : 0
    if (d.physicalCup) {
      // A point wedged between a rail and a neighbour can rock or spin
      // indefinitely. Detect lack of progress even when it never sleeps.
      if (remaining < 1.6) {
        const p = d.mesh.position
        d.anchor ??= p.clone()
        if (lin > 1 || d.anchor.distanceToSquared(p) > (d.mesh.scale.x * 0.48) ** 2) {
          d.anchor.copy(p)
          d.stalled = 0
        }
        d.stalled = (d.stalled || 0) + dt
      }
      let blocked = false
      if (d.stalled > 0.65) {
        // A free die rocking on the floor can still settle by itself.
        // Only a second contact can trap it while it is moving.
        this.world.contactPairsWith(d.body.collider(0), other => {
          if (other.handle !== this._floor.handle) blocked = true
        })
        d.stalled = 0
      }
      if ((d.restTime >= SETTLE.time || blocked) && this._freeCockedDie(d)) return
    }
    if (d.restTime >= SETTLE.time) this._lockAtRest(d, animate)
  }

  // A die leaning against a tray wall or stacked on another die has no
  // unambiguous reading. Give it a small hop into free space before reading.
  // Neither the supplied value nor a target rotation participates.
  _freeCockedDie(d) {
    const { mesh } = d
    const support = this._support(mesh)
    const p = mesh.position
    const normal = new this.THREE.Vector3()
    const flat = d.faces.some(f =>
      normal.copy(f.normal).applyQuaternion(mesh.quaternion).y * (d.readDown ? -1 : 1) > 0.997)
    if (flat && p.y + support.minY < FLOOR_Y + 0.025) return false

    let best = -Infinity, target = d.home
    for (const { home } of this.dice) {
      const distance = Math.hypot(p.x - home.x, p.z - home.z)
      if (distance < support.radius * 0.55) continue
      let gap = 2.8 * mesh.scale.x
      for (const other of this.dice) {
        if (other === d) continue
        gap = Math.min(gap, Math.hypot(other.mesh.position.x - home.x, other.mesh.position.z - home.z))
      }
      const score = gap - distance * 0.105 - (home === d.lastTarget ? support.radius : 0)
      if (score > best) {
        best = score
        target = home
      }
    }
    const dir = new this.THREE.Vector3(target.x - p.x, 0, target.z - p.z)
    const height = d.lastTarget ? Math.min(0.86, 2.5 * support.radius) : Math.min(0.42, 0.75 * support.radius)
    const lift = Math.sqrt(-2 * PHYSICS.gravity.y * height)
    const airtime = 2 * lift / -PHYSICS.gravity.y
    dir.setLength(Math.min(4.5, Math.max(1.2, dir.length() / (airtime + 0.08))))
    dir.y = lift
    if (d.lastTarget) {
      // Repeated hops are short, with extra rolling resistance to keep a
      // rounded die from running all the way to the opposite rail again.
      d.body.setLinearDamping(1.35)
      d.body.setAngularDamping(2)
      // A die can be trapped between a rail and already resting neighbours.
      // Let those bodies yield to the next impact instead of pinning it
      // against another fixed wall. No result has been reported yet.
      for (const other of this.dice) {
        if (!other.physicalCup || !other.settled) continue
        const at = other.mesh.position
        if (Math.hypot(at.x - p.x, at.z - p.z) > support.radius + other.radius + 0.03) continue
        other.body.setBodyType(this.Rapier.RigidBodyType.Dynamic, true)
        other.settled = false
        other.restTime = 0
      }
      d.body.setAngvel({ x: (Math.random() - 0.5) * 8, y: 0, z: (Math.random() - 0.5) * 8 }, true)
    }
    d.lastTarget = target
    d.body.setLinvel(dir, true)
    d.restTime = 0
    return true
  }

  // Ease server-supplied faces into view. The body already occupies its
  // reserved spot, while the mesh follows the shortest arc above the floor.
  // A physical roll never enters this presentation path.
  _present(d, dt) {
    const pose = d.presentation
    pose.time += dt
    const t = Math.min(1, pose.time / 0.22)
    const eased = t * t * (3 - 2 * t)
    d.mesh.quaternion.slerpQuaternions(pose.rotation, d.finalQuaternion, eased)
    d.mesh.position.lerp(pose.position, 1 - eased)
    const support = this._support(d.mesh)
    d.mesh.position.y = Math.max(d.mesh.position.y, FLOOR_Y - support.minY + FLOOR_GAP)
    if (t >= 1) d.presentation = null
  }

  _lockAtRest(d, animate = false) {
    d.settled = true
    if (d.finalQuaternion) {
      if (animate) {
        d.presentation = { time: 0, position: d.mesh.position.clone(), rotation: d.mesh.quaternion.clone() }
      }
      d.mesh.quaternion.copy(d.finalQuaternion)
      d.body.setRotation(d.finalQuaternion, false)
    }
    if (d.mesh.geometry) {
      this._placeAtRest(d)
      this._applyDieStyle(d)
    }
    // freeze the body so it no longer jitters after the physical roll ends
    d.body.setLinvel({ x: 0, y: 0, z: 0 }, true)
    d.body.setAngvel({ x: 0, y: 0, z: 0 }, true)
    if (typeof d.body.setBodyType === "function") {
      d.body.setBodyType(this.Rapier.RigidBodyType.Fixed, true)
    }
  }

  _support(mesh) {
    const vertex = new this.THREE.Vector3()
    const positions = mesh.geometry.attributes.position
    let minY = Infinity, radius = 0
    for (let i = 0; i < positions.count; i++) {
      vertex.fromBufferAttribute(positions, i).multiply(mesh.scale).applyQuaternion(mesh.quaternion)
      minY = Math.min(minY, vertex.y)
      radius = Math.max(radius, Math.hypot(vertex.x, vertex.z))
    }
    return { minY, radius }
  }

  _placeAtRest(die) {
    const support = this._support(die.mesh)
    die.radius = support.radius
    die.supportY = FLOOR_Y - support.minY + FLOOR_GAP
    if (die.physicalCup && !die.finalQuaternion) {
      // Real cup throws retain both the rotation and the horizontal landing
      // point. Rapier has already separated the actual convex hulls.
      this._setRestPosition(die, die.mesh.position)
      return
    }
    const edge = TABLE.arena - TABLE.wallThickness - support.radius - 0.02
    const position = {
      x: Math.max(-edge, Math.min(edge, die.mesh.position.x)),
      z: Math.max(-edge, Math.min(edge, die.mesh.position.z))
    }
    const others = this.dice.filter(other => other !== die && other.settled && other.body)
    const free = point => others.every(other => {
      const at = other.presentation ? other.body.translation() : other.mesh.position
      return Math.hypot(point.x - at.x, point.z - at.z) >= support.radius + other.radius + 0.02
    })

    if (this._useSettledGrid) {
      this._setRestPosition(die, die.home)
    } else if (free(position)) {
      this._setRestPosition(die, position)
    } else {
      const candidates = this.dice.map(other => other.home).filter(Boolean)
        .sort((a, b) => Math.hypot(a.x - position.x, a.z - position.z) -
          Math.hypot(b.x - position.x, b.z - position.z))
      const candidate = candidates.find(free)
      if (candidate) this._setRestPosition(die, candidate)
      else {
        // Dense pools can leave no free gap after individual dice settle.
        // Their reserved spawn cells always fit, unlike piling dice upward.
        this._useSettledGrid = true
        for (const settled of [...others, die]) this._setRestPosition(settled, settled.home)
      }
    }
  }

  _setRestPosition(die, position) {
    die.mesh.position.set(position.x, die.supportY, position.z)
    die.body.setTranslation(die.mesh.position, false)
  }

  readLandedValues() {
    const values = this._readFaces()
    if (!this._percentiles) return values
    const result = []
    for (let i = 0; i < values.length; i++) {
      if (this.dice[i].percentile === "tens") {
        result.push((values[i] + values[i + 1]) || 100)
        i++ // the next body is the units die of the same host entry
      } else result.push(values[i])
    }
    return result
  }

  // Read outward normals against gravity. A d4 reads the supporting face.
  _readFaces() {
    const THREE = this.THREE
    const wc = new THREE.Vector3()

    return this.dice.map((d) => {
      if (d.finalQuaternion) return d.value
      if (!d.faces || d.faces.length === 0) return 1
      return readingFace(d, d.mesh.quaternion, wc).value
    })
  }
}
