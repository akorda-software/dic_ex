import { stubContext } from "./canvas_stub.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import * as THREE from "three"
import RAPIER from "@dimforge/rapier3d-compat"
import { DiceScene } from "../src/scene.js"

// Real Rapier worlds and Three.js geometry. Only WebGL/canvas painting is
// substituted; browser tests exercise that layer separately.
const context = stubContext()
globalThis.document = { hidden: false, createElement: () => ({ getContext: () => context }) }
globalThis.window = { devicePixelRatio: 1 }
globalThis.requestAnimationFrame = () => 1
globalThis.cancelAnimationFrame = () => {}
await RAPIER.init()

class Renderer {
  constructor() { this.shadowMap = {} }
  setPixelRatio() {}
  setSize() {}
  render() {}
  dispose() {}
  forceContextLoss() {}
}

function scene(width = 360, height = 320) {
  return new DiceScene({ clientWidth: width, clientHeight: height },
    { ...THREE, WebGLRenderer: Renderer }, RAPIER, "obsidian")
}

function withRandomSeed(seed, run) {
  const random = Math.random
  Math.random = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  }
  try { return run() }
  finally { Math.random = random }
}

function step(scene, seconds = 4.7, dt = 1 / 60) {
  for (let i = 0; i < Math.ceil(seconds / dt); i++) {
    scene._stepPhysics(Math.min(dt, 5 / 60))
    scene._syncMeshes(dt)
  }
}

function assertSupportedVisibleDice(scene) {
  scene.camera.updateMatrixWorld(true)
  for (const die of scene.dice) {
    assert.ok(die.settled)
    die.mesh.updateMatrixWorld(true)
    // Precise vertex bounds: transformed local AABBs overestimate the support
    // of rotated polyhedra and would report false penetration.
    const bounds = new THREE.Box3().setFromObject(die.mesh, true)
    assert.ok(Math.abs(bounds.min.y - (-1.198)) < 1e-5, `d${die.sides} floor ${bounds.min.y}`)
    const pos = die.mesh.geometry.attributes.position
    const point = new THREE.Vector3()
    for (let i = 0; i < pos.count; i++) {
      point.fromBufferAttribute(pos, i).applyMatrix4(die.mesh.matrixWorld).project(scene.camera)
      assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z))
      assert.ok(Math.abs(point.x) < 1 && Math.abs(point.y) < 1 && Math.abs(point.z) < 1,
        `d${die.sides} vertex outside viewport: ${point.toArray()}`)
    }
  }
  for (let a = 0; a < scene.dice.length; a++) {
    for (let b = a + 1; b < scene.dice.length; b++) {
      const left = scene.dice[a], right = scene.dice[b]
      assert.ok(Math.hypot(left.mesh.position.x - right.mesh.position.x,
        left.mesh.position.z - right.mesh.position.z) >= left.radius + right.radius - 1e-5,
      `overlapping dice ${a}/${b}`)
    }
  }
}

function assertHullPose(die, localHull) {
  const collider = die.body.collider(0)
  const q = new THREE.Quaternion().copy(collider.rotation()).normalize()
  const p = new THREE.Vector3().copy(collider.translation())
  const hull = localHull.map(v => v.clone().applyQuaternion(q).add(p))
  const vertices = die.mesh.geometry.attributes.position
  const v = new THREE.Vector3()
  for (let i = 0; i < vertices.count; i++) {
    v.fromBufferAttribute(vertices, i).multiply(die.mesh.scale).applyQuaternion(die.mesh.quaternion).add(die.mesh.position)
    assert.ok(hull.some(point => point.distanceToSquared(v) < 1e-10), `d${die.sides} left its convex hull`)
    assert.ok(v.y > -1.20001, "vertex below the table")
  }
}

