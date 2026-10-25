defmodule DicEx.RollerExecutionTest do
  use ExUnit.Case, async: true

  alias DicEx.{Parser, Result, Roller, RollLimitError}
  alias DicEx.RNG.Deterministic

  test "nested AST signs affect subtotals without changing source draw order" do
    # The public parser emits left-associative terms, but the evaluator also
    # receives stored ASTs. Negation and right-hand subtraction must distribute
    # to every nested group while preserving the original face values.
    ast =
      {:neg,
       {:op, :-, {:dice, 1, 6, []}, {:op, :-, {:num, 7}, {:op, :+, {:dice, 1, 8, []}, {:num, 2}}}}}

    {result, rng} = Roller.evaluate(ast, Deterministic.new([3, 5, 4]))
    assert Enum.map(result.groups, & &1.subtotal) == [-3, 7, -5, -2]
    assert result.total == -3
    assert Result.kept_values(result) == [3, 5]
    assert rng == Deterministic.new([4])
  end

  test "large term lists preserve every group and alternating signs" do
    expression = Enum.map_join(1..2000, fn n -> if rem(n, 2) == 0, do: "-1", else: "+1" end)
    {:ok, ast} = Parser.parse(expression, max_length: 5000)
    {result, rng} = Roller.evaluate(ast, Deterministic.new([6]), max_rolls: 1)
    assert result.total == 0
    assert length(result.groups) == 2000

    assert Enum.map(result.groups, & &1.subtotal) ==
             List.duplicate([1, -1], 1000) |> List.flatten()

    assert rng == Deterministic.new([6])
  end

  test "flat pool accumulation preserves chain boundaries and base reroll order" do
    {:ok, ast} = Parser.parse("3d6r1!p-2dF!")
    draws = [1, 6, 6, 3, 2, 6, 4, 3, 1, 2, 5]
    {result, rng} = Roller.evaluate(ast, Deterministic.new(draws))
    [standard, fate] = result.groups

    assert Enum.map(standard.rolls, &{&1.value, &1.exploded, &1.kept}) == [
             {6, false, true},
             {5, true, true},
             {2, true, true},
             {2, false, true},
             {6, false, true},
             {3, true, true}
           ]

    assert Enum.map(fate.rolls, &{&1.value, &1.exploded}) == [{1, false}, {-1, true}, {0, false}]
    assert Enum.map(result.groups, & &1.subtotal) == [24, 0]
    assert result.total == 24
    assert rng == Deterministic.new([5])
  end

  test "clamped ties keep the same earliest matching base and exploded records" do
    {:ok, ast} = Parser.parse("3d6!max4kh2")
    {result, _rng} = Roller.evaluate(ast, Deterministic.new([6, 4, 4, 2]))

    assert hd(result.groups).rolls == [
             %{value: 4, exploded: false, kept: true},
             %{value: 4, exploded: true, kept: true},
             %{value: 4, exploded: false, kept: false},
             %{value: 2, exploded: false, kept: false}
           ]
  end

  test "a budget exhausted in a later pool still fails before consuming that draw" do
    {:ok, ast} = Parser.parse("d6ro1+d6!")

    assert_raise RollLimitError, "maximum random draws exceeded (max 3)", fn ->
      Roller.evaluate(ast, Deterministic.new([1, 4, 6, 2]), max_rolls: 3)
    end

    {result, rng} = Roller.evaluate(ast, Deterministic.new([1, 4, 6, 2, 3]), max_rolls: 4)
    assert result.total == 12
    assert rng == Deterministic.new([3])
  end
end
