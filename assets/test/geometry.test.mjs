import test from "node:test"
import assert from "node:assert/strict"
import * as THREE from "three"
import { buildDie } from "../src/dice_factory.js"
import { drawFaceCanvas, THEMES } from "../src/pixel_textures.js"

// Preserve canvas geometry, including d4's translated/rotated corner digits.
// This verifies real generated glyph bounds rather than merely texture counts.
function canvas() {
  const rectangles = [], stack = []
  let matrix = [1, 0, 0, 1, 0, 0]
  const point = (x, y) => [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]]
  const ctx = {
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
    beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}
  }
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

test("d10 winding correction preserves the established physical face numbering", () => {
  const built = buildDie(10, values(10), "obsidian", THREE)
  try {
    assert.deepEqual(built.faces.map(face => face.value), [10, 4, 8, 2, 6, 1, 7, 3, 9, 5])
  } finally { dispose(built) }
})

test("every d4 result is the upper vertex repeated on its three visible faces", () => {
  const built = buildDie(4, values(4), "obsidian", THREE)
  try {
    for (const value of values(4)) {
      const q = built.quaternionForValue(value)
      let topLabels = 0
      for (const face of built.faces) {
        assert.equal(face.vertexLabels.length, 3)
        assert.deepEqual(face.vertexLabels.map(label => label.value).sort(), values(4).filter(other => other !== face.value))
        for (const [index, vertex] of face.vertices.entries()) {
          if (vertex.clone().applyQuaternion(q).y > 0.99) {
            assert.equal(face.vertexLabels[index].value, value)
            assert.ok(face.normal.clone().applyQuaternion(q).y > 0)
            topLabels++
          }
        }
      }
      assert.equal(topLabels, 3)
    }
  } finally { dispose(built) }
})

test("6 and 9 have a visible bottom marker to disambiguate arbitrary die rotations", () => {
  for (const value of [6, 9]) {
    const image = drawFaceCanvas(value, "obsidian")
    const pixels = image.rectangles.filter(rectangle => rectangle.color === THEMES.obsidian.pip)
    assert.ok(pixels.some(rectangle => rectangle.points.every(([_x, y]) => y >= 44)))
  }
  const image = drawFaceCanvas(8, "obsidian")
  const pixels = image.rectangles.filter(rectangle => rectangle.color === THEMES.obsidian.pip)
  assert.ok(pixels.every(rectangle => rectangle.points.every(([_x, y]) => y <= 42)))
})
