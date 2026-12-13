// Automatic server rolls have no input after launch. Run the entire hand in
// one Rapier world, once, and play back those contacts at the display rate.
// Each sample is three position and four quaternion components (28 bytes).
import { landingSymmetry, readingFace } from "./symmetry.js"

const STRIDE = 7
const smooth = t => t * t * (3 - 2 * t)

function record(track, body, frame) {
  const at = frame * STRIDE
  const p = body.translation(), q = body.rotation()
  const samples = track.samples
  samples[at] = p.x
  samples[at + 1] = p.y
  samples[at + 2] = p.z
  samples[at + 3] = q.x
  samples[at + 4] = q.y
  samples[at + 5] = q.z
  samples[at + 6] = q.w
}

function still(body, limits) {
  const v = body.linvel(), w = body.angvel()
  return v.x ** 2 + v.y ** 2 + v.z ** 2 < limits.linSpeed ** 2 &&
    w.x ** 2 + w.y ** 2 + w.z ** 2 < limits.angSpeed ** 2
}

// Stop on the same velocity thresholds as a live throw. No requested value,
// material, or presentation quaternion participates in this simulation.
function simulate(scene, limits) {
  const { dice, world, _fixedDt: dt } = scene
  const quiet = Math.ceil(limits.time / dt)
  const max = Math.ceil(limits.maxTime / dt) - quiet
  const tracks = dice.map(({ body }) => {
    const track = { samples: new Float32Array((max + 1) * STRIDE), quiet: 0, end: 0 }
    record(track, body, 0)
    return track
  })
  let active = dice.length
  for (let frame = 1; frame <= max && active; frame++) {
    world.step()
    for (let i = 0; i < dice.length; i++) {
      const track = tracks[i]
      if (track.end) continue
      const { body } = dice[i]
      record(track, body, frame)
      track.quiet = still(body, limits) ? track.quiet + 1 : 0
      if (track.quiet >= quiet || frame === max) {
        track.stop = frame
        track.end = track.stop + quiet
        body.setBodyType(scene.Rapier.RigidBodyType.Fixed, true)
        active--
      }
    }
  }
  return tracks
}

function planLanding(scene, die, track, floor) {
  const { THREE } = scene
  const rotation = new THREE.Quaternion().copy(die.body.rotation()).normalize()
  const normal = new THREE.Vector3()
  const landed = readingFace(die, rotation, normal)
  die.symmetry = landingSymmetry(die.faces, die.value, landed, rotation, THREE)

  // A wall or another die can support a tilted hull. Keep the physical
  // face and its yaw, correcting only the residual tilt during the roll.
  const up = new THREE.Vector3(0, die.readDown ? -1 : 1, 0)
  const correction = new THREE.Quaternion()
  normal.copy(landed.normal).applyQuaternion(rotation)
  if (!die.symmetry) correction.copy(die.finalQuaternion).multiply(rotation.clone().invert())
  else if (normal.dot(up) < 0.99999) correction.setFromUnitVectors(normal, up)
  die.finalQuaternion = null
  track.correction = correction
  track.rotation = rotation.premultiply(correction).normalize()
  track.position = new THREE.Vector3().copy(die.body.translation())
  // Compute clearance from the unlabelled hull so a different requested
  // value cannot affect the trajectory of this die or any neighbour.
  die.mesh.quaternion.copy(track.rotation)
  const support = scene._support(die.mesh)
  die.radius = support.radius
  die.supportY = track.position.y = floor - support.minY
}

// Retain the renderer's clearance between landed dice, using the smallest
// local displacements first. This also handles two tilted bodies that would
// intersect when placed flat. All endpoints are known before frame zero.
function separate(dice, tracks, edge) {
  if (tracks.length === 1 && tracks[0].correction.w === 1) return
  for (let pass = 0; pass < 96; pass++) {
    let clear = true
    for (let i = 0; i < tracks.length; i++) {
      const p = tracks[i].position
      const limit = edge - dice[i].radius - 0.02
      p.x = Math.min(limit, Math.max(-limit, p.x))
      p.z = Math.min(limit, Math.max(-limit, p.z))
      for (let j = 0; j < i; j++) {
        const q = tracks[j].position
        const dx = p.x - q.x, dz = p.z - q.z
        const min = dice[i].radius + dice[j].radius + 0.004
        const dist2 = dx * dx + dz * dz
        if (dist2 >= min * min) continue
        clear = false
        const distance = Math.sqrt(dist2)
        const push = (min - distance + 0.002) * 0.65
        const x = distance ? push * dx / distance : push
        const z = distance ? push * dz / distance : 0
        p.x += x
        p.z += z
        q.x -= x
        q.z -= z
      }
    }
    if (clear) return
  }
  // The original spawn grid is guaranteed to fit even a very dense pool.
  for (const [i, track] of tracks.entries()) {
    track.position.x = dice[i].home.x
    track.position.z = dice[i].home.z
  }
}

