defmodule DicEx.Result do
  @moduledoc """
  The outcome of a roll: a structured, AI/consumer-friendly record plus helpers
  to reduce it to plain data (`to_map/1`) or flatten its kept dice (`kept_values/1`).

  A result is made of one or more *groups*. Each group is either a dice pool
  (e.g. `2d20kh1`) or a constant modifier (e.g. `5`). Dice groups carry the
  individual die outcomes so you can render them, show advantage/disadvantage,
  or feed them to an LLM as structured data.

  ## Example

      iex> DicEx.roll("2d20kh1 + 5", rng: DicEx.RNG.Deterministic.new([18, 7]))
      %DicEx.Result{
        expression: "2d20kh1 + 5",
        total: 23,
        groups: [
          %{kind: :dice, notation: nil, sides: 20, subtotal: 18,
            modifiers: [{:keep_high, 1}],
            rolls: [%{value: 18, kept: true, exploded: false},
                    %{value: 7, kept: false, exploded: false}]},
          %{kind: :modifier, notation: nil, sides: nil, subtotal: 5,
            modifiers: [], rolls: []}
        ]
      }

  Expression-based rolls leave per-group `notation` as `nil`; the full
  expression is on the top-level `expression` field. Custom dice use their
  name as the group notation.
  """

  defstruct expression: nil, total: 0, groups: []

  @max_javascript_integer 9_007_199_254_740_991

  @type roll :: %{
          required(:value) => integer(),
          required(:kept) => boolean(),
          required(:exploded) => boolean(),
          optional(:label) => String.t()
        }

  @type group :: %{
          kind: :dice | :modifier,
          notation: String.t() | nil,
          sides: pos_integer() | :fate | :custom | nil,
          subtotal: integer(),
          modifiers: [term()],
          rolls: [roll()]
        }

  @type t :: %__MODULE__{
          expression: String.t() | nil,
          total: integer(),
          groups: [group()]
        }

  @doc """
  Builds the payload the JavaScript hook expects for a roll animation:
  `%{expression, total, groups: [%{sides, subtotal, rolls: [%{value, kept, exploded}]}]}`.

  Numeric `value` fields retain their existing representation. Faces outside
  JavaScript's safe integer range also include an exact decimal `display_value`
  string so the renderer can show them without rounding. Ordinary die payloads
  keep their original shape.
  """
  def to_roll_event(%__MODULE__{} = result) do
    %{
      expression: result.expression,
      total: result.total,
      groups:
        Enum.map(result.groups, fn g ->
          %{
            sides: g.sides,
            subtotal: g.subtotal,
            rolls: Enum.map(g.rolls, &roll_event/1)
          }
        end)
    }
  end

  defp roll_event(roll) do
    event = Map.take(roll, [:value, :kept, :exploded, :label])

    if abs(roll.value) > @max_javascript_integer,
      do: Map.put(event, :display_value, Integer.to_string(roll.value)),
      else: event
  end

  @doc """
  Reduces a result to a plain Elixir map, retaining modifier tuples and atoms.
  Use `to_json_map/1` when passing the data directly to a JSON encoder.
  """
  def to_map(%__MODULE__{} = result) do
    %{
      expression: result.expression,
      total: result.total,
      groups: Enum.map(result.groups, &group_to_map/1)
    }
  end

  @doc """
  Converts a result to JSON-encodable data without requiring a JSON library.

  Unlike the historical `to_map/1`, this converts modifier tuples to lists
  and atom values to strings. `to_map/1` keeps its original Elixir shape for
  existing consumers. The output can be passed directly to `Jason.encode!/1`
  or another JSON encoder.

      iex> result = DicEx.roll("2d6kh1", rng: DicEx.RNG.Deterministic.new([2, 5]))
      iex> [%{modifiers: modifiers}] = DicEx.Result.to_json_map(result).groups
      iex> modifiers
      [["keep_high", 1]]
  """
  @spec to_json_map(t()) :: map()
  def to_json_map(%__MODULE__{} = result), do: result |> to_map() |> json_value()

  defp json_value(value) when is_map(value),
    do: Map.new(value, fn {key, val} -> {key, json_value(val)} end)

  defp json_value(value) when is_tuple(value), do: value |> Tuple.to_list() |> json_value()
  defp json_value(value) when is_list(value), do: Enum.map(value, &json_value/1)
  defp json_value(value) when value in [true, false, nil], do: value
  defp json_value(value) when is_atom(value), do: Atom.to_string(value)
  defp json_value(value), do: value

  defp group_to_map(group) do
    group
    |> Map.take([:kind, :notation, :sides, :subtotal, :modifiers, :rolls])
  end

  @doc """
  Extracts just the flat list of *kept* die values across all dice groups,
  ignoring modifiers and dropped dice. Useful for quick sanity checks.
  """
  def kept_values(%__MODULE__{groups: groups}) do
    Enum.flat_map(groups, fn
      %{kind: :dice, rolls: rolls} -> Enum.filter(rolls, & &1.kept) |> Enum.map(& &1.value)
      _ -> []
    end)
  end
end
