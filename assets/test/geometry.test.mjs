import { stubContext } from "./canvas_stub.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import * as THREE from "three"
import { buildDie, poolBuilder } from "../src/dice_factory.js"
import { landingSymmetry, properRotations } from "../src/symmetry.js"
import { drawFaceCanvas, THEMES } from "../src/pixel_textures.js"

// Preserve canvas geometry, including d4's translated/rotated edge digits.
// This verifies real generated glyph bounds rather than merely texture counts.
function canvas() {
  const rectangles = [], stack = []
  let matrix = [1, 0, 0, 1, 0, 0]
  const point = (x, y) => [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]]
  const ctx = stubContext()
  Object.assign(ctx, {
    scale(x, y) {
      const [a, b, c, d, e, f] = matrix
      matrix = [a * x, b * x, c * y, d * y, e, f]
    },
    fill(path) {
      // The glyphs are paths in a 64 by 100 em. Conservatively check all four
      // corners, including whitespace outside the actual outline.
      if (path instanceof Path2D) this.fillRect(0, 0, path.outline.includes("H35V84") ? 49 : 64, 100)
    },
    fillRect(x, y, width, height) {
      rectangles.push({ color: this.fillStyle, points: [point(x, y), point(x + width, y), point(x + width, y + height), point(x, y + height)] })
    },
    save() { stack.push([...matrix]) },
    restore() { matrix = stack.pop() },
    translate(x, y) {
      const [a, b, c, d, e, f] = matrix
      matrix = [a, b, c, d, a * x + c * y + e, b * x + d * y + f]
    },
    rotate(angle) {
      const [a, b, c, d, e, f] = matrix, cos = Math.cos(angle), sin = Math.sin(angle)
      matrix = [a * cos + c * sin, b * cos + d * sin, c * cos - a * sin, d * cos - b * sin, e, f]
    },
  })
  return { width: 0, height: 0, rectangles, getContext: () => ctx }
}

globalThis.document = { createElement: canvas }
const sidesList = [4, 6, 8, 10, 12, 20]
const values = sides => Array.from({ length: sides }, (_, index) => index + 1)

function dispose(built) {
  built.mesh.geometry.dispose()
  built.mesh.material.forEach(material => { material.map.dispose(); material.dispose() })
}

function inside(point, triangle) {
  const [a, b, c] = triangle
  const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  const edges = [cross(a, b, point), cross(b, c, point), cross(c, a, point)]
  return edges.every(value => value >= -1e-6) || edges.every(value => value <= 1e-6)
}

