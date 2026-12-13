// One gesture and one release path shared by the standalone canvas hook and
// the Rapier hook. Positions are relative to the stage, speeds in stages/s.
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x))
export const STILL = { x: 0, y: 0, vx: 0, vy: 0 }

// Integrate changes of velocity, so reversing a shake counts even if the
// pointer stops just before release. Both engines decay this in simulation time.
export function shakeDelta(previous, motion) {
  return Math.hypot(motion.vx - previous.vx, motion.vy - previous.vy) * 0.13
}

export function throwPower(gesture, power) {
  return Math.min(1, power * 0.65 + Math.hypot(gesture.vx, gesture.vy) * 0.18)
}

export function manualTimeout(payload) {
  const ms = payload.manual_timeout_ms
  if (ms === null) return 0
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : 30_000
}

export function cupControls(el, stage, payload, move, pour) {
  const controls = document.createElement("div")
  controls.className = "dicex-cup-controls"
  const hint = document.createElement("span")
  hint.dataset.dicexHint = ""
  hint.id = `${el.id}-cup-hint`
  const button = document.createElement("button")
  button.type = "button"
  button.dataset.dicexRelease = ""
  button.setAttribute("aria-describedby", hint.id)
  controls.append(hint, button)
  stage.appendChild(controls)
  let drag = null, motion = STILL, released = false, disposed = false, timer = null

  function sync() {
    // LiveView still merges data-* attributes on phx-update="ignore" nodes.
    // Restore stage state on a parent patch without replacing the controls.
    stage.dataset.dicexCup = released ? "pouring" : drag ? "dragging" : "loaded"
    if (!released) {
      hint.textContent = payload.cup_hint ?? el.dataset.cupHint ?? "Shake and tip to roll"
      button.textContent = payload.release_label || el.dataset.releaseLabel || "Release dice"
    }
  }
  sync()

  const previous = document.activeElement
  const modal = el.closest('[role="dialog"][aria-modal="true"]')
  if (previous === document.body || el.contains(previous) || modal) {
    button.focus({ preventScroll: true })
  }

  const delay = manualTimeout(payload)
  const deadline = delay ? performance.now() + delay : null

  function dropCapture() {
    const current = drag
    drag = null
    if (current && stage.hasPointerCapture?.(current.id)) stage.releasePointerCapture(current.id)
  }

  function hide() {
    clearTimeout(timer)
    dropCapture()
    const restore = document.activeElement === button
    controls.remove()
    const target = modal && !modal.contains(previous) ? modal : previous
    if (restore && target?.isConnected && !target.closest("[inert]")) {
      target.focus({ preventScroll: true })
    }
  }

  function release(gesture = STILL) {
    if (disposed || released) return
    released = true
    stage.dataset.dicexCup = "pouring"
    hide()
    pour(gesture)
  }

  function scheduleTimeout() {
    if (disposed || released || deadline === null) return
    const left = deadline - performance.now()
    // Web timers use signed 32-bit delays, even on 64-bit platforms.
    if (left > 0) timer = setTimeout(scheduleTimeout, Math.min(0x7fffffff, Math.ceil(left)))
    else release()
  }

  function down(event) {
    event.stopPropagation()
    if (released || drag || event.isPrimary === false || event.button !== 0 || button.contains(event.target)) return
    const rect = stage.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    event.preventDefault()
    drag = {
      id: event.pointerId, rect, time: event.timeStamp,
      startX: event.clientX, startY: event.clientY,
      x: event.clientX, y: event.clientY
    }
    motion = STILL
    stage.dataset.dicexCup = "dragging"
    stage.setPointerCapture?.(event.pointerId)
    move(STILL)
  }

  function track(event) {
    if (!drag || drag.id !== event.pointerId) return
    event.stopPropagation()
    const { width, height, top } = drag.rect
    const dt = Math.max(8, event.timeStamp - drag.time) / 1000
    const x = (event.clientX - drag.startX) / width
    const y = (event.clientY - drag.startY) / height
    const blend = 1 - Math.exp(-dt * 23)
    const velocity = (diff, extent, last) =>
      clamp(last * (1 - blend) + blend * diff / (dt * extent), -5, 5)
    motion = {
      x: clamp(x, -0.6, 0.6), y: clamp(y, -0.6, 0.6),
      vx: velocity(event.clientX - drag.x, width, motion.vx),
      vy: velocity(event.clientY - drag.y, height, motion.vy)
    }
    drag.x = event.clientX
    drag.y = event.clientY
    drag.time = event.timeStamp
    move(motion)
    // Let a vertical shake cross the centre freely. Only a deliberate trip
    // to the bottom edge pours early. Pointer-up always throws.
    if (y >= 0.16 && event.clientY - top >= height * 0.9) release(motion)
  }

  function up(event) {
    if (event.pointerId !== drag?.id) return
    track(event)
    release(motion)
  }

  function cancel(event) {
    if (event.pointerId !== drag?.id) return
    dropCapture()
    move(STILL)
    stage.dataset.dicexCup = "loaded"
  }

  function key(event) {
    if (released || (event.key !== " " && event.key !== "Enter" && event.code !== "Space")) return
    event.stopPropagation()
    event.preventDefault()
    if (!event.repeat) release()
  }

  function click(event) {
    // A native click follows pointerup. Keep this handler until settle so
    // neither the drag nor a button press can dismiss a parent LiveView modal.
    event.stopPropagation()
    release()
  }

  const handlers = { pointerdown: down, pointermove: track, pointerup: up,
    pointercancel: cancel, lostpointercapture: cancel, keydown: key, click }
  for (const [type, handler] of Object.entries(handlers)) stage.addEventListener(type, handler)
  scheduleTimeout()

  return {
    sync,
    // A WebGL loss must not ask for a second gesture, or restart the clock.
    resume(active) {
      if (released) return { ...active, roll_mode: "auto" }
      const remaining = deadline === null ? 0 : Math.max(1, Math.ceil(deadline - performance.now()))
      return { ...active, manual_timeout_ms: remaining }
    },
    destroy() {
      if (disposed) return
      disposed = true
      for (const [type, handler] of Object.entries(handlers)) stage.removeEventListener(type, handler)
      if (!released) hide()
      delete stage.dataset.dicexCup
    }
  }
}
