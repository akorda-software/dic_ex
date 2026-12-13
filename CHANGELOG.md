# Changelog

All notable changes to dicEx are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.1] - 2026-12-13

### Added
- Interactive cups for both LiveView hooks and `DicExWeb.DiceRoller`. Set
  `roll_mode: "manual"` to shake, tip, flick or release via button or keyboard.
  The optional `manual_timeout_ms` defaults to 30 seconds. Set it to zero or
  `nil` for player-controlled release. Localize `cup_hint` and `release_label`.
- A hollow kinematic Rapier cup with a temporary lid for 3D throws, and a
  standalone canvas cup with inertia, collisions and bouncing dice in 2D.
  Shake in either direction and release or drag to the bottom edge to pour.
  A button or keyboard throw also gives the dice a randomized tumble.
  Manual 3D supports physical results as well as server-supplied values.
- Renderer capabilities `manual_3d`, `manual_2d` and `d4_bottom_read`.

### Changed
- Automatic server-authoritative 3D throws predict the landing faces with
  Rapier and orient the markings from the first frame. The dice stop without
  a final turn. A percentile pair reports one d100 value to the host.
- Dice use 256 px faces, engraved vector numbers, polygonal bevels and clear
  6/9 underlines. The 3D renderer shares textures across equal shapes, softens
  shadows, antialiases edges and frames the landed dice.
- Read the d4 along the three resting edges. Each edge is labelled with the
  value of the neighbouring face on the table.
- `mix dic_ex.test_assets` now runs the Playwright browser checks alongside
  geometry, lifecycle and physics tests.

### Fixed
- Hook-only trays shrink to fit short dialogs when the host reveals results,
  keeping the landed dice in view.

## [0.5.0] - 2026-12-13

### Changed
- Improved 3D dice readability and framing: increased base die scale (`1.35`),
  tightened the physical arena and camera framing to the playable inner walls,
  steepened the overhead camera angle so top faces are easier to read, and
  pushed depth fog past the arena so distant dice stay crisp.

## [0.4.0] - 2026-10-25

### Added
- `DicEx.stream/2` lazily rolls long sequences without retaining prior results;
  `roll_dice_e/3` provides a safe, typed programmatic roll API.
- Dependency-free performance harness in `bench/benchmark.exs`, deterministic
  input fuzzing, independent probability-oracle tests and a CI check that the
  core compiles and runs without optional web dependencies.
- Fate/Fudge dice (`dF`), success/failure pools (`cs>=7cf=1`), per-die clamps
  (`min3max5`) and conditional explosions (`!>=5`, `!p=6`). Comparators accept
  zero and negative thresholds. Invalid or non-terminating rules are rejected.
- `DicEx.Die` for reusable custom face tables: numeric scores, optional labels,
  duplicate faces and exact integer weights. Custom results use the existing
  result struct and render in 2D, with labels as captions.
- `DicEx.compile/2` and `DicEx.Expression` for reusable parsed expressions;
  `roll_many/3` for batches sharing one RNG stream; `roll_with_state/2` for
  explicitly continuing a seeded or custom RNG sequence.
- Stateful custom RNG callbacks (`roll/2`) through `DicEx.RNG.next/2`.
- `DicEx.Statistics.distribution/2` and `probability/3` for exact, bounded
  finite-pool odds, including keep/drop, Fate, clamps and success/failure rules.
- `DicEx.Result.to_json_map/1` converts tuples and atom values to JSON-compatible
  data while keeping the original `to_map/1` Elixir representation unchanged.
- `max_rolls` draw budget (default `20_000`) counts base rolls, rerolls and
  explosions across one expression. `roll_e/2` reports budget exhaustion as an
  error; existing per-die chain caps remain unchanged.
- Component options `quick_dice`, `presets`, `theme_overrides`, `size`,
  `stage_height`, `show_controls`, `show_stage`, `animation` and `class`.
  Presets are validated server-side and selected by index.
- `frost`, `forest` and `neon` themes, plus `Theme.resolve/2` for sanitized
  overrides layered over any existing theme.
- Reduced-motion preference support, keyboard focus indicators, live result
  announcements and immediate reveal for hidden stages or disabled animation.
