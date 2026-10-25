# Run with `elixir scripts/check_core.exs`, outside Mix, so optional dependency
# beam paths are absent. Keep this smoke check on the minimum-version CI matrix.
unless not Code.ensure_loaded?(Phoenix.LiveComponent) and not Code.ensure_loaded?(Jason),
  do: raise("run this check with elixir, not mix run")

files =
  ["lib/dic_ex.ex" | Path.wildcard("lib/dic_ex/**/*.ex")] ++
    Path.wildcard("lib/dic_ex_web/**/*.ex")

{:ok, _modules, diagnostics} = Kernel.ParallelCompiler.compile(files, return_diagnostics: true)

case diagnostics do
  %{compile_warnings: [], runtime_warnings: []} -> :ok
  [] -> :ok
  warnings -> raise "unexpected compiler diagnostics: #{inspect(warnings)}"
end

false = Code.ensure_loaded?(DicExWeb.DiceRoller)
result = DicEx.roll("4dFcs>=0+2", seed: 42)
true = is_integer(result.total)
{:ok, %{outcomes: 1296}} = DicEx.Statistics.distribution("4d6dl1")
%{total: 0} = DicEx.Die.roll(DicEx.Die.new!([0]), 2)
{:ok, compiled} = DicEx.compile("2d6")
{:ok, [first, second]} = DicEx.roll_many(compiled, 2, seed: 42)
[^first, ^second] = DicEx.stream(compiled, seed: 42) |> Enum.take(2)
%{total: _total} = DicEx.Result.to_json_map(first)

IO.puts("Pure core compiles and runs without Phoenix or Jason")