for (const sides of [4, 6, 8, 10, 12, 20, 100, "mixed"]) {
  test(`automatic authoritative ${sides} uses one local symmetry from frame zero through rest`, () => {
    withRandomSeed(975, () => {
      const s = scene()
      try {
        const kinds = sides === "mixed" ? [4, 6, 8, 10, 12, 20, 100, 6] : [sides]
        const entries = kinds.map(n => ({ sides: n, value: n === 100 ? 94 : n - 1 }))
        const reports = []
        s.onSettled = () => reports.push(s.readLandedValues())
        s._present = () => assert.fail("automatic throw entered the post-rest presentation")
        s.spawnRoll(entries, { authoritative: true, manual: false })
        assert.deepEqual(reports, [])
        const tracks = s.dice.map(d => {
          const vertices = d.body.collider(0).vertices()
          const hull = []
          for (let i = 0; i < vertices.length; i += 3) hull.push(new THREE.Vector3().fromArray(vertices, i))
          assertHullPose(d, hull)
          assert.equal(d.finalQuaternion, null)
          const local = new THREE.Quaternion().copy(d.body.rotation()).normalize().invert().multiply(d.mesh.quaternion)
          return { hull, local, last: d.mesh.quaternion.clone(), turns: 0 }
        })
        // Variable refresh rates must not change the predicted contacts.
        for (let frame = 0; frame < 360 && !reports.length; frame++) {
          const dt = [1 / 120, 1 / 60, 1 / 30, 1 / 60][frame % 4]
          s._stepPhysics(dt)
          s._syncMeshes(dt, true)
          if (frame === 30) s.setTheme("arcane")
          s.dice.forEach((d, i) => {
            const track = tracks[i]
            const expected = new THREE.Quaternion().copy(d.body.rotation()).normalize().multiply(track.local)
            assert.ok(Math.abs(expected.dot(d.mesh.quaternion)) > 1 - 1e-10)
            assertHullPose(d, track.hull)
            if (d.settled) assert.ok(d.mesh.quaternion.equals(track.last), "angular jump on landing")
            track.turns += track.last.angleTo(d.mesh.quaternion)
            track.last.copy(d.mesh.quaternion)
          })
        }
        assert.deepEqual(reports, [entries.map(d => d.value)])
        assert.ok(tracks.every(t => t.turns > Math.PI), "dice must still tumble")
        assertSupportedVisibleDice(s)
        assert.equal(s._autoThrow, null)
        step(s, 0.5)
        s.dice.forEach((d, i) => {
          assert.ok(d.mesh.quaternion.equals(tracks[i].last))
          const index = d.faces.findIndex(f => f.value === d.value)
          const y = d.faces[index].normal.clone().applyQuaternion(d.mesh.quaternion).y
          assert.ok(y * (d.sides === 4 ? -1 : 1) > 0.99999)
          assert.equal(d.mesh.material[index].color.r, 1)
          if (d.sides !== 4) assert.equal(d.mesh.material.filter(m => m.color.r === 1).length, 1)
        })
        assert.equal(reports.length, 1)
      } finally { s.dispose() }
    })
  })
}

// Explicit starting velocities keep the wall contact reproducible even if
// Three changes how many random numbers it consumes to build a mesh.
function compareLiveThrow(sides, againstWall) {
  const automatic = scene(), live = scene()
  try {
    for (const s of [automatic, live]) {
      const makeBody = s._makeBody.bind(s)
      s._makeBody = (...args) => {
        const built = makeBody(...args)
        if (againstWall) {
          built.body.setTranslation(0, 5.62, 0).setLinvel(1, 0, 1.87).setAngvel({ x: 8, y: 8.2, z: 5.9 })
        } else {
          built.body.setTranslation(0, 6, 0).setLinvel(0.3, 0, 0.4).setAngvel({ x: 7, y: -4, z: 5 })
        }
        return built
      }
      s.spawnRoll([{ sides, value: sides }], { authoritative: s === automatic })
    }
    const [die] = automatic.dice
    const [physical] = live.dice
    const expected = die.symmetry.clone(), shown = die.mesh.quaternion
    const previous = shown.clone(), priorLive = expected.clone()
    // Measure through the last moving frame, independently of the flag
    // that tells the host when it can reveal the result.
    while (automatic._autoThrow.tracks[0].samples) {
      live.world.step()
      automatic._stepPhysics(1 / 60)
      expected.copy(physical.body.rotation()).normalize().multiply(die.symmetry)
      if (againstWall) {
        // A residual tilt can only be removed while Rapier is still moving.
        assert.ok(previous.angleTo(shown) <= 2 * priorLive.angleTo(expected) + 1e-6)
      } else {
        const p = physical.body.translation()
        assert.equal(die.mesh.position.x, p.x)
        assert.equal(die.mesh.position.z, p.z)
        assert.ok(expected.angleTo(shown) < 1e-6, `d${sides} deviated from the live rotation`)
      }
      previous.copy(shown)
      priorLive.copy(expected)
    }
    if (againstWall) assert.ok(expected.angleTo(shown) > 0.3, "expected a tilted physical landing")
    assert.deepEqual(automatic.readLandedValues(), [sides])
    step(automatic, 0.5)
    assert.ok(previous.equals(shown))
    assertSupportedVisibleDice(automatic)
  } finally {
    automatic.dispose()
    live.dispose()
  }
}

