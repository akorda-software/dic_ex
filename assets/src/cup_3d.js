import { leatherWrap, cupFoot } from "./cup_art.js"
import { STILL, clamp, shakeDelta, throwPower } from "./cup_controls.js"

const BOTTOM = 1.98
const TOP = 2.19
const HALF = 1.88
const WALL = 0.19
const SEGMENTS = 20
const TIP_SECONDS = 0.76
const FADE_SECONDS = 0.48
const smooth = t => t * t * (3 - 2 * t)
const signed = () => Math.random() * 2 - 1
const spin = power => (Math.random() < 0.5 ? -1 : 1) * (12 + 6 * Math.random() + 4 * power)
// Support of the tilted outer cylinder along a unit vector, given its
// dot product with the cup axis. Includes the rolled metal rims.
const extent = n => (HALF + WALL) * Math.abs(n) + (TOP + WALL + 0.08) * Math.sqrt(Math.max(0, 1 - n * n))

// Reserve enclosing spheres so arbitrary starting rotations cannot intersect.
// Small pools fit on rings, with a centre die for seven. Larger layers use a
// centred lattice. Pick the number of layers that allows the largest dice.
function layer(count) {
  if (count === 1) return [[0, 0]]
  if (count <= 7) {
    const n = Math.min(count, 6)
    const radius = 1.05 / Math.sin(Math.PI / n)
    const ring = Array.from({ length: n }, (_, i) =>
      [radius * Math.cos(i * 2 * Math.PI / n), radius * Math.sin(i * 2 * Math.PI / n)])
    if (count === 7) ring.push([0, 0])
    return ring
  }
  const cols = Math.ceil(Math.sqrt(count))
  const rows = Math.ceil(count / cols)
  return Array.from({ length: count }, (_, i) =>
    [2.1 * (i % cols - (cols - 1) / 2), 2.1 * (Math.floor(i / cols) - (rows - 1) / 2)])
}

export function cupPacking(entries, maxScale) {
  let bound = 1
  for (const { sides } of entries) {
    const radius = sides === 6 ? Math.sqrt(3) * 0.7 : sides === 8 ? 1.1 : sides === 10 ? 1.006 : 1
    bound = Math.max(bound, radius)
  }
  let best
  for (let layers = 1; layers <= entries.length; layers++) {
    const heightLimit = (HALF - 0.12) / (1.05 * layers)
    if (best && heightLimit <= best.radius) break
    const points = layer(Math.ceil(entries.length / layers))
    const extent = Math.max(...points.map(([x, z]) => Math.hypot(x, z)))
    const radius = Math.min((BOTTOM - 0.1) / (extent + 1), heightLimit, maxScale * bound)
    if (!best || radius > best.radius) best = { points, layers, radius }
  }
  const { points, layers } = best
  // Leave headroom for the inner layers to tumble past each other. In very
  // large pools, the spare volume also helps the dice spread across the tray.
  const radius = best.radius * (1 - 0.15 * clamp((entries.length - 30) / 70, 0, 1))
  const positions = entries.map((_, i) => {
    const [x, z] = points[i % points.length]
    const y = Math.floor(i / points.length) - (layers - 1) / 2
    return { x: x * radius, y: y * radius * 2.1, z: z * radius }
  })
  return { radius, scale: radius / bound, positions }
}

