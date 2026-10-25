defmodule DicEx.CompatibilityTest do
  use ExUnit.Case, async: true

  alias DicEx.{Parser, Result, Roller}
  alias DicEx.RNG.{Deterministic, Seeded}

  # These fixtures were recorded against 0.3.0. They deliberately pin public
  # data and seeded draw order, which consumers persist and replay.
  test "the original result and event schemas remain unchanged" do
    expression = " 2d20kh1 + 5 - d4 "
    result = DicEx.roll(expression, rng: Deterministic.new([4, 18, 3]))

    dice = %{
      kind: :dice,
      notation: nil,
      sides: 20,
      subtotal: 18,
      modifiers: [{:keep_high, 1}],
      rolls: [
        %{value: 4, kept: false, exploded: false},
        %{value: 18, kept: true, exploded: false}
      ]
    }

    constant = %{
      kind: :modifier,
      notation: nil,
      sides: nil,
      subtotal: 5,
      modifiers: [],
      rolls: []
    }

    subtracted = %{
      kind: :dice,
      notation: nil,
      sides: 4,
      subtotal: -3,
      modifiers: [],
      rolls: [%{value: 3, kept: true, exploded: false}]
    }

    assert result == %Result{
             expression: expression,
             total: 20,
             groups: [dice, constant, subtracted]
           }

    assert Result.to_map(result) == %{
             expression: expression,
             total: 20,
             groups: [dice, constant, subtracted]
           }

    assert Result.to_roll_event(result) == %{
             expression: expression,
             total: 20,
             groups: [
               %{sides: 20, subtotal: 18, rolls: dice.rolls},
               %{sides: nil, subtotal: 5, rolls: []},
               %{sides: 4, subtotal: -3, rolls: subtracted.rolls}
             ]
           }

    assert Result.kept_values(result) == [18, 3]
    assert DicEx.format(result) == " 2d20kh1 + 5 - d4  = 20"
  end

  test "seeded replay retains the 0.3.0 draw sequence across modifier types" do
    cases = [
      {"4d6", 42, 12, [[2, 3, 1, 6]], [12]},
      {"2d20kh1+5", 99, 17, [[5, 12], []], [12, 5]},
      {"2d6!p+1d20r<5-3", 2026, 20, [[6, 1, 3], [13], []], [10, 13, -3]},
      {"-d4+4d6dl1-d%", 7, -85, [[4], [6, 5, 6, 3], [98]], [-4, 17, -98]}
    ]

    for {expression, seed, total, values, subtotals} <- cases do
      result = DicEx.roll(expression, seed: seed)
      assert result.total == total
      assert Enum.map(result.groups, &Enum.map(&1.rolls, fn roll -> roll.value end)) == values
      assert Enum.map(result.groups, & &1.subtotal) == subtotals
    end
  end

  test "legacy ASTs preserve signs, percentile and modifier tuple shapes" do
    assert Parser.parse("-d%+2d20ro1kh1-5") ==
             {:ok,
              {:op, :-,
               {:op, :+, {:neg, {:dice, 1, 100, []}},
                {:dice, 2, 20, [{:reroll, :le, 1, :once}, {:keep_high, 1}]}}, {:num, 5}}}

    assert Parser.parse("d6!Pdl2") ==
             {:ok, {:dice, 1, 6, [{:explode, :penetrate}, {:drop_low, 2}]}}
  end

  test "legacy selection precedence and modifiers metadata are preserved" do
    result = DicEx.roll("3d6r1!kh2kl1", rng: Deterministic.new([1, 4, 6, 2, 5]))
    assert result.total == 2
    assert [group] = result.groups
    assert group.modifiers == [{:keep_low, 1}]

    assert group.rolls == [
             %{value: 4, kept: false, exploded: false},
             %{value: 6, kept: false, exploded: false},
             %{value: 2, kept: true, exploded: true},
             %{value: 5, kept: false, exploded: false}
           ]
  end

  test "explicit RNG wins over seed and deterministic outcomes retain coercion" do
    result = DicEx.roll("4d6", rng: Deterministic.new([9, 0, -3]), seed: 42)
    assert Result.kept_values(result) == [3, 1, 1, 1]
  end

  test "the evaluator returns the unconsumed RNG state for sequential callers" do
    assert {:ok, ast} = Parser.parse("d6ro1+d8")
    {result, remaining} = Roller.evaluate(ast, Deterministic.new([1, 5, 7, 3]))
    assert result.expression == nil
    assert result.total == 12
    assert remaining == Deterministic.new([3])

    {first, state} = Roller.evaluate({:dice, 2, 6, []}, Seeded.new(42))
    {second, _state} = Roller.evaluate({:dice, 2, 6, []}, state)
    assert Result.kept_values(first) ++ Result.kept_values(second) == [2, 3, 1, 6]
  end

  test "programmatic convenience and renderer feature detection stay compatible" do
    result = DicEx.roll_dice(2, 20, advantage: true, mod: -2, seed: 99)
    assert result.expression == "2d20-2"
    assert result.total == 15
    assert %{authoritative_3d: true} = DicEx.renderer_capabilities()
  end
end
