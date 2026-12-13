defmodule DicExWeb.DiceRollerTest do
  use ExUnit.Case, async: true

  import ExUnit.CaptureLog
  import Phoenix.LiveViewTest

  alias DicEx.RNG.Deterministic
  alias DicExWeb.DiceRoller
  alias Phoenix.LiveView.{Socket, Utils}

  defp socket(opts \\ %{}) do
    {:ok, socket} = DiceRoller.mount(%Socket{private: %{live_temp: %{}}})
    {:ok, socket} = DiceRoller.update(Map.merge(%{id: "roller"}, opts), socket)
    socket
  end

  defp event(socket, name, params) do
    {:noreply, socket} = DiceRoller.handle_event(name, params, socket)
    socket
  end

  defp roll(socket, expression), do: event(socket, "roll", %{"expression" => expression})

  defp pushed(socket), do: Utils.get_push_events(socket)

  describe "rolling" do
    test "remembers the submitted expression" do
      socket = socket() |> roll("2d6")
      assert socket.assigns.expression == "2d6"
      assert socket.assigns.pending_result.expression == "2d6"
    end

    test "pushes an authoritative roll tagged with its nonce by default" do
      socket = socket() |> roll("1d20")
      assert [["dic_ex:roll:roller", payload]] = pushed(socket)
      assert payload.authoritative == true
      assert payload.nonce == socket.assigns.roll_nonce
    end

    test "invalid expressions surface an error instead of rolling" do
      socket = socket() |> roll("1d6r<=6")
      assert socket.assigns.error =~ "every face"
      refute socket.assigns.rolling
      assert render_component(DiceRoller, id: "r") =~ "dicex-stage"
    end

    test "the reveal fallback is delivered to the LiveView process" do
      socket = socket(%{reveal_timeout: 10}) |> roll("1d20")
      nonce = socket.assigns.roll_nonce
      # send_update_after targets self(): the old Task-based timer sent it to
      # the Task's own pid, so the fallback never fired.
      assert_receive {:phoenix, :send_update, {{DiceRoller, "roller"}, %{reveal_nonce: ^nonce}}},
                     500
    end

    test "superseded and completed rolls release their reveal timers" do
      first = socket() |> roll("1d20")
      first_timer = first.assigns.reveal_timer
      assert is_integer(Process.read_timer(first_timer))
      second = roll(first, "1d6")
      second_timer = second.assigns.reveal_timer
      refute Process.read_timer(first_timer)
      assert is_integer(Process.read_timer(second_timer))
      settled = event(second, "dic_ex:settled:roller", %{"nonce" => second.assigns.roll_nonce})
      assert settled.assigns.reveal_timer == nil
      refute Process.read_timer(second_timer)
    end

    @tag :capture_log
    test "fallback reveals only the roll it was armed for" do
      socket = socket() |> roll("1d20")
      {:ok, stale} = DiceRoller.update(%{reveal_nonce: 0}, socket)
      assert stale.assigns.rolling
      {:ok, fresh} = DiceRoller.update(%{reveal_nonce: socket.assigns.roll_nonce}, socket)
      refute fresh.assigns.rolling
      assert fresh.assigns.result == socket.assigns.pending_result
    end
  end

  describe "manual rolls" do
    test "hosts can detect each mode and old components still start automatically" do
      assert DicEx.renderer_capabilities() == %{
               authoritative_3d: true,
               manual_3d: true,
               manual_2d: true,
               d4_bottom_read: true
             }

      for opts <- [%{}, %{roll_mode: :unknown}] do
        assert [[_, %{roll_mode: "auto"}]] = socket(opts) |> roll("d6") |> pushed()
      end
    end

    test "manual cup options are independent of engine and authority" do
      for {engine, physics, authoritative} <- [
            {"3d", true, false},
            {"3d", false, true},
            {"2d", true, true},
            {"2d", false, true}
          ] do
        opts = %{
          roll_mode: "manual",
          engine: engine,
          physics: physics,
          labels: %{"cup_hint" => "Agita el cubilete", "release_label" => "Lanzar dados"}
        }

        rendered = render_component(DiceRoller, Map.to_list(Map.put(opts, :id, "roller")))
        assert rendered =~ ~s(data-release-label="Lanzar dados")
        assert rendered =~ ~s(data-cup-hint="Agita el cubilete")
        assert rendered =~ ~s(data-roll-mode="manual")
        refute rendered =~ ~s(aria-hidden="true")

        pending = socket(opts) |> roll("8d6")

        assert [
                 [
                   "dic_ex:roll:roller",
                   %{
                     roll_mode: "manual",
                     manual_timeout_ms: 30_000,
                     authoritative: ^authoritative,
                     nonce: 1,
                     groups: [%{sides: 6, rolls: rolls}],
                     cup_hint: "Agita el cubilete",
                     release_label: "Lanzar dados"
                   }
                 ]
               ] = pushed(pending)

        assert length(rolls) == 8
        assert Process.read_timer(pending.assigns.reveal_timer) in 35_000..36_000
      end
    end

    test "zero and nil have no implicit reveal deadline and preserve exact landed order" do
      for timeout <- [0, nil] do
        pending =
          socket(%{
            roll_mode: "manual",
            physics: true,
            manual_timeout_ms: timeout,
            on_roll: self()
          })
          |> roll("1d4+2d20kh1")

        assert [[_, %{manual_timeout_ms: ^timeout, authoritative: false}]] = pushed(pending)
        refute pending.assigns.reveal_timer
        refute_received {:dic_ex_rolled, _}
        params = %{"nonce" => 1, "values" => [3, 5, 17]}
        done = event(pending, "dic_ex:landed:roller", params)
        assert done.assigns.result.total == 20
        assert ["dic_ex:result:roller", %{nonce: 1, total: 20}] = List.last(pushed(done))
        assert_received {:dic_ex_rolled, %{result: %{total: 20}}}
        event(done, "dic_ex:landed:roller", params)
        refute_received {:dic_ex_rolled, _}
      end
    end

    test "explicit server timeout closes a waiting cup, stale timers are harmless" do
      opts = %{
        roll_mode: "manual",
        manual_timeout_ms: 0,
        reveal_timeout: 20,
        labels: %{release: "Lanzar"}
      }

      pending = socket(opts) |> roll("d20")
      assert [[_, %{release_label: "Lanzar"}]] = pushed(pending)
      assert_receive {:phoenix, :send_update, {{DiceRoller, "roller"}, %{reveal_nonce: 1}}}, 500
      {:ok, done} = DiceRoller.update(%{reveal_nonce: 1}, pending)
      refute done.assigns.rolling
      assert ["dic_ex:result:roller", %{nonce: 1}] = List.last(pushed(done))
      {:ok, next} = DiceRoller.update(%{reveal_nonce: 1}, roll(done, "d6"))
      assert next.assigns.rolling
    end

    test "manual timeout validation and overflow protection" do
      for timeout <- [-1, "6000", 2.5, 4_294_967_296] do
        invalid = socket(%{roll_mode: "manual", manual_timeout_ms: timeout}) |> roll("d6")
        assert invalid.assigns.error =~ "manual_timeout_ms"
        refute invalid.assigns.rolling
      end

      max = socket(%{roll_mode: "manual", manual_timeout_ms: 4_294_967_295}) |> roll("d6")
      assert is_reference(max.assigns.reveal_timer)
    end
  end

  describe "landed events" do
    test "clearing the input mid-roll does not crash the reveal" do
      socket = socket() |> roll("1d20") |> event("clear", %{})
      socket = event(socket, "dic_ex:landed:roller", %{"values" => [20]})
      refute socket.assigns.rolling
      assert socket.assigns.result.expression == "1d20"
    end

    test "authoritative rolls ignore the values the client reports" do
      socket = socket(%{rng: {Deterministic, [7]}}) |> roll("1d20")
      socket = event(socket, "dic_ex:landed:roller", %{"values" => [20]})
      assert socket.assigns.result.total == 7
      assert [["dic_ex:roll:roller", %{authoritative: true}]] = pushed(socket)
    end

    test "physics mode uses validated landed values" do
      socket = socket(%{physics: true, rng: {Deterministic, [7, 3]}}) |> roll("2d20kh1")
      assert [[_, %{authoritative: false}]] = pushed(socket)
      socket = event(socket, "dic_ex:landed:roller", %{"values" => [12, 19]})
      assert socket.assigns.result.total == 19
    end

    test "physical results commit corrected kept flags exactly once without another roll" do
      socket =
        socket(%{physics: true, rng: {Deterministic, [18, 4]}, on_roll: self()})
        |> roll("2d20kh1")

      nonce = socket.assigns.roll_nonce
      assert [["dic_ex:roll:roller", initial]] = pushed(socket)
      assert initial.authoritative == false
      assert Enum.map(hd(initial.groups).rolls, & &1.kept) == [true, false]

      socket = event(socket, "dic_ex:landed:roller", %{"nonce" => nonce, "values" => [3, 19]})
      result = socket.assigns.result
      expected = result |> DicEx.Result.to_roll_event() |> Map.put(:nonce, nonce)

      assert [
               ["dic_ex:roll:roller", ^initial],
               ["dic_ex:result:roller", ^expected]
             ] = pushed(socket)

      assert expected.total == 19
      assert Enum.map(hd(expected.groups).rolls, & &1.kept) == [false, true]
      assert Enum.map(hd(expected.groups).rolls, & &1.value) == [3, 19]
      assert_received {:dic_ex_rolled, %{component: "roller", result: ^result}}

      socket = event(socket, "dic_ex:landed:roller", %{"nonce" => nonce, "values" => [20, 20]})
      socket = event(socket, "dic_ex:settled:roller", %{"nonce" => nonce})
      {:ok, socket} = DiceRoller.update(%{reveal_nonce: nonce}, socket)
      assert socket.assigns.result == result
      assert length(pushed(socket)) == 2
      refute_received {:dic_ex_rolled, _}
    end

    test "invalid physical reports commit the exact server fallback presentation" do
      socket =
        socket(%{physics: true, rng: {Deterministic, [7, 3]}, on_roll: self()})
        |> roll("2d20kh1")

      fallback = socket.assigns.pending_result
      nonce = socket.assigns.roll_nonce

      capture_log(fn ->
        socket = event(socket, "dic_ex:landed:roller", %{"nonce" => nonce, "values" => [999]})
        assert socket.assigns.result == fallback
        expected = fallback |> DicEx.Result.to_roll_event() |> Map.put(:nonce, nonce)
        assert ["dic_ex:result:roller", ^expected] = List.last(pushed(socket))
        assert_received {:dic_ex_rolled, %{result: ^fallback}}
        refute_received {:dic_ex_rolled, _}
      end)
    end

    test "physical reveal timeout also commits its server result exactly once" do
      socket = socket(%{physics: true, rng: {Deterministic, [4, 18]}}) |> roll("2d20kh1")
      nonce = socket.assigns.roll_nonce
      fallback = socket.assigns.pending_result
      {:ok, socket} = DiceRoller.update(%{reveal_nonce: nonce}, socket)
      expected = fallback |> DicEx.Result.to_roll_event() |> Map.put(:nonce, nonce)
      assert ["dic_ex:result:roller", ^expected] = List.last(pushed(socket))
      {:ok, socket} = DiceRoller.update(%{reveal_nonce: nonce}, socket)
      assert length(pushed(socket)) == 2
    end

    test "physics eligibility and replay honor the limits that accepted the roll" do
      original_limits = [max_dice: 150, max_length: 512, max_rolls: 150]
      expression = String.duplicate(" ", 260) <> "150d6kh1"

      socket =
        socket(%{physics: true, limits: original_limits, rng: {Deterministic, []}})
        |> roll(expression)

      assert [[_, %{authoritative: false}]] = pushed(socket)
      assert socket.assigns.pending_limits == original_limits

      # A parent update affects subsequent rolls, not this pending result.
      {:ok, socket} =
        DiceRoller.update(%{id: "roller", physics: true, limits: [max_dice: 1]}, socket)

      values = List.duplicate(2, 149) ++ [6]
      socket = event(socket, "dic_ex:landed:roller", %{"values" => values})
      assert socket.assigns.result.total == 6
      assert socket.assigns.result.expression == expression
      assert socket.assigns.pending_limits == []
      refute socket.assigns.rolling

      socket = roll(socket, "2d6")
      assert socket.assigns.error =~ "too many dice"
    end

    test "physics mode rejects malformed or out-of-range values" do
      for values <- [["20"], [nil], [21], [0], [5, 5], "20", nil] do
        socket = socket(%{physics: true, rng: {Deterministic, [7]}}) |> roll("1d20")

        log =
          capture_log(fn ->
            socket = event(socket, "dic_ex:landed:roller", %{"values" => values})
            assert socket.assigns.result.total == 7
          end)

        assert log =~ "invalid landed values"
      end
    end

    test "physics mode handles any JSON event shape by revealing its server fallback" do
      for params <- [nil, "invalid", 3, 1.5, true, false, [1], [], %{}] do
        socket =
          socket(%{physics: true, rng: {Deterministic, [7]}, on_roll: self()}) |> roll("1d20")

        log =
          capture_log(fn ->
            revealed = event(socket, "dic_ex:landed:roller", params)
            refute revealed.assigns.rolling
            assert revealed.assigns.result.total == 7
            assert revealed.assigns.pending_result == nil
            assert_received {:dic_ex_rolled, %{result: %{total: 7}}}
          end)

        assert log =~ "invalid landed values"
      end
    end

    test "physics mode stays authoritative for explode, reroll and odd dice" do
      for expression <- [
            "1d6!",
            "1d20r1",
            "1d100",
            "1d7",
            "2d6+1d3",
            "4dF",
            "1d6!>=5",
            "1d6min10",
            "1d6max-2",
            "3d6cs>=5cf=1"
          ] do
        socket = socket(%{physics: true}) |> roll(expression)
        assert [[_, %{authoritative: true}]] = pushed(socket), expression
      end
    end

    test "the 2D engine is always authoritative" do
      socket = socket(%{physics: true, engine: "2d"}) |> roll("1d20")
      assert [[_, %{authoritative: true}]] = pushed(socket)
    end

    test "events from a previous roll are ignored" do
      socket = socket() |> roll("1d20")
      stale = socket.assigns.roll_nonce - 1
      socket = event(socket, "dic_ex:settled:roller", %{"nonce" => stale})
      assert socket.assigns.rolling
      socket = event(socket, "dic_ex:settled:roller", %{"nonce" => socket.assigns.roll_nonce})
      refute socket.assigns.rolling
    end

    test "reports addressed to a different component cannot reveal this roll" do
      socket = socket() |> roll("1d20")
      params = %{"nonce" => socket.assigns.roll_nonce, "values" => [20]}
      assert event(socket, "dic_ex:settled:other", params).assigns.rolling
      assert event(socket, "dic_ex:landed:other", params).assigns.rolling
    end

    test "changing engines replays the pending result authoritatively with its original nonce" do
      socket = socket(%{physics: true, rng: {Deterministic, [7]}}) |> roll("1d20")
      nonce = socket.assigns.roll_nonce
      assert [[_, %{authoritative: false}]] = pushed(socket)
      {:ok, socket} = DiceRoller.update(%{id: "roller", engine: "2d"}, socket)
      assert socket.assigns.pending_authoritative
      assert ["dic_ex:roll:roller", replay] = List.last(pushed(socket))
      assert replay.nonce == nonce
      assert replay.authoritative
      assert replay.total == 7
      {:ok, socket} = DiceRoller.update(%{id: "roller", engine: "3d", physics: true}, socket)
      assert socket.assigns.pending_authoritative
      socket = event(socket, "dic_ex:landed:roller", %{"nonce" => nonce, "values" => [20]})
      assert socket.assigns.result.total == 7
    end
  end

  describe "state" do
    test "parent re-renders don't reset the expression to the default" do
      socket = socket(%{default: "2d6"}) |> event("add-die", %{"die" => "d6"})
      assert socket.assigns.expression == "3d6"
      {:ok, socket} = DiceRoller.update(%{id: "roller", default: "2d6", theme: "arcane"}, socket)
      assert socket.assigns.expression == "3d6"
      {:ok, socket} = DiceRoller.update(%{id: "roller", default: "1d8"}, socket)
      assert socket.assigns.expression == "1d8"
    end

    test "typing keeps the expression in sync for tray clicks" do
      socket = socket() |> event("change", %{"expression" => "1d8+2"})
      socket = event(socket, "add-die", %{"die" => "d4"})
      assert socket.assigns.expression == "1d8+2+1d4"
    end

    test "tray increments the trailing term, not the first match" do
      socket = socket(%{default: "1d6+1d8+1d6"}) |> event("add-die", %{"die" => "d6"})
      assert socket.assigns.expression == "1d6+1d8+2d6"
      socket = socket(%{default: "1d16"}) |> event("add-die", %{"die" => "d6"})
      assert socket.assigns.expression == "1d16+1d6"
    end

    test "unknown tray values are ignored" do
      socket = socket() |> event("add-die", %{"die" => "d6)|("})
      assert socket.assigns.expression == "1d20"
    end
  end

  describe "on_roll" do
    defp reveal(opts) do
      socket = socket(opts) |> roll("1d20")
      event(socket, "dic_ex:settled:roller", %{})
    end

    test "notifies a pid" do
      reveal(%{on_roll: self()})
      assert_received {:dic_ex_rolled, %{component: "roller", result: %DicEx.Result{}}}
    end

    test "notifies a registered name" do
      Process.register(self(), :dic_ex_on_roll_test)
      reveal(%{on_roll: :dic_ex_on_roll_test})
      assert_received {:dic_ex_rolled, _}
    end

    test "a dead or malformed target logs instead of crashing" do
      for target <- [:dic_ex_not_registered, {:via, Registry, {DicEx.NoSuchRegistry, :x}}, "x"] do
        log = capture_log(fn -> refute reveal(%{on_roll: target}).assigns.rolling end)
        assert log =~ "on_roll"
      end
    end
  end

  describe "render" do
    test "uses English labels by default and accepts overrides" do
      html = render_component(DiceRoller, id: "r")
      assert html =~ "Roll"
      assert html =~ "clear"

      html = render_component(DiceRoller, id: "r", labels: %{roll: "Tirar", clear: "limpiar"})
      assert html =~ "Tirar"
      assert html =~ "limpiar"
    end
  end

  describe "customization" do
    test "malformed limits render a useful error and block rolls without loosening policy" do
      for limits <- [nil, %{}, [:bad], [max_dice: 0], [max_length: "20"], [max_rolls: -1]] do
        socket = socket(%{limits: limits, on_roll: self()}) |> roll("1d6")
        assert socket.assigns.error =~ "invalid limits"
        refute socket.assigns.rolling
        assert socket.assigns.pending_result == nil
        assert [["dic_ex:error:roller", _]] = pushed(socket)
        refute_received {:dic_ex_rolled, _}
        assert render_component(DiceRoller, id: "r", limits: limits) =~ "invalid limits"
      end
    end

    test "invalid timeouts and non-string defaults cannot crash a render or roll" do
      for opts <- [
            %{reveal_timeout: -1},
            %{reveal_timeout: nil},
            %{reveal_timeout: "100"},
            %{reveal_timeout: 4_294_967_296},
            %{default: %{}},
            %{default: nil},
            %{default: <<255>>}
          ] do
        socket = socket(opts) |> roll("1d6")
        assert is_binary(socket.assigns.configuration_error)
        refute socket.assigns.rolling
        assert render_component(DiceRoller, Map.to_list(Map.put(opts, :id, "r"))) =~ "dicex-error"
      end
    end

    test "corrected configuration clears its error and preserves the requested limits" do
      socket = socket(%{limits: [max_dice: 0]})

      {:ok, socket} =
        DiceRoller.update(
          %{
            id: "roller",
            limits: [max_dice: 1],
            default: "1d6",
            rng: {Deterministic, [4]},
            animation: "none"
          },
          socket
        )

      assert socket.assigns.configuration_error == nil
      assert socket.assigns.error == nil
      assert roll(socket, "2d6").assigns.error =~ "too many dice"
      assert roll(socket, "1d6").assigns.result.total == 4
    end

    test "custom trays accept arbitrary valid dice and only configured buttons" do
      socket =
        socket(%{default: "", quick_dice: [7, "D%", "d6", "d6", "d0", "d1001", "1d6!", nil]})

      assert socket.assigns.quick_dice == ["d7", "d%", "d6"]
      socket = event(socket, "add-die", %{"die" => "d7"})
      assert socket.assigns.expression == "1d7"
      socket = event(socket, "add-die", %{"die" => "d7"})
      assert socket.assigns.expression == "2d7"
      assert event(socket, "add-die", %{"die" => "d20"}).assigns.expression == "2d7"
    end

    test "Fate tray buttons build a repeated Fate pool" do
      socket = socket(%{default: "", quick_dice: ["df"]})
      assert socket.assigns.quick_dice == ["dF"]
      socket = socket |> event("add-die", %{"die" => "dF"}) |> event("add-die", %{"die" => "dF"})
      assert socket.assigns.expression == "2dF"
    end

    test "presets validate expressions and roll only server-owned entries" do
      socket =
        socket(%{
          rng: {Deterministic, [6]},
          presets: [
            %{label: "Damage", expression: "1d6+2"},
            %{"label" => "Percentile", "expression" => "d%"},
            %{label: "Invalid", expression: "1d6r<=6"},
            %{label: nil, expression: "1d6"}
          ]
        })

      assert length(socket.assigns.presets) == 2
      refute event(socket, "roll-preset", %{"index" => "-1"}).assigns.rolling
      refute event(socket, "roll-preset", %{"index" => "0oops"}).assigns.rolling
      socket = event(socket, "roll-preset", %{"index" => "0", "expression" => "1d100"})
      assert socket.assigns.pending_result.total == 8
      assert socket.assigns.expression == "1d6+2"
    end

    test "hidden stages and disabled animation reveal once without waiting for JS" do
      for opts <- [%{show_stage: false}, %{animation: "none"}] do
        socket =
          socket(Map.merge(%{on_roll: self(), physics: true, rng: {Deterministic, [4]}}, opts))

        socket = roll(socket, "1d6")
        refute socket.assigns.rolling
        assert socket.assigns.result.total == 4
        assert [[_, %{authoritative: true}]] = pushed(socket)
        assert_received {:dic_ex_rolled, %{result: %{total: 4}}}
        event(socket, "dic_ex:settled:roller", %{})
        refute_received {:dic_ex_rolled, _}
      end
    end

    test "reduced animation always retains the server result in physics mode" do
      socket = socket(%{animation: "reduced", physics: true}) |> roll("1d6")
      assert [[_, %{authoritative: true}]] = pushed(socket)
    end

    test "renders accessible configuration and safe styling" do
      html =
        render_component(DiceRoller,
          id: "r",
          quick_dice: [],
          show_controls: false,
          show_stage: false,
          stage_height: 180,
          size: "sm",
          animation: "none",
          class: "my-roller",
          theme: "forest",
          theme_overrides: %{accent: "#fff"}
        )

      assert html =~ "data-size=\"sm\""
      assert html =~ "data-animation=\"none\""
      assert html =~ "--dicex-stage-h: 180px"
      assert html =~ "--dicex-accent: #fff"
      assert html =~ "my-roller"
      assert html =~ "aria-busy=\"false\""
      assert html =~ "data-show-stage=\"false\""
      refute html =~ "dicex-controls"

      html =
        render_component(DiceRoller,
          id: "r",
          stage_height: "1px; color: red",
          animation: "broken",
          labels: %{"roll" => "Tirar", "clear" => 123}
        )

      refute html =~ "1px; color"
      assert html =~ "data-animation=\"auto\""
      assert html =~ "Tirar"
      assert html =~ "clear"
    end

    test "stage visibility is controlled outside the ignored stage node" do
      for visible <- [false, true] do
        html = render_component(DiceRoller, id: "r", show_stage: visible)
        assert html =~ "data-show-stage=\"#{visible}\""
        [stage] = Regex.run(~r/<div[^>]*class="dicex-stage"[^>]*>/s, html)
        assert stage =~ "phx-update=\"ignore\""
        refute stage =~ ~r/\s+hidden(?:\s|=|>)/
      end
    end

    test "rendered presets preserve their label and expression" do
      html =
        render_component(DiceRoller,
          id: "r",
          presets: [%{label: "Attack", expression: "2d20kh1+5"}]
        )

      assert html =~ "Attack"
      assert html =~ "title=\"2d20kh1+5\""
      assert html =~ "phx-click=\"roll-preset\""
    end
  end
end