function finishTrack(scene, die, track, floor) {
  const { samples, stop, rotation, correction, position } = track
  const offset = position.clone().sub(die.body.translation())
  const q = new scene.THREE.Quaternion(), tilt = q.clone()
  const up = new scene.THREE.Vector3()
  const vertices = die.mesh.geometry.attributes.position
  const scale = die.mesh.scale.x
  // Integrate backwards by distance and angle remaining. A resting sample
  // contributes zero, so neither clearance nor a rare tilt correction can
  // start a second movement when the die has stopped.
  const next = position.clone().sub(offset)
  const previous = q.clone().fromArray(samples, stop * STRIDE + 3).normalize()
  const travel = Math.max(scale * 0.5, offset.length() * 3)
  const arc = correction.w === 1 ? 0 : Math.max(1, 5 * Math.acos(correction.w))
  let distance = 0, angle = 0
  for (let frame = stop - 1; frame > 0; frame--) {
    const at = frame * STRIDE
    if (distance < travel) {
      distance += Math.hypot(next.x - samples[at], next.y - samples[at + 1], next.z - samples[at + 2])
      next.fromArray(samples, at)
      const t = smooth(Math.max(0, 1 - distance / travel))
      samples[at] += offset.x * t
      samples[at + 1] += offset.y * t
      samples[at + 2] += offset.z * t
    }
    if (angle < arc) {
      q.fromArray(samples, at + 3).normalize()
      angle += previous.angleTo(q)
      previous.copy(q)
      tilt.identity().slerp(correction, smooth(Math.max(0, 1 - angle / arc)))
      q.premultiply(tilt).normalize().toArray(samples, at + 3)
    }
    // Clip only contact penetration. A local up vector lets us project the
    // hull without transforming every vertex into world space.
    if (samples[at + 1] < floor + scale * 1.25) {
      up.set(0, 1, 0).applyQuaternion(q.fromArray(samples, at + 3).normalize().invert())
      let bottom = 0
      for (let i = 0; i < vertices.count; i++) {
        bottom = Math.min(bottom, up.x * vertices.getX(i) + up.y * vertices.getY(i) + up.z * vertices.getZ(i))
      }
      samples[at + 1] = Math.max(samples[at + 1], floor - bottom * scale)
    }
  }
  position.toArray(samples, stop * STRIDE)
  rotation.toArray(samples, stop * STRIDE + 3)
}

export function prepareAutoThrow(scene, limits, floor, edge) {
  const { dice, THREE } = scene
  const tracks = simulate(scene, limits)
  dice.forEach((die, i) => planLanding(scene, die, tracks[i], floor))
  separate(dice, tracks, edge)
  dice.forEach((die, i) => finishTrack(scene, die, tracks[i], floor))
  return { frame: 0, tracks, position: new THREE.Vector3(), rotation: new THREE.Quaternion() }
}

export function sampleAutoThrow(scene) {
  const { frame, tracks, position, rotation } = scene._autoThrow
  for (const [i, die] of scene.dice.entries()) {
    if (die.settled) continue
    const track = tracks[i]
    if (track.samples) {
      const at = Math.min(frame, track.stop) * STRIDE
      position.fromArray(track.samples, at)
      rotation.fromArray(track.samples, at + 3).normalize()
      die.body.setTranslation(position, false)
      die.body.setRotation(rotation, false)
      die.mesh.position.copy(position)
      die.mesh.quaternion.copy(rotation)
      if (die.symmetry) die.mesh.quaternion.multiply(die.symmetry).normalize()
      if (frame >= track.stop) track.samples = null
    } else if (frame >= track.end) {
      die.settled = true
      scene._applyDieStyle(die)
    }
  }
  scene.world.propagateModifiedBodyPositionsToColliders()
}
