// Build the convex die, its printed faces and its optional presentation pose.

const FACE_EPS = 0.02 // cosine tolerance for clustering coplanar triangles

import { makeFaceTexture } from "./pixel_textures.js"

// A roll (or a theme repaint) owns one geometry and one set of textures per
// shape. Material instances stay private so dimming a die affects only it.
export function poolBuilder(theme, THREE) {
  const models = new Map()
  return (sides, percentile) => {
    const key = percentile || sides
    if (!models.has(key)) {
      // The standalone tens layout is DicEx.Dice.faces(100). A percentile
      // pair instead uses 00..90 and 0..9, including zero on each solid.
      const step = sides === 100 ? 10 : 1
      const values = Array.from({ length: sides / step }, (_, i) => (percentile ? i : i + 1) * step)
      const model = buildDie(sides, values, theme, THREE)
      models.set(key, model)
      return model
    }
    const model = models.get(key)
    const mesh = model.mesh.clone()
    mesh.material = model.mesh.material.map(material => material.clone())
    return { ...model, mesh }
  }
}

// Build everything needed to render and orient one die type.
export function buildDie(sides, values, theme, THREE) {
  const geometry = makeGeometry(sides, THREE)
  const faces = clusterFaces(geometry, THREE, sides)
  // The original d10 was inward-wound. Keep its established spatial numbering
  // while correcting its geometry and texture handedness.
  assignValues(faces, values, sides === 10 || sides === 100 ? -1 : 1)
  applyFaceGroups(geometry, faces, THREE)
  if (sides === 4) assignEdgeLabels(faces, THREE)
  const material = makeMultiMaterial(faces, theme, THREE, sides)
  const mesh = new THREE.Mesh(geometry, material)
  mesh.castShadow = true

  // Tetrahedra read the supporting face (-Y), other dice the top face (+Y).
  return {
    mesh,
    faces,
    quaternionForValue: (value) => {
      const face = faces.find((f) => f.value === value)
      return face ? face.upQuaternion.clone() : new THREE.Quaternion()
    }
  }
}

// --- geometry ---------------------------------------------------------------

function makeGeometry(sides, THREE) {
  const r = 1
  let geo
  switch (sides) {
    case 4:
      geo = new THREE.TetrahedronGeometry(r, 0)
      break
    case 6:
      geo = new THREE.BoxGeometry(r * 1.4, r * 1.4, r * 1.4)
      break
    case 8:
      geo = new THREE.OctahedronGeometry(r * 1.1, 0)
      break
    case 12:
      geo = new THREE.DodecahedronGeometry(r, 0)
      break
    case 20:
      geo = new THREE.IcosahedronGeometry(r, 0)
      break
    case 10:
    case 100:
      geo = makeTrapezohedron(5, THREE)
      break
    default:
      geo = new THREE.IcosahedronGeometry(r, 0)
  }
  // Every downstream stage (face clustering, UVs, material groups, the convex
  // collider) assumes a NON-indexed buffer where each run of 3 vertices is one
  // triangle. The polyhedra already are, but BoxGeometry (the d6) is indexed —
  // flatten everything so the whole pipeline is consistent (no-op when flat).
  return geo.index ? geo.toNonIndexed() : geo
}

// A pentagonal trapezohedron (the classic d10 / d100 shape): two apexes and
// two staggered rings of 5 vertices, forming 10 kite faces. The ring offset is
// derived from the face-planarity condition: each kite must be perfectly flat,
// otherwise its two triangles split into separate faces and the d10 ends up
// with 20 faces / broken value orientation. With s1 = sin(π/n), s2 = sin(2π/n):
//   b/a = (2·s1 − s2) / (s2 + 2·s1)
function makeTrapezohedron(n, THREE) {
  const a = 1.0 // apex half-height
  const R = 1.0 // ring radius
  const s1 = Math.sin(Math.PI / n)
  const s2 = Math.sin((2 * Math.PI) / n)
  const b = (a * (2 * s1 - s2)) / (s2 + 2 * s1)

  const positions = []
  const top = [0, a, 0]
  const bottom = [0, -a, 0]
  const ringA = [] // upper ring, y = +b
  const ringB = [] // lower ring, y = -b, staggered half a step

  for (let i = 0; i < n; i++) {
    const a1 = (i / n) * Math.PI * 2
    const a2 = a1 + Math.PI / n
    ringA.push([Math.cos(a1) * R, b, Math.sin(a1) * R])
    ringB.push([Math.cos(a2) * R, -b, Math.sin(a2) * R])
  }

  for (let i = 0; i < n; i++) {
    const ni = (i + 1) % n
    // upper kite face: top, ringA[i], ringB[i], ringA[ni]
    pushQuad(positions, top, ringA[i], ringB[i], ringA[ni])
    // lower kite face: bottom, ringB[ni], ringA[ni], ringB[i]
    pushQuad(positions, bottom, ringB[ni], ringA[ni], ringB[i])
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3))
  geo.computeVertexNormals()
  geo.computeBoundingBox()
  return geo
}