test("unobstructed automatic dice follow the live Rapier rotations through the last moving frame", () => {
  for (const sides of [4, 6, 8, 10, 12, 20]) compareLiveThrow(sides, false)
})

test("a tilted d10 at the wall finishes correcting during the roll without a second movement", () => {
  compareLiveThrow(10, true)
})

test("changing server values preserves every sampled pose and the same inter-die collisions", () => {
  function throwHand(high) {
    return withRandomSeed(464, () => {
      const s = scene()
      try {
        const entries = [4, 6, 8, 10, 12, 20, 100].map(sides => ({ sides, value: high ? sides : 1 }))
        const contacts = []
        const advance = s.world.step.bind(s.world)
        let frame = 0
        s.world.step = () => {
          advance()
          frame++
          for (const [i, die] of s.dice.entries()) {
            s.world.contactPairsWith(die.body.collider(0), other => {
              const j = s.dice.findIndex(d => d.body.handle === other.parent().handle)
              if (j > i) contacts.push([frame, i, j])
            })
          }
        }
        s.spawnRoll(entries, { authoritative: true })
        assert.ok(contacts.length > 0)
        const samples = s._autoThrow.tracks.map(track => track.samples)
        const steps = frame
        s.onSettled = () => assert.deepEqual(s.readLandedValues(), entries.map(d => d.value))
        for (let i = 0; i < 300 && !s._settleReported; i++) step(s, 1 / 60)
        assert.ok(s._settleReported)
        assert.equal(frame, steps, "replay must not run a second simulation")
        return { contacts, samples }
      } finally { s.dispose() }
    })
  }
  const high = throwHand(true), low = throwHand(false)
  assert.deepEqual(high.contacts, low.contacts)
  high.samples.forEach((poses, i) => assert.ok(poses.every((v, j) => v === low.samples[i][j])))
})

test("an early server correction or a new manual roll cancels the previous automatic throw", () => {
  withRandomSeed(74, () => {
    const s = scene()
    try {
      const entries = [{ sides: 4, value: 3 }, { sides: 100, value: 17 }]
      const reports = []
      s.onSettled = () => reports.push(s.readLandedValues())
      s.spawnRoll(entries, { authoritative: true })
      step(s, 0.3)
      assert.ok(s.updateResult([{ sides: 4, value: 2, kept: false }, { sides: 100, value: 83 }]))
      assert.equal(s._autoThrow, null)
      step(s)
      assert.deepEqual(s.readLandedValues(), [2, 83])
      assertSupportedVisibleDice(s)
      s.spawnRoll(entries, { authoritative: true })
      step(s, 0.3)
      s.spawnRoll([{ sides: 6, value: 1 }], { manual: true, authoritative: false })
      assert.equal(s._autoThrow, null)
      assert.ok(s._cup && s.dice[0].body.isDynamic())
      s.dice[0].body.setRotation = () => assert.fail("forced physical pose")
      step(s, 0.8)
      assert.deepEqual(reports, [])
      s.releaseCup()
      step(s, 6)
      assert.deepEqual(reports, [s.readLandedValues()])
      assert.equal(reports[0].length, 1)
    } finally { s.dispose() }
  })
})

test("percentiles display every value and commit one logical result in hand order", () => {
  withRandomSeed(902, () => {
    const s = scene()
    try {
      s._present = () => assert.fail("unexpected percentile flip")
      for (let base = 0; base < 100; base += 10) {
        const entries = Array.from({ length: 10 }, (_, i) => ({ sides: 100, value: base + i + 1 }))
        entries.splice(5, 0, { sides: 10, value: 10 })
        s.spawnRoll(entries, { authoritative: true })
        assert.equal(s.dice.length, 21)
        step(s)
        assert.deepEqual(s.readLandedValues(), entries.map(d => d.value))
        const poses = s.dice.map(d => d.mesh.quaternion.clone())
        const commit = entries.map((d, i) => ({ ...d, kept: i !== 0 }))
        assert.ok(s.updateResult(commit))
        assert.ok(s.dice.every((d, i) => d.mesh.quaternion.equals(poses[i]) && d.kept === (i > 1)))
        assert.ok(s.updateResult(commit.map(d => d.sides === 100 ? { ...d, value: 100 } : d)))
        assert.deepEqual(s.readLandedValues(), entries.map(d => d.sides))
        assert.equal(s.updateResult([{ sides: 100, value: 0 }, ...entries.slice(1)]), false)
      }
    } finally { s.dispose() }
  })
})

