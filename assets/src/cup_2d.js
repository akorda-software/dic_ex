import { clamp, STILL, shakeDelta, throwPower } from "./cup_controls.js"
import { leatherWrap } from "./cup_art.js"

const POUR = 0.32
const ROLL = 2.12
const END = 2.55
const STEP = 1 / 120
const ease = t => t * t * (3 - 2 * t)
const random = () => Math.random() * 2 - 1

// Same centred, wrapping rows as the final DOM tiles. Both the diameter and
// gap adapt to short trays and large pools (including a narrow 8d6 tray).
export function trayLayout(width, height, count) {
  const available = Math.max(1, width - 16)
  const gap = Math.min(12, Math.floor(Math.min(available, height) / (Math.sqrt(count) * 7)))
  let size = 1
  for (let n = 1; n <= count; n++) {
    const rows = Math.ceil(count / n)
    const fit = Math.min((available + gap) / n, (height - 16 + gap) / rows)
    size = Math.max(size, Math.min(88, Math.floor(fit - gap)))
  }
  const pitch = size + gap
  const cols = Math.max(1, Math.floor((available + gap) / pitch))
  const rows = Math.ceil(count / cols)
  return {
    size, gap,
    target(i) {
      const row = Math.floor(i / cols)
      const length = Math.min(count - row * cols, cols)
      return { x: width / 2 + (i % cols - (length - 1) / 2) * pitch,
        y: height / 2 + (row - (rows - 1) / 2) * pitch }
    }
  }
}

// Equal-mass discs. Correct penetration before exchanging the approaching
// normal velocities. The off-axis component couples translation to spin.
function collide(dice, radius) {
  for (let i = 0; i < dice.length; i++) {
    const a = dice[i]
    for (let j = 0; j < i; j++) {
      const b = dice[j]
      const dx = a.x - b.x, dy = a.y - b.y
      const d2 = dx * dx + dy * dy
      if (d2 >= 4 * radius * radius) continue
      const length = Math.sqrt(d2)
      const nx = length ? dx / length : 1, ny = length ? dy / length : 0
      const push = radius - length / 2
      a.x += nx * push
      a.y += ny * push
      b.x -= nx * push
      b.y -= ny * push
      const closing = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny
      if (closing >= 0) continue
      const impulse = -0.8 * closing
      a.vx += nx * impulse
      a.vy += ny * impulse
      b.vx -= nx * impulse
      b.vy -= ny * impulse
      const slip = ((a.vx - b.vx) * ny - (a.vy - b.vy) * nx) / radius
      const torque = clamp(slip, -18, 18) * 0.06 * Math.min(1, -closing / (radius * 4))
      a.spin += torque
      b.spin -= torque
    }
  }
}

function contain(d, r) {
  const distance = Math.hypot(d.x, d.y)
  if (distance + r <= 1) return
  const nx = d.x / distance, ny = d.y / distance
  d.x = nx * (1 - r)
  d.y = ny * (1 - r)
  const impact = Math.max(0, d.vx * nx + d.vy * ny)
  d.vx -= nx * impact * 1.58
  d.vy -= ny * impact * 1.58
}

function reflect(d, axis, velocity, limit, r) {
  if (d[axis] < r || d[axis] > limit - r) {
    // The margin changes as the die grows.
    // A receding die touching that margin must not reverse on every step.
    const approaching = d[axis] < r ? d[velocity] < 0 : d[velocity] > 0
    d[axis] = clamp(d[axis], r, limit - r)
    if (approaching) {
      if (Math.abs(d[velocity]) > r) d.spin *= -0.94
      d[velocity] *= -0.73
    }
  }
}