function pushQuad(arr, a, b, c, d) {
  // Outward winding: UVs, lighting and face reads share this orientation.
  pushTri(arr, a, c, b)
  pushTri(arr, a, d, c)
}

function pushTri(arr, a, b, c) {
  arr.push(...a, ...b, ...c)
}

// --- face clustering --------------------------------------------------------

// Groups triangles whose normals are ~parallel into logical faces. Returns one
// entry per face with its average normal, centroid, and a list of triangle
// indices into the non-indexed position buffer.
function clusterFaces(geometry, THREE, sides) {
  const pos = geometry.attributes.position
  const triCount = pos.count / 3
  const faces = []

  const target = new THREE.Vector3(0, sides === 4 ? -1 : 1, 0)

  for (let t = 0; t < triCount; t++) {
    const a = new THREE.Vector3().fromBufferAttribute(pos, t * 3)
    const b = new THREE.Vector3().fromBufferAttribute(pos, t * 3 + 1)
    const c = new THREE.Vector3().fromBufferAttribute(pos, t * 3 + 2)
    const cross = new THREE.Vector3()
      .subVectors(b, a)
      .cross(new THREE.Vector3().subVectors(c, a))
    const area = cross.length() / 2
    const normal = cross.normalize()

    const centroid = new THREE.Vector3().add(a).add(b).add(c).multiplyScalar(1 / 3)

    const existing = faces.find((f) => f.normal.dot(normal) > 1 - FACE_EPS)
    if (existing) {
      existing.triangles.push(t)
      existing._sum.addScaledVector(centroid, area)
      existing._sumN.addScaledVector(normal, area)
      existing._area += area
      existing.count++
      for (const vertex of [a, b, c]) addVertex(existing.vertices, vertex)
    } else {
      faces.push({
        triangles: [t],
        normal: normal.clone(),
        _sum: centroid.clone().multiplyScalar(area),
        _sumN: normal.clone().multiplyScalar(area),
        _area: area,
        vertices: [a, b, c],
        count: 1
      })
    }
  }

  // finalise averages + the quaternion that presents each face toward target
  for (const f of faces) {
    f.centroid = f._sum.clone().divideScalar(f._area)
    f.normal = f._sumN.clone().normalize()
    // A kite's centroid vector is not parallel to its plane normal. Using the
    // actual outward normal makes the selected face exactly horizontal.
    f.upQuaternion = quaternionAlign(f.normal, target, THREE)
    // Keep an apex above the inscription on triangles, pentagons and kites.
    // The cube's original frame already has a horizontal baseline.
    f.printedUp = faceV(f.normal, THREE).negate()
    if (sides !== 6) {
      const candidates = f.vertices.map(v => v.clone().sub(f.centroid))
      const score = v => v.length() + 0.001 * v.dot(f.printedUp)
      f.printedUp = candidates.reduce((a, b) => score(a) > score(b) ? a : b).normalize()
    }
    if (sides !== 4) {
      // The camera sits toward +Z. Make the printed digit's top point toward
      // -Z, so authoritative and idle dice read upright instead of sideways or
      // upside down. Physics-truth dice never apply this presentation pose.
      const printedUp = f.printedUp.clone().applyQuaternion(f.upQuaternion)
      const desiredUp = new THREE.Vector3(0, 0, -1)
      const angle = Math.atan2(new THREE.Vector3().crossVectors(printedUp, desiredUp).dot(target), printedUp.dot(desiredUp))
      f.upQuaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(target, angle))
    }
    delete f._sum
    delete f._sumN
    delete f._area
  }

  return faces
}

function addVertex(vertices, vertex) {
  if (!vertices.some((existing) => existing.distanceToSquared(vertex) < 1e-10)) vertices.push(vertex)
}

// Quaternion rotating vector `from` onto `to` (shortest arc). Used to bring a
// face's value to the read direction (+Y, or the resting face -Y for the d4).
function quaternionAlign(from, to, THREE) {
  const q = new THREE.Quaternion()
  q.setFromUnitVectors(from.clone().normalize(), to.clone().normalize())
  return q
}

// --- value assignment -------------------------------------------------------

// Assigns face values honouring the opposite-faces-sum convention where the
// polyhedron has true opposite faces (cube, octa, dodeca, icosa, trapezohedron).
function assignValues(faces, values, normalOrder) {
  const sorted = [...faces].sort((a, b) => normalOrder * cmpNormal(a.normal, b.normal))
  const used = new Set()
  // opposite faces sum to (min + max): 1+10=11 for a d10, 10+100=110 for a d100
  const sum = values[0] + values[values.length - 1]

  // pair opposites
  for (const f of sorted) {
    if (used.has(f)) continue
    const opp = sorted.find(
      (g) => !used.has(g) && g !== f && g.normal.dot(f.normal) < -1 + FACE_EPS
    )
    assignNextPair(f, opp, values, sum, used)
  }

  // any leftovers (e.g. tetrahedron has no opposites) get sequential values
  for (const f of sorted) {
    if (!("value" in f)) f.value = takeNextValue(values, used)
  }
}