for (const count of [6, 30, 100]) {
  test(`real physics keeps ${count} mixed authoritative dice supported, distinct and visible`, () => {
    withRandomSeed(42 + count, () => {
      const s = scene()
      try {
        const sides = [4, 6, 8, 10, 12, 20]
        const dice = Array.from({ length: count }, (_, i) => ({ sides: sides[i % 6], value: i % sides[i % 6] + 1 }))
        let settled = 0
        s.onSettled = () => settled++
        s._present = () => assert.fail("unexpected presentation")
        s.spawnRoll(dice, { authoritative: true })
        for (const die of s.dice) {
          assert.ok(die.body.translation().y >= 5.6 && die.body.translation().y <= 6.3)
          assert.ok(die.body.isCcdEnabled())
        }
        for (let frame = 0; frame < 282 && !settled; frame++) {
          s._stepPhysics(1 / 60)
          s._syncMeshes(1 / 60, true)
        }
        assert.equal(settled, 1)
        assertSupportedVisibleDice(s)
        for (const die of s.dice) {
          const direction = die.sides === 4 ? -1 : 1
          const actual = die.faces.reduce((best, face) => {
            const alignment = face.normal.clone().applyQuaternion(die.mesh.quaternion).y * direction
            return !best || alignment > best.alignment ? { value: face.value, alignment } : best
          }, null)
          assert.equal(actual.value, die.value)
          assert.ok(actual.alignment > 0.99999)
        }
        // Framing must adapt without moving committed dice or changing faces.
        for (const [width, height] of [[980, 240], [240, 440], [1200, 160]]) {
          s.canvas.clientWidth = width; s.canvas.clientHeight = height
          s.resize()
          assertSupportedVisibleDice(s)
        }
        step(s, 0.2)
        assert.equal(settled, 1)
      } finally { s.dispose() }
    })
  })
}

test("real physics mode reads outward top normals and remains bounded at low frame rates", () => {
  withRandomSeed(123, () => {
    const s = scene()
    try {
      s.spawnRoll([4, 6, 8, 10, 12, 20].map(sides => ({ sides, value: 1 })))
      step(s, 4.7, 1 / 10)
      assertSupportedVisibleDice(s)
      const expected = s.dice.map(die => die.faces.reduce((best, face) => {
        const score = face.normal.clone().applyQuaternion(die.mesh.quaternion).y * (die.readDown ? -1 : 1)
        return !best || score > best.score ? { value: face.value, score } : best
      }, null).value)
      assert.deepEqual(s.readLandedValues(), expected)
      assert.ok(s.dice.every(die => die.finalQuaternion === null && die.age < 4.7))
    } finally { s.dispose() }
  })
})

test("idle dice rest on the floor and dropped dice stay dim after theme changes", () => {
  const s = scene()
  try {
    s.spawnIdle()
    for (const die of s.dice) {
      die.mesh.updateMatrixWorld(true)
      assert.ok(Math.abs(new THREE.Box3().setFromObject(die.mesh, true).min.y + 1.198) < 1e-6)
    }
    s.spawnRoll([{ sides: 6, value: 6, kept: false }, { sides: 20, value: 20, kept: true }], { authoritative: true })
    for (const theme of [null, "frost"]) {
      if (theme) s.setTheme(theme)
      assert.ok(s.dice[0].mesh.material.every(material => material.opacity === 0.35 && !material.depthWrite))
      assert.ok(s.dice[1].mesh.material.every(material => material.opacity === 1 && material.depthWrite))
      assert.equal(s.dice[0].mesh.userData.kept, false)
      assert.equal(s.dice[1].mesh.userData.kept, true)
    }
  } finally { s.dispose() }
})

test("committed physics results correct kept flags or fallback faces without another settle", () => {
  withRandomSeed(7, () => {
    const s = scene()
    try {
      let reports = 0
      s.onSettled = () => reports++
      s.spawnRoll([{ sides: 20, value: 1, kept: true }, { sides: 20, value: 1, kept: false }])
      step(s)
      assert.equal(reports, 1)
      const actual = s.readLandedValues()
      const poses = s.dice.map(die => die.mesh.quaternion.clone())
      assert.equal(s.updateResult(actual.map((value, i) => ({ sides: 20, value, kept: i === 1 }))), true)
      assert.equal(s.dice[0].mesh.material[0].opacity, 0.35)
      assert.equal(s.dice[1].mesh.material[0].opacity, 1)
      assert.ok(s.dice.every((die, i) => die.mesh.quaternion.equals(poses[i])))
      const fallback = actual.map(value => value === 20 ? 1 : 20)
      assert.equal(s.updateResult(fallback.map(value => ({ sides: 20, value }))), true)
      assertSupportedVisibleDice(s)
      assert.deepEqual(s.readLandedValues(), fallback)
      step(s, 0.2)
      assert.equal(reports, 1)
    } finally { s.dispose() }
  })
})

