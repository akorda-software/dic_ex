// Engraved lining figures, drawn in a 100-unit em. The outlines make the
// printed geometry independent of installed fonts, loading and font metrics.
const OUTLINES = {
  "0": "M32 0C11 0 0 18 0 50S11 100 32 100 64 82 64 50 53 0 32 0ZM32 14C42 14 45 26 45 50S42 86 32 86 19 74 19 50 22 14 32 14Z",
  "1": "M0 19L27 0H35V84L49 89V99H0V89L15 84V24L0 30Z",
  "2": "M1 22Q9 0 34 0C52 0 63 10 63 27Q63 43 45 60L21 82H49L55 70H64L61 99H1V86L29 54C38 44 43 37 43 27C43 18 38 14 30 14Q20 14 12 30Z",
  "3": "M2 19Q11 0 33 0C52 0 62 10 62 24Q62 39 45 47Q64 51 64 71C64 88 51 100 30 100Q10 100 0 84L10 73Q18 86 30 86C40 86 45 80 45 70C45 60 39 55 27 55H18V42H26Q43 42 43 26Q43 14 30 14Q20 14 12 27Z",
  "4": "M0 62L37 1H53V59H64V74H53V99H35V74H0ZM15 59H35V26Z",
  "5": "M8 1H61L58 18H22L20 39Q27 35 36 35C53 35 64 47 64 66C64 87 50 100 29 100Q10 100 0 85L10 74Q18 86 29 86C40 86 45 79 45 67S39 49 29 49Q20 49 13 55L4 51Z",
  "6": "M53 0L58 12Q27 19 21 43Q29 36 39 36C54 36 64 48 64 66C64 86 52 100 32 100C12 100 0 84 0 60Q0 11 53 0ZM19 61C19 77 24 86 33 86Q46 86 46 67Q46 50 33 50Q24 50 19 61Z",
  "7": "M3 1H64V13C45 43 35 71 34 99H12Q14 65 45 18H16L10 31H0Z",
  "8": "M32 0C51 0 62 10 62 25Q62 39 48 47Q64 55 64 72C64 90 50 100 32 100S0 90 0 74Q0 58 16 49Q2 40 2 26C2 10 14 0 32 0ZM32 13C24 13 20 18 20 25Q20 34 35 41Q44 35 44 25Q44 13 32 13ZM29 56Q18 63 18 73C18 82 24 87 32 87S46 82 46 74Q46 64 29 56Z",
  "-": "M2 45H54V60H2Z",
  "+": "M24 19H40V42H64V58H40V81H24V58H0V42H24Z"
}

const glyphs = new Map()
const advance = c => c === "1" ? 49 : c === "-" ? 56 : 64
const gap = 9

// Fit a bounding rectangle into the half-planes of a clockwise canvas polygon.
// Shifting the optical centre towards a triangle's base or a kite's waist buys
// room for two digits without scaling them down to fit a square at the centre.
function fit(polygon, width, height) {
  let best = { scale: 0 }
  for (let step = -16; step <= 16; step++) {
    const y = 0.5 + step / 100
    let scale = Infinity
    for (let i = 0; i < polygon.length; i++) {
      const [x0, y0] = polygon[i], [x1, y1] = polygon[(i + 1) % polygon.length]
      const nx = y0 - y1, ny = x1 - x0
      const distance = nx * (0.5 - x0) + ny * (y - y0)
      scale = Math.min(scale, 2 * distance / (Math.abs(nx) * width + Math.abs(ny) * height))
    }
    const score = scale * (1 - Math.abs(step) * 0.002)
    if (score > (best.score || 0)) best = { scale: scale * 0.79, score, x: 0.5, y, angle: 0 }
  }
  return best
}

// All positions use unit canvas coordinates. Tetrahedral labels have an
// explicit local frame along their edge and face the opposite vertex.
export function drawNumber(ctx, value, palette, polygon, edge = null) {
  const text = String(value)
  if (!text || !/^[0-9+\-]+$/.test(text)) return
  const mark = text === "6" || text === "9"
  const width = [...text].reduce((w, c) => w + advance(c) + gap, -gap)
  const height = mark ? 120 : 100
  const layout = edge ? { ...edge, scale: 0.0018 } : fit(polygon, width + 3, height + 4)
  ctx.save()
  ctx.translate(layout.x, layout.y)
  ctx.rotate(layout.angle)
  ctx.scale(layout.scale, layout.scale)
  ctx.translate(-width / 2, -height / 2)

  // A shallow cut below the ink makes the letters feel pressed into the face.
  for (const [ink, depth] of [[palette.pipShadow, 2.5], [palette.pip, 0]]) {
    ctx.save()
    ctx.translate(0, depth)
    ctx.fillStyle = ink
    for (const digit of text) {
      const key = digit === "9" ? "6" : digit
      if (!glyphs.has(key)) glyphs.set(key, new Path2D(OUTLINES[key]))
      ctx.save()
      if (digit === "9") {
        ctx.translate(64, 100)
        ctx.rotate(Math.PI)
      }
      ctx.fill(glyphs.get(key), "evenodd")
      ctx.restore()
      ctx.translate(advance(digit) + gap, 0)
    }
    if (mark) ctx.fillRect(-width - gap + 5, 108, width - 10, 12)
    ctx.restore()
  }
  ctx.restore()
}