// Render the dark interior first, then clip to the mouth. The curved front
// panel and its brass lip occlude the bottom of the dice as the cup tilts.
function drawCup(ctx, leather, loaded) {
  const brass = ctx.createLinearGradient(-1, 0, 1, 0)
  for (const [at, color] of [[0, "#733e1b"], [0.2, "#ffe4a0"], [0.43, "#c28236"],
    [0.7, "#ffda84"], [0.97, "#713512"], [1, "#e29c3e"]]) brass.addColorStop(at, color)
  const oval = (y, rx, ry) => {
    ctx.beginPath()
    ctx.ellipse(0, y, rx, ry, 0, 0, Math.PI * 2)
  }
  oval(0.87, 0.81, 0.36)
  ctx.fillStyle = brass
  ctx.fill()
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(-1, -0.55)
  ctx.lineTo(-0.805, 0.88)
  ctx.bezierCurveTo(-0.75, 1.27, 0.75, 1.27, 0.805, 0.88)
  ctx.lineTo(1, -0.55)
  ctx.closePath()
  ctx.clip()
  ctx.drawImage(leather, 256, 0, 512, 256, -1, -0.28, 2, 1.51)
  const shade = ctx.createLinearGradient(-1, 0, 1, 0)
  shade.addColorStop(0, "#2c0f0af0")
  shade.addColorStop(0.4, "#ffe0a220")
  shade.addColorStop(1, "#14050eee")
  ctx.fillStyle = shade
  ctx.fillRect(-1, -0.55, 2, 2)
  ctx.restore()
  oval(-0.5, 1.02, 0.66)
  ctx.fillStyle = "#622e1a"
  ctx.fill()
  oval(-0.57, 1.03, 0.66)
  ctx.fillStyle = brass
  ctx.fill()
  oval(-0.57, 0.93, 0.566)
  const felt = ctx.createLinearGradient(0, -1.1, 0, 0)
  felt.addColorStop(0, "#160e19")
  felt.addColorStop(1, "#462326")
  ctx.fillStyle = felt
  ctx.fill()
  ctx.save()
  ctx.clip()
  loaded()
  ctx.restore()
}

export class CanvasCup {
  constructor(stage, entries, face, randomFace, reduced) {
    this.stage = stage
    this.canvas = document.createElement("canvas")
    this.canvas.className = "dicex-cup-canvas"
    this.canvas.setAttribute("aria-hidden", "true")
    stage.appendChild(this.canvas)
    this.ctx = this.canvas.getContext("2d")
    this.leather = leatherWrap()
    this.face = face
    this.randomFace = randomFace
    this.reduced = reduced
    this.motion = STILL
    this.age = 0
    this.released = false
    this.inTray = false
    this.last = null
    this.awake = 0
    this.direction = 1
    this.swing = 0
    this.grip = 0
    this.x = this.y = this.tilt = 0
    const cols = Math.ceil(Math.sqrt(entries.length))
    const rows = Math.ceil(entries.length / cols)
    this.r = Math.min(0.55, 0.88 / (1 + Math.hypot(cols - 1, rows - 1)))
    this.dice = entries.map((entry, i) => ({
      entry, x: (2 * (i % cols) + 1 - cols) * this.r,
      y: (2 * Math.floor(i / cols) + 1 - rows) * this.r,
      vx: 0, vy: 0, spin: 0, angle: random() * 0.4,
      value: randomFace(entry), flip: 0
    }))
    this.resize()
  }

  resize() {
    const w = Math.max(1, this.stage.clientWidth), h = Math.max(1, this.stage.clientHeight)
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    if (w !== this.w || h !== this.h || ratio !== this.ratio) {
      if (this.inTray) {
        for (const d of this.dice) {
          d.x *= w / this.w
          d.y *= h / this.h
        }
      }
      this.w = w
      this.h = h
      this.ratio = ratio
      this.canvas.width = Math.round(w * ratio)
      this.canvas.height = Math.round(h * ratio)
      this.idleSize = Math.min(116, w * 0.32, Math.max(26, (h - 52) * 0.355))
      this.dragSize = Math.min(this.idleSize * 0.8, w * 0.2, h * 0.18)
      this.layout = trayLayout(w, h, this.dice.length)
      this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    }
    this.draw()
  }

