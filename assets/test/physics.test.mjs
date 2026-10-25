import test from "node:test"
import assert from "node:assert/strict"
import * as THREE from "three"
import RAPIER from "@dimforge/rapier3d-compat"
import { DiceScene } from "../src/scene.js"

// Real Rapier worlds and Three.js geometry. Only WebGL/canvas painting is
// substituted; browser tests exercise that layer separately.
const context = new Proxy({}, { get: () => () => {} })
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

for (const count of [6, 30, 100]) {
  test(`real physics keeps ${count} mixed authoritative dice supported, distinct and visible`, () => {
    withRandomSeed(42 + count, () => {
      const s = scene()
      try {
        const sides = [4, 6, 8, 10, 12, 20]
        const dice = Array.from({ length: count }, (_, i) => ({ sides: sides[i % 6], value: i % sides[i % 6] + 1 }))
        let settled = 0
        s.onSettled = () => settled++
        s.spawnRoll(dice, { authoritative: true })
        for (const die of s.dice) {
          assert.ok(die.body.translation().y >= 5.6 && die.body.translation().y <= 6.3)
          assert.ok(die.body.isCcdEnabled())
        }
        step(s)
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
