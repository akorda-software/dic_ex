defmodule DicEx.AdvancedAPITest do
  use ExUnit.Case, async: true

  alias DicEx.RNG.{Deterministic, Entropy, Seeded}

  defmodule CounterRNG do
    @behaviour DicEx.RNG
    @impl true
    def roll(sides, state), do: {rem(state, sides) + 1, state + 1}
  end

  defmodule InvalidRNG do
    @behaviour DicEx.RNG
    @impl true
    def roll(_sides), do: 0
  end

  doctest DicEx.Expression
  doctest DicEx.RNG
  doctest DicEx
  doctest DicEx.Result

  test "compiled expressions preserve every result field and original source" do
    source = " 2d20kh1 + 5 "
    assert {:ok, compiled} = DicEx.compile(source)
    assert DicEx.roll(compiled, seed: 43) == DicEx.roll(source, seed: 43)
    assert {:error, _} = DicEx.compile("bad")
    assert {:error, _} = DicEx.compile(nil)
  end

  test "explicit limits are enforced even for an already compiled expression" do
    {:ok, compiled} = DicEx.compile("150d6", max_dice: 200)
    assert {:ok, _} = DicEx.roll_e(compiled, seed: 1)
    assert {:error, _} = DicEx.roll_e(compiled, max_dice: 100)
  end

  test "a batch advances a deterministic stream rather than repeating its first draw" do
    assert {:ok, results} = DicEx.roll_many("2d6", 3, rng: Deterministic.new([1, 2, 3, 4, 5, 6]))
    assert Enum.map(results, & &1.total) == [3, 7, 11]
    assert {:ok, []} = DicEx.roll_many("d6", 0)
    assert {:error, _} = DicEx.roll_many("bad", 0)
    assert {:error, _} = DicEx.roll_many("d6", -1)
    assert {:error, _} = DicEx.roll_many("d6", 10_001)
  end

  test "seeded batches equal sequential rolls sharing the returned state" do
    {:ok, batch} = DicEx.roll_many("2d20kh1+3", 20, seed: 42)

    {sequential, _} =
      Enum.map_reduce(1..20, Seeded.new(42), fn _, rng ->
        {:ok, result, next_rng} = DicEx.roll_with_state("2d20kh1+3", rng: rng)
        {result, next_rng}
      end)

    assert batch == sequential
    assert {:ok, ^batch} = DicEx.roll_many("2d20kh1+3", 20, seed: 42)
  end

  test "stateful RNG callbacks work with all dice in a roll and across calls" do
    assert {:ok, result, {CounterRNG, 3} = rng} =
             DicEx.roll_with_state("3d6", rng: {CounterRNG, 0})

    assert DicEx.Result.kept_values(result) == [1, 2, 3]
    assert {:ok, %{total: 4}, {CounterRNG, 4}} = DicEx.roll_with_state("d6", rng: rng)

    assert {:ok, %{total: 2}, {CounterRNG, 2}} =
             DicEx.roll_with_state("d6r1!", rng: {CounterRNG, 0})

    assert {:ok, %{total: 7}, {CounterRNG, 7}} =
             DicEx.roll_with_state("d6r1!", rng: {CounterRNG, 5})
  end

  test "invalid custom RNG faces raise a clear programming error" do
    assert_raise ArgumentError, ~r/RNG face must be an integer/, fn ->
      DicEx.roll("d6", rng: InvalidRNG)
    end
  end

  test "option errors are returned without crashing on untrusted values" do
    for opts <- [
          nil,
          %{},
          [:seed],
          [{"seed", 1}],
          [seed: "42"],
          [max_dice: nil],
          [max_length: -1],
          [max_sides: 0],
          [max_rolls: 0],
          [rng: 12]
        ] do
      assert {:error, _} = DicEx.roll_e("d6", opts)
      assert {:error, _} = DicEx.compile("d6", opts)
      assert {:error, _} = DicEx.roll_many("d6", 1, opts)
    end
  end

  test "draw budgets include base rolls, rerolls and explosions" do
    assert {:error, _} = DicEx.roll_e("3d6", max_rolls: 2)
    assert {:error, _} = DicEx.roll_e("d6!", max_rolls: 1, rng: Deterministic.new([6, 2]))
    assert {:error, _} = DicEx.roll_e("d6r1", max_rolls: 1, rng: Deterministic.new([1, 5]))
    assert {:ok, %{total: 7}} = DicEx.roll_e("d6!", max_rolls: 2, rng: Deterministic.new([6, 1]))
    assert {:error, _} = DicEx.roll_many("2d6", 3, max_rolls: 1)
  end

  @tag timeout: 2000
  test "cryptographic RNG supports sides beyond the old 32-bit rejection range" do
    for sides <- [1, 0x1_0000_0000, 0x1_0000_0001, Integer.pow(2, 80)], _ <- 1..10 do
      value = Entropy.roll(sides)
      assert value >= 1 and value <= sides
    end
  end

  test "JSON serialization is additive and preserves the original Elixir map contract" do
    result = DicEx.roll("2d6kh1", rng: Deterministic.new([2, 5]))
    assert [%{modifiers: [{:keep_high, 1}]}] = DicEx.Result.to_map(result).groups
    json_map = DicEx.Result.to_json_map(result)
    assert [%{kind: "dice", modifiers: [["keep_high", 1]]}] = json_map.groups
    assert {:ok, json} = Jason.encode(json_map)
    assert Jason.decode!(json)["total"] == 5
  end

  test "renderer events retain exact display text only for integers unsafe in JavaScript" do
    safe = 9_007_199_254_740_991
    values = [safe, safe + 1, safe + 2, -safe, -safe - 1, -safe - 2, Integer.pow(10, 80) + 17]
    die = DicEx.Die.new!(values)

    result =
      DicEx.Die.roll(die, length(values), rng: Deterministic.new(Enum.to_list(1..length(values))))

    [group] = DicEx.Result.to_roll_event(result).groups

    for {roll, value} <- Enum.zip(group.rolls, values) do
      assert roll.value == value

      if abs(value) > safe do
        assert roll.display_value == Integer.to_string(value)
      else
        assert roll == %{value: value, kept: true, exploded: false}
      end
    end

    decoded = result |> DicEx.Result.to_roll_event() |> Jason.encode!() |> Jason.decode!()
    [decoded_group] = decoded["groups"]
    assert Enum.map(decoded_group["rolls"], & &1["value"]) == values

    assert Enum.map(decoded_group["rolls"], & &1["display_value"]) ==
             Enum.map(values, fn value -> if abs(value) > safe, do: Integer.to_string(value) end)

    refute Enum.any?(hd(result.groups).rolls, &Map.has_key?(&1, :display_value))

    refute Enum.any?(
             hd(DicEx.Result.to_map(result).groups).rolls,
             &Map.has_key?(&1, :display_value)
           )
  end
end
