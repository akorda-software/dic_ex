defmodule DicEx.Die do
  @moduledoc """
  Custom dice with numeric scores, optional face labels and integer weights.

  A face is an integer or a map with `:value`, an optional `:label`, and an
  optional positive integer `:weight` (default `1`). Duplicate values are
  allowed, so `[-1, -1, 0, 0, 1, 1]` and `[-1, 0, 1]` have the same odds.
  Labels are display text; totals always sum the numeric values.

      iex> die = DicEx.Die.new!([
      ...>   %{value: 0, label: "miss", weight: 2},
      ...>   %{value: 1, label: "hit", weight: 3},
      ...>   %{value: 2, label: "critical"}
      ...> ], name: "combat")
      iex> result = DicEx.Die.roll(die, 3, rng: DicEx.RNG.Deterministic.new([1, 3, 6]))
      iex> {result.total, Enum.map(hd(result.groups).rolls, & &1.label)}
      {3, ["miss", "hit", "critical"]}

  Each random draw samples uniformly from `1..total_weight`, then selects its
  cumulative-weight bucket. With the example above, draws `1..2` miss, `3..5`
  hit, and `6` scores a critical. No face list is expanded by its weights.

  Tables contain between 1 and 1000 faces. Each weight is between 1 and
  1,000,000. Labels accept up to 80 UTF-8 characters, and names accept 1 to 80.
  Unknown face keys and options are rejected to catch configuration mistakes.

  Results use the existing `DicEx.Result` structure. The dice group's `sides`
  is `:custom`, its `notation` is the die's name, and labeled faces add a
  `:label` key to their roll map. The result's `expression`, such as
  `"3d[combat]"`, is a display identifier, not parser notation. Host-pushed
  custom dice use the 2D renderer.
  """

  alias DicEx.Result

  @max_faces 1000
  @max_weight 1_000_000
  @text_length 80
  @roll_options [:rng, :seed, :max_dice, :max_sides, :max_length, :max_rolls]

  defstruct name: "custom", faces: [], total_weight: 0

  @type face :: %{
          required(:value) => integer(),
          required(:weight) => pos_integer(),
          optional(:label) => String.t()
        }

  @type face_input :: integer() | %{required(:value) => integer(), optional(atom()) => term()}
  @type t :: %__MODULE__{name: String.t(), faces: [face()], total_weight: pos_integer()}

  @doc """
  Validates a face table and returns `{:ok, die}` or `{:error, reason}`.

  The only constructor option is `:name`, defaulting to `"custom"`.
  Numeric faces normalize to `%{value: value, weight: 1}`. An absent or `nil`
  label is omitted from the normalized face.
  """
  @spec new([face_input()], keyword()) :: {:ok, t()} | {:error, String.t()}
  def new(faces, opts \\ []) do
    with :ok <- validate_options(opts, [:name]),
         :ok <- validate_faces_size(faces),
         name = Keyword.get(opts, :name, "custom"),
         :ok <- validate_name(name),
         {:ok, faces} <- normalize_faces(faces) do
      {:ok,
       %__MODULE__{name: name, faces: faces, total_weight: Enum.sum(Enum.map(faces, & &1.weight))}}
    end
  end

  @doc "Like `new/2`, raising `ArgumentError` for an invalid table or option."
  @spec new!([face_input()], keyword()) :: t()
  def new!(faces, opts \\ []) do
    case new(faces, opts) do
      {:ok, die} -> die
      {:error, reason} -> raise ArgumentError, reason
    end
  end

  @doc """
  Rolls a custom die `count` times and returns a `DicEx.Result`.

  Accepts `:seed`, `:rng`, `:max_dice`, `:max_sides`, `:max_length` and
  `:max_rolls`, with the same semantics as `DicEx.roll/2`. `:max_sides`
  defaults to this die's total weight; an explicitly supplied lower limit
  rejects the roll. The default `:max_dice` is 100. Each custom die consumes
  one RNG draw, regardless of its number of faces or their weights.

  Invalid input raises `ArgumentError`. As with `DicEx.roll_e/2`, programming
  errors in a supplied RNG are not rescued by the safe variant.
  """
  @spec roll(t(), pos_integer(), [DicEx.roll_opt()]) :: Result.t()
  def roll(die, count \\ 1, opts \\ []) do
    case roll_e(die, count, opts) do
      {:ok, result} -> result
      {:error, reason} -> raise ArgumentError, reason
    end
  end

  @doc "Like `roll/3`, returning `{:ok, result}` or `{:error, reason}`."
  @spec roll_e(t(), pos_integer(), [DicEx.roll_opt()]) ::
          {:ok, Result.t()} | {:error, String.t()}
  def roll_e(die, count \\ 1, opts \\ [])

  def roll_e(%__MODULE__{} = die, count, opts) when is_integer(count) and count > 0 do
    with :ok <- validate_options(opts, @roll_options),
         {:ok, die} <- new(die.faces, name: die.name),
         opts = Keyword.put_new(opts, :max_sides, die.total_weight),
         {:ok, result, _rng} <- DicEx.roll_with_state("#{count}d#{die.total_weight}", opts) do
      {:ok, map_result(result, die, count)}
    end
  end

  def roll_e(%__MODULE__{}, _count, _opts),
    do: {:error, "dice count must be a positive integer"}

  def roll_e(_die, _count, _opts), do: {:error, "die must be a DicEx.Die built with new/2"}

  defp validate_options(opts, allowed) when is_list(opts) do
    if Keyword.keyword?(opts),
      do: validate_option_keys(opts, allowed),
      else: {:error, "options must be a keyword list"}
  end

  defp validate_options(_opts, _allowed), do: {:error, "options must be a keyword list"}

  defp validate_option_keys(opts, allowed) do
    case Enum.find(opts, fn {key, _value} -> key not in allowed end) do
      nil -> :ok
      {key, _value} -> {:error, "unknown option #{inspect(key)}"}
    end
  end

  defp validate_faces_size(faces) when is_list(faces) do
    if length(faces) in 1..@max_faces,
      do: :ok,
      else: {:error, "a custom die must have between 1 and #{@max_faces} faces"}
  end

  defp validate_faces_size(_faces), do: {:error, "faces must be a list"}

  defp validate_name(name) do
    if valid_text?(name) and name != "",
      do: :ok,
      else: {:error, "name must contain between 1 and #{@text_length} UTF-8 characters"}
  end

  defp normalize_faces(faces) do
    faces
    |> Enum.with_index(1)
    |> Enum.reduce_while({:ok, []}, fn {face, index}, {:ok, acc} ->
      case normalize_face(face) do
        {:ok, normalized} -> {:cont, {:ok, [normalized | acc]}}
        {:error, reason} -> {:halt, {:error, "face #{index}: #{reason}"}}
      end
    end)
    |> case do
      {:ok, faces} -> {:ok, Enum.reverse(faces)}
      error -> error
    end
  end

  defp normalize_face(value) when is_integer(value), do: {:ok, %{value: value, weight: 1}}

  defp normalize_face(face) when is_map(face) do
    value = Map.get(face, :value)
    weight = Map.get(face, :weight, 1)
    label = Map.get(face, :label)

    cond do
      Enum.any?(Map.keys(face), &(&1 not in [:value, :weight, :label])) ->
        {:error, "only value, weight and label keys are accepted"}

      not is_integer(value) ->
        {:error, "value must be an integer"}

      not (is_integer(weight) and weight in 1..@max_weight) ->
        {:error, "weight must be an integer between 1 and #{@max_weight}"}

      not is_nil(label) and not valid_text?(label) ->
        {:error, "label must contain at most #{@text_length} UTF-8 characters"}

      true ->
        normalized = %{value: value, weight: weight}
        {:ok, if(is_nil(label), do: normalized, else: Map.put(normalized, :label, label))}
    end
  end

  defp normalize_face(_face), do: {:error, "expected an integer or a face map"}

  defp valid_text?(value) when is_binary(value) do
    byte_size(value) <= @text_length * 4 and String.valid?(value) and
      String.length(value) <= @text_length
  end

  defp valid_text?(_value), do: false

  defp map_result(%Result{groups: [group]}, die, count) do
    {buckets, _weight} =
      Enum.map_reduce(die.faces, 0, fn face, cumulative ->
        boundary = cumulative + face.weight
        {{boundary, face}, boundary}
      end)

    # Tiny dice avoid allocating a tuple; larger tables use logarithmic bucket
    # lookup rather than scanning every preceding face for every draw.
    buckets = if length(buckets) > 16, do: List.to_tuple(buckets), else: buckets
    rolls = Enum.map(group.rolls, &map_roll(&1, buckets))
    subtotal = Enum.sum(Enum.map(rolls, & &1.value))
    group = %{group | sides: :custom, notation: die.name, rolls: rolls, subtotal: subtotal}
    %Result{expression: "#{count}d[#{die.name}]", total: subtotal, groups: [group]}
  end

  defp map_roll(roll, buckets) do
    face = lookup_face(buckets, roll.value)
    roll |> Map.put(:value, face.value) |> Map.merge(Map.take(face, [:label]))
  end

  defp lookup_face(buckets, value) when is_tuple(buckets),
    do: lookup_face(buckets, value, 0, tuple_size(buckets) - 1)

  defp lookup_face(buckets, value) do
    {_boundary, face} = Enum.find(buckets, fn {boundary, _face} -> value <= boundary end)
    face
  end

  defp lookup_face(buckets, _value, index, index), do: elem(elem(buckets, index), 1)

  defp lookup_face(buckets, value, low, high) do
    middle = div(low + high, 2)
    {boundary, _face} = elem(buckets, middle)

    if value <= boundary,
      do: lookup_face(buckets, value, low, middle),
      else: lookup_face(buckets, value, middle + 1, high)
  end
end
