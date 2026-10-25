defmodule DicEx.Parser do
  @moduledoc false

  # Hand-rolled recursive-descent parser for D&D-style dice notation.
  #
  # Grammar (kept tight on purpose):
  #
  #   expr        := ["+" | "-"] term (("+" | "-") term)*
  #   term        := dice | number
  #   dice        := [count] "d" (sides | "%" | "F") modifier*
  #   modifier    := keep_high | keep_low | drop_high | drop_low
  #                 | explode | reroll | clamp | count
  #   keep_high   := "kh" number?        # advantage
  #   keep_low    := "kl" number?        # disadvantage
  #   drop_high   := "dh" number?
  #   drop_low    := "dl" number?
  #   explode     := ("!" | "!p") [op signed_number]
  #   reroll      := ("r" | "ro") [op] number   # "ro" rerolls once
  #   clamp       := ("min" | "max") signed_number
  #   count       := ("cs" | "cf") op signed_number
  #   op          := "<" | "<=" | "=" | ">=" | ">"
  #
  # count and sides are positive integers. A bare "d20" means "1d20" and "d%"
  # means "d100". At most one reroll modifier is allowed per pool.
  #
  # Expressions are bounded so untrusted input (a chat command, a form field)
  # cannot exhaust the process: see `@default_limits`, overridable per call.

  @default_limits %{max_dice: 100, max_sides: 1000, max_length: 256}

  @doc "The default parse limits (`:max_dice`, `:max_sides`, `:max_length`)."
  def default_limits, do: @default_limits

  @comparators %{
    "<" => :lt,
    "<=" => :le,
    "=" => :eq,
    ">=" => :ge,
    ">" => :gt
  }

  # AST nodes:
  #   {:num, integer}
  #   {:dice, count, sides | :fate, [modifier]}
  #   {:op, :+ | :-, left, right}
  #   {:neg, node}                       # leading "-" on the first term
  #
  # modifier:
  #   {:keep_high, n} | {:keep_low, n} | {:drop_high, n} | {:drop_low, n}
  #   {:explode, :standard | :penetrate}
  #   {:explode, :standard | :penetrate, comparator, threshold}
  #   {:reroll, :lt|:le|:eq|:ge|:gt, value, :once | :repeat}
  #   {:min, value} | {:max, value}
  #   {:success | :failure, comparator, threshold}

  @doc """
  Parses a dice expression into an AST, or returns `{:error, message}`.

  Accepts `:max_dice` (total dice across the expression), `:max_sides` and
  `:max_length` (characters) to override `default_limits/0`.
  """
  def parse(input, opts \\ [])

  def parse(input, opts) when is_binary(input) and is_list(opts) do
    with {:ok, limits} <- resolve_limits(opts),
         :ok <- check_length(input, limits),
         {:ok, tokens} <- tokenize(String.trim(input)),
         {:ok, ast, rest} <- parse_expr(tokens),
         :ok <- ensure_consumed(rest),
         :ok <- validate(ast, limits) do
      {:ok, ast}
    end
  catch
    {:parse_error, msg} -> {:error, msg}
  end

  def parse(input, _opts) when not is_binary(input),
    do: {:error, "dice expression must be a string"}

  def parse(_input, _opts), do: {:error, "options must be a keyword list"}

  defp resolve_limits(opts) do
    if Keyword.keyword?(opts) do
      opts
      |> Keyword.take(Map.keys(@default_limits))
      |> Map.new()
      |> then(&Map.merge(@default_limits, &1))
      |> validate_limits()
    else
      {:error, "options must be a keyword list"}
    end
  end

  defp validate_limits(limits) do
    case Enum.find(limits, fn {_key, value} -> not (is_integer(value) and value > 0) end) do
      nil -> {:ok, limits}
      {key, _value} -> {:error, "#{key} must be a positive integer"}
    end
  end

  defp check_length(input, %{max_length: max}) do
    cond do
      # Valid notation is ASCII. Bound bytes before walking an untrusted UTF-8
      # string, then retain the documented character limit.
      byte_size(input) > max * 4 ->
        {:error, "expression is too long (max #{max} characters)"}

      not String.valid?(input) ->
        {:error, "dice expression must be valid UTF-8"}

      String.length(input) > max ->
        {:error, "expression is too long (max #{max} characters)"}

      true ->
        :ok
    end
  end

  defp ensure_consumed([]), do: :ok
  defp ensure_consumed(rest), do: {:error, "unexpected trailing input: #{format_tokens(rest)}"}

  defp format_tokens(tokens) do
    tokens
    |> Enum.map_join(" ", fn
      {:int, n} -> "#{n}"
      {:explode, :standard} -> "!"
      {:explode, :penetrate} -> "!p"
      {:cmp, op} -> @comparators |> Enum.find(fn {_, v} -> v == op end) |> elem(0)
      :percent -> "%"
      :add -> "+"
      :sub -> "-"
      :reroll -> "r"
      :reroll_once -> "ro"
      t -> Atom.to_string(t)
    end)
  end

  # ---------------------------------------------------------------- tokenizing

  defp tokenize(""), do: {:error, "empty expression"}

  defp tokenize(input) do
    tokenize(input, [], [])
  end

  defp tokenize(<<>>, _buf, acc), do: {:ok, Enum.reverse(acc) |> List.flatten()}

  defp tokenize(<<c, rest::binary>>, [], acc) when c in ~c" \t\n\r", do: tokenize(rest, [], acc)

  defp tokenize(<<"!", rest::binary>>, _buf, acc) do
    case rest do
      <<p, r2::binary>> when p in ~c"pP" -> tokenize(r2, [], [{:explode, :penetrate} | acc])
      _ -> tokenize(rest, [], [{:explode, :standard} | acc])
    end
  end

  defp tokenize(<<c, _::binary>> = rest, [], acc) when c in ?0..?9 do
    {digits, remaining} = take_digits(rest)
    {n, ""} = Integer.parse(digits)
    tokenize(remaining, [], [{:int, n} | acc])
  end

  defp tokenize(<<d, f, rest::binary>>, [], acc) when d in ~c"dD" and f in ~c"fF",
    do: tokenize(rest, [], [:fate, :d | acc])

  defp tokenize(<<c, _::binary>> = rest, [], acc) when c in ?a..?z or c in ?A..?Z do
    {word, remaining} = take_letters(rest)

    case word |> String.downcase() |> keyword_token() do
      {:ok, token} -> tokenize(remaining, [], [token | acc])
      :error -> {:error, "unknown keyword #{inspect(word)}"}
    end
  end

  defp tokenize(<<c, rest::binary>>, [], acc) when c in ~c"<>=" do
    {sym, remaining} = take_comparator(<<c, rest::binary>>)
    tokenize(remaining, [], [{:cmp, Map.fetch!(@comparators, sym)} | acc])
  end

  defp tokenize(<<"%", rest::binary>>, [], acc), do: tokenize(rest, [], [:percent | acc])

  defp tokenize(<<c, rest::binary>>, [], acc) when c in ~c"+-" do
    tokenize(rest, [], [op_token(c) | acc])
  end

  defp tokenize(other, _buf, _acc) do
    {:error, "unexpected character at #{inspect(String.slice(other, 0, 8))}"}
  end

  defp take_digits(bin), do: consume(bin, fn c -> c in ?0..?9 end)
  defp take_letters(bin), do: consume(bin, fn c -> c in ?a..?z or c in ?A..?Z end)

  defp consume(bin, fun), do: do_consume(bin, fun, <<>>)

  defp do_consume(<<c, rest::binary>>, fun, acc) do
    if fun.(c) do
      do_consume(rest, fun, <<acc::binary, c::utf8>>)
    else
      {acc, <<c, rest::binary>>}
    end
  end

  defp do_consume(<<>>, _fun, acc), do: {acc, <<>>}

  defp take_comparator(<<"<=", rest::binary>>), do: {"<=", rest}
  defp take_comparator(<<">=", rest::binary>>), do: {">=", rest}
  defp take_comparator(<<"=", rest::binary>>), do: {"=", rest}
  defp take_comparator(<<"<", rest::binary>>), do: {"<", rest}
  defp take_comparator(<<">", rest::binary>>), do: {">", rest}

  defp keyword_token("d"), do: {:ok, :d}
  defp keyword_token("f"), do: {:ok, :fate}
  defp keyword_token("kh"), do: {:ok, :kh}
  defp keyword_token("kl"), do: {:ok, :kl}
  defp keyword_token("dh"), do: {:ok, :dh}
  defp keyword_token("dl"), do: {:ok, :dl}
  defp keyword_token("ro"), do: {:ok, :reroll_once}
  defp keyword_token("r"), do: {:ok, :reroll}
  defp keyword_token("min"), do: {:ok, :min}
  defp keyword_token("max"), do: {:ok, :max}
  defp keyword_token("cs"), do: {:ok, :success}
  defp keyword_token("cf"), do: {:ok, :failure}
  defp keyword_token(_), do: :error

  defp op_token(?+), do: :add
  defp op_token(?-), do: :sub

  # ----------------------------------------------------------------- parsing

  defp parse_expr([:sub | tokens]) do
    with {:ok, left, rest} <- parse_term(tokens) do
      parse_expr_rest(rest, negate(left))
    end
  end

  defp parse_expr([:add | tokens]), do: parse_expr_unsigned(tokens)
  defp parse_expr(tokens), do: parse_expr_unsigned(tokens)

  defp parse_expr_unsigned(tokens) do
    with {:ok, left, rest} <- parse_term(tokens) do
      parse_expr_rest(rest, left)
    end
  end

  defp negate({:num, n}), do: {:num, -n}
  defp negate(node), do: {:neg, node}

  defp parse_expr_rest([:add | rest], left) do
    with {:ok, right, rest} <- parse_term(rest), do: parse_expr_rest(rest, {:op, :+, left, right})
  end

  defp parse_expr_rest([:sub | rest], left) do
    with {:ok, right, rest} <- parse_term(rest), do: parse_expr_rest(rest, {:op, :-, left, right})
  end

  defp parse_expr_rest(rest, left), do: {:ok, left, rest}

  defp parse_term(tokens) do
    case tokens do
      # dice with explicit count: <int> d <int> ...
      [{:int, count}, :d | _] = t when count > 0 ->
        parse_dice(t)

      # bare dice: d <int> ...
      [:d | _] = t ->
        parse_dice(t)

      [{:int, n}] ->
        {:ok, {:num, n}, []}

      [{:int, n} | rest] ->
        {:ok, {:num, n}, rest}

      _ ->
        {:error, "expected a dice pool or number"}
    end
  end

  # "d%" is the percentile die
  defp parse_dice([{:int, count}, :d, :percent | rest]),
    do: parse_dice([{:int, count}, :d, {:int, 100} | rest])

  defp parse_dice([:d, :percent | rest]), do: parse_dice([:d, {:int, 100} | rest])

  defp parse_dice([{:int, count}, :d, :fate | rest]) when count > 0 do
    {mods, rest} = parse_modifiers(rest, [])
    {:ok, {:dice, count, :fate, mods}, rest}
  end

  defp parse_dice([:d, :fate | rest]), do: parse_dice([{:int, 1}, :d, :fate | rest])

  defp parse_dice([{:int, count}, :d, {:int, sides} | rest]) when count > 0 and sides > 0 do
    {mods, rest} = parse_modifiers(rest, [])
    {:ok, {:dice, count, sides, mods}, rest}
  end

  defp parse_dice([{:int, count}, :d, {:int, sides} | _]) when not (count > 0 and sides > 0) do
    {:error, "dice count and sides must be positive"}
  end

  defp parse_dice([:d, {:int, sides} | rest]) when sides > 0 do
    {mods, rest} = parse_modifiers(rest, [])
    {:ok, {:dice, 1, sides, mods}, rest}
  end

  defp parse_dice(_), do: {:error, "malformed dice pool"}

  defp parse_modifiers([{:explode, mode}, {:cmp, op} | rest], acc)
       when mode in [:standard, :penetrate] do
    {value, rest} = signed_number(rest, "explode needs a threshold value")
    parse_modifiers(rest, [{:explode, mode, op, value} | acc])
  end

  defp parse_modifiers([{:explode, mode} | rest], acc)
       when mode in [:standard, :penetrate] do
    parse_modifiers(rest, [{:explode, mode} | acc])
  end

  defp parse_modifiers([kind | [{:int, n} | rest]], acc)
       when kind in [:kh, :kl, :dh, :dl] and n > 0 do
    parse_modifiers(rest, [{modifier_kind(kind), n} | acc])
  end

  defp parse_modifiers([kind | rest], acc) when kind in [:kh, :kl, :dh, :dl] do
    parse_modifiers(rest, [{modifier_kind(kind), 1} | acc])
  end

  defp parse_modifiers([reroll_kind | rest], acc) when reroll_kind in [:reroll, :reroll_once] do
    if Enum.any?(acc, &match?({:reroll, _, _, _}, &1)),
      do: throw({:parse_error, "only one reroll modifier is allowed per dice pool"})

    parse_reroll(rest, reroll_kind, acc)
  end

  defp parse_modifiers([kind | rest], acc) when kind in [:min, :max] do
    reject_duplicate(acc, kind)
    {value, rest} = signed_number(rest, "#{kind} needs a value")
    parse_modifiers(rest, [{kind, value} | acc])
  end

  defp parse_modifiers([kind, {:cmp, op} | rest], acc) when kind in [:success, :failure] do
    reject_duplicate(acc, kind)
    {value, rest} = signed_number(rest, "#{kind} needs a threshold value")
    parse_modifiers(rest, [{kind, op, value} | acc])
  end

  defp parse_modifiers([kind | _rest], _acc) when kind in [:success, :failure],
    do: throw({:parse_error, "#{kind} needs a comparator and threshold value"})

  defp parse_modifiers(rest, acc), do: {Enum.reverse(acc), rest}

  defp reject_duplicate(acc, kind) do
    if Enum.any?(acc, &(elem(&1, 0) == kind)),
      do: throw({:parse_error, "only one #{kind} modifier is allowed per dice pool"})
  end

  defp signed_number([:sub, {:int, value} | rest], _error), do: {-value, rest}
  defp signed_number([:add, {:int, value} | rest], _error), do: {value, rest}
  defp signed_number([{:int, value} | rest], _error), do: {value, rest}
  defp signed_number(_rest, error), do: throw({:parse_error, error})

  defp parse_reroll([{:cmp, op} | rest], kind, acc) do
    {v, rest} = signed_number(rest, "reroll needs a threshold value")
    mode = if kind == :reroll_once, do: :once, else: :repeat
    parse_modifiers(rest, [{:reroll, op, v, mode} | acc])
  end

  defp parse_reroll([{:int, v} | rest], kind, acc) when v > 0 do
    # bare `r<n>` rerolls values <= n (the common "reroll 1s" shorthand)
    mode = if kind == :reroll_once, do: :once, else: :repeat
    parse_modifiers(rest, [{:reroll, :le, v, mode} | acc])
  end

  defp parse_reroll(_rest, _kind, _acc),
    do: throw({:parse_error, "reroll needs a threshold value"})

  defp modifier_kind(:kh), do: :keep_high
  defp modifier_kind(:kl), do: :keep_low
  defp modifier_kind(:dh), do: :drop_high
  defp modifier_kind(:dl), do: :drop_low

  # ------------------------------------------------------------- validation
  # Semantic checks that need the whole pool: size limits and modifiers that
  # would never terminate (exploding a d1, rerolling on every possible face).

  defp validate(ast, limits) do
    with {:ok, total} <- validate_node(ast, limits, 0) do
      if total > limits.max_dice,
        do: {:error, "too many dice (max #{limits.max_dice})"},
        else: :ok
    end
  end

  defp validate_node({:num, _}, _limits, total), do: {:ok, total}
  defp validate_node({:neg, node}, limits, total), do: validate_node(node, limits, total)

  defp validate_node({:op, _, left, right}, limits, total) do
    with {:ok, total} <- validate_node(left, limits, total),
         do: validate_node(right, limits, total)
  end

  defp validate_node({:dice, count, sides, mods}, limits, total) do
    cond do
      side_count(sides) > limits.max_sides ->
        {:error, "dice cannot have more than #{limits.max_sides} sides"}

      sides == 1 and Enum.any?(mods, &match?({:explode, _}, &1)) ->
        {:error, "a d1 cannot explode"}

      rerolls_every_face?(mods, sides) ->
        {:error, "reroll condition matches every face of a d#{die_name(sides)}"}

      explodes_every_face?(mods, sides) ->
        {:error, "explode condition matches every face of a d#{die_name(sides)}"}

      contradictory_bounds?(mods) ->
        {:error, "minimum cannot exceed maximum"}

      true ->
        {:ok, total + count}
    end
  end

  # Only the repeating form can loop forever; `ro` always stops after one go.
  defp rerolls_every_face?(mods, sides) do
    Enum.any?(mods, fn
      {:reroll, op, v, :repeat} -> matches_every_face?(sides, op, v)
      _ -> false
    end)
  end

  defp explodes_every_face?(mods, sides) do
    Enum.any?(mods, fn
      {:explode, _mode, op, value} -> matches_every_face?(sides, op, value)
      _ -> false
    end)
  end

  defp matches_every_face?(sides, op, value) do
    {low, high} = face_bounds(sides)
    compare(low, op, value) and compare(high, op, value)
  end

  defp contradictory_bounds?(mods) do
    minimum = List.keyfind(mods, :min, 0)
    maximum = List.keyfind(mods, :max, 0)
    minimum != nil and maximum != nil and elem(minimum, 1) > elem(maximum, 1)
  end

  defp face_bounds(:fate), do: {-1, 1}
  defp face_bounds(sides), do: {1, sides}
  defp side_count(:fate), do: 3
  defp side_count(sides), do: sides
  defp die_name(:fate), do: "F"
  defp die_name(sides), do: sides

  @doc false
  def compare(v, :lt, t), do: v < t
  def compare(v, :le, t), do: v <= t
  def compare(v, :eq, t), do: v == t
  def compare(v, :ge, t), do: v >= t
  def compare(v, :gt, t), do: v > t
end
