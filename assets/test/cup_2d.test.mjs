import test from "node:test"
import assert from "node:assert/strict"
import { CanvasCup, trayLayout } from "../src/cup_2d.js"
import { stubContext } from "./canvas_stub.mjs"
import { manualTimeout, STILL } from "../src/cup_controls.js"

globalThis.window = { devicePixelRatio: 3 }
globalThis.document = {
  createElement: () => ({ getContext: stubContext, setAttribute() {}, remove() {} })
}

function cup(count) {
  const stage = { clientWidth: 320, clientHeight: 160, appendChild() {} }
  const dice = Array.from({ length: count }, (_, i) => ({
    sides: 6, kept: true, displayValue: i % 6 + 1
  }))
  return new CanvasCup(stage, dice, () => ({}), () => 1, false)
}

test("missing and explicitly disabled manual timeouts remain distinct", () => {
  assert.equal(manualTimeout({}), 30000)
  assert.equal(manualTimeout({ manual_timeout_ms: null }), 0)
  assert.equal(manualTimeout({ manual_timeout_ms: 0 }), 0)
  assert.equal(manualTimeout({ manual_timeout_ms: 1234 }), 1234)
  assert.equal(manualTimeout({ manual_timeout_ms: -2 }), 30000)
})

test("2D cup shake keeps every die inside the mouth before a single release", () => {
  const c = cup(8)
  try {
    assert.equal(c.dice.length, 8)
    assert.equal(c.canvas.width, 640)
    for (let i = 0; i < 720; i++) {
      if (i % 5 === 0) c.move({ x: Math.sin(i), y: 0, vx: Math.sin(i) * 5, vy: Math.cos(i) * 5 })
      c.step(1 / 120)
      for (const d of c.dice) assert.ok(Math.hypot(d.x, d.y) + c.r <= 1.00001)
    }
    assert.equal(c.age, 0)
    assert.equal(c.inTray, false)
    c.release(STILL)
    const direction = c.direction
    c.release({ ...STILL, vx: -1 })
    assert.equal(c.direction, direction)
    for (let i = 0; i < 60; i++) c.step(1 / 120)
    assert.ok(c.inTray)
    assert.ok(c.dice.some(d => d.z > 0 && Math.abs(d.spin) > 0))
    c.stage.clientWidth = 240
    c.resize()
    for (let i = 0; i < 260; i++) {
      c.step(1 / 120)
      for (const d of c.dice) {
        const extent = c.diameter() * 0.62
        assert.ok(d.x >= extent && d.x <= c.w - extent)
        assert.ok(d.y - d.z >= extent && d.y <= c.h - extent)
      }
    }
    assert.equal(c.tick(performance.now()), true)
  } finally { c.dispose() }
  assert.equal(c.canvas.width, 0)
  assert.equal(c.leather.height, 0)
})

test("the 2D cup tracks both axes, even in a short tray, and responds to vertical shaking", () => {
  const c = cup(8)
  try {
    const poses = []
    let turns = 0
    for (const dir of [-1, 1, -1, 1]) {
      c.move({ x: dir * 0.42, y: dir * 0.38, vx: 0, vy: dir * 5 })
      for (let i = 0; i < 30; i++) {
        const before = c.dice[0].angle
        c.step(1 / 120)
        turns += Math.abs(c.dice[0].angle - before) / (Math.PI * 2)
        for (const d of c.dice) assert.ok(Math.hypot(d.x, d.y) + c.r <= 1.00001)
      }
      poses.push(c.pose())
    }
    assert.ok(poses[1].x - poses[0].x > c.w * 0.55)
    assert.ok(poses[1].y - poses[0].y > c.h * 0.45)
    assert.ok(poses[1].tilt - poses[0].tilt > 1.5)
    assert.ok(turns > 1.4)
    assert.equal(c.released, false)
  } finally { c.dispose() }
})

test("button and flick give the 2D dice several real turns before the final reveal", t => {
  let seed = 25
  t.mock.method(Math, "random", () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  })
  for (const count of [1, 8, 30, 100]) {
    for (const gesture of [STILL, { x: 0.3, y: 0.25, vx: 4, vy: 2 }]) {
      const c = cup(count)
      try {
        c.release(gesture)
        const rotations = new Array(count).fill(0)
        const last = c.dice.map(d => d.angle)
        for (let frame = 0; frame < 240; frame++) {
          c.step(1 / 120)
          if (!c.inTray) continue
          c.dice.forEach((d, i) => {
            rotations[i] += Math.abs(d.angle - last[i]) / (Math.PI * 2)
            last[i] = d.angle
            assert.ok(d.x >= 0 && d.x <= c.w && d.y >= d.z && d.y <= c.h)
          })
        }
        assert.ok(rotations.reduce((a, b) => a + b) / count > 2.5, `${count} dice lost their spin`)
        assert.equal(c.tick(c.last), false)
        for (let frame = 0; frame < 80; frame++) c.step(1 / 120)
        assert.equal(c.tick(c.last), true)
      } finally { c.dispose() }
    }
  }
})

test("2D collisions exchange momentum, reflect off the boundary and lose energy", () => {
  const c = cup(2)
  try {
    c.release(STILL)
    c.age = 1
    c.spill()
    const [a, b] = c.dice
    const r = c.diameter() * 0.47
    Object.assign(a, { x: 160 - r, y: 80, vx: 100, vy: 0, z: 0, vz: 0 })
    Object.assign(b, { x: 160 + r, y: 80, vx: -100, vy: 0, z: 0, vz: 0 })
    c.step(1 / 120)
    assert.ok(a.vx < 0 && b.vx > 0)
    assert.ok(Math.abs(a.vx) < 100)
    assert.ok(b.x - a.x >= 2 * r - 1e-6)
    Object.assign(a, { x: 1, vx: -70 })
    c.step(1 / 120)
    assert.ok(a.vx > 0 && a.vx < 70)
    const speed = a.vx
    c.step(1 / 120)
    assert.ok(a.vx < speed)
  } finally { c.dispose() }
})

test("2D trays keep all final tiles inside short, narrow and dense viewports", () => {
  for (const count of [1, 2, 6, 8, 12, 30, 100]) {
    for (const [w, h] of [[220, 117], [280, 150], [360, 320], [1080, 170]]) {
      const { size, target } = trayLayout(w, h, count)
      const seen = new Set()
      for (let i = 0; i < count; i++) {
        const { x, y } = target(i)
        assert.ok(x >= size / 2 && x <= w - size / 2)
        assert.ok(y >= size / 2 && y <= h - size / 2)
        seen.add(`${x},${y}`)
      }
      assert.equal(seen.size, count)
    }
  }
})
