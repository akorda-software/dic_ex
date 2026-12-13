// Each candidate maps a face and one of its corners to a face and corner
// of the same solid. Right-handed frames restrict the search to SO(3).
// Checking the whole hull rejects rotations that only align the normals
// (in particular, a kite on a d10 has no quarter-turn symmetry).
const groups = new WeakMap()
const EPS2 = 1e-10

function frame(face, vertex, THREE) {
  const z = face.normal
  const y = new THREE.Vector3().crossVectors(z, vertex).normalize()
  const x = new THREE.Vector3().crossVectors(y, z)
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z)).normalize()
}

export function properRotations(faces, THREE) {
  if (groups.has(faces)) return groups.get(faces)
  const rotations = []
  const vertices = []
  for (const face of faces) {
    for (const p of face.vertices) {
      if (!vertices.some(v => v.distanceToSquared(p) < EPS2)) vertices.push(p)
    }
  }
  const inverse = frame(faces[0], faces[0].vertices[0], THREE).invert()
  const rotated = new THREE.Vector3()
  for (const face of faces) {
    for (const corner of face.vertices) {
      const q = frame(face, corner, THREE).multiply(inverse).normalize()
      if (vertices.every(p => {
        rotated.copy(p).applyQuaternion(q)
        return vertices.some(v => v.distanceToSquared(rotated) < EPS2)
      })) rotations.push(q)
    }
  }
  groups.set(faces, rotations)
  return rotations
}

// The d4 is read along -Y. Kites must be read by their plane normals,
// since the line through a kite's centre need not be perpendicular to it.
export function readingFace(die, rotation, scratch) {
  let best, height = -Infinity
  for (const face of die.faces) {
    const y = scratch.copy(face.normal).applyQuaternion(rotation).y * (die.readDown ? -1 : 1)
    if (y > height) {
      best = face
      height = y
    }
  }
  return best
}

// Multiply the physical pose on the right by a single local rotation for
// the whole throw. When multiple twists fit, favour the most legible yaw.
export function landingSymmetry(faces, requested, landed, rotation, THREE) {
  const target = faces.find(f => f.value === requested)
  if (!target || !landed) return null
  const normal = new THREE.Vector3()
  const pose = new THREE.Quaternion()
  let best = null, score = -1
  for (const q of properRotations(faces, THREE)) {
    if (normal.copy(target.normal).applyQuaternion(q).distanceToSquared(landed.normal) > EPS2) continue
    const upright = Math.abs(pose.multiplyQuaternions(rotation, q).dot(target.upQuaternion))
    if (upright > score) {
      best = q
      score = upright
    }
  }
  return best
}
