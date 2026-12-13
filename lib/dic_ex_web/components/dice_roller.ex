if Code.ensure_loaded?(Phoenix.LiveComponent) and Code.ensure_loaded?(Jason) do
  defmodule DicExWeb.DiceRoller do
    @moduledoc """
    A self-contained LiveComponent that renders an interactive tabletop dice roller.

    Drop it into any LiveView (inline or as a modal) and it manages its own state:
    the current expression, the quick dice tray, and the last roll result. The 3D
    animation is driven by the `DiceRoller` JavaScript hook which lives in
    `priv/static/dic_ex.min.js`.

    ## Usage

        # in your LiveView template (inline)
        <.live_component module={DicExWeb.DiceRoller} id="dice-roller" />

        # as a modal — wrap it however you like
        <.modal :if={@show_roller}>
          <.live_component module={DicExWeb.DiceRoller} id="dice-roller" />
        </.modal>

    ## Options

      * `default` — initial expression (default `"1d20"`). Only applied when it
        changes, so parent re-renders never wipe what the player typed.
      * `theme` — `"obsidian"` (default), `"arcane"` or `"dnd"`, or a custom
        palette map (see `DicEx.Theme`).
      * `engine` — `"3d"` (default, Three.js + Rapier) or `"2d"` (canvas).
      * `roll_mode` — `"auto"` (default) or `"manual"` for a cup that the player
        can shake, tip or release by click, Space or Enter in either engine.
      * `manual_timeout_ms` — release the cup after this many milliseconds
        (default `30_000`). With `0` or `nil`, wait for the player indefinitely
        unless you supply an explicit server `reveal_timeout`.
      * `physics` — `false` (default) or `true`. By default the server's roll is
        always the result: the 3D dice tumble physically and settle on the
        faces Elixir chose. With `physics={true}` the 3D engine becomes
        *physics-is-truth*: the faces that land are reported back and become
        the result. The client decides that outcome, so only use it where
        cheating does not matter. It only applies to pools of d4/d6/d8/d10/d12/d20
        with optional keep/drop modifiers; other rolls stay server-authoritative.
      * `rng` — RNG module or `{module, state}` for the rolls (default `nil` ⇒
        `DicEx.RNG.Default`). Pass `DicEx.RNG.Entropy` for cryptographic,
        non-replayable randomness.
      * `limits` — keyword list of parse limits passed to `DicEx.roll_e/2`
        (`:max_dice`, `:max_sides`, `:max_length`, `:max_rolls`). A pending
        physics roll retains the limits under which it was accepted.
      * `labels` — map overriding the UI strings: `:add`, `:clear`, `:roll`,
        `:rolling`, `:placeholder`, `:input`, `:cup_hint`, `:release_label`
        (or `:release`). Defaults are English.
      * `quick_dice` — tray dice as integers or strings (`[6, 20, "d%", "dF"]`).
        Defaults to the classic six polyhedra; `[]` hides the tray.
      * `presets` — up to 24 `%{label: "Attack", expression: "2d20kh1+5"}`
        maps. Clicking a preset immediately rolls its validated expression.
      * `theme_overrides` — partial palette layered over `theme`.
      * `size` — `"sm"`, `"md"` (default), or `"lg"`.
      * `stage_height` — optional height in pixels (`120..1200`).
      * `show_controls` / `show_stage` — booleans, both default `true`.
        With the stage hidden, rolls reveal immediately on the server.
      * `animation` — `"auto"` (default, honours reduced-motion preferences),
        `"full"`, `"reduced"` (brief static 2D reveal), or `"none"` (immediate).
        Reduced or disabled animation uses the server's result in physics mode.
      * `class` — additional CSS class for the component root.
      * `reveal_timeout` — milliseconds before the result is revealed even if the
        dice never report settling (default `6000`, integer `0..4_294_967_295`).
        A positive manual wait is added to this time.
      * `on_roll` — a `pid`, registered name, `{name, node}`, `{:global, name}`
        or `{:via, module, name}` to notify of every roll via `send/2` with
        `{:dic_ex_rolled, %{result: result, component: id}}`.

    ## Receiving rolls

        <.live_component module={DicExWeb.DiceRoller} id="roller"
          on_roll={self()} />

        def handle_info({:dic_ex_rolled, %{result: result}}, socket) do
          # result is a %DicEx.Result{}; feed its JSON map to the LLM
          {:noreply, socket}
        end
    """

    use Phoenix.LiveComponent

    # The component is only defined when Phoenix LiveView is available so the
    # pure-rolling core stays usable without any web dependency.

    require Logger

    alias DicEx.{Parser, Result, Theme}
    alias DicEx.RNG.Deterministic

    @quick_dice ~w(d4 d6 d8 d10 d12 d20)

    # Geometry the 3D engine can read a landed face from without bias.
    @physical_sides [4, 6, 8, 10, 12, 20]
    @limit_options [:max_dice, :max_sides, :max_length, :max_rolls]

    @default_labels %{
      add: "add",
      clear: "clear",
      roll: "Roll",
      rolling: "rolling…",
      placeholder: "1d4+2d6, 2d20kh1+5, 8d6! ...",
      input: "Dice expression",
      cup_hint: "Shake and tip to roll",
      release_label: "Release dice"
    }

    # Fallback only: if the dice never report settling (scene failed to init,
    # tab was backgrounded, ...) reveal anyway after a generous timeout. The
    # "dic_ex:settled"/"dic_ex:landed" events are the primary, in-sync paths.
    @reveal_fallback 6000
    @manual_timeout 30_000
    @max_timeout 4_294_967_295

    # The LiveView hook name is what actually swaps the render engine. Both
    # hooks speak the same dic_ex:roll / dic_ex:settled contract, so the rest of
    # the component (state, roll logic, reveal) is identical for 2D and 3D.
    defp hook_name("2d"), do: "DiceRoller2D"
    defp hook_name(_), do: "DiceRoller"

    # Theme can be a built-in name or a custom palette map. We resolve it once
    # into the chrome CSS vars (inline) and the canvas palette (JSON for the JS
    # hooks), so hosts can skin the roller without touching the bundle.
    defp resolve_theme(theme, overrides) do
      palette = Theme.resolve(theme, overrides)

      name =
        if is_binary(theme) or (is_atom(theme) and not is_nil(theme)),
          do: to_string(theme)

      {palette, name}
    end

    defp style_vars(palette) do
      palette
      |> Theme.css_vars()
      |> Enum.map_join("; ", fn {k, v} -> "#{k}: #{v}" end)
    end

    @impl true
    def render(assigns) do
      ~H"""
      <div
        id={@id}
        class={["dicex-roller", "dicex-engine-#{@engine}", @theme_class, @class]}
        style={@style_vars <> if(@stage_height, do: "; --dicex-stage-h: #{@stage_height}px", else: "")}
        phx-hook={hook_name(@engine)}
        data-palette={@canvas_palette}
        data-size={@size}
        data-animation={@animation}
        data-show-stage={to_string(@show_stage)}
        data-roll-mode={@roll_mode}
        data-cup-hint={@labels.cup_hint}
        data-release-label={@labels.release_label}
        aria-busy={to_string(@rolling and @roll_mode != "manual")}
      >
        <div
          class="dicex-stage"
          id={"#{@id}-stage"}
          data-dicex-stage
          phx-update="ignore"
        >
        </div>

        <div class="dicex-controls" :if={@show_controls}>
          <div class="dicex-tray" :if={@quick_dice != []}>
            <button
              :for={d <- @quick_dice}
              type="button"
              class="dicex-die-btn"
              title={"#{@labels.add} #{d}"}
              phx-click="add-die"
              phx-target={@myself}
              phx-value-die={d}
            >
              {d}
            </button>
          </div>

          <div class="dicex-presets" :if={@presets != []}>
            <button
              :for={{preset, index} <- Enum.with_index(@presets)}
              type="button"
              class="dicex-preset-btn"
              title={preset.expression}
              phx-click="roll-preset"
              phx-target={@myself}
              phx-value-index={index}
            >
              {preset.label}
            </button>
          </div>

          <form
            phx-submit="roll"
            phx-change="change"
            phx-target={@myself}
            class="dicex-form"
          >
            <input
              class="dicex-input"
              type="text"
              name="expression"
              value={@expression}
              placeholder={@labels.placeholder}
              aria-label={@labels.input}
              aria-invalid={to_string(not is_nil(@error))}
              aria-describedby={@error && "#{@id}-error"}
              maxlength={@max_length}
              autocomplete="off"
            />
            <button type="button" class="dicex-clear-btn" phx-click="clear" phx-target={@myself}>
              {@labels.clear}
            </button>
            <button type="submit" class="dicex-roll-btn">{@labels.roll}</button>
          </form>
        </div>

        <div id={"#{@id}-error"} class="dicex-error" role="alert" :if={@error}>{@error}</div>

        <div class="dicex-result" role="status" aria-live="polite" :if={@rolling}>
          <div class="dicex-total dicex-rolling-total">{@labels.rolling}</div>
        </div>

        <div class="dicex-result" role="status" aria-live="polite" aria-atomic="true" :if={not @rolling and @result}>
          <div class="dicex-total">{@result.total}</div>
          <div class="dicex-breakdown">
            <span :for={r <- breakdown(@result)} class={["dicex-pill", r.kept && "dicex-kept", !r.kept && "dicex-dropped"]}>
              {r.value}
            </span>
          </div>
          <div class="dicex-expression">{@result.expression}</div>
        </div>
      </div>
      """
    end

    @impl true
    def mount(socket) do
      {:ok,
       socket
       |> assign(:expression, "1d20")
       |> assign(:default, nil)
       |> assign(:result, nil)
       |> assign(:pending_result, nil)
       |> assign(:pending_limits, [])
       |> assign(:pending_authoritative, true)
       |> assign(:rolling, false)
       |> assign(:roll_nonce, 0)
       |> assign(:error, nil)
       |> assign(:configuration_error, nil)
       |> assign_theme("obsidian")
       |> assign(:engine, "3d")
       |> assign(:roll_mode, "auto")
       |> assign(:manual_timeout_ms, @manual_timeout)
       |> assign(:pending_options, %{})
       |> assign(:physics, false)
       |> assign(:rng, nil)
       |> assign(:limits, [])
       |> assign(:max_length, Parser.default_limits().max_length)
       |> assign(:labels, @default_labels)
       |> assign(:quick_dice, @quick_dice)
       |> assign(:presets, [])
       |> assign(:size, "md")
       |> assign(:stage_height, nil)
       |> assign(:show_controls, true)
       |> assign(:show_stage, true)
       |> assign(:animation, "auto")
       |> assign(:class, nil)
       |> assign(:reveal_timeout, @reveal_fallback)
       |> assign(:reveal_timer, nil)
       |> assign(:on_roll, nil)}
    end

    # Collapse a theme option into the three assigns the template needs:
    # the resolved palette, the optional built-in class name, and the JSON
    # canvas palette shipped to the JS hooks.
    defp assign_theme(socket, theme, overrides \\ %{}) do
      {palette, name} = resolve_theme(theme, overrides)

      socket
      |> assign(:theme, theme)
      |> assign(:theme_class, if(name, do: "dicex-theme-#{name}"))
      |> assign(:style_vars, style_vars(palette))
      |> assign(:canvas_palette, Jason.encode!(Theme.canvas_palette(palette)))
    end

    # The fallback timer carries the roll's nonce so it can't reveal a later
    # roll's result if it fires stale (e.g. roll A settled, roll B started,
    # then A's timer wakes).
    @impl true
    def update(%{reveal_nonce: nonce}, socket) do
      {:ok,
       if(socket.assigns.roll_nonce == nonce,
         do: maybe_reveal(socket, socket.assigns.pending_result, :timeout),
         else: socket
       )}
    end

    def update(%{id: id} = opts, socket) do
      previous_engine = socket.assigns.engine
      {limits, timeout, manual_timeout, configuration_error} = normalize_configuration(opts)

      socket =
        socket
        |> assign(:id, id)
        |> assign(:configuration_error, configuration_error)
        |> assign(:error, configuration_error || previous_expression_error(socket))
        |> assign_theme(Map.get(opts, :theme, "obsidian"), Map.get(opts, :theme_overrides, %{}))
        |> assign(:engine, if(Map.get(opts, :engine) == "2d", do: "2d", else: "3d"))
        |> assign(:roll_mode, choice(opts[:roll_mode], ~w(auto manual), "auto"))
        |> assign(:manual_timeout_ms, manual_timeout)
        |> assign(:physics, Map.get(opts, :physics, false) == true)
        |> assign(:rng, Map.get(opts, :rng))
        |> assign(:limits, limits)
        |> assign(
          :max_length,
          Keyword.get(limits, :max_length, Parser.default_limits().max_length)
        )
        |> assign(:labels, normalize_labels(Map.get(opts, :labels, %{})))
        |> assign(
          :quick_dice,
          normalize_quick_dice(Map.get(opts, :quick_dice, @quick_dice), limits)
        )
        |> assign(:presets, normalize_presets(Map.get(opts, :presets, []), limits))
        |> assign(:size, choice(Map.get(opts, :size), ~w(sm md lg), "md"))
        |> assign(:stage_height, stage_height(Map.get(opts, :stage_height)))
        |> assign(:show_controls, Map.get(opts, :show_controls, true) != false)
        |> assign(:show_stage, Map.get(opts, :show_stage, true) != false)
        |> assign(
          :animation,
          choice(Map.get(opts, :animation), ~w(auto full reduced none), "auto")
        )
        |> assign(:class, if(is_binary(opts[:class]), do: opts[:class]))
        |> assign(:on_roll, Map.get(opts, :on_roll))
        |> assign(:reveal_timeout, timeout)

      {:ok,
       socket
       |> assign_default(opts, configuration_error)
       |> replay_after_engine_change(previous_engine)}
    end

    # Tray buttons accumulate dice into the hand, so mixed pools like
    # "1d4+2d6" build up naturally (click d4, d6, d6). Repeated clicks on the
    # same plain trailing term increment its count instead of stacking terms.
    @impl true
    def handle_event("add-die", %{"die" => die}, socket) do
      if die in socket.assigns.quick_dice do
        {:noreply,
         socket
         |> assign(:expression, append_die(socket.assigns.expression, die))
         |> assign(:error, nil)}
      else
        {:noreply, socket}
      end
    end

    def handle_event("add-die", _params, socket), do: {:noreply, socket}

    def handle_event("roll-preset", %{"index" => index}, socket) when is_binary(index) do
      preset =
        socket.assigns.presets
        |> Enum.with_index()
        |> Enum.find_value(fn {preset, i} -> if Integer.to_string(i) == index, do: preset end)

      if preset, do: perform_roll(preset.expression, socket), else: {:noreply, socket}
    end

    def handle_event("roll-preset", _params, socket), do: {:noreply, socket}

    # Keeps the server's copy of the expression in sync with what is typed, so
    # tray clicks append to the visible text rather than to a stale value.
    def handle_event("change", %{"expression" => expression}, socket)
        when is_binary(expression) do
      {:noreply, assign(socket, :expression, expression)}
    end

    def handle_event("change", _params, socket), do: {:noreply, socket}

    def handle_event("clear", _params, socket) do
      {:noreply, socket |> assign(:expression, "") |> assign(:error, nil)}
    end

    # Primary reveal path: the JS hook reports that every die has finished its
    # settle animation, so we reveal the result exactly in sync with the dice.
    # The event name carries this component's id so several rollers can coexist
    # in the same LiveView without cross-firing each other's reveal.
    def handle_event("dic_ex:settled:" <> id, params, socket) do
      if id != socket.assigns.id or stale?(socket, params),
        do: {:noreply, socket},
        else: {:noreply, maybe_reveal(socket, socket.assigns.pending_result)}
    end

    # The 3D hook reports the faces that are up once the dice rest. For an
    # authoritative roll (the default) those are the faces the server chose and
    # the event is just a "settled" signal. In physics mode the landed values
    # become the result after validation; anything implausible falls back to
    # the server's own roll.
    def handle_event("dic_ex:landed:" <> id, params, socket) do
      %{pending_result: pending, pending_authoritative: authoritative} = socket.assigns

      cond do
        id != socket.assigns.id or stale?(socket, params) or is_nil(pending) ->
          {:noreply, socket}

        authoritative ->
          {:noreply, maybe_reveal(socket, pending)}

        true ->
          values = if is_map(params), do: Map.get(params, "values")
          result = physical_result(pending, values, socket.assigns.pending_limits)
          {:noreply, maybe_reveal(socket, result)}
      end
    end

    def handle_event("roll", %{"expression" => expression}, socket) when is_binary(expression) do
      perform_roll(expression, socket)
    end

    def handle_event("roll", _params, socket) do
      perform_roll(socket.assigns.expression, socket)
    end

    defp perform_roll(_expression, %{assigns: %{configuration_error: reason}} = socket)
         when is_binary(reason) do
      {:noreply,
       socket
       |> assign(:error, reason)
       |> push_event(error_event(socket.assigns.id), %{message: reason})}
    end

    defp perform_roll(expression, socket) do
      socket = assign(socket, :expression, expression)

      case DicEx.roll_e(expression, roll_opts(socket.assigns)) do
        {:ok, result} ->
          # animation kicks off immediately; the result is revealed when the dice
          # report settling/landing, with a fallback timer as safety. The nonce
          # tags this roll so stale events and timers can't reveal it twice or
          # reveal the wrong roll.
          nonce = socket.assigns.roll_nonce + 1

          authoritative = server_authoritative?(socket.assigns, expression)

          options = roll_options(socket.assigns)
          socket = arm_reveal_timer(socket, nonce, options)

          socket =
            socket
            |> assign(:rolling, true)
            |> assign(:result, nil)
            |> assign(:error, nil)
            |> assign(:pending_result, result)
            |> assign(:pending_limits, Keyword.take(socket.assigns.limits, @limit_options))
            |> assign(:pending_authoritative, authoritative)
            |> assign(:pending_options, options)
            |> assign(:roll_nonce, nonce)
            |> push_roll(result, authoritative, nonce)

          socket =
            if animated?(socket.assigns), do: socket, else: maybe_reveal(socket, result)

          {:noreply, socket}

        {:error, reason} ->
          {:noreply,
           socket
           |> assign(:error, reason)
           |> push_event(error_event(socket.assigns.id), %{message: reason})}
      end
    end

    defp roll_opts(%{rng: rng, limits: limits}) do
      if rng, do: [{:rng, rng} | limits], else: limits
    end

    defp animated?(assigns), do: assigns.show_stage and assigns.animation != "none"

    defp roll_options(%{roll_mode: "manual"} = assigns) do
      %{
        roll_mode: "manual",
        manual_timeout_ms: assigns.manual_timeout_ms,
        cup_hint: assigns.labels.cup_hint,
        release_label: assigns.labels.release_label
      }
    end

    defp roll_options(_assigns), do: %{roll_mode: "auto"}

    defp arm_reveal_timer(socket, nonce, options) do
      socket = cancel_reveal_timer(socket)
      timeout = socket.assigns.reveal_timeout
      wait = Map.get(options, :manual_timeout_ms) || 0

      timer =
        if animated?(socket.assigns) and is_integer(timeout) do
          send_update_after(
            self(),
            __MODULE__,
            %{id: socket.assigns.id, reveal_nonce: nonce},
            min(wait + timeout, @max_timeout)
          )
        end

      assign(socket, :reveal_timer, timer)
    end

    defp cancel_reveal_timer(socket) do
      if socket.assigns.reveal_timer, do: Process.cancel_timer(socket.assigns.reveal_timer)
      assign(socket, :reveal_timer, nil)
    end

    defp server_authoritative?(
           %{physics: true, engine: "3d", show_stage: true, animation: mode, limits: limits},
           expression
         )
         when mode in ["auto", "full"], do: not physically_rollable?(expression, limits)

    defp server_authoritative?(_assigns, _expression), do: true

    # Events from an older roll (in flight when a new one started) carry its
    # nonce and are dropped. Hooks that predate the nonce send none.
    defp stale?(socket, params) do
      case params do
        %{"nonce" => nonce} -> nonce != socket.assigns.roll_nonce
        _ -> false
      end
    end

    # Physics-is-truth only works when every die maps 1:1 onto a thrown die
    # with readable, unbiased geometry: no explode/reroll (those need extra or
    # hidden rolls) and only the standard polyhedra.
    defp physically_rollable?(expression, limits) do
      case Parser.parse(expression, limits) do
        {:ok, ast} -> physical_node?(ast)
        _ -> false
      end
    end

    defp physical_node?({:num, _}), do: true
    defp physical_node?({:neg, node}), do: physical_node?(node)
    defp physical_node?({:op, _, l, r}), do: physical_node?(l) and physical_node?(r)

    defp physical_node?({:dice, _count, sides, mods}) do
      sides in @physical_sides and
        Enum.all?(mods, fn
          {kind, _} when kind in [:keep_high, :keep_low, :drop_high, :drop_low] -> true
          _ -> false
        end)
    end

    defp physical_node?(_), do: false

    # Re-evaluates the expression with the landed faces as the dice values, so
    # keep/drop still apply and the total matches the table. The values come
    # from the client, so they must line up exactly with the thrown dice.
    defp physical_result(%Result{} = pending, values, limits) do
      sides = for %{kind: :dice, sides: s, rolls: rolls} <- pending.groups, _ <- rolls, do: s

      valid? =
        is_list(values) and length(values) == length(sides) and
          Enum.all?(Enum.zip(values, sides), fn {v, s} -> is_integer(v) and v in 1..s end)

      if valid? do
        # The parent may change configuration while the dice are in flight.
        # Replay against the limits that accepted this roll, never later props
        # or the parser defaults, and use only the validated physical faces.
        DicEx.roll(pending.expression, [{:rng, {Deterministic, values}} | limits])
      else
        Logger.warning("[dicEx] ignoring invalid landed values: #{inspect(values, limit: 20)}")
        pending
      end
    end

    # Per-instance event names. `push_event/3` broadcasts to every hook on the
    # LiveView, so we suffix the roll/error channels with the component id and
    # each hook only listens for its own.
    defp roll_event(id), do: "dic_ex:roll:#{id}"
    defp error_event(id), do: "dic_ex:error:#{id}"

    defp push_roll(socket, %Result{} = result, authoritative, nonce) do
      payload =
        result
        |> Result.to_roll_event()
        |> Map.merge(socket.assigns.pending_options)
        |> Map.merge(%{authoritative: authoritative, nonce: nonce})

      push_event(socket, roll_event(socket.assigns.id), payload)
    end

    # Physical faces can change which dice are kept, and an invalid report or
    # timeout can restore the server's fallback. Commit that final presentation
    # separately from the animation request; older hooks can ignore this event.
    defp commit_result(socket, result, reason) do
      # A server timeout can also close a manual cup waiting for input.
      manual_timeout = reason == :timeout and socket.assigns.pending_options.roll_mode == "manual"

      if manual_timeout or not socket.assigns.pending_authoritative do
        payload = Result.to_roll_event(result) |> Map.put(:nonce, socket.assigns.roll_nonce)
        push_event(socket, "dic_ex:result:#{socket.assigns.id}", payload)
      else
        socket
      end
    end

    # LiveView remounts the hook when its engine changes. Replay the pending
    # result so the new renderer continues this roll with the same nonce.
    defp replay_after_engine_change(
           %{assigns: %{rolling: true, pending_result: %Result{} = result}} = socket,
           previous
         )
         when previous != socket.assigns.engine do
      socket
      |> assign(:pending_authoritative, true)
      |> push_roll(result, true, socket.assigns.roll_nonce)
    end

    defp replay_after_engine_change(socket, _previous), do: socket

    # Reveal the pending result exactly once. Guards against the settle event
    # and the fallback timer both firing, and against a stale pending result.
    defp maybe_reveal(socket, result, reason \\ :settled)
    defp maybe_reveal(socket, nil, _reason), do: socket
    defp maybe_reveal(%{assigns: %{rolling: false}} = socket, _result, _reason), do: socket

    defp maybe_reveal(socket, result, reason) do
      socket = socket |> cancel_reveal_timer() |> commit_result(result, reason)
      notify_host(socket, result)

      socket
      |> assign(:result, result)
      |> assign(:rolling, false)
      |> assign(:pending_result, nil)
      |> assign(:pending_options, %{})
      |> assign(:pending_limits, [])
    end

    @rolled_msg :dic_ex_rolled

    defp notify_host(socket, %Result{} = result) do
      case socket.assigns.on_roll do
        nil -> :ok
        dest -> deliver(dest, {@rolled_msg, %{result: result, component: socket.assigns.id}})
      end
    end

    # A missing or malformed `on_roll` target must never crash the host
    # LiveView mid-reveal; log it instead.
    defp deliver(dest, payload) do
      case GenServer.whereis(dest) do
        nil -> Logger.warning("[dicEx] on_roll target #{inspect(dest)} is not alive")
        target -> send(target, payload)
      end
    rescue
      e in [ArgumentError, FunctionClauseError] ->
        Logger.warning("[dicEx] invalid on_roll target #{inspect(dest)}: #{Exception.message(e)}")
    end

    defp append_die("", die), do: "1" <> die

    defp append_die(expr, "d" <> sides = die) do
      trailing = ~r/(?<![\dA-Za-z])(\d+)d#{Regex.escape(sides)}$/

      case Regex.run(trailing, expr) do
        [_full, count] ->
          Regex.replace(trailing, expr, "#{String.to_integer(count) + 1}d#{sides}")

        _ ->
          expr <> "+1" <> die
      end
    end

    defp choice(value, choices, default), do: if(value in choices, do: value, else: default)
    defp stage_height(value) when is_integer(value) and value in 120..1200, do: value
    defp stage_height(_), do: nil

    defp normalize_configuration(opts) do
      {limits, limits_error} = normalize_limits(Map.get(opts, :limits, []))

      {timeout, timeout_error} = reveal_timeout(opts)
      manual = Map.get(opts, :manual_timeout_ms, @manual_timeout)

      manual_error =
        unless is_nil(manual) or (is_integer(manual) and manual in 0..@max_timeout),
          do: "manual_timeout_ms must be nil or an integer between 0 and 4294967295"

      {limits, timeout, manual,
       limits_error || timeout_error || manual_error || validate_default(opts)}
    end

    defp previous_expression_error(%{assigns: %{configuration_error: nil, error: error}}),
      do: error

    defp previous_expression_error(_socket), do: nil

    # Only changed, valid defaults seed the input; parent re-renders preserve
    # the player's expression and invalid configuration never reaches HEEx.
    defp assign_default(socket, %{default: default}, nil) when default != socket.assigns.default,
      do: socket |> assign(:default, default) |> assign(:expression, default)

    defp assign_default(socket, _opts, _error), do: socket

    defp normalize_limits(limits) do
      case DicEx.compile("0", limits) do
        {:ok, _} -> {limits, nil}
        {:error, reason} -> {[], "invalid limits: #{reason}"}
      end
    end

    defp reveal_timeout(%{reveal_timeout: value})
         when is_integer(value) and value in 0..@max_timeout,
         do: {value, nil}

    defp reveal_timeout(%{reveal_timeout: _}),
      do: {@reveal_fallback, "reveal_timeout must be an integer between 0 and 4294967295"}

    defp reveal_timeout(%{roll_mode: "manual", manual_timeout_ms: value}) when value in [nil, 0],
      do: {nil, nil}

    defp reveal_timeout(_), do: {@reveal_fallback, nil}

    defp validate_default(opts) do
      case Map.fetch(opts, :default) do
        :error ->
          nil

        {:ok, value} when is_binary(value) ->
          if(String.valid?(value), do: nil, else: "default must be valid UTF-8")

        {:ok, _} ->
          "default must be a string"
      end
    end

    defp normalize_labels(labels) when is_map(labels) do
      release =
        Map.get(labels, :release, Map.get(labels, "release", @default_labels.release_label))

      labels = Map.put_new(labels, "release_label", release)

      Map.new(@default_labels, fn {key, default} ->
        value = Map.get(labels, key, Map.get(labels, Atom.to_string(key), default))
        {key, if(is_binary(value) and String.valid?(value), do: value, else: default)}
      end)
    end

    defp normalize_labels(_), do: @default_labels

    defp normalize_quick_dice(dice, limits) when is_list(dice) do
      dice
      |> Enum.take(32)
      |> Enum.map(fn
        n when is_integer(n) and n > 0 -> "d#{n}"
        d when is_binary(d) -> if(String.downcase(d) == "df", do: "dF", else: String.downcase(d))
        _ -> nil
      end)
      |> Enum.filter(fn
        nil -> false
        d -> Regex.match?(~r/^d(?:[1-9][0-9]*|%|F)$/, d) and valid_expression?(d, limits)
      end)
      |> Enum.uniq()
    end

    defp normalize_quick_dice(_, _limits), do: @quick_dice

    defp normalize_presets(presets, limits) when is_list(presets) do
      for preset <- Enum.take(presets, 24),
          is_map(preset),
          label = Map.get(preset, :label, Map.get(preset, "label")),
          expression = Map.get(preset, :expression, Map.get(preset, "expression")),
          is_binary(label) and byte_size(label) in 1..160,
          is_binary(expression) and valid_expression?(expression, limits),
          do: %{label: label, expression: expression}
    end

    defp normalize_presets(_, _limits), do: []

    defp valid_expression?(expression, limits),
      do: match?({:ok, _}, Parser.parse(expression, limits))

    # Flattens the result into a render-friendly list of {value, kept} pills.
    defp breakdown(%Result{groups: groups}) do
      Enum.flat_map(groups, fn
        %{kind: :dice, rolls: rolls} -> Enum.map(rolls, &%{value: &1.value, kept: &1.kept})
        %{kind: :modifier, subtotal: n} -> [%{value: n, kept: true}]
      end)
    end
  end
end
