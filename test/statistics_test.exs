defmodule DicEx.StatisticsTest do
  use ExUnit.Case, async: true

  alias DicEx.Statistics

  doctest Statistics

  test "2d6 has the exact familiar triangular distribution" do
    assert {:ok, odds} = Statistics.distribution("2d6")

    assert odds.frequencies == %{
             2 => 1,
             3 => 2,
             4 => 3,
             5 => 4,
             6 => 5,
             7 => 6,
             8 => 5,
             9 => 4,
             10 => 3,
             11 => 2,
             12 => 1
           }

    assert odds.outcomes == 36
    assert odds.min == 2
    assert odds.max == 12
    assert_in_delta odds.mean, 7.0, 1.0e-12
    assert_in_delta odds.variance, 35 / 6, 1.0e-12
    assert_in_delta Statistics.probability(odds, :ge, 7), 21 / 36, 1.0e-12
    assert Statistics.probability(odds, :lt, 2) == 0.0
    assert Statistics.probability(odds, :le, 12) == 1.0
  end

  test "advantage, disadvantage and ability scores have exact odds" do
    assert {:ok, advantage} = Statistics.distribution("2d20kh1")
    assert advantage.outcomes == 400
    assert advantage.frequencies[20] == 39
    assert advantage.frequencies[1] == 1
    assert_in_delta Statistics.probability(advantage, :eq, 20), 39 / 400, 1.0e-12

    assert {:ok, disadvantage} = Statistics.distribution("2d20kl1")
    assert disadvantage.frequencies[20] == 1
    assert disadvantage.frequencies[1] == 39

    assert {:ok, ability} = Statistics.distribution("4d6dl1")
    assert ability.outcomes == 1296
    assert ability.min == 3
    assert ability.max == 18
    assert ability.frequencies[3] == 1
    assert ability.frequencies[18] == 21
    assert_in_delta ability.mean, 12.244598765432098, 1.0e-12
  end

  test "signs and independent pools preserve exact multiplicities" do
    assert {:ok, odds} = Statistics.distribution("-d2+d2+5")
    assert odds.frequencies == %{4 => 1, 5 => 2, 6 => 1}
    assert odds.outcomes == 4
    assert_in_delta odds.mean, 5.0, 1.0e-12

    assert {:ok, constant} = Statistics.distribution("-3+1")
    assert constant.frequencies == %{-2 => 1}
    assert constant.mean == -2.0
    assert constant.variance == 0.0
  end

  test "Fate, success counting, clamps and finite modifiers compose" do
    assert {:ok, fate} = Statistics.distribution("4dF")
    assert fate.outcomes == 81

    assert fate.frequencies == %{
             -4 => 1,
             -3 => 4,
             -2 => 10,
             -1 => 16,
             0 => 19,
             1 => 16,
             2 => 10,
             3 => 4,
             4 => 1
           }

    assert_in_delta fate.mean, 0.0, 1.0e-12
    assert_in_delta fate.variance, 8 / 3, 1.0e-12

    assert {:ok, successes} = Statistics.distribution("2d6cs>=5cf=1")
    assert successes.frequencies == %{-2 => 1, -1 => 6, 0 => 13, 1 => 12, 2 => 4}

    assert {:ok, clamped} = Statistics.distribution("2d6min3max4kh1")
    assert clamped.frequencies == %{3 => 9, 4 => 27}
  end

  test "plain pools use convolution instead of enumerating every hand" do
    assert {:ok, odds} = Statistics.distribution("30d6")
    assert odds.outcomes == Integer.pow(6, 30)
    assert map_size(odds.frequencies) == 151
    assert odds.frequencies[30] == 1
    assert odds.frequencies[180] == 1
    assert_in_delta odds.mean, 105.0, 1.0e-10
  end

  test "huge exact outcome counts do not overflow probability calculations" do
    assert {:ok, odds} = Statistics.distribution("200d100min100", max_dice: 200)
    assert odds.outcomes == Integer.pow(100, 200)
    assert odds.frequencies == %{20_000 => odds.outcomes}
    assert odds.mean == 20_000.0
    assert odds.variance == 0.0
    assert Statistics.probability(odds, :eq, 20_000) == 1.0
  end

  test "variance stays accurate with large additive constants" do
    assert {:ok, odds} = Statistics.distribution("2d6+100000000000000000000")
    assert_in_delta odds.variance, 35 / 6, 1.0e-12
  end

  test "analysis consumes no caller RNG state" do
    :rand.seed(:exsss, 123)
    expected = :rand.uniform(1000)
    :rand.seed(:exsss, 123)
    assert {:ok, _} = Statistics.distribution("2d20kh1")
    assert :rand.uniform(1000) == expected
  end

  test "compiled expressions retain source and honor explicit parser limits" do
    {:ok, compiled} = DicEx.compile(" 2d6kh1 ")
    assert Statistics.distribution(compiled) == Statistics.distribution(" 2d6kh1 ")
    assert {:error, _} = Statistics.distribution(compiled, max_dice: 1)
  end

  test "explicitly expanded limits still produce errors for unrepresentable summaries" do
    assert {:error, "distribution summary exceeds floating-point range"} =
             Statistics.distribution(String.duplicate("9", 400), max_length: 500)

    assert {:ok, odds} = Statistics.distribution("20001d1kh1", max_dice: 20_001)
    assert odds.frequencies == %{1 => 1}
  end

  test "unsupported chains and invalid inputs return useful errors" do
    for expression <- ["d6!", "d6!>=5", "d6ro1", "d6r1"] do
      assert {:error, "exact distributions do not support" <> _} =
               Statistics.distribution(expression)
    end

    assert {:error, _} = Statistics.distribution("not dice")
    assert {:error, _} = Statistics.distribution(nil)
    assert {:error, _} = Statistics.distribution("d6", %{})
    assert {:error, _} = Statistics.distribution("d6", [:invalid])
    assert {:error, _} = Statistics.distribution("d6", max_states: 0)
    assert {:error, _} = Statistics.distribution("d6", max_work: "many")
    assert_raise ArgumentError, fn -> Statistics.probability(%{}, :unknown, 3) end
  end

  test "work and distinct-total budgets bound expensive expressions" do
    assert {:error, "exact distribution exceeds max_work"} =
             Statistics.distribution("10d20kh1", max_work: 20)

    assert {:error, "exact distribution exceeds max_work"} =
             Statistics.distribution("d100", max_work: 10)

    assert {:error, "exact distribution exceeds max_states"} =
             Statistics.distribution("d6", max_states: 5)

    assert {:error, "exact distribution exceeds max_work"} =
             Statistics.distribution("5d6", max_work: 20)

    assert {:ok, _} = Statistics.distribution("2d6", max_work: 100, max_states: 11)
  end

  test "large pools use exact order statistics instead of enumerating every hand" do
    assert {:ok, highest} = Statistics.distribution("100d20kh1")
    assert highest.outcomes == Integer.pow(20, 100)

    for face <- 1..20 do
      assert highest.frequencies[face] == Integer.pow(face, 100) - Integer.pow(face - 1, 100)
    end

    assert {:ok, lowest} = Statistics.distribution("100d20kl1")

    assert lowest.frequencies ==
             Map.new(highest.frequencies, fn {value, ways} -> {21 - value, ways} end)

    assert {:ok, kept} = Statistics.distribution("30d6kh10")
    assert kept.outcomes == Integer.pow(6, 30)
    assert kept.min == 10
    assert kept.max == 60
    assert kept.frequencies[10] == 1
    assert {:ok, dropped} = Statistics.distribution("30d6dl20")
    assert kept.frequencies == dropped.frequencies

    assert {:ok, low_kept} = Statistics.distribution("30d6kl10")

    assert low_kept.frequencies ==
             Map.new(kept.frequencies, fn {value, ways} -> {70 - value, ways} end)
  end

  test "all-kept and all-dropped selection shortcuts retain raw outcome multiplicities" do
    assert {:ok, plain} = Statistics.distribution("20d6min3cs>=4")
    assert {:ok, all_kept} = Statistics.distribution("20d6min3kh99cs>=4")
    assert plain.frequencies == all_kept.frequencies
    assert {:ok, all_dropped} = Statistics.distribution("20d6dl99cs>=4cf=1", max_states: 1)
    assert all_dropped.frequencies == %{0 => Integer.pow(6, 20)}
    assert all_dropped.outcomes == Integer.pow(6, 20)
  end

  test "selection state limits apply even when the final total distribution is small" do
    assert {:ok, odds} = Statistics.distribution("10d6kh5cs>=4")
    assert map_size(odds.frequencies) == 6

    assert {:error, "exact distribution exceeds max_states"} =
             Statistics.distribution("10d6kh5cs>=4", max_states: 6)

    # Ranked face tables also consume memory even when every score is equal.
    assert {:error, "exact distribution exceeds max_states"} =
             Statistics.distribution("2d6kh1cs>0", max_states: 1)

    assert {:error, "exact distribution exceeds max_work"} =
             Statistics.distribution("100d20kh1", max_work: 100)

    assert {:error, "exact distribution exceeds max_work"} =
             Statistics.distribution("20001d1kh1", max_dice: 20_001, max_work: 100)
  end

  test "power calculations are bounded by integer size as well as transition count" do
    # Without a size charge the all-dropped path would allocate an enormous
    # integer even though its output map contains only one total.
    sides = Integer.pow(10, 200)

    assert {:error, "exact distribution exceeds max_work"} =
             Statistics.distribution("1000000d#{sides}dl1000000",
               max_dice: 1_000_000,
               max_sides: sides
             )

    assert {:error, "exact distribution exceeds max_work"} =
             Statistics.distribution("900000d1000min1000", max_dice: 900_000)

    assert {:ok, odds} = Statistics.distribution("10000d6min6", max_dice: 10_000)
    assert odds.frequencies == %{60_000 => Integer.pow(6, 10_000)}
  end

  test "selection distributions agree with an independent exhaustive oracle for small pools" do
    variants = [
      {"", &Function.identity/1, &Function.identity/1},
      {"min1", &max(&1, 1), &Function.identity/1},
      {"max2", &min(&1, 2), &Function.identity/1},
      {"min0max1", &(&1 |> max(0) |> min(1)), &Function.identity/1},
      {"cs<=1cf>1", &Function.identity/1, &if(&1 <= 1, do: 1, else: -1)},
      {"cs>=0cf=0", &Function.identity/1, &if(&1 > 0, do: 1, else: 0)}
    ]

    for {notation, faces} <- [{"d4", 1..4}, {"dF", -1..1}],
        count <- 1..4,
        {selection, choose} <- oracle_selections(),
        {suffix, clamp, score} <- variants do
      expression = "#{count}#{notation}#{selection}#{suffix}"

      expected =
        faces
        |> hands(count)
        |> Enum.map(fn values ->
          values |> Enum.map(clamp) |> choose.() |> Enum.map(score) |> Enum.sum()
        end)
        |> Enum.frequencies()

      assert {:ok, odds} = Statistics.distribution(expression)
      assert odds.frequencies == expected, expression
      assert odds.outcomes == Integer.pow(Enum.count(faces), count), expression
    end
  end

  defp oracle_selections do
    [
      {"kh1", &(Enum.sort(&1, :desc) |> Enum.take(1))},
      {"kh2", &(Enum.sort(&1, :desc) |> Enum.take(2))},
      {"kl1", &(Enum.sort(&1) |> Enum.take(1))},
      {"kl3", &(Enum.sort(&1) |> Enum.take(3))},
      {"dh1", &(Enum.sort(&1, :desc) |> Enum.drop(1))},
      {"dl2", &(Enum.sort(&1) |> Enum.drop(2))},
      {"kh9", &Function.identity/1},
      {"dl9", fn _ -> [] end},
      {"kh2kl1", &(Enum.sort(&1) |> Enum.take(1))}
    ]
  end

  defp hands(_faces, 0), do: [[]]

  defp hands(faces, count),
    do: for(face <- faces, rest <- hands(faces, count - 1), do: [face | rest])
end
