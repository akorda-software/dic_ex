defmodule DicEx.Roller do
  @moduledoc false

  # Evaluates the parser's AST into a %DicEx.Result{}. The RNG is threaded
  # explicitly so a deterministic stub (tests) or a seeded default (reproducible
  # sessions) can be swapped in without touching the evaluator.

  alias DicEx.{Parser, Result, RNG, RollLimitError}

  # Defence in depth for `r` (repeat): the parser rejects conditions that match
  # every face, but a biased custom RNG could still keep matching forever.
  @max_rerolls 100
  @default_max_rolls 20_000

  @doc """
  Evaluates an AST produced by `DicEx.Parser.parse/1`.

  `rng` is either a module implementing `DicEx.RNG` (stateless, e.g. the
  default `:rand`-backed one) or a `{module, state}` tuple for stateful RNGs
  such as the deterministic test stub. Returns `{%Result{}, final_rng}`.

  `:max_rolls` limits random draws across all pools, including discarded
  rerolls and exploded dice (default `20_000`). Exceeding it raises
  `DicEx.RollLimitError`. The legacy per-die caps of 100 rerolls and 50 bonus
  explosion dice also remain in force.
  """
  def evaluate(ast, rng, opts \\ []) do
    max_rolls = Keyword.get(opts, :max_rolls, @default_max_rolls)

    unless is_integer(max_rolls) and max_rolls > 0 do
      raise ArgumentError, "max_rolls must be a positive integer"
    end

    {groups, {rng, _remaining, _limit}} = eval_node(ast, 1, [], {rng, max_rolls, max_rolls})
    total = Enum.reduce(groups, 0, fn g, acc -> acc + g.subtotal end)
    {%Result{expression: nil, total: total, groups: Enum.reverse(groups)}, rng}
  end

  defp eval_node({:num, n}, sign, acc, rng), do: {[num_group(sign * n) | acc], rng}

  defp eval_node({:dice, count, sides, mods}, sign, acc, rng) do
    {group, rng} = roll_dice(count, sides, mods, rng)
    {[%{group | subtotal: sign * group.subtotal} | acc], rng}
  end

  defp eval_node({:neg, node}, sign, acc, rng), do: eval_node(node, -sign, acc, rng)

  defp eval_node({:op, op, left, right}, sign, acc, rng) do
    # Carry the sign down to leaves and prepend each group once. This avoids
    # repeatedly copying the growing left-hand group list for long expressions,
    # while draws still happen strictly in source order.
    {acc, rng} = eval_node(left, sign, acc, rng)
    right_sign = if op == :-, do: -sign, else: sign
    eval_node(right, right_sign, acc, rng)
  end

  # --- dice pool evaluation ------------------------------------------------
  # Modifier application order (D&D conventional):
  #   1. reroll  — replaces qualifying base rolls
  #   2. explode — chains bonus dice on a max result
  #   3. min/max — clamps every recorded value
  #   4. keep/drop — selects the final pool
  #   5. cs/cf — counts successes minus failures instead of summing faces

  defp roll_dice(count, sides, mods, rng) do
    # Resolve modifier specifications once for the pool, not once per die.
    reroll = reroll_spec(mods)
    explode = explode_spec(mods, sides)
    selection = selection(mods)
    {raw_rolls, rng} = roll_pool(count, sides, reroll, explode, rng, [])
    rolls = apply_bounds(raw_rolls, mods)
    {kept_rolls, applied} = apply_selection(rolls, selection)
    subtotal = score(kept_rolls, mods)

    group = %{
      kind: :dice,
      notation: nil,
      sides: sides,
      subtotal: subtotal,
      modifiers: applied ++ extended_modifiers(mods),
      rolls: if(is_nil(selection), do: rolls, else: mark_kept(rolls, kept_rolls))
    }

    {group, rng}
  end

  defp roll_pool(0, _sides, _reroll, _explode, rng, acc), do: {Enum.reverse(acc), rng}

  defp roll_pool(count, sides, reroll, explode, rng, acc) do
    {base, rng} = next_roll(sides, rng)
    {base, rng} = apply_reroll(base, sides, reroll, rng)
    {acc, rng} = record_roll(base, sides, explode, rng, acc)
    roll_pool(count - 1, sides, reroll, explode, rng, acc)
  end

  defp record_roll(value, _sides, nil, rng, acc),
    do: {[%{value: value, kept: true, exploded: false} | acc], rng}

  defp record_roll(value, sides, spec, rng, acc),
    do: expand_explode(value, sides, spec, rng, acc, 0)

  # Recursively explode a max result. `count` is how many dice are already in
  # the accumulator (0 == the triggering die). Penetrate subtracts 1 from every
  # bonus die's recorded value (min 1); the trigger die keeps full value.
  defp expand_explode(value, sides, {mode, op, threshold} = spec, rng, acc, count) do
    is_trigger? = count == 0
    floor = if sides == :fate, do: -1, else: 1
    recorded = if is_trigger? or mode != :penetrate, do: value, else: max(value - 1, floor)
    entry = %{value: recorded, kept: true, exploded: not is_trigger?}

    if Parser.compare(value, op, threshold) and count < 50 do
      {next, rng} = next_roll(sides, rng)
      expand_explode(next, sides, spec, rng, [entry | acc], count + 1)
    else
      {[entry | acc], rng}
    end
  end

  defp apply_reroll(value, _sides, nil, rng), do: {value, rng}

  defp apply_reroll(value, sides, {op, threshold, budget}, rng),
    do: reroll_step(value, sides, op, threshold, budget, rng)

  defp reroll_step(value, sides, op, threshold, budget, rng) do
    if budget > 0 and Parser.compare(value, op, threshold) do
      {v, rng} = next_roll(sides, rng)
      reroll_step(v, sides, op, threshold, budget - 1, rng)
    else
      {value, rng}
    end
  end

  defp reroll_spec(mods) do
    Enum.find_value(mods, fn
      {:reroll, op, v, mode} -> {op, v, if(mode == :once, do: 1, else: @max_rerolls)}
      _ -> nil
    end)
  end

  defp apply_bounds(rolls, mods) do
    Enum.reduce(mods, rolls, fn
      {:min, minimum}, rolls -> Enum.map(rolls, &%{&1 | value: max(&1.value, minimum)})
      {:max, maximum}, rolls -> Enum.map(rolls, &%{&1 | value: min(&1.value, maximum)})
      _, rolls -> rolls
    end)
  end

  defp score(rolls, mods) do
    counters = Enum.filter(mods, &match?({kind, _, _} when kind in [:success, :failure], &1))

    if counters == [] do
      Enum.sum(Enum.map(rolls, & &1.value))
    else
      counters |> Enum.map(&count_score(rolls, &1)) |> Enum.sum()
    end
  end

  defp count_score(rolls, {kind, op, threshold}) do
    count = Enum.count(rolls, &Parser.compare(&1.value, op, threshold))
    if kind == :success, do: count, else: -count
  end

  # Old groups exposed only their effective selection modifier. Preserve those
  # maps byte-for-byte while retaining the new rules for consumers to inspect.
  defp extended_modifiers(mods) do
    Enum.filter(mods, fn
      {kind, _} when kind in [:min, :max] -> true
      {kind, _, _} when kind in [:success, :failure] -> true
      {:explode, _, _, _} -> true
      _ -> false
    end)
  end

  # --- keep / drop selection ----------------------------------------------

  defp apply_selection(rolls, selection) do
    case selection do
      nil ->
        {rolls, []}

      {:keep_high, n} ->
        kept = top_n(rolls, n)
        {kept, [{:keep_high, n}]}

      {:keep_low, n} ->
        kept = bottom_n(rolls, n)
        {kept, [{:keep_low, n}]}

      {:drop_high, n} ->
        dropped = top_n(rolls, n)
        kept = rolls -- dropped
        {kept, [{:drop_high, n}]}

      {:drop_low, n} ->
        dropped = bottom_n(rolls, n)
        kept = rolls -- dropped
        {kept, [{:drop_low, n}]}
    end
  end

  # Only one selection modifier is meaningful per pool; last one wins.
  defp selection(mods) do
    mods
    |> Enum.filter(&match?({k, _} when k in [:keep_high, :keep_low, :drop_high, :drop_low], &1))
    |> List.last()
  end

  defp top_n(rolls, n) do
    rolls
    |> Enum.sort_by(& &1.value, :desc)
    |> Enum.take(n)
  end

  defp bottom_n(rolls, n) do
    rolls
    |> Enum.sort_by(& &1.value, :asc)
    |> Enum.take(n)
  end

  defp mark_kept(rolls, kept_rolls) do
    # Count how many of each {value, exploded} pair must be kept, then decrement
    # so duplicate face values are marked positionally — a MapSet would dedupe
    # identical pairs and undercount the kept dice (e.g. 4d6dl1 on all 5s).
    counts =
      Enum.reduce(kept_rolls, %{}, fn r, acc ->
        Map.update(acc, {r.value, r.exploded}, 1, &(&1 + 1))
      end)

    {marked, _} =
      Enum.map_reduce(rolls, counts, fn roll, counts ->
        key = {roll.value, roll.exploded}

        case counts do
          %{^key => n} when n > 0 ->
            {%{roll | kept: true}, Map.put(counts, key, n - 1)}

          _ ->
            {%{roll | kept: false}, counts}
        end
      end)

    marked
  end

  # --- helpers --------------------------------------------------------------

  defp explode_spec(mods, sides) do
    Enum.find_value(mods, fn
      {:explode, mode} -> {mode, :eq, if(sides == :fate, do: 1, else: sides)}
      {:explode, mode, op, threshold} -> {mode, op, threshold}
      _ -> nil
    end)
  end

  defp num_group(n) do
    %{kind: :modifier, notation: nil, sides: nil, subtotal: n, modifiers: [], rolls: []}
  end

  # Every draw, including discarded rerolls and bonus dice, spends the same
  # per-expression budget. No process dictionary or caller RNG state is used.
  defp next_roll(_sides, {_rng, 0, limit}) do
    raise RollLimitError, "maximum random draws exceeded (max #{limit})"
  end

  defp next_roll(sides, {rng, remaining, limit}) do
    draw_sides = if sides == :fate, do: 3, else: sides
    {value, rng} = RNG.next(rng, draw_sides)
    value = if sides == :fate, do: value - 2, else: value
    {value, {rng, remaining - 1, limit}}
  end
end
