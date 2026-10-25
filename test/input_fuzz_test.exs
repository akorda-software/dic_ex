defmodule DicEx.InputFuzzTest do
  use ExUnit.Case, async: true

  alias DicEx.{Parser, Result}

  @tokens [
    "d",
    "D",
    "F",
    "%",
    "0",
    "1",
    "2",
    "6",
    "20",
    "1001",
    "+",
    "-",
    "kh",
    "kl",
    "dh",
    "dl",
    "!",
    "!p",
    "r",
    "ro",
    "cs",
    "cf",
    "min",
    "max",
    "<",
    "<=",
    "=",
    ">=",
    ">",
    " ",
    "\n",
    "(",
    ")",
    "*",
    "/",
    "é",
    <<255>>
  ]

  test "deterministic malformed-input corpus never escapes the safe parser or roller" do
    tokens = List.to_tuple(@tokens)

    Enum.reduce(1..5000, :rand.seed_s(:exsss, 2026), fn index, state ->
      {parts, state} =
        Enum.map_reduce(1..(rem(index, 16) + 1), state, fn _, state ->
          {position, state} = :rand.uniform_s(tuple_size(tokens), state)
          {elem(tokens, position - 1), state}
        end)

      expression = IO.iodata_to_binary(parts)

      case Parser.parse(expression) do
        {:error, reason} ->
          assert is_binary(reason)
          assert {:error, ^reason} = DicEx.roll_e(expression, seed: 42)

        {:ok, _ast} ->
          assert {:ok, %Result{} = result} = DicEx.roll_e(expression, seed: 42)
          assert result.total == Enum.sum(Enum.map(result.groups, & &1.subtotal))
          assert {:ok, _json} = Jason.encode(Result.to_json_map(result))
      end

      state
    end)
  end

  test "large hostile inputs are rejected before tokenization or random draws" do
    for expression <- [
          String.duplicate("9", 100_000),
          String.duplicate(" ", 100_000) <> "d6",
          String.duplicate("d6+", 50_000),
          :binary.copy(<<255>>, 100_000)
        ] do
      assert {:error, "expression is too long" <> _} = DicEx.roll_e(expression)
    end
  end

  test "generated valid combinations preserve totals, ranges and seeded replay" do
    for count <- [1, 3, 12],
        sides <- [4, 6, 20],
        selection <- ["", "kh2", "kl1", "dl1", "dh2"],
        seed <- 1..5 do
      expression = "#{count}d#{sides}#{selection}+3-2"
      result = DicEx.roll(expression, seed: seed)
      assert result == DicEx.roll(expression, seed: seed)
      assert result.total == Enum.sum(Enum.map(result.groups, & &1.subtotal))
      assert Enum.all?(Result.kept_values(result), &(&1 in 1..sides))
      [group | _] = result.groups
      assert group.subtotal == Enum.sum(for roll <- group.rolls, roll.kept, do: roll.value)
    end
  end
end
