defmodule DicEx.CustomDieLookupTest do
  use ExUnit.Case, async: true

  alias DicEx.{Die, Result}
  alias DicEx.RNG.Deterministic

  test "indexed weighted tables include both endpoints of every bucket" do
    faces = Enum.map(1..100, &%{value: rem(&1, 7), weight: &1, label: "face #{&1}"})
    die = Die.new!(faces)

    {draws, _total_weight} =
      Enum.map_reduce(faces, 0, fn face, previous ->
        {[previous + 1, previous + face.weight], previous + face.weight}
      end)

    result = Die.roll(die, 200, rng: Deterministic.new(List.flatten(draws)), max_dice: 200)
    assert Result.kept_values(result) == Enum.flat_map(faces, &[&1.value, &1.value])

    assert Enum.map(hd(result.groups).rolls, & &1.label) ==
             Enum.flat_map(faces, &[&1.label, &1.label])
  end

  test "linear and indexed tables retain order at the lookup threshold" do
    for count <- [1, 2, 15, 16, 17, 18, 999, 1000] do
      die = Die.new!(Enum.to_list(1..count))

      result =
        Die.roll(die, count, rng: Deterministic.new(Enum.to_list(1..count)), max_dice: 1000)

      assert Result.kept_values(result) == Enum.to_list(1..count)
    end
  end
end