for (const sides of sidesList) {
  test(`d${sides}: outward planar faces, complete numbering and exact requested orientation`, () => {
    const built = buildDie(sides, values(sides), "obsidian", THREE)
    try {
      const position = built.mesh.geometry.attributes.position
      const normal = built.mesh.geometry.attributes.normal
      assert.equal(built.faces.length, sides)
      assert.equal(built.mesh.geometry.groups.length, sides)
      assert.equal(built.mesh.geometry.groups.reduce((n, group) => n + group.count, 0), position.count)
      assert.deepEqual(built.faces.map(face => face.value).sort((a, b) => a - b), values(sides))
      assert.equal(built.faces.reduce((count, face) => count + face.triangles.length, 0), position.count / 3)

      for (const face of built.faces) {
        assert.ok(face.normal.dot(face.centroid) > 0, `value ${face.value} has inward winding`)
        for (const vertex of face.vertices) {
          assert.ok(Math.abs(face.normal.dot(vertex.clone().sub(face.centroid))) < 1e-6, `value ${face.value} is not planar`)
        }
        for (const triangle of face.triangles) {
          for (let corner = 0; corner < 3; corner++) {
            const vertexNormal = new THREE.Vector3().fromBufferAttribute(normal, triangle * 3 + corner)
            assert.ok(vertexNormal.dot(face.normal) > 1 - 1e-6)
          }
        }

        const target = new THREE.Vector3(0, sides === 4 ? -1 : 1, 0)
        const q = built.quaternionForValue(face.value)
        assert.ok(face.normal.clone().applyQuaternion(q).dot(target) > 1 - 1e-10)
        const read = [...built.faces].sort((a, b) =>
          b.normal.clone().applyQuaternion(q).dot(target) - a.normal.clone().applyQuaternion(q).dot(target)
        )[0]
        assert.equal(read.value, face.value)

        if (sides !== 4) {
          const opposite = built.faces.find(other => other.normal.dot(face.normal) < -1 + 1e-6)
          assert.ok(opposite, `value ${face.value} has no opposite`)
          assert.equal(face.value + opposite.value, sides + 1)

          // Reconstruct the generated texture's +V tangent independently from
          // triangle positions and UVs: it must point away from the +Z camera.
          const uv = built.mesh.geometry.attributes.uv
          const triangle = face.triangles[0]
          const a = new THREE.Vector3().fromBufferAttribute(position, triangle * 3)
          const b = new THREE.Vector3().fromBufferAttribute(position, triangle * 3 + 1)
          const c = new THREE.Vector3().fromBufferAttribute(position, triangle * 3 + 2)
          const du1 = uv.getX(triangle * 3 + 1) - uv.getX(triangle * 3)
          const dv1 = uv.getY(triangle * 3 + 1) - uv.getY(triangle * 3)
          const du2 = uv.getX(triangle * 3 + 2) - uv.getX(triangle * 3)
          const dv2 = uv.getY(triangle * 3 + 2) - uv.getY(triangle * 3)
          const printedUp = c.sub(a).multiplyScalar(du1).addScaledVector(b.sub(a), -du2)
            .divideScalar(du1 * dv2 - du2 * dv1).normalize().applyQuaternion(q)
          assert.ok(printedUp.dot(new THREE.Vector3(0, 0, -1)) > 1 - 1e-6, `value ${face.value} is not upright`)
        }
      }
      assert.ok(built.mesh.material.every(material => material.side === THREE.FrontSide))
    } finally { dispose(built) }
  })

  test(`d${sides}: UVs are continuous and right-handed; every digit pixel fits its face`, () => {
    const built = buildDie(sides, values(sides), "obsidian", THREE)
    try {
      const geometry = built.mesh.geometry, position = geometry.attributes.position, uv = geometry.attributes.uv
      for (const [faceIndex, face] of built.faces.entries()) {
        const shared = new Map(), triangles = []
        for (const triangle of face.triangles) {
          const coordinates = []
          for (let corner = 0; corner < 3; corner++) {
            const index = triangle * 3 + corner
            const vertex = new THREE.Vector3().fromBufferAttribute(position, index)
            const key = vertex.toArray().map(value => value.toFixed(6)).join(",")
            const coordinate = [uv.getX(index), uv.getY(index)]
            if (shared.has(key)) assert.deepEqual(coordinate, shared.get(key), `UV seam through face ${face.value}`)
            shared.set(key, coordinate)
            coordinates.push(coordinate)
          }
          const [a, b, c] = coordinates
          const determinant = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
          assert.ok(determinant > 0, `face ${face.value} is mirrored`)
          triangles.push(coordinates)
        }

        const texture = built.mesh.material[faceIndex].map
        assert.equal(texture.flipY, true)
        assert.equal(texture.image.width, 256)
        assert.equal(texture.image.height, 256)
        assert.equal(texture.minFilter, THREE.LinearMipmapLinearFilter)
        assert.equal(texture.magFilter, THREE.LinearFilter)
        const pixels = texture.image.rectangles.filter(rectangle => rectangle.color === THEMES.obsidian.pip || rectangle.color === THEMES.obsidian.pipShadow)
        assert.ok(pixels.length > 0)
        for (const rectangle of pixels) {
          for (const [x, y] of rectangle.points) {
            const pixelUV = [x / texture.image.width, 1 - y / texture.image.height]
            assert.ok(triangles.some(triangle => inside(pixelUV, triangle)), `value ${face.value} clipped glyph at ${x},${y}`)
          }
        }
      }
    } finally { dispose(built) }
  })
}

