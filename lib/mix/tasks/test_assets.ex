defmodule Mix.Tasks.DicEx.TestAssets do
  @moduledoc """
  Verifica los renderizadores con Node y Playwright, incluido WebGL y Rapier.
  Usa Chromium de Playwright o el ejecutable indicado en `DIC_EX_CHROME`.
  """
  use Mix.Task
  @shortdoc "Tests de los renderizadores de dados"

  @impl true
  def run(_args) do
    tests = Path.wildcard("assets/test/*.test.mjs") ++ ["assets/test/browser_checks.mjs"]

    {_output, status} =
      System.cmd("node", ["--test" | tests],
        stderr_to_stdout: true,
        into: IO.stream(:stdio, :line)
      )

    if status != 0, do: Mix.raise("Fallaron los tests de assets de dic_ex")
  end
end