  get size() {
    return this.idleSize + (this.dragSize - this.idleSize) * this.grip
  }

  move(motion) {
    if (this.released || this.reduced) return
    const previous = this.motion
    this.swing = Math.min(1, this.swing + shakeDelta(previous, motion))
    this.motion = motion
    this.awake = 1.1
    const dx = previous.vx - motion.vx, dy = previous.vy - motion.vy
    for (const d of this.dice) {
      d.vx = clamp(d.vx + dx * 2.2, -10, 10)
      d.vy = clamp(d.vy + dy * 2.2, -10, 10)
      d.spin = clamp(d.spin + (dy - dx) * 2.6, -22, 22)
    }
  }

  release(gesture = STILL) {
    if (this.released) return
    this.released = true
    this.power = throwPower(gesture, this.swing)
    this.motion = gesture
    this.direction = Math.abs(this.x) > 0.14 ? -Math.sign(this.x) : Math.sign(gesture.vx) || 1
    this.last = performance.now()
    this.awake = 0
  }

  pose() {
    const t = ease(clamp(this.age / POUR, 0, 1))
    return {
      x: this.w * (0.5 + this.x * (1 - 0.4 * t)) - t * this.size * 0.44 * this.direction,
      y: this.h * (0.5 + this.y * (1 - 0.6 * t)) - 23 * (1 - this.grip) * (1 - t),
      tilt: this.tilt * (1 - t) + this.direction * t * 2.08
    }
  }

  spill() {
    const { x, y, tilt } = this.pose()
    this.inTray = true
    const speed = Math.max(this.layout.size * 3, Math.min(this.w, this.h) * 0.72) * (1 + this.power * 0.38)
    for (const d of this.dice) {
      const u = d.x * 0.89, v = -0.57 + d.y * 0.55
      d.x = x + (u * Math.cos(tilt) - v * Math.sin(tilt)) * this.size
      d.y = y + (u * Math.sin(tilt) + v * Math.cos(tilt)) * this.size
      d.vx = (this.direction * 1.75 + random() * 1.15 + this.motion.vx * 0.2) * speed
      d.vy = (random() * 1.8 + this.motion.vy * 0.28 - this.y) * speed
      d.z = 0
      d.vz = this.layout.size * (2.65 + random() * 0.5 + this.power * 0.5)
      d.spin = (Math.random() < 0.5 ? -1 : 1) * (26 + random() * 3 + this.power * 6)
      d.flip = this.age
    }
  }

  diameter() {
    const from = this.r * this.size * 1.94
    return from + (this.layout.size - from) * ease(clamp((this.age - POUR) / 0.36, 0, 1))
  }

