// Entry point. Bundling this file produces priv/static/dic_ex.min.js which
// exposes the LiveView hooks as named exports on `window.DicExHooks`.
//
// Both hooks accept dic_ex:roll, with optional roll_mode: "manual".
// They report landed (3D) or settled (2D). Pick one via the `:engine` option
// ("3d" | "2d"); the LiveComponent mounts the matching hook name.
//
// In your app.js:
//   import { DiceRoller, DiceRoller2D } from "dic_ex"   // (if re-bundling)
//   // or, using the prebuilt bundle:
//   const hooks = {
//     DiceRoller:   window.DicExHooks.DiceRoller,    // 3D (Three.js + Rapier)
//     DiceRoller2D: window.DicExHooks.DiceRoller2D   // 2D (canvas)
//   }

import DiceRollerHook from "./hook.js"
import DiceRoller2DHook from "./hook_2d.js"

export const DiceRoller = DiceRollerHook
export const DiceRoller2D = DiceRoller2DHook

if (typeof window !== "undefined") {
  window.DicExHooks = window.DicExHooks || {}
  window.DicExHooks.DiceRoller = DiceRollerHook
  window.DicExHooks.DiceRoller2D = DiceRoller2DHook
}
