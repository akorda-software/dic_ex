defmodule DicEx.RNG do
  @moduledoc """
  Pluggable randomness source for dice rolls.

  The default implementation (`DicEx.RNG.Default`) wraps `:rand`.
  `DicEx.RNG.Seeded` (what the `:seed` option uses) carries its own `:rand`
  state for reproducible sequences, and `DicEx.RNG.Entropy` draws from the OS
  CSPRNG. `DicEx.RNG.Deterministic` is a list-backed stub meant for tests — it
  pops pre-recorded outcomes in order, making modifier logic fully predictable.

  Implement `roll/1` for a stateless source or `roll/2` for a source with
  explicit state. For example:

      defmodule MyRNG do
        @behaviour DicEx.RNG
        @impl true
        def roll(sides, state) do
          {value, next_state} = :rand.uniform_s(sides, state)
          {value, next_state}
        end
      end

  Pass `{MyRNG, :rand.seed_s(:exsss, 42)}` as `:rng`. Use
  `DicEx.roll_with_state/2` to retain the state between calls.
  """

  alias DicEx.RNG.{Deterministic, Seeded}

  @doc """
  Returns a pseudo-random integer in the inclusive range `1..sides`.
  """
  @callback roll(sides :: pos_integer()) :: pos_integer()

  @doc "A stateful draw returns the face and the state for the next draw."
  @callback roll(sides :: pos_integer(), state :: term()) :: {pos_integer(), term()}
  @optional_callbacks roll: 1, roll: 2

  @type t :: module() | {module(), term()}

  @doc """
  Draws one face and returns `{face, next_rng}`.

  Stateless modules implement `roll/1`. Stateful modules implement `roll/2`
  and are passed as `{module, initial_state}`. Faces must be integers within
  `1..sides`. The deterministic test stub retains its historical wrapping,
  clamping and exhausted-list behaviour.
  """
  @spec next(t(), pos_integer()) :: {pos_integer(), t()}
  def next(rng, sides)

  def next({Deterministic, _} = rng, sides) do
    {value, rng} = Deterministic.next(rng)

    value =
      case value do
        :exhausted ->
          1

        v when not is_integer(v) ->
          raise ArgumentError,
                "DicEx.RNG.Deterministic outcomes must be integers, got: #{inspect(v)}"

        v when v > sides ->
          rem(v - 1, sides) + 1

        v when v < 1 ->
          1

        v ->
          v
      end

    {value, rng}
  end

  def next({Seeded, _} = rng, sides), do: Seeded.next(rng, sides)

  def next({module, state}, sides) when is_atom(module) do
    case module.roll(sides, state) do
      {value, next_state} ->
        {validate_face!(value, sides), {module, next_state}}

      other ->
        raise ArgumentError, "stateful RNG must return {face, state}, got: #{inspect(other)}"
    end
  end

  def next(module, sides) when is_atom(module) do
    {validate_face!(module.roll(sides), sides), module}
  end

  defp validate_face!(value, sides) when is_integer(value) and value >= 1 and value <= sides,
    do: value

  defp validate_face!(value, sides),
    do: raise(ArgumentError, "RNG face must be an integer in 1..#{sides}, got: #{inspect(value)}")
end
