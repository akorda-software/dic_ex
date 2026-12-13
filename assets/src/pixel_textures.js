// Both renderers use the same procedural faces and the host's live palette.
import { drawNumber } from "./numerals.js"

// Themeable palettes. "obsidian" = dark draconic, "arcane" = parchment/gold,
// "dnd" = leather/brass with parchment dice.
export const THEMES = {
  obsidian: {
    face: "#1a1326",
    faceEdge: "#2d1f44",
    pip: "#e9d8a6",
    pipShadow: "#7a5fae",
    border: "#3b2a63",
    sheen: "#241a38"
  },
  arcane: {
    face: "#f4e4c1",
    faceEdge: "#d9c089",
    pip: "#3b2a63",
    pipShadow: "#9a7bd4",
    border: "#b08a3e",
    sheen: "#fff3d6"
  },
  dnd: {
    face: "#f3e2b3",
    faceEdge: "#8f5b2a",
    pip: "#2b160e",
    pipShadow: "#b98035",
    border: "#9f7635",
    sheen: "#fff1c9"
  },
  frost: {
    face: "#f8fcff", faceEdge: "#88b3d4", pip: "#18334d", pipShadow: "#b0cce1",
    border: "#8ba9c4", sheen: "#ffffff"
  },
  forest: {
    face: "#decea4", faceEdge: "#8b8057", pip: "#213c28", pipShadow: "#aca274",
    border: "#42684b", sheen: "#f0e5c5"
  },
  neon: {
    face: "#111e36", faceEdge: "#256786", pip: "#67e8f9", pipShadow: "#3b62b2",
    border: "#334a70", sheen: "#243354"
  }
}

export const FACE_PX = 256

// Resolve a theme into a full palette. Accepts a built-in name ("obsidian" /
// "arcane" / "dnd") OR a custom palette object (any subset of keys; merged over the
// obsidian defaults) so hosts can theme the dice without touching the bundle.
export function getPalette(theme) {
  if (theme && typeof theme === "object") return { ...THEMES.obsidian, ...theme }
  return THEMES[theme] || THEMES.obsidian
}

// Projected silhouettes in clockwise canvas coordinates. A d4's large value
// sits near the resting edge. The d10's long kite distinguishes it from a d8.
const DIE_SHAPES = {
  4: [[0.5, 0.035], [0.98, 0.905], [0.02, 0.905]],
  6: [[0.069, 0.069], [0.931, 0.069], [0.931, 0.931], [0.069, 0.931]],
  8: [[0.5, 0.013], [0.98, 0.5], [0.5, 0.987], [0.02, 0.5]],
  10: [[0.5, 0.012], [0.955, 0.61], [0.5, 0.976], [0.045, 0.61]],
  12: [[0.5, 0.012], [0.971, 0.345], [0.79, 0.93], [0.21, 0.93], [0.029, 0.345]],
  20: [[0.25, 0.065], [0.75, 0.065], [0.99, 0.5], [0.75, 0.935], [0.25, 0.935], [0.01, 0.5]]
}
const SQUARE = [[0, 0], [1, 0], [1, 1], [0, 1]]
const inset = (shape, scale) => shape.map(([x, y]) =>
  [0.5 + (x - 0.5) * scale, 0.5 + (y - 0.5) * scale])

function trace(ctx, shape) {
  ctx.beginPath()
  ctx.moveTo(...shape[0])
  for (let i = 1; i < shape.length; i++) ctx.lineTo(...shape[i])
  ctx.closePath()
}

function paintFace(polygon, value, theme, edges, sides) {
  const palette = getPalette(theme)
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = FACE_PX
  const ctx = canvas.getContext("2d")
  ctx.scale(FACE_PX, FACE_PX)
  ctx.lineJoin = "round"

  // The mesh clips the texture in 3D. Bleed colour past the perimeter so
  // mipmaps never sample transparent black at the seams.
  if (!sides) {
    ctx.fillStyle = palette.faceEdge
    ctx.fillRect(0, 0, 1, 1)
  }

  trace(ctx, polygon)
  const face = ctx.createLinearGradient(0.25, 0, 0.75, 1)
  face.addColorStop(0, palette.sheen)
  face.addColorStop(0.62, palette.face)
  face.addColorStop(1, palette.face)
  ctx.fillStyle = face
  ctx.fill()

  // A cut facet per edge catches the light from the upper left. The wider
  // shoulders on 2D dice supply some of the depth ordinarily given by a mesh.
  const bevel = sides ? 0.81 : edges ? 0.94 : 0.925
  const rim = inset(polygon, bevel)
  for (let i = 0; i < polygon.length; i++) {
    const j = (i + 1) % polygon.length
    const a = polygon[i], b = polygon[j]
    const dx = b[0] - a[0], dy = b[1] - a[1]
    const light = (dx - 0.7 * dy) / Math.hypot(dx, dy)
    trace(ctx, [a, b, rim[j], rim[i]])
    ctx.fillStyle = light > 0 ? palette.sheen : palette.faceEdge
    ctx.globalAlpha = 0.8
    ctx.fill()
    ctx.fillStyle = light > 0 ? "#fff3c9" : "#090516"
    ctx.globalAlpha = 0.17 + Math.abs(light) * 0.24
    ctx.fill()
  }

  if (sides && sides !== 6) {
    // Reflections of the neighbouring facets, kept faint behind the ink.
    for (let i = 0; i < rim.length; i += 2) {
      trace(ctx, [rim[i], rim[(i + 1) % rim.length], [0.5, 0.5]])
      ctx.fillStyle = palette.pipShadow
      ctx.globalAlpha = 0.14
      ctx.fill()
    }
  }

  // Hairline inlay inside the bevel. Never stroke a bounding box around a
  // triangle, kite or pentagon.
  ctx.globalAlpha = 0.65
  ctx.lineWidth = sides ? 0.016 : 0.009
  ctx.strokeStyle = palette.border
  trace(ctx, rim)
  ctx.stroke()
  ctx.globalAlpha = 0.85
  ctx.lineWidth = sides ? 0.019 : 0.011
  ctx.strokeStyle = palette.faceEdge
  trace(ctx, polygon)
  ctx.stroke()
  ctx.globalAlpha = 1
  if (edges) {
    for (const edge of edges) drawNumber(ctx, edge.value, palette, polygon, edge)
  } else {
    drawNumber(ctx, value, palette, sides ? inset(polygon, 0.87) : polygon)
  }
  return canvas
}

export function drawFaceCanvas(value, theme, layout = {}) {
  // Vertex enumeration follows triangle storage order, which can self-cross
  // for d6, d10 and d12. Sort a copy around the interior UV origin.
  const polygon = layout.vertexUVs?.map(({ u, v }) => [u, 1 - v]) || SQUARE
  const angle = ([x, y]) => Math.atan2(y - 0.5, x - 0.5)
  return paintFace([...polygon].sort((a, b) => angle(a) - angle(b)), value, theme, layout.edges)
}

export function drawDieFaceCanvas(value, sides, theme) {
  return paintFace(DIE_SHAPES[sides] || DIE_SHAPES[6], value, theme, null, sides)
}

export function makeFaceTexture(value, themeName, THREE, layout) {
  const tex = new THREE.CanvasTexture(drawFaceCanvas(value, themeName, layout))
  tex.magFilter = THREE.LinearFilter
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.generateMipmaps = true
  tex.anisotropy = 4
  tex.colorSpace = THREE.SRGBColorSpace
  return tex
}
