defmodule DicEx.RNG.Entropy do
  @moduledoc """
  Cryptographic high-entropy RNG. Every roll draws fresh entropy from the OS
  via `:crypto.strong_rand_bytes/1` — the BEAM's CSPRNG, the same source used
  for secrets — so outcomes are effectively unpredictable.

  `strong_rand_bytes` already mixes OS-level entropy (hardware timings, device
  jitter, RDRAND where available), which is strictly stronger than hand-mixing a
  clock value. Use this when you want honest, non-replayable rolls (a production
  demo, real games); use the `:seed` option when you need reproducibility
  (tests, replays, anti-cheat audits).

  Rolls are stateless and uniform over `1..sides`: rejection sampling removes
  the modulo bias a naive `rem/2` would introduce on the small dice ranges.

      DicEx.roll("2d20kh1", rng: DicEx.RNG.Entropy)
  """

  @behaviour DicEx.RNG

  @impl true
  def roll(sides) when is_integer(sides) and sides > 0 do
    # Keep the efficient 32-bit path for ordinary dice, but grow the draw
    # space for callers who explicitly allow larger sides. A fixed 32-bit
    # range produces a zero rejection limit above 2^32 and never terminates.
    bytes = max(4, byte_size(:binary.encode_unsigned(sides)))
    range = Integer.pow(256, bytes)
    limit = div(range, sides) * sides
    draw(bytes, limit, sides)
  end

  defp draw(bytes, limit, sides) do
    value = bytes |> :crypto.strong_rand_bytes() |> :binary.decode_unsigned()
    if value < limit, do: rem(value, sides) + 1, else: draw(bytes, limit, sides)
  end
end