function shake(s, seconds) {
  // Reverse a fast gesture periodically, including its vertical component.
  for (let frame = 0; frame < seconds * 60; frame++) {
    if (frame % 4 === 0) s.moveCup({
      x: 0.48 * Math.sin(frame * 0.31), y: 0.24 * Math.cos(frame * 0.37),
      vx: 4 * Math.cos(frame * 0.31), vy: -4 * Math.sin(frame * 0.37)
    })
    s._stepPhysics(1 / 60)
    s._syncMeshes(1 / 60)
    assert.ok(s._cup?.lid?.isEnabled())
    const { position, quaternion } = s._cup.group
    const inverse = quaternion.clone().invert()
    const vertex = new THREE.Vector3()
    for (const die of s.dice) {
      assert.equal(die.settled, false)
      assert.ok(die.body.isCcdEnabled())
      const speed = vertex.copy(die.body.linvel()).length()
      assert.ok(speed <= 12.00001)
      // Check the whole hull against the tapered wall, not just its centre.
      const vertices = die.mesh.geometry.attributes.position
      for (let i = 0; i < vertices.count; i++) {
        vertex.fromBufferAttribute(vertices, i).multiply(die.mesh.scale)
          .applyQuaternion(die.mesh.quaternion).add(die.mesh.position)
          .sub(position).applyQuaternion(inverse)
        assert.ok(Math.abs(vertex.y) <= 1.91, "through the bottom or lid")
        const radius = 1.98 + (vertex.y + 1.88) * 0.21 / 3.76
        assert.ok(Math.hypot(vertex.x, vertex.z) < radius + 0.035, "through a cup seam")
      }
    }
  }
}

test("the sealed cup travels across the mat, mixing the dice independently of its tilt", () => {
  withRandomSeed(518, () => {
    const s = scene()
    try {
      s.spawnRoll([{ sides: 6, value: 1 }], { manual: true })
      step(s, 1.4)
      const { group } = s._cup
      const die = s.dice[0]
      const path = new THREE.Box3()
      const previous = die.mesh.quaternion.clone().normalize()
      const local = new THREE.Quaternion(), upright = new THREE.Quaternion()
      let turns = 0, tilt = 0
      for (let frame = 0; frame < 90; frame++) {
        const phase = frame * Math.PI * 2 * 2.35 / 60
        s.moveCup({ x: Math.sin(phase) * 0.32, y: Math.cos(phase) * 0.23,
          vx: Math.cos(phase) * 4.7, vy: -Math.sin(phase) * 3.39 })
        step(s, 1 / 60)
        path.expandByPoint(group.position)
        tilt = Math.max(tilt, group.quaternion.angleTo(upright))
        // Measure the rotation relative to the moving cup, in its own frame.
        local.copy(group.quaternion).invert().multiply(die.mesh.quaternion).normalize()
        turns += previous.angleTo(local) / (Math.PI * 2)
        previous.copy(local)
      }
      const span = path.getSize(new THREE.Vector3())
      assert.ok(span.x > 2.8 && span.z > 1.6)
      assert.ok(tilt > Math.PI / 6)
      assert.ok(turns > 1.5)
      assert.ok(s._cup.lid.isEnabled())
      assert.ok(s._trayWalls.every(wall => !wall.isEnabled()))
      s.clear()
      assert.ok(s._trayWalls.every(wall => wall.isEnabled()))
    } finally { s.dispose() }
  })
})

test("a wide sweep keeps the rim in frame and the lid on until safely inside the tray", () => {
  withRandomSeed(56, () => {
    const s = scene(720, 260)
    try {
      const entries = Array.from({ length: 8 }, () => ({ sides: 6, value: 1 }))
      const point = new THREE.Vector3()
      for (const sign of [-1, 1]) {
        s.spawnRoll(entries, { manual: true })
        const cup = s._cup
        const motion = { x: 0.55 * sign, y: 0.43 * sign, vx: 5 * sign, vy: 5 * sign }
        s.moveCup(motion)
        step(s, 0.6)
        assert.ok(Math.abs(cup.group.position.x) > 4.1)
        cup.group.updateMatrixWorld(true)
        for (const mesh of cup.group.children) {
          const vertices = mesh.geometry.attributes.position
          for (let i = 0; i < vertices.count; i++) {
            point.fromBufferAttribute(vertices, i).applyMatrix4(mesh.matrixWorld).project(s.camera)
            assert.ok(Math.abs(point.x) <= 1 && Math.abs(point.y) <= 1)
          }
        }
        s.releaseCup(motion)
        for (let i = 0; i < 180; i++) {
          step(s, 1 / 60)
          if (cup.lid) {
            assert.ok(s._trayWalls.every(wall => !wall.isEnabled()))
            continue
          }
          assert.ok(s._trayWalls.every(wall => wall.isEnabled()))
          for (const die of s.dice) {
            const { x, y, z } = die.body.translation()
            assert.ok(Math.abs(x) < 4.1 && Math.abs(z) < 4.1 && y > -1.2)
          }
        }
        assert.equal(cup.lid, null)
        assert.ok(s.dice.every(d => d.poured))
      }
    } finally { s.dispose() }
  })
})