for (const [sides, order, role, oppositeSum = sides + 1] of [
  [4, 12], [6, 24], [8, 24], [10, 10], [12, 60], [20, 60],
  [100, 10, undefined, 110], [100, 10, "tens", 90], [10, 10, "units", 9]
]) {
  const name = role ? `percentile ${role}` : `d${sides}`
  test(`${name} has ${order} proper symmetries preserving the hull and opposite faces`, () => {
    const built = poolBuilder("obsidian", THREE)(sides, role)
    try {
      const { faces } = built
      const group = properRotations(faces, THREE)
      assert.equal(group.length, order)
      const vertices = faces.flatMap(face => face.vertices)
      for (const [i, q] of group.entries()) {
        assert.ok(Math.abs(q.length() - 1) < 1e-10)
        assert.ok(Math.abs(new THREE.Matrix4().makeRotationFromQuaternion(q).determinant() - 1) < 1e-10)
        assert.ok(group.slice(0, i).every(other => Math.abs(q.dot(other)) < 1 - 1e-7))
        for (const v of vertices) {
          const moved = v.clone().applyQuaternion(q)
          assert.ok(vertices.some(p => p.distanceTo(moved) < 1e-6))
        }
        const mapped = faces.map(f => {
          const n = f.normal.clone().applyQuaternion(q)
          return faces.find(other => other.normal.distanceTo(n) < 1e-6)
        })
        assert.ok(mapped.every(Boolean))
        assert.equal(new Set(mapped).size, faces.length)
        if (sides !== 4) {
          for (const [j, f] of faces.entries()) {
            const opposite = faces.findIndex(other => f.normal.dot(other.normal) < -1 + 1e-6)
            assert.equal(mapped[j].value + mapped[opposite].value, oppositeSum)
          }
        }
      }
      for (const from of faces) {
        for (const to of faces) {
          const q = landingSymmetry(faces, from.value, to, to.upQuaternion, THREE)
          assert.ok(group.includes(q))
          assert.ok(from.normal.clone().applyQuaternion(q).distanceTo(to.normal) < 1e-6)
        }
      }
      assert.equal(landingSymmetry(faces, -1, faces[0], faces[0].upQuaternion, THREE), null)
    } finally { dispose(built) }
  })
}

test("d10 winding correction preserves the established physical face numbering", () => {
  const built = buildDie(10, values(10), "obsidian", THREE)
  try {
    assert.deepEqual(built.faces.map(face => face.value), [10, 4, 8, 2, 6, 1, 7, 3, 9, 5])
  } finally { dispose(built) }
})

test("each d4 reads the same value upright along all three resting edges", () => {
  const built = buildDie(4, values(4), "obsidian", THREE)
  try {
    for (const value of values(4)) {
      const q = built.quaternionForValue(value)
      let bottomLabels = 0, frontFaces = 0
      for (const face of built.faces) {
        const normal = face.normal.clone().applyQuaternion(q)
        if (normal.z > 0.94) frontFaces++
        assert.equal(face.edgeLabels.length, 3)
        assert.deepEqual(face.edgeLabels.map(label => label.value).sort(), values(4).filter(other => other !== face.value))
        const rotated = face.vertices.map(v => v.clone().applyQuaternion(q))
        for (const [i, label] of face.edgeLabels.entries()) {
          const j = (i + 1) % 3
          const a = face.vertexUVs[i], b = face.vertexUVs[j]
          const along = new THREE.Vector2(b.u - a.u, a.v - b.v).normalize()
          const inward = new THREE.Vector2(Math.sin(label.angle), -Math.cos(label.angle))
          const midpoint = new THREE.Vector2((a.u + b.u) / 2, 1 - (a.v + b.v) / 2)
          const offset = new THREE.Vector2(label.x, label.y).sub(midpoint)
          assert.ok(Math.abs(inward.dot(along)) < 1e-6)
          assert.ok(offset.dot(inward) > 0.115 && offset.dot(inward) < 0.125)
          assert.ok(offset.clone().normalize().dot(inward) > 0.99999)
          if (normal.y > 0 && rotated[i].y < 0 && rotated[j].y < 0) {
            assert.equal(label.value, value)
            const right = new THREE.Vector3().crossVectors(face.printedUp, face.normal)
            const up = right.multiplyScalar(inward.x).addScaledVector(face.printedUp, -inward.y)
            assert.ok(up.applyQuaternion(q).y > 0.94)
            bottomLabels++
          }
        }
      }
      assert.equal(bottomLabels, 3)
      assert.equal(frontFaces, 1)
    }
  } finally { dispose(built) }
})

test("only 6 and 9 have a full-width bottom marker", () => {
  for (const value of [1, 6, 8, 9, 16, 19]) {
    const image = drawFaceCanvas(value, "obsidian")
    const ink = image.rectangles.filter(rectangle => rectangle.color === THEMES.obsidian.pip)
    const marked = [6, 9].includes(value)
    assert.equal(ink.length, String(value).length + Number(marked))
    if (marked) {
      const [digit, bar] = ink
      assert.ok(Math.min(...bar.points.map(p => p[1])) > Math.max(...digit.points.map(p => p[1])))
      assert.ok(bar.points[1][0] - bar.points[0][0] > image.width * 0.3)
    }
  }
})