- Compatibility fixtures pinning the 0.3.0 AST, seeded outcomes, selection
  precedence, result maps, renderer payloads and public convenience methods.

### Fixed
- 3D geometry: outward d10 winding without changing its spatial numbering;
  shared planar UVs, exact face-normal orientation and upright authoritative
  digits. d4 now uses stable vertex numbering; 6/9 have distinguishing markers.
- Dice spawn within bounded heights, settle at exact surface support, remain
  separated and fit narrow/wide viewports. Dense pools scale down instead of
  spawning arbitrarily high or disappearing outside the camera.
- Dropped 3D dice are visibly dimmed. Physics-mode commits update the final
  kept/dropped flags through an additive result event without rerolling.
- WebGL context loss preserves the current result in the 2D fallback.
- Physics eligibility and landed-result validation preserve the limits that
  were configured when the roll started, even after parent updates.
- Large numeric outcomes carry optional exact display text across JSON so the
  browser cannot silently round their displayed values.
- Programmatic count, sides and modifier inputs are validated before expression
  construction, preventing string values from injecting additional dice.
- Invalid component configuration is reported without crashing the LiveView or
  silently discarding requested limits. Superseded/settled rolls cancel their
  fallback timers; events addressed to another component are ignored.
- Cryptographic RNG rejection sampling now supports explicitly permitted dice
  larger than `2^32` sides instead of looping indefinitely.
- Invalid keyword options, invalid limits and malformed UTF-8 return validation
  errors; expression length is checked before trimming whitespace.
- Custom RNG faces are validated against their declared range.
- Runtime palette changes repaint existing 2D and 3D dice; replaced 3D textures
  are disposed without resetting die positions.
- Fate, custom faces and clamped values outside a physical die's range fall back
  to 2D. Constant-only rolls settle immediately. Legacy events, nonces, callback
  messages and default authority behaviour are preserved.

### Performance
- Expression evaluation now accumulates signed groups linearly, avoiding
  quadratic list copying for long expressions. Dice pools resolve modifier
  rules once and avoid unnecessary temporary lists and kept-flag passes.
- Large custom face tables use binary search for weighted bucket selection;
  small dice retain the lightweight linear path.
- Exact keep/drop probabilities use combinatorial dynamic programming instead
  of enumerating every hand. Intermediate state and work budgets remain enforced.
- 2D face canvases are reused in a bounded per-instance cache, invalidated on
  palette changes and released on teardown. Hidden tabs suspend frame scheduling.

## [0.3.0] - 2026-10-04

### Breaking
- The component is now **server-authoritative by default**: in 3D the dice
  tumble physically and settle on the faces Elixir rolled. The old
  physics-is-truth behaviour is opt-in via `physics={true}`; it only applies to
  d4/d6/d8/d10/d12/d20 pools without explode/reroll, and the landed values are
  validated (count and range) before use. Previously any client could submit
  arbitrary values, a physical d100 could only produce multiples of 10, other
  non-standard dice were biased, and explode/reroll results didn't match the
  dice on the table.
- Expressions are bounded: at most 100 dice, 1000 sides and 256 characters by
  default (override with `:max_dice`, `:max_sides`, `:max_length`).
  `1d6r<=6`-style repeating rerolls that match every face and exploding a d1
  are rejected; both used to hang the calling process.
- `1d6--5` / `1d6+-5` are now syntax errors; a sign is only allowed before the
  first term (`-1d4+5`, which now also works with a dice pool).
- Component UI strings default to English; pass `labels` to localise
  (e.g. `%{roll: "Tirar", clear: "limpiar", ...}`).
- `DicEx.Theme.resolve/1` ignores unknown keys and values that aren't plain CSS
  colours (no `;`, `url(...)`, quotes, ...), instead of creating atoms from them.

### Added
- `d%` percentile notation; `!P` is accepted like `!p`.
- Component options `physics`, `labels`, `limits` and `reveal_timeout`.
- Invalid expressions are shown in the component (`.dicex-error`).
- `on_roll` also accepts `{:global, name}` and `{:via, module, name}`.
- `priv/static/dic_ex_2d.min.js`: 2D-only bundle (~5 KB vs ~2.7 MB).
- `DicEx.renderer_capabilities/0` (`%{authoritative_3d: true}`) and
  `authoritative: true` roll payloads for host-pushed results.
