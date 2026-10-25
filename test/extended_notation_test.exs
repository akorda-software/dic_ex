defmodule DicEx.ExtendedNotationTest do
  use ExUnit.Case, async: true

  alias DicEx.{Parser, Result, Roller, RollLimitError}
  alias DicEx.RNG.Deterministic

  defp roll(expression, outcomes, opts \\ []) do
    assert {:ok, ast} = Parser.parse(expression)
    {result, _rng} = Roller.evaluate(ast, Deterministic.new(outcomes), opts)
    result
  end

  describe "Fate dice" do
    test "all three faces have one equally likely RNG outcome" do
      result = roll("3dF", [1, 2, 3])
      assert result.total == 0
      assert Result.kept_values(result) == [-1, 0, 1]
      assert [%{sides: :fate}] = result.groups
    end

    test "bare, uppercase, arithmetic and keep/drop notation" do
      assert {:ok, {:dice, 1, :fate, []}} = Parser.parse("df")
      assert {:ok, {:dice, 4, :fate, [{:keep_high, 2}]}} = Parser.parse("4DFKH2")
      assert roll("4dFkh2+3", [1, 2, 3, 3]).total == 5
      assert roll("-dF+2", [3]).total == 1
    end

    test "zero and negative comparator thresholds work" do
      assert roll("dFr=-1", [1, 2]).total == 0
      assert roll("dFro<=0", [2, 1]).total == -1
      assert roll("3dFcs>0cf<0", [3, 3, 1]).total == 1
    end

    test "Fate explosions use the positive face by default" do
      assert roll("dF!", [3, 3, 1]).total == 1
      assert roll("dF!<=-1", [1, 2]).total == -1
      assert {:error, _} = Parser.parse("dF!>=-1")
      assert {:error, _} = Parser.parse("dFr<=1")
    end

    test "limits count its three distinct faces and total dice" do
      assert {:error, _} = Parser.parse("dF", max_sides: 2)
      assert {:error, _} = Parser.parse("3dF+3d6", max_dice: 5)
    end
  end

  describe "success and failure pools" do
    test "counts successes, preserves rolled faces, and supports arithmetic" do
      result = roll("5d10cs>=7+2", [1, 6, 7, 9, 10])
      assert result.total == 5
      assert Result.kept_values(result) == [1, 6, 7, 9, 10]
      assert [%{subtotal: 3, modifiers: [{:success, :ge, 7}]}, _] = result.groups
    end

    test "failures subtract from successes and can produce a negative total" do
      assert roll("5d6cs>=5cf=1", [1, 1, 1, 5, 6]).total == -1
      assert roll("3d6cf<=2", [1, 2, 6]).total == -2
    end

    test "overlapping success and failure conditions cancel on the same face" do
      assert roll("3d6cs>=3cf<=3", [2, 3, 4]).total == 0
    end

    test "only kept dice are scored, including exploded bonus dice" do
      result = roll("3d6!kh2cs>=5cf=1", [6, 5, 1, 2])
      assert result.total == 2
      assert Result.kept_values(result) == [6, 5]
    end

    test "every comparator is supported" do
      for {op, expected} <- [{"<", 2}, {"<=", 3}, {"=", 1}, {">=", 4}, {">", 3}] do
        assert roll("6d6cs#{op}3", Enum.to_list(1..6)).total == expected
      end
    end

    test "malformed or duplicate counters are rejected" do
      for expression <- ["d6cs", "d6cs3", "d6cf>=", "d6cs>2cs<6", "d6cf=1cf=2"] do
        assert {:error, _} = Parser.parse(expression), expression
      end
    end
  end

  describe "per-die bounds" do
    test "clamps each outcome before selecting and scoring" do
      result = roll("4d6min3max5kh3cs>=3", [1, 2, 4, 6])
      assert result.total == 3
      assert Result.kept_values(result) == [3, 4, 5]
      assert Enum.map(hd(result.groups).rolls, & &1.value) == [3, 3, 4, 5]
    end

    test "bounds apply after reroll and explosion triggers" do
      assert roll("d6r1min3", [1, 2]).total == 3
      assert roll("d6!max4", [6, 2]).total == 6
      assert roll("d6!min6", [2]).total == 6
    end

    test "zero and negative bounds are supported" do
      assert roll("2dFmin0", [1, 3]).total == 1
      assert roll("2d6max-2", [4, 6]).total == -4
    end

    test "contradictory or duplicate bounds are rejected" do
      for expression <- ["d6min", "d6max", "d6min4max3", "d6min2min3", "d6max4max5"] do
        assert {:error, _} = Parser.parse(expression), expression
      end
    end
  end

  describe "conditional explosions" do
    test "explodes at a threshold and preserves old explosion flags" do
      result = roll("d6!>=5", [5, 6, 3])
      assert result.total == 14

      assert [
               %{value: 5, exploded: false},
               %{value: 6, exploded: true},
               %{value: 3, exploded: true}
             ] =
               hd(result.groups).rolls
    end

    test "penetration tests raw faces before subtracting from bonus values" do
      assert roll("d6!p>=5", [5, 5, 1]).total == 10
      assert roll("d6!P=1", [1, 1, 3]).total == 4
    end

    test "conditions matching no faces are valid and do not draw again" do
      assert roll("d6!>6", [6, 5]).total == 6
      assert roll("d1!>1", [1]).total == 1
    end

    test "conditions covering every face are rejected" do
      for expression <- ["d6!>=1", "d6!<7", "d6!p<=6", "d1!=1"] do
        assert {:error, "explode condition" <> _} = Parser.parse(expression), expression
      end
    end

    test "malformed thresholds are rejected" do
      for expression <- ["d6!>=", "d6!p<", "d6!=>3"] do
        assert {:error, _} = Parser.parse(expression), expression
      end
    end
  end

  describe "draw budgets" do
    test "counts base rolls across every pool" do
      assert roll("d6+d6", [2, 3], max_rolls: 2).total == 5

      assert_raise RollLimitError, ~r/max 1/, fn ->
        roll("d6+d6", [2, 3], max_rolls: 1)
      end
    end

    test "counts discarded rerolls and exploded dice" do
      assert_raise RollLimitError, fn -> roll("d6r1", [1, 1, 4], max_rolls: 2) end
      assert_raise RollLimitError, fn -> roll("d6!", [6, 6, 4], max_rolls: 2) end
      assert roll("d6ro1", [1, 4], max_rolls: 2).total == 4
    end

    test "keeps legacy reroll and explosion caps with the default budget" do
      assert roll("d6r1", []).total == 1
      result = roll("d6!", List.duplicate(6, 100))
      assert result.total == 306
      assert length(hd(result.groups).rolls) == 51
    end

    test "returns the final RNG state without leaking the budget wrapper" do
      {:ok, ast} = Parser.parse("d6")

      assert {%Result{total: 2}, {Deterministic, [3]}} =
               Roller.evaluate(ast, Deterministic.new([2, 3]), max_rolls: 1)
    end

    test "rejects invalid budgets" do
      for budget <- [0, -1, 1.5, nil, "10"] do
        assert_raise ArgumentError, ~r/max_rolls/, fn -> roll("d6", [1], max_rolls: budget) end
      end
    end
  end

  describe "parser input validation" do
    test "invalid options and malformed UTF-8 return errors" do
      for opts <- [nil, %{}, [:oops], [max_dice: 0], [max_sides: "6"], [max_length: -1]] do
        assert {:error, _} = Parser.parse("d6", opts)
      end

      assert {:error, _} = Parser.parse(nil)
      assert {:error, _} = Parser.parse(<<255>>)
    end

    test "limit validation does not enumerate the face range" do
      assert {:ok, _} = Parser.parse("d1000000000000r1", max_sides: 1_000_000_000_000)
      assert {:error, _} = Parser.parse("d1000000000000!>=1", max_sides: 1_000_000_000_000)
    end
  end
end
