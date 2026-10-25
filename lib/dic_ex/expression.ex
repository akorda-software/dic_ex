defmodule DicEx.Expression do
  @moduledoc """
  A validated, reusable dice expression returned by `DicEx.compile/2`.

  Pass it to `DicEx.roll/2`, `DicEx.roll_e/2`, `DicEx.roll_with_state/2` or
  `DicEx.roll_many/3` or `DicEx.stream/2` to skip parsing on each roll. The original expression
  is preserved in every result. Treat the AST as opaque; create expressions
  through `DicEx.compile/2` rather than constructing this struct yourself.
  Supplying parse limits when rolling recompiles against those limits.
  """

  @enforce_keys [:source, :ast]
  defstruct [:source, :ast]

  @opaque t :: %__MODULE__{source: String.t(), ast: term()}
end
