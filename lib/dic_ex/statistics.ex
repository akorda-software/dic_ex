defmodule DicEx.Statistics do
  @moduledoc """
  Exact odds for finite dice expressions, without sampling or consuming RNG state.

  Plain pools use convolution; keep/drop pools use weighted order-statistic
  dynamic programming rather than enumerating every possible hand.
  Fate dice, clamps, success/failure counts, constants and subtraction are supported.
  Explosions and rerolls return an error: their odds are not silently approximated.

      iex> {:ok, odds} = DicEx.Statistics.distribution("2d6")
      iex> odds.frequencies[7]
      6
      iex> odds.outcomes
      36
      iex> DicEx.Statistics.probability(odds, :ge, 7)
      0.5833333333333334

  Accepts strings or expressions returned by `DicEx.compile/2`. Supplying
  parser limits with a compiled expression revalidates it against those limits.

  `frequencies` and `outcomes` are exact integers. `mean`, `variance` and
  `probability/3` are floating-point summaries. `max_states` (default `10_000`)
  bounds entries in intermediate distributions, ranked-face tables and selection
  state maps; `max_work` (default `1_000_000`) bounds convolution pairs, selection
  transitions and combinatorial calculations. Power costs also scale with their
  integer size. Requests that exceed either budget return an error. These limits
  are independent of the usual parser limits, which can also be supplied.
  """

  alias DicEx.{Expression, Parser, Roller}
  alias DicEx.RNG.Deterministic

  @parse_opts [:max_dice, :max_sides, :max_length]
  @comparators [:lt, :le, :eq, :ge, :gt]
  @selection [:keep_high, :keep_low, :drop_high, :drop_low]

  @type distribution :: %{
          expression: String.t(),
          frequencies: %{integer() => pos_integer()},
          outcomes: pos_integer(),
          min: integer(),
          max: integer(),
          mean: float(),
          variance: float()
        }

  @doc "Computes an exact total distribution, or returns a bounded-work/unsupported-expression error."
  @spec distribution(term(), keyword()) :: {:ok, distribution()} | {:error, String.t()}
  def distribution(expression, opts \\ [])

  def distribution(expression, opts)
      when (is_binary(expression) or is_struct(expression, Expression)) and is_list(opts) do
    with :ok <- validate_options(opts),
         {:ok, compiled} <- prepare(expression, opts) do
      budget = %{
        remaining: Keyword.get(opts, :max_work, 1_000_000),
        max_states: Keyword.get(opts, :max_states, 10_000)
      }

      {frequencies, _budget} = distribution_node(compiled.ast, budget)
      {:ok, summarize(compiled.source, frequencies)}
    end
  rescue
    ArithmeticError -> {:error, "distribution summary exceeds floating-point range"}
  catch
    {:statistics_error, reason} -> {:error, reason}
  end

  def distribution(expression, _opts)
      when not is_binary(expression) and not is_struct(expression, Expression),
      do: {:error, "dice expression must be a string"}

  def distribution(_expression, _opts), do: {:error, "options must be a keyword list"}

  @doc """
  Returns the probability that a total meets a threshold.

  Comparators are `:lt`, `:le`, `:eq`, `:ge` and `:gt`. For an exact fraction,
  sum the matching `frequencies` and use `outcomes` as the denominator.
  """
  @spec probability(distribution(), :lt | :le | :eq | :ge | :gt, number()) :: float()
  def probability(%{frequencies: frequencies, outcomes: outcomes}, comparator, target)
      when comparator in @comparators and is_number(target) do
    matching =
      Enum.reduce(frequencies, 0, fn {value, count}, total ->
        if Parser.compare(value, comparator, target), do: total + count, else: total
      end)

    ratio(matching, outcomes)
  end

  def probability(_distribution, _comparator, _target),
    do:
      raise(
        ArgumentError,
        "expected a distribution, a comparator (:lt/:le/:eq/:ge/:gt) and a number"
      )

  defp validate_options(opts) do
    cond do
      not Keyword.keyword?(opts) ->
        {:error, "options must be a keyword list"}

      Enum.any?([:max_states, :max_work], fn key ->
        value = Keyword.get(opts, key, 1)
        not (is_integer(value) and value > 0)
      end) ->
        {:error, "max_states and max_work must be positive integers"}

      true ->
        :ok
    end
  end

  defp prepare(%Expression{} = expression, opts) do
    if Enum.any?(@parse_opts, &Keyword.has_key?(opts, &1)),
      do: DicEx.compile(expression.source, Keyword.take(opts, @parse_opts)),
      else: {:ok, expression}
  end

  defp prepare(expression, opts), do: DicEx.compile(expression, Keyword.take(opts, @parse_opts))

  defp distribution_node({:num, value}, budget), do: {%{value => 1}, budget}

  defp distribution_node({:neg, node}, budget) do
    {frequencies, budget} = distribution_node(node, budget)
    {Map.new(frequencies, fn {value, count} -> {-value, count} end), budget}
  end

  defp distribution_node({:op, operator, left, right}, budget) do
    {left, budget} = distribution_node(left, budget)
    {right, budget} = distribution_node(right, budget)
    combine(left, right, operator, budget)
  end

  defp distribution_node({:dice, count, sides, modifiers}, budget) do
    if Enum.any?(modifiers, &(not finite_modifier?(&1))),
      do: fail("exact distributions do not support explosions or rerolls")

    selection = modifiers |> Enum.filter(&selection?/1) |> List.last()
    modifiers = Enum.reject(modifiers, &selection?/1)

    case selected_count(selection, count) do
      {_direction, 0} ->
        width = face_count(sides)
        budget = spend(budget, power_work(width, count))
        {%{0 => Integer.pow(width, count)}, budget}

      {_direction, ^count} ->
        sum_pool(count, sides, modifiers, budget)

      {direction, kept} ->
        selected_pool(count, sides, modifiers, direction, kept, budget)
    end
  end

  defp sum_pool(count, sides, modifiers, budget) do
    {single, budget} = single_die(sides, modifiers, budget)

    case Map.to_list(single) do
      [{value, weight}] ->
        budget = spend(budget, power_work(weight, count))
        {%{(value * count) => Integer.pow(weight, count)}, budget}

      _multiple ->
        Enum.reduce(1..count, {%{0 => 1}, budget}, fn _, {frequencies, budget} ->
          combine(frequencies, single, :+, budget)
        end)
    end
  end

  defp selected_count(nil, count), do: {:high, count}
  defp selected_count({:keep_high, kept}, count), do: {:high, min(kept, count)}
  defp selected_count({:keep_low, kept}, count), do: {:low, min(kept, count)}
  defp selected_count({:drop_high, dropped}, count), do: {:low, max(count - dropped, 0)}
  defp selected_count({:drop_low, dropped}, count), do: {:high, max(count - dropped, 0)}

  defp finite_modifier?({kind, _}) when kind in @selection or kind in [:min, :max], do: true
  defp finite_modifier?({kind, _, _}) when kind in [:success, :failure], do: true
  defp finite_modifier?(_), do: false

  defp selection?({kind, _}) when kind in @selection, do: true
  defp selection?(_), do: false

  defp face_count(:fate), do: 3
  defp face_count(sides), do: sides

  defp single_die(sides, modifiers, budget) do
    width = face_count(sides)
    budget = spend(budget, width)
    ast = {:dice, 1, sides, modifiers}

    frequencies =
      Enum.reduce(1..width, %{}, fn face, frequencies ->
        {result, _rng} = Roller.evaluate(ast, Deterministic.new([face]))
        add(frequencies, result.total, 1, budget)
      end)

    {frequencies, budget}
  end

  defp selected_pool(count, sides, modifiers, direction, kept, budget) do
    width = face_count(sides)
    {ranked, budget} = ranked_faces(sides, modifiers, budget)
    order = if direction == :high, do: :desc, else: :asc

    {buckets, _remaining} =
      ranked
      |> Enum.sort_by(fn {{rank, _score}, _weight} -> rank end, order)
      |> Enum.map_reduce(width, fn {{_rank, score}, weight}, remaining ->
        {{score, weight, remaining - weight}, remaining - weight}
      end)

    {_states, frequencies, budget} =
      Enum.reduce(buckets, {%{{0, 0} => 1}, %{}, budget}, fn bucket,
                                                             {states, frequencies, budget} ->
        select_bucket(bucket, states, frequencies, count, kept, budget)
      end)

    {frequencies, budget}
  end

  # Keep selection ranks separate from scores: cs/cf can make a high face score
  # less than a lower one. Clamped ties share both rank and score, so merging
  # their raw-face multiplicities is exact and greatly reduces the state space.
  defp ranked_faces(sides, modifiers, budget) do
    width = face_count(sides)
    budget = spend(budget, width)
    ast = {:dice, 1, sides, modifiers}

    ranked =
      Enum.reduce(1..width, %{}, fn face, ranked ->
        {result, _rng} = Roller.evaluate(ast, Deterministic.new([face]))
        [%{rolls: [%{value: rank}]}] = result.groups
        add(ranked, {rank, result.total}, 1, budget)
      end)

    {ranked, budget}
  end

  # A state {used, total} has assigned `used` higher-ranked dice, all of them
  # kept. Choosing j dice at this rank contributes C(remaining,j) * weight^j.
  # If they fill the kept slots, every lower die can be summed out immediately
  # via a binomial tail instead of expanding its faces or tracking dropped dice.
  defp select_bucket({score, weight, lower}, states, frequencies, count, kept, budget) do
    {next, frequencies, budget, _tails} =
      Enum.reduce(states, {%{}, frequencies, budget, %{}}, fn {{used, total}, ways},
                                                              {next, frequencies, budget, tails} ->
        remaining = count - used
        needed = kept - used
        {tail, tails, budget} = cached_tail(tails, used, remaining, needed, weight, lower, budget)
        budget = spend(budget, 1)
        frequencies = add(frequencies, total + needed * score, ways * tail, budget)

        {next, budget} =
          continue_selection(
            next,
            {used, total, ways},
            remaining,
            needed,
            {score, weight, lower},
            budget
          )

        {next, frequencies, budget, tails}
      end)

    {next, frequencies, budget}
  end

  defp cached_tail(tails, used, remaining, needed, weight, lower, budget) do
    case Map.fetch(tails, used) do
      {:ok, tail} ->
        {tail, tails, budget}

      :error ->
        # Charge for the exponent size as well as the binomial recurrence, so
        # explicit huge max_dice overrides cannot bypass the work budget.
        budget = spend(budget, power_work(weight + lower, remaining) + needed)
        tail = binomial_tail(remaining, needed, weight, lower)
        {tail, Map.put(tails, used, tail), budget}
    end
  end

  defp binomial_tail(remaining, _needed, weight, 0), do: Integer.pow(weight, remaining)

  defp binomial_tail(remaining, needed, weight, lower) do
    {prefix, _coefficient, _power} =
      Enum.reduce(0..(needed - 1), {0, 1, Integer.pow(lower, remaining)}, fn j,
                                                                             {sum, coefficient,
                                                                              power} ->
        {sum + coefficient * power, div(coefficient * (remaining - j) * weight, j + 1),
         div(power, lower)}
      end)

    Integer.pow(weight + lower, remaining) - prefix
  end

  defp continue_selection(next, _state, _remaining, _needed, {_score, _weight, 0}, budget),
    do: {next, budget}

  defp continue_selection(
         next,
         {used, total, ways},
         remaining,
         needed,
         {score, weight, _lower},
         budget
       ) do
    budget = spend(budget, needed)

    {next, _coefficient} =
      Enum.reduce(0..(needed - 1), {next, 1}, fn j, {next, coefficient} ->
        next = add(next, {used + j, total + j * score}, ways * coefficient, budget)
        {next, div(coefficient * (remaining - j) * weight, j + 1)}
      end)

    {next, budget}
  end

  defp combine(left, right, operator, budget) do
    budget = spend(budget, map_size(left) * map_size(right))
    sign = if operator == :-, do: -1, else: 1

    frequencies =
      Enum.reduce(left, %{}, fn {left_value, left_count}, frequencies ->
        Enum.reduce(right, frequencies, fn {right_value, right_count}, frequencies ->
          add(frequencies, left_value + sign * right_value, left_count * right_count, budget)
        end)
      end)

    {frequencies, budget}
  end

  defp add(frequencies, value, count, budget) do
    frequencies = Map.update(frequencies, value, count, &(&1 + count))

    if map_size(frequencies) > budget.max_states,
      do: fail("exact distribution exceeds max_states")

    frequencies
  end

  defp spend(budget, amount) do
    if amount > budget.remaining, do: fail("exact distribution exceeds max_work")
    %{budget | remaining: budget.remaining - amount}
  end

  # The encoded bit width is a conservative bound for the result size of a
  # power. Charging only one operation (or only its exponent) would permit
  # huge arbitrary-precision allocations with explicit parser-limit overrides.
  defp power_work(base, exponent), do: exponent * bit_size(:binary.encode_unsigned(base))

  defp summarize(expression, frequencies) do
    outcomes = frequencies |> Map.values() |> Enum.sum()
    {minimum, maximum} = frequencies |> Map.keys() |> Enum.min_max()

    # Center first to avoid cancellation in variance when a large constant is
    # added to a small dice pool. Frequencies stay exact throughout evaluation.
    offset_mean =
      Enum.reduce(frequencies, 0.0, fn {value, count}, sum ->
        sum + (value - minimum) * ratio(count, outcomes)
      end)

    variance =
      Enum.reduce(frequencies, 0.0, fn {value, count}, sum ->
        difference = value - minimum - offset_mean
        sum + difference * difference * ratio(count, outcomes)
      end)

    %{
      expression: expression,
      frequencies: frequencies,
      outcomes: outcomes,
      min: minimum,
      max: maximum,
      mean: minimum + offset_mean,
      variance: variance
    }
  end

  defp ratio(0, _denominator), do: 0.0

  defp ratio(numerator, denominator) do
    # Direct `/` can overflow when exact outcome counts are enormous (e.g.
    # repeated clamped pools). Scale each integer to a floating-point mantissa.
    {numerator, numerator_shift} = mantissa(numerator)
    {denominator, denominator_shift} = mantissa(denominator)
    numerator / denominator * :math.pow(2.0, numerator_shift - denominator_shift)
  end

  defp mantissa(integer) do
    shift = max(byte_size(:binary.encode_unsigned(integer)) * 8 - 53, 0)
    {Bitwise.bsr(integer, shift), shift}
  end

  defp fail(reason), do: throw({:statistics_error, reason})
end
