defmodule DicEx.CustomDieTest do
  use ExUnit.Case, async: true

  alias DicEx.{Die, Result}
  alias DicEx.RNG.Deterministic

  doctest Die

  test "normalizes numeric faces and preserves duplicates" do
    assert {:ok, die} = Die.new([-1, -1, 0, 0, 1, 1])
    assert die.name == "custom"
    assert die.total_weight == 6
    assert Enum.map(die.faces, & &1.value) == [-1, -1, 0, 0, 1, 1]
    assert Enum.all?(die.faces, &(&1.weight == 1))

    result = Die.roll(die, 6, rng: Deterministic.new(Enum.to_list(1..6)))
    assert result.total == 0
    assert Result.kept_values(result) == [-1, -1, 0, 0, 1, 1]
  end

  test "samples every weighted bucket boundary exactly" do
    die =
      Die.new!([
        %{value: -2, weight: 2, label: "miss"},
        %{value: 3, weight: 3, label: "hit"},
        %{value: 10, label: "critical"}
      ])

    result = Die.roll(die, 6, rng: Deterministic.new([1, 2, 3, 4, 5, 6]))
    assert Result.kept_values(result) == [-2, -2, 3, 3, 3, 10]
    assert result.total == 15

    assert Enum.map(hd(result.groups).rolls, & &1.label) ==
             ["miss", "miss", "hit", "hit", "hit", "critical"]
  end

  test "labels may be symbols, blank or absent, independently of numeric score" do
    die = Die.new!([%{value: 1, label: "⚔"}, %{value: 1, label: ""}, %{value: 1, label: nil}, 1])
    result = Die.roll(die, 4, rng: Deterministic.new([1, 2, 3, 4]))
    assert result.total == 4
    assert [%{label: "⚔"}, %{label: ""}, third, fourth] = hd(result.groups).rolls
    refute Map.has_key?(third, :label)
    refute Map.has_key?(fourth, :label)
  end

  test "results preserve the existing structure and mark the custom die for 2D" do
    die = Die.new!([7], name: "treasure")
    assert {:ok, result} = Die.roll_e(die)

    assert %Result{
             expression: "1d[treasure]",
             total: 7,
             groups: [
               %{
                 kind: :dice,
                 sides: :custom,
                 notation: "treasure",
                 subtotal: 7,
                 modifiers: [],
                 rolls: [%{value: 7, kept: true, exploded: false}]
               }
             ]
           } = result
  end

  test "seeded rolls are reproducible and leave the process RNG unchanged" do
    die = Die.new!([%{value: 0, weight: 5}, %{value: 2, weight: 3}, -1])
    assert Die.roll(die, 40, seed: 81) == Die.roll(die, 40, seed: 81)

    :rand.seed(:exsss, 123)
    expected = :rand.uniform(1_000_000)
    :rand.seed(:exsss, 123)
    Die.roll(die, 10, seed: 81)
    assert :rand.uniform(1_000_000) == expected
  end

  test "large weights need no expanded face array or default side-limit override" do
    die = Die.new!([%{value: 10, weight: 1_000_000}, %{value: 20, weight: 1_000_000}])
    assert length(die.faces) == 2
    result = Die.roll(die, 2, rng: Deterministic.new([1_000_000, 1_000_001]))
    assert Result.kept_values(result) == [10, 20]
    assert {:error, _} = Die.roll_e(die, 1, max_sides: 1000)
  end

  test "count and draw limits are enforced by the core roller" do
    die = Die.new!([1, 2])
    assert {:error, "too many dice" <> _} = Die.roll_e(die, 101)
    assert {:ok, result} = Die.roll_e(die, 101, max_dice: 101)
    assert length(hd(result.groups).rolls) == 101
    assert {:error, "maximum random draws" <> _} = Die.roll_e(die, 3, max_rolls: 2)
    assert {:ok, _} = Die.roll_e(die, 2, max_rolls: 2)
    assert {:error, _} = Die.roll_e(die, 1, max_length: 2)
  end

  test "rejects invalid tables, values, weights, labels and names" do
    for faces <- [nil, %{}, [], List.duplicate(1, 1001), [1.5], ["hit"], [%{}], [%{value: 1.5}]] do
      assert {:error, _} = Die.new(faces)
    end

    for weight <- [0, -1, 1.2, "1", nil, 1_000_001] do
      assert {:error, _} = Die.new([%{value: 1, weight: weight}])
    end

    for label <- [:hit, 1, <<255>>, String.duplicate("a", 81)] do
      assert {:error, _} = Die.new([%{value: 1, label: label}])
    end

    for name <- [nil, "", :custom, <<255>>, String.duplicate("a", 81)] do
      assert {:error, _} = Die.new([1], name: name)
    end

    assert {:ok, _} = Die.new([%{value: 1, label: String.duplicate("⚔", 80)}])
    assert {:ok, _} = Die.new(List.duplicate(1, 1000))
    assert {:error, _} = Die.new([%{value: 1, weigth: 2}])
    assert {:error, _} = Die.new([%{"value" => 1}])
    assert_raise ArgumentError, fn -> Die.new!([]) end
  end

  test "safe variants reject malformed options and counts" do
    die = Die.new!([1])

    for opts <- [nil, %{}, [:bad], [unknown: 1]] do
      assert {:error, _} = Die.new([1], opts)
      assert {:error, _} = Die.roll_e(die, 1, opts)
    end

    for opts <- [[seed: "1"], [rng: 1], [max_dice: 0], [max_sides: nil], [max_rolls: -1]] do
      assert {:error, _} = Die.roll_e(die, 1, opts)
    end

    for count <- [0, -1, 1.5, nil, "1"] do
      assert {:error, _} = Die.roll_e(die, count)
    end

    assert {:error, _} = Die.roll_e(nil)
    assert_raise ArgumentError, fn -> Die.roll(die, 0) end
  end

  test "revalidates manually altered structs and does not trust cached weight" do
    die = Die.new!([1, 2])
    assert {:error, _} = Die.roll_e(%{die | faces: []})
    assert {:error, _} = Die.roll_e(%{die | name: nil})
    assert Die.roll(%{die | total_weight: 1000}, 1, rng: Deterministic.new([2])).total == 2
  end
end
