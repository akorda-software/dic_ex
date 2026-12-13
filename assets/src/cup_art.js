// A continuous leather wrap with blind tooling, a hot-stamped compass rose
// and saddle stitches. The same hide is used on the 3D shell and 2D cutaway.
export function leatherWrap() {
  const canvas = document.createElement("canvas")
  canvas.width = 1024
  canvas.height = 256
  const ctx = canvas.getContext("2d")
  const hide = ctx.createLinearGradient(0, 0, 0, 256)
  for (const [pos, color] of [[0, "#28121b"], [0.16, "#83432b"], [0.53, "#6b2b21"], [0.87, "#491c1a"], [1, "#28101a"]]) {
    hide.addColorStop(pos, color)
  }
  ctx.fillStyle = hide
  ctx.fillRect(0, 0, 1024, 256)

  // Local pattern noise never consumes a die's random samples.
  let grain = 17
  const random = () => ((grain = (Math.imul(grain, 1664525) + 1013904223) >>> 0) / 4294967296)
  for (let i = 0; i < 16000; i++) {
    ctx.fillStyle = i % 2 ? "#ffc18c1f" : "#1c090f40"
    ctx.fillRect(random() * 1024, random() * 256, random() * 6, 1 + random() * 2)
  }

  const line = (points, width, color) => {
    ctx.lineWidth = width
    ctx.strokeStyle = color
    ctx.beginPath()
    for (const [x, y] of points) ctx.lineTo(x, y)
    ctx.stroke()
  }
  for (const y of [42, 212]) {
    line([[0, y + 3], [1024, y + 3]], 4, "#b56742")
    line([[0, y], [1024, y]], 7, "#3b1516")
    ctx.setLineDash([10, 6])
    line([[0, y], [1024, y]], 3, "#e5b570")
    ctx.setLineDash([])
  }

  const brass = ctx.createLinearGradient(0, -72, 0, 72)
  brass.addColorStop(0, "#c07934")
  brass.addColorStop(0.42, "#ffe4a3")
  brass.addColorStop(1, "#b16a2a")
  ctx.translate(0, 128)
  for (let x = 0; x <= 1024; x += 256) {
    ctx.save()
    ctx.translate(x, 0)
    const diamond = [[0, -71], [75, 0], [0, 71], [-75, 0], [0, -71]]
    line([[-128, 0], [-73, 0], [0, -71], [73, 0], [128, 0]], 5, "#a3522e")
    line(diamond, 11, "#320f11")
    line(diamond, 4, brass)
    line([[-63, 0], [0, -58], [63, 0], [0, 58], [-63, 0]], 2, "#ce8952")
    ctx.fillStyle = brass
    ctx.beginPath()
    for (let i = 0; i < 16; i++) {
      const r = i % 2 ? 11 : i % 4 ? 25 : 46
      ctx.lineTo(Math.cos(i * Math.PI / 8) * r, Math.sin(i * Math.PI / 8) * r)
    }
    ctx.fill()
    ctx.fillStyle = "#471c14"
    ctx.beginPath()
    ctx.arc(0, 0, 7, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }
  return canvas
}

// The foot is visible during the pour. Repeat one stamp from the side wrap
// inside a dark leather inset and two concentric brass rings.
export function cupFoot(wrap) {
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = 256
  const ctx = canvas.getContext("2d")
  ctx.drawImage(wrap, 428, 44, 168, 168, 40, 40, 176, 176)
  const shade = ctx.createRadialGradient(128, 128, 0, 128, 128, 128)
  shade.addColorStop(0, "#38131633")
  shade.addColorStop(0.65, "#421c17ef")
  shade.addColorStop(0.68, "#341219")
  shade.addColorStop(1, "#1a0e12")
  ctx.fillStyle = shade
  ctx.fillRect(0, 0, 256, 256)
  for (const [radius, width, color] of [[88, 3, "#be793e"], [98, 1, "#c78b4b"],
    [109, 3, "#975931"], [125, 9, "#f5c57c"]]) {
    ctx.beginPath()
    ctx.arc(128, 128, radius, 0, 2 * Math.PI)
    ctx.lineWidth = width
    ctx.strokeStyle = color
    ctx.stroke()
  }
  return canvas
}
