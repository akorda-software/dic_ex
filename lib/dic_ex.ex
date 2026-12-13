defmodule DicEx do
  readme = Path.expand("../README.md", __DIR__)
  @external_resource readme
  @moduledoc readme
             |> File.read!()
             |> String.split("<!-- MDOC -->")
             |> Enum.fetch!(1)

  alias DicEx.{Expression, Parser, Result, RNG, Roller}

  @default_rng RNG.Default

  @doc """
  Capabilities of the bundled renderer, so hosts can feature-detect across
  package versions. Both hooks support `roll_mode: "manual"` independently of
  the choice of engine. The 3D hook can settle on server-supplied values or
  report physical faces. Read the d4 along its resting edges.
  """
  @spec renderer_capabilities() :: %{
          authoritative_3d: boolean(),
          manual_3d: boolean(),
          manual_2d: boolean(),
          d4_bottom_read: boolean()
        }
  def renderer_capabilities do
    %{authoritative_3d: true, manual_3d: true, manual_2d: true, d4_bottom_read: true}
  end

  @type roll_opt ::
          {:rng, module() | {module(), term()}}
          | {:seed, integer()}
          | {:max_dice, pos_integer()}
          | {:max_sides, pos_integer()}
          | {:max_length, pos_integer()}
          | {:max_rolls, pos_integer()}

  @parse_opts [:max_dice, :max_sides, :max_length]

  @doc """
  Rolls the given expression and returns a `DicEx.Result`.

  ## Options

    * `:seed` — integer seed for a reproducible sequence. The seeded state is
      private to the call; the caller's `:rand` state is left untouched.
    * `:rng` — an explicit RNG module (stateless) or `{module, state}` tuple.
    * `:max_dice` — maximum total dice across the expression (default `100`).
    * `:max_sides` — maximum sides per die (default `1000`).
    * `:max_length` — maximum expression length in characters (default `256`).
    * `:max_rolls` — maximum RNG draws, including rerolls and explosions
      (default `20_000`). Exceeding the budget returns an error in `roll_e/2`.

  Expressions that would never finish (`1d6r<=6`, `1d1!`) are rejected.
  """
  @spec roll(term(), [roll_opt()]) :: Result.t()
  def roll(expression, opts \\ [])

  def roll(expression, opts) when is_binary(expression) or is_struct(expression, Expression) do
    case roll_e(expression, opts) do
      {:ok, result} ->
        result

      {:error, reason} ->
        raise ArgumentError, "invalid dice expression #{inspect(expression)}: #{reason}"
    end
  end

  def roll(expression, _opts) do
    raise ArgumentError, "dice expression must be a string, got: #{inspect(expression)}"
  end

  @doc """
  Like `roll/2` but returns `{:ok, result}` or `{:error, reason}` without
  raising for expression, option or draw-budget errors. Handy when the
  expression comes from untrusted input. Programming errors in a supplied
  custom RNG still raise, preserving the existing contract.
  """
  @spec roll_e(term(), [roll_opt()]) :: {:ok, Result.t()} | {:error, String.t()}
  def roll_e(expression, opts \\ [])

  def roll_e(expression, opts) do
    case roll_with_state(expression, opts) do
      {:ok, result, _rng} -> {:ok, result}
      {:error, reason} -> {:error, reason}
    end
  end

  @doc """
  Validates and compiles an expression for repeated rolls without reparsing.

      iex> {:ok, expression} = DicEx.compile("2d6+3")
      iex> DicEx.roll(expression, rng: DicEx.RNG.Deterministic.new([2, 4])).total
      9

  Accepts the same parse limits as `roll/2`. Compilation never consumes RNG.
  """
  @spec compile(term(), keyword()) :: {:ok, Expression.t()} | {:error, String.t()}
  def compile(expression, opts \\ []) do
    with :ok <- validate_opts(opts),
         {:ok, ast} <- parse(expression, opts) do
      {:ok, %Expression{source: expression, ast: ast}}
    end
  end

  @doc """
  Rolls and returns `{:ok, result, next_rng}` so callers can continue a random
  sequence. Errors return `{:error, reason}`. A seed initializes a sequence;
  use the returned RNG for subsequent rolls rather than passing the seed again.

      iex> {:ok, first, rng} = DicEx.roll_with_state("d6", rng: DicEx.RNG.Deterministic.new([2, 5]))
      iex> {:ok, second, _} = DicEx.roll_with_state("d6", rng: rng)
      iex> {first.total, second.total}
      {2, 5}

  A faulty custom RNG still raises its programming error, as in `roll/2`.
  """
  @spec roll_with_state(term(), [roll_opt()]) ::
          {:ok, Result.t(), RNG.t()} | {:error, String.t()}
  def roll_with_state(expression, opts \\ []) do
    with :ok <- validate_opts(opts),
         {:ok, compiled} <- prepare(expression, opts) do
      evaluate(compiled, resolve_rng(opts), opts)
    end
  end

  @doc """
  Rolls an expression `count` times, parsing once and sharing one RNG stream.

  Returns `{:ok, results}` or `{:error, reason}`. Counts from 0 to 10,000 are
  supported. `:max_rolls` applies to each individual result. Passing a seed
  reproduces the entire batch without resetting the sequence between rolls.

      iex> {:ok, results} = DicEx.roll_many("d6", 3, rng: DicEx.RNG.Deterministic.new([2, 4, 6]))
      iex> Enum.map(results, & &1.total)
      [2, 4, 6]
  """
  @spec roll_many(term(), non_neg_integer(), [roll_opt()]) ::
          {:ok, [Result.t()]} | {:error, String.t()}
  def roll_many(expression, count, opts \\ [])

  def roll_many(expression, count, opts) when is_integer(count) and count in 0..10_000 do
    with :ok <- validate_opts(opts),
         {:ok, compiled} <- prepare(expression, opts) do
      roll_batch(compiled, count, resolve_rng(opts), opts, [])
    end
  end

  def roll_many(_expression, _count, _opts),
    do: {:error, "batch count must be an integer between 0 and 10000"}

  @doc """
  Builds a lazy, infinite stream of results, parsing the expression once.

  Only consumed results are rolled and previous results are not retained.
  Use `Enum.take/2`, `Stream.take/2` or another bounded consumer. Each seeded
  enumeration starts from the same initial RNG state, advances between results
  and leaves the calling process's `:rand` state untouched.

      iex> DicEx.stream("d6", rng: DicEx.RNG.Deterministic.new([2, 4, 6]))
      ...> |> Enum.take(3)
      ...> |> Enum.map(& &1.total)
      [2, 4, 6]

  Invalid input raises `ArgumentError` when the stream is created. A draw-budget
  error raises `ArgumentError` during enumeration; no later results are rolled.
  Faulty custom RNGs raise their programming errors as in `roll/2`.
  """
  @spec stream(term(), [roll_opt()]) :: Enumerable.t()
  def stream(expression, opts \\ []) do
    with :ok <- validate_opts(opts),
         {:ok, compiled} <- prepare(expression, opts) do
      Stream.unfold(resolve_rng(opts), &stream_next(compiled, &1, opts))
    else
      {:error, reason} -> raise ArgumentError, reason
    end
  end

  @doc """
  Convenience for a single typed roll — the shape the dragonEx UI emits.

      DicEx.roll_dice(2, 20)        # 2d20
      DicEx.roll_dice(1, 20, mod: 5) # 1d20 + 5

  ## Options

    * `:mod` — integer modifier added to the total (`+`/`-`).
    * `:advantage` — boolean, keeps highest of 2 (only when `count == 1`).
    * `:disadvantage` — boolean, keeps lowest of 2 (only when `count == 1`).
      Advantage and disadvantage together cancel out (D&D 5e), rolling one die.
    * Plus any option accepted by `roll/2` (`:seed`, `:rng`).
  """
  @spec roll_dice(pos_integer(), pos_integer(), keyword()) :: Result.t()
  def roll_dice(count, sides, opts \\ []) do
    case roll_dice_e(count, sides, opts) do
      {:ok, result} -> result
      {:error, reason} -> raise ArgumentError, reason
    end
  end

  @doc """
  Safe programmatic variant of `roll_dice/3`.

  Returns `{:ok, result}` or `{:error, reason}`. Counts and sides must be
  positive integers, `:mod` an integer or `nil`, and advantage/disadvantage
  booleans or `nil`. Inputs are validated before building notation, so a form
  value cannot inject extra dice into a typed roll.
  """
  @spec roll_dice_e(term(), term(), keyword()) :: {:ok, Result.t()} | {:error, String.t()}
  def roll_dice_e(count, sides, opts \\ []) do
    with :ok <- validate_opts(opts),
         :ok <- validate_dice_opts(count, sides, opts) do
      roll_e(
        dice_expression(count, sides, opts),
        Keyword.take(opts, [:seed, :rng, :max_rolls | @parse_opts])
      )
    end
  end

  defp dice_expression(count, sides, opts) do
    base = "#{count}d#{sides}"

    expr =
      case {Keyword.get(opts, :advantage), Keyword.get(opts, :disadvantage)} do
        {true, true} -> base
        {true, _} when count == 1 -> "2d#{sides}kh1"
        {_, true} when count == 1 -> "2d#{sides}kl1"
        _ -> base
      end

    case Keyword.get(opts, :mod) do
      nil -> expr
      n when n >= 0 -> "#{expr}+#{n}"
      n -> "#{expr}#{n}"
    end
  end

  defp validate_dice_opts(count, sides, opts) do
    with :ok <- validate_dice_size(count, sides),
         :ok <- validate_modifier(opts[:mod]) do
      validate_advantage(opts[:advantage], opts[:disadvantage])
    end
  end

  defp validate_dice_size(count, sides)
       when is_integer(count) and count > 0 and is_integer(sides) and sides > 0, do: :ok

  defp validate_dice_size(_count, _sides),
    do: {:error, "dice count and sides must be positive integers"}

  defp validate_modifier(modifier) when is_integer(modifier) or is_nil(modifier), do: :ok
  defp validate_modifier(_modifier), do: {:error, "mod must be an integer"}

  defp validate_advantage(advantage, disadvantage)
       when advantage in [nil, true, false] and disadvantage in [nil, true, false], do: :ok

  defp validate_advantage(_advantage, _disadvantage),
    do: {:error, "advantage and disadvantage must be booleans"}

  @doc """
  Pretty-prints a result as a human readable string, e.g. `"2d20kh1+5 = 23"`.
  """
  @spec format(Result.t()) :: String.t()
  def format(%Result{} = result) do
    "#{result.expression} = #{result.total}"
  end

  # ---------------------------------------------------------------------------

  defp parse(expression, opts) when is_binary(expression),
    do: Parser.parse(expression, Keyword.take(opts, @parse_opts))

  defp parse(_expression, _opts), do: {:error, "dice expression must be a string"}

  defp prepare(%Expression{} = expression, opts) do
    if Enum.any?(@parse_opts, &Keyword.has_key?(opts, &1)),
      do: compile(expression.source, opts),
      else: {:ok, expression}
  end

  defp prepare(expression, opts), do: compile(expression, opts)

  defp evaluate(%Expression{source: source, ast: ast}, rng, opts) do
    {result, rng} = Roller.evaluate(ast, rng, Keyword.take(opts, [:max_rolls]))
    {:ok, %{result | expression: source}, rng}
  rescue
    error in DicEx.RollLimitError -> {:error, Exception.message(error)}
  end

  defp stream_next(compiled, rng, opts) do
    case evaluate(compiled, rng, opts) do
      {:ok, result, next_rng} -> {result, next_rng}
      {:error, reason} -> raise ArgumentError, reason
    end
  end

  defp roll_batch(_compiled, 0, _rng, _opts, acc), do: {:ok, Enum.reverse(acc)}

  defp roll_batch(compiled, count, rng, opts, acc) do
    case evaluate(compiled, rng, opts) do
      {:ok, result, rng} -> roll_batch(compiled, count - 1, rng, opts, [result | acc])
      {:error, reason} -> {:error, reason}
    end
  end

  defp validate_opts(opts) when is_list(opts) do
    if Keyword.keyword?(opts),
      do: validate_option_values(opts),
      else: {:error, "options must be a keyword list"}
  end

  defp validate_opts(_opts), do: {:error, "options must be a keyword list"}

  defp validate_option_values(opts) do
    Enum.reduce_while(opts, :ok, fn
      {key, value}, :ok when key in [:max_dice, :max_sides, :max_length, :max_rolls] ->
        if is_integer(value) and value > 0,
          do: {:cont, :ok},
          else: {:halt, {:error, "#{key} must be a positive integer"}}

      {:seed, value}, :ok when not is_integer(value) and not is_nil(value) ->
        {:halt, {:error, "seed must be an integer"}}

      {:rng, value}, :ok ->
        if valid_rng?(value),
          do: {:cont, :ok},
          else: {:halt, {:error, "rng must be a module or {module, state}"}}

      _, :ok ->
        {:cont, :ok}
    end)
  end

  defp valid_rng?(nil), do: true
  defp valid_rng?(module) when is_atom(module), do: true
  defp valid_rng?({module, _state}) when is_atom(module), do: true
  defp valid_rng?(_rng), do: false

  defp resolve_rng(opts) do
    cond do
      rng = Keyword.get(opts, :rng) ->
        rng

      seed = Keyword.get(opts, :seed) ->
        RNG.Seeded.new(seed)

      true ->
        @default_rng
    end
  end
end