test("a d20 rocking freely after a rail impact can settle without another launch", () => {
  const s = scene()
  try {
    withRandomSeed(74146, () => {
      s.spawnRoll([{ sides: 20, value: 1 }], { manual: true })
      step(s, 85 / 60)
      s.releaseCup()
      step(s, 5.35)
      const [d] = s.dice
      assert.ok(d.settled && d.poured && !d.finalQuaternion)
      assert.ok(d.faces.some(f => f.normal.clone().applyQuaternion(d.mesh.quaternion).y > 0.997))
      assertSupportedVisibleDice(s)
    })
  } finally { s.dispose() }
})

test("a late frame at the manual deadline lets Rapier finish the last bounce", () => {
  const s = scene()
  try {
    withRandomSeed(12, () => {
      s.spawnRoll([{ sides: 12, value: 1 }], { manual: true })
      const [d] = s.dice
      d.body.setRotation = () => assert.fail("forced final face")
      const reports = []
      s.onSettled = () => reports.push(s.readLandedValues())
      s.releaseCup()
      for (let frame = 0; frame < 135 && s._cup; frame++) step(s, 1 / 60)
      assert.equal(s._cup, null)
      assert.equal(d.settled, false)
      const before = d.mesh.quaternion.clone()
      // Model a delayed render while the die is still tumbling.
      s._manualElapsed = 5.34
      step(s, 1 / 60)
      assert.equal(reports.length, 1)
      assert.ok(before.angleTo(d.mesh.quaternion) > 0.1)
      const face = d.faces.find(f => f.value === reports[0][0])
      assert.ok(face.normal.clone().applyQuaternion(d.mesh.quaternion).y > 0.997)
      assertSupportedVisibleDice(s)
    })
  } finally { s.dispose() }
})

// Use the same release path as the button. This seeded sample checks for
// regressions in both the physical motion and the distribution of readings.
for (const sides of [4, 6, 20]) {
  test(`d${sides} button throws tumble outside the cup without favouring the starting face`, () => {
    withRandomSeed(9001 + sides, () => {
      const s = scene()
      try {
        const trials = 240
        const histogram = Array(sides).fill(0)
        let repeats = 0, turns = 0, multiple = 0
        const q = new THREE.Quaternion()
        for (let trial = 0; trial < trials; trial++) {
          s.spawnRoll([{ sides, value: 1 }], { manual: true, authoritative: false })
          const die = s.dice[0]
          die.body.setRotation = () => assert.fail("forced physical pose")
          step(s, 1.4)
          const [start] = s.readLandedValues()
          const previous = die.mesh.quaternion.clone().normalize()
          let outside = 0
          s.releaseCup()
          for (let frame = 0; frame < 330 && !die.settled; frame++) {
            step(s, 1 / 60)
            // Integrate short arcs on the real rigid body. Counting the net
            // angle alone loses complete turns and quaternion sign changes.
            q.copy(die.body.rotation()).normalize()
            if (die.poured) outside += previous.angleTo(q) / (Math.PI * 2)
            previous.copy(q)
          }
          assert.ok(die.poured && die.settled)
          const [face] = s.readLandedValues()
          const normal = die.faces.find(f => f.value === face).normal.clone().applyQuaternion(q)
          assert.ok(normal.y * (die.readDown ? -1 : 1) > 0.99, `cocked d${sides} on throw ${trial}`)
          histogram[face - 1]++
          if (start === face) repeats++
          if (outside >= 2) multiple++
          turns += outside
        }
        assert.ok(turns / trials > 3, `mean outside turns: ${turns / trials}`)
        assert.ok(multiple >= trials * 0.9, `only ${multiple} throws reached two turns`)
        const expected = trials / sides
        const sigma = Math.sqrt(expected * (1 - 1 / sides))
        assert.ok(Math.abs(repeats - expected) < 4 * sigma, `${repeats} repeats in ${trials} throws`)
        assert.ok(histogram.every(count => count > 0))
        const chi2 = histogram.reduce((sum, n) => sum + (n - expected) ** 2 / expected, 0)
        const df = sides - 1
        assert.ok(chi2 < df + 5 * Math.sqrt(2 * df), `unbalanced faces: ${histogram}`)
      } finally { s.dispose() }
    })
  })
}