- `DicEx.RNG.Seeded.new/1` for an explicit reproducible RNG state.
- `mix dic_ex.test_assets` and a CI job running it plus a bundle freshness
  check.

### Fixed
- The 6 s reveal fallback never fired (it was sent from a short-lived Task to
  itself), leaving the roller stuck on "rolling" if the dice never settled.
- Pressing "clear" during a 3D roll crashed the host LiveView.
- A typed expression wasn't stored, so the 3D reveal recomputed the previous
  expression and tray clicks appended to stale text.
- Settle/landed reports and fallback timers from a superseded roll are ignored
  (rolls carry a nonce).
- `:seed` no longer reseeds the calling process's global `:rand` state.
- `roll_e/2` returns `{:error, _}` for non-string input and for trailing
  operators such as `"5 !"` (both used to raise).
- A missing or malformed `on_roll` target is logged instead of crashing the
  reveal.
- A parent re-render no longer resets the expression to `default`.
- Tray buttons increment the trailing term (`1d6+1d8+1d6` → `…+2d6`) and ignore
  unknown values.
- Advantage and disadvantage together cancel out in `roll_dice/3`.
- One-off rolls of d100/d7/... show in 2D for that roll only; 3D resumes after.
- A 3D die that never comes to rest is locked after 4.5 s.
- 3D: preserve the latest roll during asynchronous initialization; recover to
  2D on initialization failure and release graphics/physics resources owned so
  far; stop frames when idle, hidden or zero-sized; free the Rapier world and
  WebGL context once on disposal.
- Requested-face orientation of inward-wound d10 geometry.
- `mix dic_ex.build` fails when bundling fails.
- Dev-only Mix tasks (`dic_ex.build`, `dic_ex.test_assets`) are no longer
  shipped in the Hex package.

## [0.2.0] - 2026-06-24

### Changed
- 3D dice now stop exactly where Rapier physics leaves them instead of rotating
  after settling to face the authoritative value.
- Removed the undocumented `!!` (compound explode) token: it parsed but behaved
  identically to `!`. Standard (`!`) and penetrate (`!p`) are unaffected.
- Documentation overhaul: README restructured to match common Hex package
  conventions; the `DicEx` module docs are now generated from it (single source).

### Fixed
- Multi-pool subtraction now applies its sign to every right-hand group and
  preserves group order for 3+ term expressions (e.g. `1d20+5-2`, `2d6-1d4`).
- `kept`/`dropped` flags are now correct for dice pools with duplicate values
  (e.g. `4d6dl1` on tied rolls) — `kept_values/1` and the render no longer
  undercount.
- 3D engine now disposes Three.js geometries, materials and textures on clear
  and teardown, fixing an unbounded GPU-memory leak across rolls.
- 3D hook no longer leaks retry timers while the physics scene initialises, and
  cancels pending work on `destroyed()`.
- `Theme.resolve/1` with a string-keyed map (e.g. from JSON) is now applied
  instead of silently falling back to the defaults.
- LiveView component: the reveal-fallback timer is now tagged per roll so it
  can't overwrite a later roll's result.
- Added `:crypto` to `extra_applications` (used by `DicEx.RNG.Entropy`).

## [0.1.0] - 2026-06-23

### Added
- Initial release.
- Core roller: `DicEx.roll/2`, `DicEx.roll_e/2`, `DicEx.roll_dice/3`, `DicEx.format/1`.
- Dice notation parser supporting `NdS`, `kh/kl/dh/dl`, explode (`!`, `!p`),
  reroll (`r`, `ro`, with comparators), and `+`/`-` expressions.
- Pluggable RNG (`DicEx.RNG`) with default `:rand`-backed and deterministic
  test stubs; `:seed` option for reproducible sequences.
- Structured `%DicEx.Result{}` with `to_map/1` and `kept_values/1`.
- `DicExWeb.DiceRoller` LiveView component (inline/modal, themed).
- Three.js + Rapier 3D visualization: low-poly pixel-art dice and physics tumble.
- `mix dic_ex.build` and `mix dic_ex.install` tasks.