function cupModel(THREE) {
  const group = new THREE.Group()
  const wrap = new THREE.CanvasTexture(leatherWrap())
  wrap.colorSpace = THREE.SRGBColorSpace
  wrap.anisotropy = 4
  const brass = new THREE.MeshStandardMaterial({ color: 0xe9a94f, metalness: 0.38, roughness: 0.27 })
  const lining = new THREE.MeshStandardMaterial({ color: 0x41232b, side: THREE.BackSide, roughness: 0.96 })
  const outer = new THREE.MeshStandardMaterial({ map: wrap, roughness: 0.74 })
  const base = new THREE.MeshStandardMaterial({ color: 0x351b21, roughness: 0.91 })
  const add = (geometry, material, y) => {
    const mesh = new THREE.Mesh(geometry, material)
    mesh.position.y = y
    mesh.castShadow = true
    mesh.receiveShadow = true
    group.add(mesh)
    return mesh
  }
  const shell = (r1, r2) => new THREE.CylinderGeometry(r1, r2, 2 * HALF, 48, 1, true)
  add(shell(TOP + WALL, BOTTOM + WALL), outer, 0)
  add(shell(TOP, BOTTOM), lining, 0)
  add(new THREE.CylinderGeometry(BOTTOM + WALL, BOTTOM + WALL, WALL, 48), base, -HALF - WALL / 2)
  const foot = new THREE.CanvasTexture(cupFoot(wrap.image))
  foot.colorSpace = THREE.SRGBColorSpace
  add(new THREE.CircleGeometry(BOTTOM + WALL, 48),
    new THREE.MeshStandardMaterial({ map: foot, roughness: 0.68 }), -HALF - WALL - 0.004).rotation.x = Math.PI / 2
  // Rolled metal lip and foot. The shallow bands catch a second, finer glint.
  for (const [radius, sign] of [[TOP, 1], [BOTTOM, -1]]) {
    const y = HALF * sign
    add(new THREE.TorusGeometry(radius + WALL / 2, WALL * 0.63, 12, 64), brass, y).rotation.x = Math.PI / 2
    add(new THREE.TorusGeometry(radius + WALL, 0.042, 8, 64), brass, y - sign * 0.26).rotation.x = Math.PI / 2
  }
  return group
}