for (const authoritative of [false, true]) {
  test(`8d6 in a moving Rapier cup, authoritative=${authoritative}`, () => {
    withRandomSeed(65, () => {
      const s = scene()
      try {
        const baseBodies = s.world.bodies.len(), baseColliders = s.world.colliders.len()
        const entries = Array.from({ length: 8 }, (_, i) => ({ sides: 6, value: 1 + i % 6 }))
        const reports = []
        s.onSettled = () => reports.push(s.readLandedValues())
        s.spawnRoll(entries, { manual: true, authoritative })
        const bodies = s.dice.map(d => d.body)
        const cup = s._cup
        assert.equal(cup.body.isKinematic(), true)
        assert.equal(cup.body.numColliders(), 22)
        assert.equal(s.world.bodies.len(), baseBodies + 9)
        assert.equal(s.dice[0].mesh.geometry, s.dice[7].mesh.geometry)
        assert.equal(s.dice[0].mesh.material[0].map, s.dice[7].mesh.material[0].map)
        assert.notEqual(s.dice[0].mesh.material[0], s.dice[7].mesh.material[0])
        const rotations = []
        bodies.forEach(body => {
          const setRotation = body.setRotation.bind(body)
          body.setRotation = (q, wake) => { rotations.push(q); setRotation(q, wake) }
        })
        step(s, 5) // the ordinary settle cap must not fire in the cup
        shake(s, 1.7)
        assert.deepEqual(reports, [])
        s.setTheme("forest")
        assert.equal(s._cup, cup)
        s.releaseCup({ vx: 4, vy: 1 })
        s.releaseCup({ vx: -1, vy: -2 })
        step(s, 0.35)
        assert.equal(cup.lid, null)
        assert.ok(s._trayWalls.every(wall => wall.isEnabled()))
        assert.deepEqual(reports, [])
        const last = bodies.map(body => new THREE.Quaternion().copy(body.rotation()).normalize())
        const q = new THREE.Quaternion()
        let turns = 0
        for (let frame = 0; frame < 360 && !reports.length; frame++) {
          step(s, 1 / 60)
          s.dice.forEach((die, i) => {
            q.copy(die.body.rotation()).normalize()
            if (die.poured && !die.settled) turns += last[i].angleTo(q) / (Math.PI * 2)
            last[i].copy(q)
          })
        }
        assert.ok(turns / bodies.length > 2.2, "flick lost its spin at the rim")
        assert.equal(s._cup, null)
        assert.equal(s.world.bodies.len(), baseBodies + 8)
        assert.equal(s.world.colliders.len(), baseColliders + 8)
        assert.equal(reports.length, 1)
        assert.equal(rotations.length, authoritative ? 8 : 0)
        if (authoritative) {
          assert.deepEqual(reports[0], entries.map(entry => entry.value))
          assertSupportedVisibleDice(s)
        } else {
          assert.notDeepEqual(reports[0], entries.map(entry => entry.value))
        }
        s.dice.forEach((die, i) => {
          assert.ok(die.poured)
          assert.equal(die.body, bodies[i])
          const face = die.faces.find(f => f.value === reports[0][i])
          assert.ok(face.normal.clone().applyQuaternion(die.mesh.quaternion).y > 0.99)
          assert.ok(Math.abs(die.mesh.position.y + s._support(die.mesh).minY + 1.198) < 1e-5)
        })
        s.clear()
        assert.equal(s.world.bodies.len(), baseBodies)
        assert.equal(s.world.colliders.len(), baseColliders)
      } finally { s.dispose() }
    })
  })
}