  step(dt) {
    if (this.released) this.age += dt
    this.awake = Math.max(0, this.awake - dt)
    if (!this.released) {
      this.swing *= Math.exp(-dt * 3.2)
      // Pull back from the close-up while dragging. Even a shallow mobile
      // tray leaves room to shake above and below the centre.
      this.grip += ((this.motion === STILL ? 0 : 1) - this.grip) * dt * 20
      const xLimit = Math.max(0, 0.5 - this.size * 1.4 / this.w)
      const yLimit = Math.max(0, 0.5 - this.size * 1.4 / this.h)
      const { x, y, vx, vy } = this.motion
      this.x += (clamp(x, -xLimit, xLimit) - this.x) * dt * 32
      this.y += (clamp(y, -yLimit, yLimit) - this.y) * dt * 32
      const tilt = x * 0.82 + y * 1.15 + (vx * 0.16 + vy * 0.09) * this.swing
      this.tilt += (clamp(tilt, -0.92, 0.92) - this.tilt) * dt * 26
    } else if (this.age >= POUR && !this.inTray) this.spill()
    const diameter = this.diameter()
    const r = this.inTray ? diameter * 0.47 : this.r
    // A rotating square needs its corner radius, not just half its side.
    const margin = Math.min(diameter * 0.64, this.w / 2, this.h / 2)
    const friction = Math.exp(-(this.inTray ? 1.75 : 3.8) * dt)
    const spinDrag = this.inTray ? Math.exp(-(this.age < ROLL - 0.35 ? 0.7 : 6) * dt) : friction
    for (const d of this.dice) {
      d.x += d.vx * dt
      d.y += d.vy * dt
      d.angle += d.spin * dt
      d.vx *= friction
      d.vy *= friction
      d.spin *= spinDrag
      if (!this.inTray) {
        d.flip += Math.abs(d.spin) * dt
        if (d.flip >= Math.PI / 2) {
          d.value = this.randomFace(d.entry)
          d.flip = 0
        }
        continue
      }
      d.vz -= this.layout.size * 12 * dt
      d.z += d.vz * dt
      if (d.z < 0) {
        d.z = 0
        d.vz *= -0.49
      }
      if (this.age >= d.flip && this.age < ROLL - 0.2) {
        d.value = this.randomFace(d.entry)
        d.flip = this.age + 0.05 + this.age ** 2 * 0.075
      }
    }
    collide(this.dice, r)
    for (const d of this.dice) {
      if (this.inTray) {
        reflect(d, "x", "vx", this.w, margin)
        reflect(d, "y", "vy", this.h, margin)
        // Height changes the projection and shadow, never the tray walls.
        d.z = Math.min(d.z, d.y - margin)
      } else contain(d, r)
    }
  }

  tick(now) {
    if (this.reduced || now === Infinity) return this.released || now === Infinity
    const elapsed = this.last === null ? 0 : (now - this.last) / 1000
    this.last = now
    let remaining = Math.min(0.15, Math.max(0, elapsed))
    while (remaining > 0) {
      this.step(Math.min(STEP, remaining))
      remaining -= STEP
    }
    this.draw()
    return this.age >= END
  }

  draw() {
    const ctx = this.ctx
    const sprite = (d, x, y, size, angle, final) => {
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate(angle)
      const face = this.face(final ? d.entry.displayValue : d.value, d.entry.sides)
      ctx.drawImage(face, -size / 2, -size / 2, size, size)
      ctx.restore()
    }
    ctx.clearRect(0, 0, this.w, this.h)
    const out = ease(clamp((this.age - POUR) / 0.38, 0, 1))
    if (out < 1) {
      const { x, y, tilt } = this.pose()
      ctx.save()
      ctx.globalAlpha = 1 - out
      ctx.translate(x - this.direction * out * this.size, y - out * this.size)
      ctx.rotate(tilt)
      ctx.scale(this.size, this.size)
      drawCup(ctx, this.leather, () => {
        if (this.inTray) return
        for (const d of this.dice) sprite(d, d.x * 0.89, -0.57 + d.y * 0.55,
          this.diameter() / this.size, d.angle, false)
      })
      ctx.restore()
    }
    if (!this.inTray) return
    const t = ease(clamp((this.age - ROLL) / (END - ROLL), 0, 1))
    const size = this.diameter()
    this.dice.forEach((d, i) => {
      const end = this.layout.target(i)
      const x = d.x + (end.x - d.x) * t
      const y = d.y + (end.y - d.y) * t
      // Choose the shortest arc only once so crossing ±π cannot reverse it.
      if (t > 0) d.restAngle ??= Math.atan2(Math.sin(d.angle), Math.cos(d.angle))
      const angle = t > 0 ? d.restAngle * (1 - t) : d.angle
      ctx.save()
      if (!d.entry.kept) ctx.globalAlpha = 1 - t * 0.68
      ctx.shadowColor = "#100a1d70"
      ctx.shadowBlur = 4 + d.z * 0.4
      ctx.shadowOffsetY = 3 + d.z
      sprite(d, x, y - d.z * (1 - t), size, angle, this.age >= ROLL - 0.1)
      ctx.restore()
    })
  }

  dispose() {
    this.canvas.remove()
    this.canvas.width = this.canvas.height = this.leather.width = this.leather.height = 0
  }
}