export class RapierCup {
  constructor(scene, packing, floorY, trayEdge) {
    const { THREE, Rapier, world } = scene
    this.scene = scene
    this.floor = floorY
    this.trayEdge = trayEdge
    this.radius = packing.radius
    // Load-heavy cups invert further so the last layer drops vertically
    // instead of collecting next to a single side of the tray.
    this.density = clamp((packing.positions.length - 8) / 22, 0, 1)
    this.motion = STILL
    this.awake = 1.4
    this.swing = 0
    this.jolt = 0
    this.cooldown = 0
    this.released = false
    this.age = 0
    this.fade = 0
    this.target = new THREE.Vector3()
    this.rotation = new THREE.Quaternion()
    this.euler = new THREE.Euler()
    this.neutral = new THREE.Quaternion()
    this.delta = new THREE.Quaternion()
    this.up = new THREE.Vector3(0, 1, 0)
    this.axis = this.up.clone()
    this.local = new THREE.Vector3()
    this.sample = new THREE.Vector3()
    this.inverse = new THREE.Quaternion()
    this.relative = new THREE.Quaternion()
    this.frustum = new THREE.Frustum()
    this.projection = new THREE.Matrix4()
    this.group = cupModel(THREE)
    this.group.position.set(0, floorY + HALF + 0.94, 0.25)
    scene.scene.add(this.group)

    this.body = world.createRigidBody(Rapier.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(...this.group.position.toArray()).setAdditionalSolverIterations(2))
    const collider = desc => world.createCollider(desc.setFriction(0.33).setRestitution(0.12), this.body)
    const { cylinder, cuboid } = Rapier.ColliderDesc
    collider(cylinder(WALL / 2, BOTTOM + WALL).setTranslation(0, -HALF - WALL / 2, 0))
    this.lid = collider(cylinder(WALL / 2, TOP + WALL).setTranslation(0, HALF + WALL / 2, 0))

    // One hollow kinematic body. Thick, overlapping tangent panels follow the
    // taper of the mesh. A single convex hull would fill the entire cavity.
    const radius = (BOTTOM + TOP + WALL) / 2
    const width = (TOP + WALL) * Math.tan(Math.PI / SEGMENTS) + 0.035
    const slope = Math.atan((TOP - BOTTOM) / (2 * HALF))
    for (let i = 0; i < SEGMENTS; i++) {
      const a = i * 2 * Math.PI / SEGMENTS
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(slope, a, 0, "YXZ"))
      collider(cuboid(width, HALF + 0.055, WALL / 2)
        .setTranslation(Math.sin(a) * radius, 0, Math.cos(a) * radius)
        .setRotation(q))
    }
    // The sealed vessel is its own arena. The invisible tray walls must
    // never run through its contents as it moves over the edge of the mat.
    scene.setTrayWalls(false)
  }

  load(desc, point) {
    const center = this.group.position
    // At 100 dice the thinnest tetrahedron's inradius can be smaller
    // than one step of free fall. Predict contacts as well as running CCD.
    if (this.radius < 0.36) desc.setSoftCcdPrediction(0.1)
    return desc.setTranslation(center.x + point.x, center.y + point.y, center.z + point.z)
      .setRotation(new this.scene.THREE.Quaternion().random())
      .setLinvel(0, 0, 0).setAngvel({ x: signed(), y: signed(), z: signed() })
  }

  move(motion) {
    if (this.released) return
    const change = shakeDelta(this.motion, motion)
    this.swing = Math.min(1, this.swing + change)
    this.jolt = motion === STILL ? 0 : Math.min(1, this.jolt + change)
    this.motion = motion
    this.awake = 1.35
  }

  // A change of direction lifts the load unevenly. An off-centre impulse
  // adds both bounce and torque. Integrate small pointer changes into one
  // kick, with a cooldown in simulation time for fast touchscreens.
  shake(dt) {
    this.cooldown -= dt
    this.jolt *= Math.exp(-dt * 2)
    if (this.cooldown > 0 || this.jolt < 0.46) return
    const speed = Math.min(5, this.radius * 6) * this.jolt
    for (const { body } of this.scene.dice) {
      const a = Math.random() * Math.PI * 2
      const point = this.sample.set(Math.sin(a), 0, Math.cos(a))
        .multiplyScalar(this.radius * 0.62).add(body.translation())
      const impulse = this.local.set(signed() * 0.4, 1, signed() * 0.4).multiplyScalar(speed * body.mass())
      body.applyImpulseAtPoint(impulse, point, true)
    }
    this.jolt = 0
    this.cooldown = 0.1
  }

  get active() {
    return this.motion !== STILL || this.released
  }

  setView(camera) {
    this.frustum.setFromProjectionMatrix(this.projection.multiplyMatrices(
      camera.projectionMatrix, camera.matrixWorldInverse))
  }

  // Keep the entire moving lip in frame. Resolve depth first because the
  // horizontal field of view is narrower at the near end of the table.
  fitInView() {
    for (let i = 3; i >= 0; i--) {
      const plane = this.frustum.planes[i]
      const along = i >= 2 ? "z" : "x"
      const margin = extent(plane.normal.dot(this.axis)) - plane.distanceToPoint(this.target)
      if (margin > 0) this.target[along] += margin / plane.normal[along]
    }
  }

  release(gesture = STILL) {
    if (this.released) return
    this.released = true
    const { THREE } = this.scene
    this.origin = this.group.position.clone()
    this.initial = this.group.quaternion.clone()
    // Aim into the tray even when the pointer was released at its very edge.
    const x = Math.abs(this.origin.x) > 0.7 ? -this.origin.x : gesture.vx || signed()
    // Pour across the table and slightly towards the reader. A pour directed
    // away from the camera would hide the exiting dice behind the cup base.
    const z = clamp(0.42 + gesture.vy * 0.18 - this.origin.z * 0.12 + signed() * 0.16, 0.12, 0.8)
    this.direction = new THREE.Vector3(Math.sign(x) || 1, 0, z).normalize()
    const pivot = new THREE.Vector3().crossVectors(this.up, this.direction)
    this.inverted = new THREE.Quaternion().setFromAxisAngle(pivot, Math.PI * (0.76 + 0.15 * this.density))
    this.power = throwPower(gesture, this.swing)
    for (const { body } of this.scene.dice) {
      // A click supplies the same wrist action as a short drag. No requested
      // value enters the simulation, including the initial quaternion.
      this.tumble(body)
    }
  }

  tumble(body) {
    body.setAngvel({ x: spin(this.power), y: spin(this.power), z: spin(this.power) }, true)
  }

  // Contact with the lining dissipates most of the wrist spin. Give each
  // die a single tangential flick as it clears the rim. From here on only
  // Rapier contacts, friction and gravity determine the path and result.
  launch(die) {
    die.poured = true
    const { body } = die
    const { x, z } = this.direction
    // A broad fan keeps large pools from hitting the same rail in a pile.
    const forward = (4.2 + this.power * 1.6) * (1 - 0.85 * this.density) +
      signed() * (1.2 + this.density * 3.8)
    const side = signed() * (3.5 + this.density * 1.5)
    const p = body.translation()
    const v = body.linvel()
    // Keep room for a tumble before hitting a rail, even when a strong
    // shake has sent the die to the far side of the mouth.
    const edge = this.trayEdge - this.radius
    const across = (speed, at) => clamp(speed - at * 0.65, (-edge - at) * 2, (edge - at) * 2)
    const velocity = this.local.set(
      across(x * forward - z * side, p.x),
      1.6 + signed() * 0.7 + this.power,
      across(z * forward + x * side, p.z)
    )
    body.applyImpulse(velocity.sub(v).multiplyScalar(body.mass() * 0.9), true)
    this.tumble(body)
  }

  beforeStep(dt) {
    const { position, quaternion } = this.group
    let clearance
    if (!this.released) {
      this.awake -= dt
      this.swing *= Math.exp(-dt * 3.2)
      this.shake(dt)
      const { x, y, vx, vy } = this.motion
      const pitch = clamp(y * 1.45 + vy * this.swing * 0.1, -0.32, 0.66)
      const roll = clamp(-vx * this.swing * 0.14 + x * 0.36, -0.68, 0.68)
      this.rotation.setFromEuler(this.euler.set(pitch, 0, roll))
      this.rotation.slerp(quaternion, Math.exp(-dt * 23))
      const travel = 11 * Math.max(1, this.scene.camera.aspect)
      this.target.set(clamp(x * travel, -5.2, 5.2), 0, 0.25 + clamp(10 * y, -3.6, 3.6))
        .lerp(position, Math.exp(-dt * 32))
      clearance = 0.94 + this.swing * 0.55 - clamp(2 * y, -0.5, 0.55)
    } else {
      this.age += dt
      const t = smooth(Math.min(1, this.age / TIP_SECONDS))
      this.rotation.identity().slerp(this.inverted, t)
      if (t < 1) this.rotation.multiply(this.delta.copy(this.initial).slerp(this.neutral, t))
      const centre = smooth(Math.min(1, this.age / 0.27))
      this.target.copy(this.origin).multiplyScalar(1 - centre).addScaledVector(this.direction, -t * 1.24)
      this.target.z -= t * 0.38
      // Lift along the inverted cup as the dice leave. This also frees the
      // rear layer in a dense pool without ever teleporting a trapped body.
      clearance = 0.94 + centre * (1.05 + this.power * 0.42) +
        t * (this.radius + this.density) * 0.38 + Math.max(0, this.age - 0.68) * 4.6
    }

    // Bound the swept step even after a stalled frame or a pointer jump.
    const angle = quaternion.angleTo(this.rotation)
    const maxTurn = dt * (this.released ? 6.4 : 8)
    if (angle > maxTurn) this.rotation.slerp(quaternion, 1 - maxTurn / angle)
    this.axis.copy(this.up).applyQuaternion(this.rotation)
    if (this.released) {
      const edgeX = this.trayEdge - 0.04 - extent(this.axis.x)
      const edgeZ = this.trayEdge - 0.04 - extent(this.axis.z)
      // Re-arm the walls only once the *whole* closed cup is back inside.
      if (this.lid && this.age >= 0.2 && Math.abs(position.x) < edgeX && Math.abs(position.z) < edgeZ) {
        this.scene.setTrayWalls(true)
        this.scene.world.removeCollider(this.lid, true)
        this.lid = null
      }
      if (!this.lid) {
        this.target.x = clamp(this.target.x, -edgeX, edgeX)
        this.target.z = clamp(this.target.z, -edgeZ, edgeZ)
      }
    }
    this.target.y = this.floor + extent(this.axis.y) + clearance - WALL
    if (!this.released) this.fitInView()
    this.target.sub(position).clampLength(0, 18 * dt).add(position)
    this.body.setNextKinematicTranslation(this.target)
    this.body.setNextKinematicRotation(this.rotation)
  }

  afterStep(dt) {
    const { position, quaternion } = this.group
    position.copy(this.body.translation())
    quaternion.copy(this.body.rotation())
    const { dice } = this.scene
    // Impacts against a kinematic wall can otherwise inject unbounded energy
    // into a light die squeezed between heavier neighbours. Keep each swept
    // centre within one panel thickness per step, including dense mixed pools.
    this.inverse.copy(quaternion).invert()
    for (const die of dice) {
      const { body } = die
      if (!die.poured) {
        const height = this.local.copy(body.translation()).sub(position).dot(this.axis)
        if (this.lid || height < HALF) this.contain(die)
        else if (height > HALF + this.radius * 0.86) this.launch(die)
      }
      const v = this.local.copy(body.linvel())
      if (v.lengthSq() > 144) body.setLinvel(v.setLength(12), true)
      const w = this.local.copy(body.angvel())
      if (w.lengthSq() > 36 ** 2) body.setAngvel(w.setLength(36), true)
    }
    if (!this.released) return false
    if (this.age >= TIP_SECONDS) {
      let empty = true
      for (const die of dice) {
        this.local.copy(die.body.translation()).sub(position)
        const height = this.local.dot(this.axis)
        const radial = this.local.lengthSq() - height * height
        if (height > HALF - this.radius) this.fade ||= dt
        if (height < HALF + this.radius && radial < (TOP + WALL + this.radius) ** 2) empty = false
      }
      if (empty || this.age > 0.88) this.fade ||= dt
      if (!this.fade) return false
      // Start revealing the tray as soon as the front layer passes the lip.
      // Keep simulating the actual moving cup until the last layer is free.
      this.fade += dt
      for (const mesh of this.group.children) {
        mesh.castShadow = false
        if (!mesh.material.transparent) {
          mesh.material.transparent = true
          mesh.material.needsUpdate = true
        }
        mesh.material.opacity = 1 - smooth(Math.min(1, this.fade / FADE_SECONDS))
      }
      if (this.fade >= FADE_SECONDS) {
        this.group.visible = false
        return empty || this.age > 2.25
      }
    }
    return false
  }

  // CCD handles moving impacts. A small tetrahedron can also be squeezed
  // through a seam by a much heavier die in a dense stack, even at low speed.
  // Resolve only excess penetration, against the actual vertices in cup space.
  // With the lid off, leave the mouth entirely open as the cup turns over.
  contain({ body, mesh }) {
    const { position, quaternion } = this.group
    const p = this.local.copy(body.translation()).sub(position).applyQuaternion(this.inverse)
    if (Math.abs(p.y) < HALF - this.radius && p.x ** 2 + p.z ** 2 < (BOTTOM - this.radius) ** 2) return
    const q = this.relative.copy(body.rotation()).premultiply(this.inverse)
    const vertices = mesh.geometry.attributes.position
    let corrected = false
    for (let i = 0; i < vertices.count; i++) {
      const v = this.sample.fromBufferAttribute(vertices, i).multiply(mesh.scale).applyQuaternion(q).add(p)
      if (!this.lid && v.y > HALF) continue
      if (Math.abs(v.y) > HALF + 0.015) {
        p.y += clamp(v.y, -HALF, HALF) - v.y
        corrected = true
      }
      const r = BOTTOM + (TOP - BOTTOM) * (v.y + HALF) / (2 * HALF)
      const distance2 = v.x * v.x + v.z * v.z
      if (distance2 > (r + 0.015) ** 2) {
        const k = r / Math.sqrt(distance2) - 1
        p.x += v.x * k
        p.z += v.z * k
        corrected = true
      }
    }
    if (corrected) body.setTranslation(p.applyQuaternion(quaternion).add(position), true)
  }

  dispose() {
    if (this.lid) this.scene.setTrayWalls(true)
    this.scene.world.removeRigidBody(this.body)
    this.scene.scene.remove(this.group)
    const materials = new Set()
    for (const mesh of this.group.children) {
      mesh.geometry.dispose()
      materials.add(mesh.material)
    }
    for (const material of materials) {
      if (material.map) {
        material.map.image.width = material.map.image.height = 0
        material.map.dispose()
      }
      material.dispose()
    }
  }
}
