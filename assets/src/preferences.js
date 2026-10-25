// Shared by the standalone 2D bundle and the optional 3D hook.
export function animationMode(el) {
  const value = el.dataset.animation
  if (["full", "reduced", "none"].includes(value)) return value
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "reduced" : "full"
}

export function readPalette(el) {
  try { return el.dataset.palette ? JSON.parse(el.dataset.palette) : "obsidian" }
  catch { return "obsidian" }
}
