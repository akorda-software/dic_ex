// The Three.js scene + Rapier physics world that hosts the dice.
//
// Flow: dice spawn with a random tumble, fall under gravity, bounce off the
// floor, and once they're nearly at rest we present the authoritative face.
// Final support and separation keep that presentation on the table; optional
// physics mode retains its landed orientation and reads the physical face.

import { buildDie } from "./dice_factory.js"
import { getPalette } from "./pixel_textures.js"

// --- tweakable scene config -------------------------------------------------
// Edit these values first when tuning the 3D view. After changes, rebuild the
// package bundle and copy it into the demo (commands in the assistant summary).

const RENDERER = {
  antialias: false,
  alpha: true,
  maxPixelRatio: 2
}

const CAMERA = {
  fov: 40,
  near: 0.1,
  far: 100,
  position: [0, 10.4, 6.4],
  lookAt: [0, -1.2, -0.25]
}

const FOG = {
  color: 0x14101f,
  near: 12,
  far: 26
}

const LIGHTS = {
  key: {
    color: 0xfff0d0,
    intensity: 1.5,
    position: [5, 9, 4],
    shadowMapSize: 1024,
    shadowCamera: { near: 1, far: 30, left: -8, right: 8, top: 8, bottom: -8 }
  },
  fill: { color: 0x6a5acd, intensity: 0.5, position: [-6, 4, -3] },
  ambient: { color: 0x6a5acd, intensity: 1.1 },
  hemi: { sky: 0xb0a0ff, ground: 0x1a1326, intensity: 0.9 }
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
  maxTime: 4.5
}

