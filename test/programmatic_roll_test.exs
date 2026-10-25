defmodule DicEx.ProgrammaticRollTest do
  use ExUnit.Case, async: true

  test "valid programmatic rolls retain expression and result contracts" do
    for count <- [1, 2, 5],
        sides <- [6, 20],
        mod <- [nil, -3, 0, 4],
        advantage <- [true, false],
        disadvantage <- [true, false] do
      opts = [mod: mod, advantage: advantage, disadvantage: disadvantage, seed: 42]
      assert {:ok, result} = DicEx.roll_dice_e(count, sides, opts)
      assert result == DicEx.roll_dice(count, sides, opts)
      assert result == DicEx.roll(result.expression, seed: 42)
    end
  end

  test "typed inputs cannot inject expressions into count, sides or modifiers" do
    for {count, sides, opts} <- [
          {"1d6+1", 20, []},
          {1, "6+100", []},
          {1, 6, [mod: "2d20"]},
          {1.0, 6, []},
          {0, 6, []},
          {1, -6, []},
          {nil, 6, []},
          {1, 6, [mod: 0.5]},
          {1, 6, [advantage: "true"]},
          {1, 6, [disadvantage: 1]},
          {1, 6, nil},
          {1, 6, [:seed]}
        ] do
      assert {:error, _} = DicEx.roll_dice_e(count, sides, opts)
      assert_raise ArgumentError, fn -> DicEx.roll_dice(count, sides, opts) end
    end
  end

  test "the safe variant enforces parser and execution budgets" do
    assert {:error, _} = DicEx.roll_dice_e(3, 6, max_dice: 2)
    assert {:error, _} = DicEx.roll_dice_e(3, 6, max_rolls: 2)
    assert {:error, _} = DicEx.roll_dice_e(3, 6, max_sides: 5)
  end
end
