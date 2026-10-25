defmodule DicEx.RollLimitError do
  @moduledoc """
  Raised when evaluation exceeds the configured `:max_rolls` random-draw budget.

  Every base die, discarded reroll and explosion counts as one draw.
  `DicEx.roll_e/2` returns this failure as an error tuple.
  """

  defexception [:message]
end