const TABLE = {
  floor: {
    halfExtents: [40, 5, 40],
    position: [0, -6.2, 0] // top surface y = -1.2
  },
  // Visible platform is 12x12, but the physical arena is inset so dice cannot
  // settle at front/side edges where the perspective camera cuts them off.
  arena: 4.6,
  wallThickness: 0.5,
  wallHeight: 9,
  wallY: 3.5,
  platform: {
    size: 12,
    height: 0.4,
    y: -1.4,
    color: 0x241a38,
    roughness: 0.95,
    metalness: 0
  },
  grid: {
    size: 12,
    divisions: 12,
    y: -1.19,
    centerColor: 0xb08a3e,
    gridColor: 0x3b2a63,
    opacity: 0.55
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
    for (const die of this.dice) {
      const values = Array.from({ length: die.sides }, (_, i) => i + 1)
      const rebuilt = buildDie(die.sides, values, this.theme, this.THREE)
      const materials = Array.isArray(die.mesh.material) ? die.mesh.material : [die.mesh.material]
      for (const material of materials) {
        material.map?.dispose()
        material.dispose()
      }
      die.mesh.material = rebuilt.mesh.material
      rebuilt.mesh.geometry.dispose()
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
    this.renderer.shadowMap.type = THREE.BasicShadowMap
    this.resize()
  }

  _initScene() {
    const THREE = this.THREE
    this.scene = new THREE.Scene()
    const aspect = this.canvas.clientWidth / Math.max(1, this.canvas.clientHeight)
    this.camera = new THREE.PerspectiveCamera(CAMERA.fov, aspect, CAMERA.near, CAMERA.far)
    this.camera.position.set(...CAMERA.position)
    this.camera.lookAt(...CAMERA.lookAt)

    // pixel-art backdrop: a subtle gradient fog gives depth without assets
    this.scene.fog = new THREE.Fog(FOG.color, FOG.near, FOG.far)
    this.scene.background = null
    this._fitCamera()
  }

  _initLights() {
    const THREE = this.THREE
    const key = new THREE.DirectionalLight(LIGHTS.key.color, LIGHTS.key.intensity)
    key.position.set(...LIGHTS.key.position)
    key.castShadow = true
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
      this.world.createCollider(Rapier.ColliderDesc.cuboid(hx, hy, hz), body)
    }

    // thick floor: top surface matches the visible platform top
    makeStatic(...TABLE.floor.halfExtents, ...TABLE.floor.position)
    // Tall invisible walls contain the dice. The visible platform is larger,
    // but the physical arena is inset so dice cannot settle off-camera.
    makeStatic(TABLE.arena, TABLE.wallHeight, TABLE.wallThickness, 0, TABLE.wallY, TABLE.arena)
    makeStatic(TABLE.arena, TABLE.wallHeight, TABLE.wallThickness, 0, TABLE.wallY, -TABLE.arena)
    makeStatic(TABLE.wallThickness, TABLE.wallHeight, TABLE.arena, TABLE.arena, TABLE.wallY, 0)
    makeStatic(TABLE.wallThickness, TABLE.wallHeight, TABLE.arena, -TABLE.arena, TABLE.wallY, 0)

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

    // bright pixel grid so the floor is unmistakably visible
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
    if (this._platform) this._platform.material.color.set(palette.faceEdge)
    if (this._grid) {
      this._grid.material.color.set(palette.border)
      this._grid.material.vertexColors = false
      this._grid.material.needsUpdate = true
    }
  }

  // --- spawning -------------------------------------------------------------

  clear() {
    this.stop()
    for (const d of this.dice) {
      this._disposeMesh(d.mesh)
      if (d.body) this.world.removeRigidBody(d.body)
    }
    this.dice = []
    this._expectSettle = false
  }

  // Dispose a mesh's GPU resources (geometry + every material + its textures).
  // Without this every roll leaks geometry and per-face CanvasTextures, since
  // Three.js does not GC GPU memory on garbage collection.
  _disposeMesh(mesh) {
    if (!mesh) return
    this.scene?.remove(mesh)
    mesh.geometry?.dispose()
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const m of mats) {
      m.map?.dispose()
      m.dispose()
    }
  }

  // Static dice placed on the stage so the scene is never empty before the
  // first roll. They have no physics body; _step leaves them where they are.
  spawnIdle() {
    const THREE = this.THREE
    this._expectSettle = false
    const faceValuesBySides = (s) => Array.from({ length: s }, (_, i) => i + 1)

    DICE_RENDER.idle.forEach((entry) => {
      const built = buildDie(entry.sides, faceValuesBySides(entry.sides), this.theme, THREE)
      const mesh = built.mesh
      mesh.scale.setScalar(DICE_RENDER.idleScale)
      mesh.quaternion.copy(built.quaternionForValue(entry.value))
      mesh.position.set(entry.x, FLOOR_Y - this._support(mesh).minY + FLOOR_GAP, 0)
      this.scene.add(mesh)
      this.dice.push({ mesh, sides: entry.sides, body: null, settled: true, idle: true })
    })
  }

  // `dice` is [{ sides, value, kept }] — one entry per die to show.
  spawnRoll(dice, { authoritative = false } = {}) {
    this.clear()
    const THREE = this.THREE
    this._expectSettle = true
    this._settleReported = false
    this._useSettledGrid = false
    const columns = Math.ceil(Math.sqrt(dice.length))
    const scale = Math.min(DICE_RENDER.scale,
      (TABLE.arena - TABLE.wallThickness - 0.2) / (columns * 1.35))
    const faceValuesBySides = (s) => {
      if (s === 100) return Array.from({ length: 10 }, (_, i) => (i + 1) * 10)
      return Array.from({ length: s }, (_, i) => i + 1)
    }

    dice.forEach((entry, i) => {
      const built = buildDie(entry.sides, faceValuesBySides(entry.sides), this.theme, THREE)
      const mesh = built.mesh
      mesh.scale.setScalar(scale)
      mesh.castShadow = true
      this.scene.add(mesh)

      const home = this._spawnPosition(i, dice.length, scale)
      const { body: bodyDesc, collider: colliderDesc } = this._makeBody(built, i, dice.length, scale)
      const body = this.world.createRigidBody(bodyDesc)
      this.world.createCollider(colliderDesc, body)

      // Physics-truth engine: the die shows whatever face it lands on. We keep
      // the face table + read direction so we can read the landed value back.
      const die = {
        mesh,
        sides: entry.sides,
        kept: entry.kept !== false,
        home,
        body,
        settled: false,
        restTime: 0,
        faces: built.faces,
        value: entry.value,
        finalQuaternion: authoritative ? built.quaternionForValue(entry.value) : null,
        readDown: entry.sides === 4
      }
      this._applyDieStyle(die)
      this.dice.push(die)
    })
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
    for (const material of materials) {
      material.opacity = kept ? 1 : 0.35
      material.transparent = !kept
      material.depthWrite = kept
      material.needsUpdate = true
    }
  }

  updateResult(dice) {
    if (dice.length !== this.dice.length || dice.some((entry, i) =>
      entry.sides !== this.dice[i].sides || !this.dice[i].faces?.some(face => face.value === entry.value))) return false
    const landed = this.readLandedValues()
    this.stop()
    this._expectSettle = false
    this._settleReported = true
    for (let i = 0; i < dice.length; i++) {
      const die = this.dice[i], entry = dice[i]
      die.value = entry.value
      die.kept = entry.kept !== false
      if (!die.settled || landed[i] !== entry.value) {
        // Invalid/late physics reports can make the server commit its fallback.
        // Display that result immediately, retaining a valid floor placement.
        die.finalQuaternion = die.faces.find(face => face.value === entry.value).upQuaternion.clone()
        this._lockAtRest(die)
      }
      this._applyDieStyle(die)
    }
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

  _fitCamera() {
    if (!(this.camera.aspect > 0) || !Number.isFinite(this.camera.aspect)) return
    const THREE = this.THREE
    const target = new THREE.Vector3(...CAMERA.lookAt)
    const direction = new THREE.Vector3(...CAMERA.position).sub(target).normalize()
    const up = new THREE.Vector3(0, 1, 0).projectOnPlane(direction).normalize()
    const tanY = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))
    const tanX = tanY * this.camera.aspect
    const edge = TABLE.arena - TABLE.wallThickness
    let distance = 0
    for (const x of [-edge, edge]) {
      for (const z of [-edge, edge]) {
        for (const y of [FLOOR_Y, FLOOR_Y + DICE_RENDER.scale * DICE_RENDER.radius * 2]) {
          const point = new THREE.Vector3(x, y, z).sub(target)
          const depth = point.dot(direction)
          distance = Math.max(distance, Math.abs(x) / tanX + depth,
            Math.abs(point.dot(up)) / tanY + depth)
        }
      }
    }
    distance *= 1.04
    this.camera.far = Math.max(CAMERA.far, distance + 30)
    this.camera.updateProjectionMatrix()
    this.camera.position.copy(target).addScaledVector(direction, distance)
    this.camera.lookAt(target)
    this.camera.updateMatrixWorld(true)
    if (this.scene?.fog) {
      this.scene.fog.near = distance + 4
      this.scene.fog.far = distance + 22
    }
  }

  start() {
    if (this._disposed || this._raf || document.hidden ||
        !this.canvas.clientWidth || !this.canvas.clientHeight ||
        !this.dice.some(d => !d.settled)) return
    this.clock.start()
    this._raf = requestAnimationFrame(this._loop)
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
    const dt = Math.min(elapsed, PHYSICS.fixedDt * PHYSICS.maxSubsteps)
    this._stepPhysics(dt)
    // A slow frame must not extend the 4.5-second cap into a multi-second
    // freeze after the server has already revealed its result.
    this._syncMeshes(elapsed)
    this.renderer.render(this.scene, this.camera)
    if (this.dice.some(d => !d.settled)) this._raf = requestAnimationFrame(this._loop)
  }

  // Fixed-timestep integration with an accumulator: the world always advances
  // in 1/60 s chunks no matter the rAF cadence, so a 144 Hz monitor no longer
  // makes the dice fall ~2.4x too fast (nor a stall cause slow-mo).
  _stepPhysics(dt) {
    this._accumulator += dt
    let subs = 0
    while (this._accumulator >= this._fixedDt && subs < PHYSICS.maxSubsteps) {
      this.world.step()
      this._accumulator -= this._fixedDt
      subs++
    }
    if (subs >= PHYSICS.maxSubsteps) this._accumulator = 0 // drop backlog after a long stall
  }

  _syncMeshes(dt) {
    for (const d of this.dice) {
      // idle dice have no physics body — they stay where they were placed
      if (!d.body) continue

      const t = d.body.translation()
      d.mesh.position.set(t.x, t.y, t.z)

      if (!d.settled) {
        d.mesh.quaternion.set(
          d.body.rotation().x,
          d.body.rotation().y,
          d.body.rotation().z,
          d.body.rotation().w
        )
        this._maybeSettle(d, dt)
      }
    }

    // once every rolled die has physically settled, hand control back to the
    // hook so it can read the landed faces and report the real outcome.
    if (
      this._expectSettle &&
      !this._settleReported &&
      this.dice.length > 0 &&
      this.dice.every((d) => d.settled)
    ) {
      this._settleReported = true
      if (this.onSettled) this.onSettled()
    }
  }

  _maybeSettle(d, dt) {
    d.age = (d.age || 0) + dt
    if (d.age >= SETTLE.maxTime) return this._lockAtRest(d)

    const lv = d.body.linvel()
    const av = d.body.angvel()
    const lin = Math.hypot(lv.x, lv.y, lv.z)
    const ang = Math.hypot(av.x, av.y, av.z)

    if (lin < SETTLE.linSpeed && ang < SETTLE.angSpeed) {
      d.restTime = (d.restTime || 0) + dt
      if (d.restTime >= SETTLE.time) this._lockAtRest(d)
    } else {
      d.restTime = 0
    }
  }

  _lockAtRest(d) {
    d.settled = true
    if (d.finalQuaternion) {
      d.mesh.quaternion.copy(d.finalQuaternion)
      d.body.setRotation(d.finalQuaternion, false)
    }
    if (d.mesh.geometry) this._placeAtRest(d)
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
    const edge = TABLE.arena - TABLE.wallThickness - support.radius - 0.02
    const position = {
      x: Math.max(-edge, Math.min(edge, die.mesh.position.x)),
      z: Math.max(-edge, Math.min(edge, die.mesh.position.z))
    }
    const others = this.dice.filter(other => other !== die && other.settled && other.body)
    const free = point => others.every(other =>
      Math.hypot(point.x - other.mesh.position.x, point.z - other.mesh.position.z) >=
        support.radius + other.radius + 0.02)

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

  // Read each rolled die's landed value by finding which of its faces is most
  // aligned with its current resting orientation. `upQuaternion` is the exact
  // orientation that presents a given face toward the read direction (+Y, or
  // the camera for a d4), so the closest upQuaternion == the face that's up.
  readLandedValues() {
    const THREE = this.THREE
    const wc = new THREE.Vector3()

    return this.dice.map((d) => {
      if (d.finalQuaternion) return d.value
      if (!d.faces || d.faces.length === 0) return 1
      // Geometry has outward normals. A kite centroid need not lie on its
      // face-normal axis, so only normals reliably identify the top d10 face.
      const wantMax = !d.readDown
      let best = d.faces[0]
      let bestY = wantMax ? -Infinity : Infinity
      for (const f of d.faces) {
        wc.copy(f.normal).applyQuaternion(d.mesh.quaternion)
        const y = wc.y
        if ((wantMax ? y > bestY : y < bestY)) {
          bestY = y
          best = f
        }
      }
      return best.value
    })
  }
}