test("manual d4 through d20 ignore requested values in physical mode, even after result confirmation", () => {
  function throwDice(high) {
    return withRandomSeed(28, () => {
      const s = scene()
      try {
        const entries = [4, 6, 8, 10, 12, 20].map(sides => ({ sides, value: high ? sides : 1 }))
        s.spawnRoll(entries, { manual: true })
        s.releaseCup()
        step(s, 7)
        const poses = s.dice.map(d => d.mesh.quaternion.clone())
        const values = s.readLandedValues()
        assert.ok(s.dice.every(d => d.settled && d.finalQuaternion === null))
        assert.ok(s.updateResult(entries.map(({ sides }, i) => ({ sides, value: values[i], kept: i !== 0 }))))
        s.dice.forEach((die, i) => {
          assert.equal(die.finalQuaternion, null)
          assert.ok(poses[i].equals(die.mesh.quaternion))
          const heights = die.faces.map(f => f.normal.clone().applyQuaternion(poses[i]).y)
          const extreme = i === 0 ? Math.min(...heights) : Math.max(...heights)
          assert.equal(values[i], die.faces[heights.indexOf(extreme)].value)
        })
        return values
      } finally { s.dispose() }
    })
  }
  assert.deepEqual(throwDice(false), throwDice(true))
})

test("dense mixed loads stay contained, and replacement rolls dispose the cup and shared maps once", () => {
  withRandomSeed(121, () => {
    const s = scene()
    try {
      const fixed = s.world.bodies.len()
      const entries = Array.from({ length: 100 }, (_, i) => ({ sides: [4, 6, 8, 10, 12, 20][i % 6], value: 1 }))
      s.spawnRoll(entries, { manual: true, authoritative: true })
      const maps = new Set(s.dice.flatMap(d => d.mesh.material.map(m => m.map)))
      assert.equal(maps.size, 60)
      let disposed = 0
      for (const map of maps) map.addEventListener("dispose", () => disposed++)
      shake(s, 1.6)
      const cup = s._cup
      s.spawnRoll([{ sides: 4, value: 3 }], { authoritative: true })
      assert.equal(disposed, 60)
      assert.equal(cup.group.parent, null)
      assert.equal(s._cup, null)
      assert.equal(s.world.bodies.len(), fixed + 1)
      assert.equal(s._fixedDt, 1 / 60)
      step(s)
      assert.deepEqual(s.readLandedValues(), [3])
      s.spawnRoll(entries, { manual: true, authoritative: true })
      s.releaseCup()
      step(s, 7)
      assert.equal(s._cup, null)
      assertSupportedVisibleDice(s)
    } finally { s.dispose() }
  })
})

test("the final presentation stays above the floor and completes before acknowledging an authoritative roll", () => {
  withRandomSeed(10, () => {
    const s = scene()
    try {
      const entries = [4, 6, 8, 10, 12, 20].map(sides => ({ sides, value: sides }))
      let reports = 0, frames = 0
      s.onSettled = () => {
        assert.ok(s.dice.every(d => d.settled && !d.presentation))
        reports++
      }
      s.spawnRoll(entries, { manual: true, authoritative: true })
      s.releaseCup()
      for (let frame = 0; frame < 360 && !reports; frame++) {
        s._stepPhysics(1 / 60)
        s._syncMeshes(1 / 60, true)
        for (const d of s.dice) {
          if (!d.presentation) continue
          assert.ok(d.mesh.position.y + s._support(d.mesh).minY >= -1.199)
          assert.equal(reports, 0)
          frames++
        }
      }
      assert.ok(frames >= 60)
      assert.equal(reports, 1)
      assert.deepEqual(s.readLandedValues(), entries.map(e => e.value))
      assertSupportedVisibleDice(s)
    } finally { s.dispose() }
  })
})

for (const [size, fps] of [[8, 12], [8, 24], [30, 60], [100, 60]]) {
  test(`${size} mixed physical dice clear the rim and rest before the host's deadline at ${fps} fps`, () => {
    withRandomSeed(146, () => {
      const s = scene()
      try {
        const entries = Array.from({ length: size }, (_, i) => ({ sides: [4, 6, 8, 10, 12, 20][i % 6], value: 1 }))
        let reports = 0
        s.onSettled = () => reports++
        s.spawnRoll(entries, { manual: true, authoritative: false })
        shake(s, 1.1)
        s.releaseCup({ vx: 4, vy: 1 })
        step(s, 5.5, 1 / fps)
        assert.equal(reports, 1)
        assert.equal(s._cup, null)
        const values = s.readLandedValues()
        assert.equal(values.length, entries.length)
        s.dice.forEach((die, i) => {
          assert.ok(die.poured)
          assert.equal(die.finalQuaternion, null)
          const face = die.faces.find(f => f.value === values[i])
          const y = face.normal.clone().applyQuaternion(die.mesh.quaternion).y
          assert.ok(y * (die.readDown ? -1 : 1) > 0.99, `d${die.sides} is cocked`)
          assert.ok(Math.abs(die.mesh.position.y + s._support(die.mesh).minY + 1.198) < 1e-5)
        })
      } finally { s.dispose() }
    })
  })
}
