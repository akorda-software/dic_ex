# Run: MIX_ENV=prod mix run bench/benchmark.exs
# No benchmark dependencies. Medians from seven warmed samples; each sample
# runs in a fresh process. Timings are informational, never CI assertions.
defmodule DicEx.Benchmark do
  def run(name, iterations, fun) do
    for _ <- 1..3, do: fun.()

    samples =
      for _ <- 1..7 do
        Task.async(fn ->
          {:reductions, before} = Process.info(self(), :reductions)
          {time, _} = :timer.tc(fn -> Enum.each(1..iterations, fn _ -> fun.() end) end)
          {:reductions, after_count} = Process.info(self(), :reductions)
          {time / iterations, (after_count - before) / iterations}
        end)
        |> Task.await(60_000)
      end

    time = samples |> Enum.map(&elem(&1, 0)) |> Enum.sort() |> Enum.at(3)
    reductions = samples |> Enum.map(&elem(&1, 1)) |> Enum.sort() |> Enum.at(3)

    IO.puts(
      "#{String.pad_trailing(name, 32)} #{Float.round(time, 2)} us/op   #{Float.round(reductions)} reductions/op"
    )
  end
end

IO.puts("Elixir #{System.version()} / OTP #{System.otp_release()} — median of 7 samples")
{:ok, plain} = DicEx.compile("100d6")
{:ok, selected} = DicEx.compile("100d10r<3!kh10min2cs>=7cf=2")
long = Enum.join(List.duplicate("1", 2000), "+")
{:ok, long} = DicEx.compile(long, max_length: 4000)
die = DicEx.Die.new!(Enum.to_list(1..1000))

DicEx.Benchmark.run("compiled 100d6", 2000, fn -> DicEx.roll(plain, seed: 42) end)
DicEx.Benchmark.run("compiled modifiers", 500, fn -> DicEx.roll(selected, seed: 42) end)
DicEx.Benchmark.run("2000 arithmetic terms", 200, fn -> DicEx.roll(long) end)

DicEx.Benchmark.run("100 draws / 1000 custom faces", 200, fn ->
  DicEx.Die.roll(die, 100, seed: 42)
end)

for expression <- ["4d6dl1", "6d6kh3", "100d20kh1", "30d6kh10"] do
  DicEx.Benchmark.run("odds #{expression}", 5, fn ->
    {:ok, _odds} = DicEx.Statistics.distribution(expression)
  end)
end

DicEx.Benchmark.run("stream/reduce 10000 d6 rolls", 3, fn ->
  DicEx.stream("d6", seed: 42)
  |> Stream.take(10_000)
  |> Enum.reduce(0, fn result, sum -> sum + result.total end)
end)
