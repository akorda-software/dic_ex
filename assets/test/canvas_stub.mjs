// The Node suites exercise the geometry and physics without a browser. Real
// Canvas2D rasterization and the shipped bundles are checked in Chromium.
globalThis.Path2D = class {
  constructor(outline) { this.outline = outline }
}

export function stubContext() {
  const gradient = () => ({ addColorStop() {} })
  return new Proxy({ createLinearGradient: gradient, createRadialGradient: gradient },
    { get: (target, key) => target[key] ?? (() => {}) })
}