function assignNextPair(f, opp, values, sum, used) {
  const v = takeNextValue(values, used)
  f.value = v
  used.add(f)
  if (opp) {
    opp.value = sum - v
    used.add(opp.value)
    used.add(opp)
  }
}

function takeNextValue(values, used) {
  for (const v of values) {
    if (!used.has(v)) {
      used.add(v)
      return v
    }
  }
  return values[0]
}

// Stable comparison of normals so clustering is deterministic across reloads.
function cmpNormal(a, b) {
  if (Math.abs(a.y - b.y) > 1e-4) return b.y - a.y
  if (Math.abs(a.x - b.x) > 1e-4) return b.x - a.x
  return b.z - a.z
}

// --- materials + UVs --------------------------------------------------------

function applyFaceGroups(geometry, faces, THREE) {
  geometry.clearGroups()
  const pos = geometry.attributes.position
  const uv = new Float32Array(pos.count * 2)

  faces.forEach((face, matIndex) => {
    // A logical face has a single planar UV frame. Computing the scale per
    // triangle creates seams through the digit on triangulated kite/pentagon
    // faces; all triangles must share the same center, axes and radius.
    const radius = Math.max(...face.vertices.map((v) => v.distanceTo(face.centroid)))
    const axisV = face.printedUp
    const axisU = new THREE.Vector3().crossVectors(axisV, face.normal).normalize()
    const project = (vertex) => {
      const offset = vertex.clone().sub(face.centroid)
      return { u: 0.5 + offset.dot(axisU) / (radius * 2), v: 0.5 + offset.dot(axisV) / (radius * 2) }
    }
    face.vertexUVs = face.vertices.map(project)

    // Merge consecutive triangles into a single draw for each logical face.
    // Preserve the original vertex order and support non-contiguous regions.
    for (const t of face.triangles) {
      const last = geometry.groups[geometry.groups.length - 1]
      if (last?.materialIndex === matIndex && last.start + last.count === t * 3) last.count += 3
      else geometry.addGroup(t * 3, 3, matIndex)
      // project the triangle into the face plane and normalise by its radius
      const a = new THREE.Vector3().fromBufferAttribute(pos, t * 3)
      const b = new THREE.Vector3().fromBufferAttribute(pos, t * 3 + 1)
      const c = new THREE.Vector3().fromBufferAttribute(pos, t * 3 + 2)
      // The texture frame is right-handed: axisU × axisV == normal.
      for (const [index, vertex] of [a, b, c].entries()) {
        const point = project(vertex)
        uv[(t * 3 + index) * 2] = point.u
        uv[(t * 3 + index) * 2 + 1] = point.v
      }
    }
  })

  geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2))
}

// Read the bottom edge of any exposed triangle. Its neighbour across that
// edge is the supporting face, so all three visible labels agree.
function assignEdgeLabels(faces, THREE) {
  for (const face of faces) {
    face.edgeLabels = face.vertexUVs.map((a, index) => {
      const next = (index + 1) % 3
      const b = face.vertexUVs[next]
      const neighbour = faces.find(other => other !== face && [index, next].every(i =>
        other.vertices.some(v => v.distanceToSquared(face.vertices[i]) < 1e-10)))
      // The canvas Y axis runs opposite the texture V axis. The centroid lies
      // on the perpendicular from each edge to the opposite apex.
      const x = (a.u + b.u) / 2, y = 1 - (a.v + b.v) / 2
      return {
        value: neighbour.value,
        x: x + (0.5 - x) * 0.48,
        y: y + (0.5 - y) * 0.48,
        angle: Math.atan2(0.5 - x, y - 0.5)
      }
    })

    // Yaw only the presentation pose. A physical d4 keeps Rapier's rotation.
    const front = faces.find(other => other !== face).normal.clone().applyQuaternion(face.upQuaternion)
    const yaw = -Math.atan2(front.x, front.z)
    face.upQuaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw))
  }
}

// Two in-plane axes for a given face normal — picks a stable tangent frame.
function faceU(normal, THREE) {
  const n = normal
  const ref = Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)
  return new THREE.Vector3().crossVectors(n, ref).normalize()
}

function faceV(normal, THREE) {
  return new THREE.Vector3().crossVectors(normal, faceU(normal, THREE)).normalize()
}

function makeMultiMaterial(faces, theme, THREE, sides) {
  return faces.map((face) => {
    const label = sides === 100 && face.value === 0 ? "00" : face.value
    const tex = makeFaceTexture(label, theme, THREE, { vertexUVs: face.vertexUVs, edges: face.edgeLabels })
    return new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.46,
      metalness: 0.025,
      flatShading: true,
      side: THREE.FrontSide
    })
  })
}
