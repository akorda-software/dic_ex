defmodule DicEx.StreamTest do
  use ExUnit.Case, async: true

  alias DicEx.RNG.Deterministic

  defmodule ObservableRNG do
    @behaviour DicEx.RNG

    @impl true
    def roll(sides, {owner, count}) do
      send(owner, {:draw, count})
      {rem(count, sides) + 1, {owner, count + 1}}
    end
  end

  test "creation, taking zero, and early halting consume no extra random draws" do
    stream = DicEx.stream("d6", rng: {ObservableRNG, {self(), 0}})
    assert Enum.take(stream, 0) == []
    refute_received {:draw, _}
    assert Enum.map(Enum.take(stream, 2), & &1.total) == [1, 2]
    assert_received {:draw, 0}
    assert_received {:draw, 1}
    refute_received {:draw, _}
  end

  test "seeded streams reproduce eager batches and restart on each enumeration" do
    stream = DicEx.stream("3d6!kh2+4", seed: 42)
    assert {:ok, batch} = DicEx.roll_many("3d6!kh2+4", 100, seed: 42)
    assert Enum.take(stream, 100) == batch
    assert Enum.take(stream, 100) == batch
  end

  test "streaming works with compiled expressions and validates explicit limits" do
    {:ok, expression} = DicEx.compile("3d6")
    assert Enum.take(DicEx.stream(expression, seed: 42), 1) == [DicEx.roll("3d6", seed: 42)]
    assert_raise ArgumentError, fn -> DicEx.stream(expression, max_dice: 2) end
  end

  test "invalid input fails on creation while random budget errors are deferred" do
    for {expression, opts} <- [{"bad", []}, {nil, []}, {"d6", nil}, {"d6", [max_rolls: 0]}] do
      assert_raise ArgumentError, fn -> DicEx.stream(expression, opts) end
    end

    stream = DicEx.stream("d6!", max_rolls: 1, rng: Deterministic.new([6, 2]))
    assert_raise ArgumentError, ~r/maximum random draws/, fn -> Enum.take(stream, 1) end
  end

  test "a bounded streaming reduction can exceed the eager batch size without retaining results" do
    total =
      DicEx.stream("d1", seed: 42)
      |> Stream.take(20_001)
      |> Enum.reduce(0, fn result, total -> total + result.total end)

    assert total == 20_001
  end

  test "seeded streaming leaves the caller's random state untouched" do
    :rand.seed(:exsss, 123)
    before = :rand.export_seed()
    DicEx.stream("d20", seed: 99) |> Enum.take(50)
    assert :rand.export_seed() == before
  end
end
