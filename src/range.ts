/**
 * Client byte ranges and validators (RFC 9110 sections 13.1.5 and 14).
 * Positions are inclusive. All numbers fit an unsigned 64-bit integer.
 * Invalid input throws {@link RangeParseError}.
 *
 * @module
 */

const messages: Record<RangeErrorCode, string> = {
  invalid: "Check the syntax and byte positions of the HTTP range field.",
  overflow:
    "Use byte positions and lengths no greater than 18446744073709551615.",
  "unsupported-unit": "Use bytes as the range unit.",
  "too-large":
    "Limit the field to 16384 bytes and the range list to 128 entries.",
  "weak-validator": "Use a strong entity tag for If-Range.",
};

/** Stable refusal codes shared with ikigai-http. */
export type RangeErrorCode =
  | "invalid"
  | "overflow"
  | "unsupported-unit"
  | "too-large"
  | "weak-validator";

/** A fixed explanation of a refused range field without the field value. */
export class RangeParseError extends Error {
  /** The rule that failed. */
  readonly code: RangeErrorCode;
  /** Create a refusal for the given rule. */
  constructor(code: RangeErrorCode) {
    super(`${code}: ${messages[code]}`);
    this.name = "RangeParseError";
    this.code = code;
  }
}

const MAX_RANGES = 128;
const MAX_FIELD_BYTES = 16384;
const MAX_U64 = (1n << 64n) - 1n;

function unsigned(n: bigint): bigint {
  if (n < 0n) throw new RangeParseError("invalid");
  if (n > MAX_U64) throw new RangeParseError("overflow");
  return n;
}

function decimal(s: string): bigint {
  if (!/^[0-9]+$/.test(s)) throw new RangeParseError("invalid");
  return unsigned(BigInt(s));
}

function trimOWS(s: string): string {
  let start = 0;
  let end = s.length;
  while (s[start] === " " || s[start] === "\t") start++;
  while (end > start && (s[end - 1] === " " || s[end - 1] === "\t")) end--;
  return s.slice(start, end);
}

function field(input: string): string {
  if (
    input.length > MAX_FIELD_BYTES ||
    new TextEncoder().encode(input).length > MAX_FIELD_BYTES
  ) {
    throw new RangeParseError("too-large");
  }
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(input)) {
    throw new RangeParseError("invalid");
  }
  return trimOWS(input);
}

function splitOnce(s: string, separator: string): [string, string] {
  const i = s.indexOf(separator);
  if (i < 0) throw new RangeParseError("invalid");
  return [s.slice(0, i), s.slice(i + 1)];
}

function bytes(input: string, separator: string): string {
  const [unit, value] = splitOnce(field(input), separator);
  if (!/^bytes$/i.test(unit)) throw new RangeParseError("unsupported-unit");
  return value;
}

/** A closed or open interval, or a request for the final suffix bytes. */
export type ByteRange = { first: bigint; last: bigint | null } | {
  suffix: bigint;
};

/** A Range request with the original member order and overlap preserved. */
export interface ParsedRange {
  /** Individual requests, excluding empty list elements. */
  readonly ranges: readonly ByteRange[];
  /** Normalized Range field value. */
  readonly canonical: string;
}

/**
 * Parse a Range request field, including multipart requests.
 *
 * ```ts
 * import { parseRange, resolveRange } from "@ikigai/ts/range";
 * const { ranges } = parseRange("bytes=0-99, -10");
 * const tail = resolveRange(ranges[1], 250n);
 * if (tail?.[0] !== 240n || tail[1] !== 249n) throw new Error("wrong suffix");
 * ```
 */
export function parseRange(input: string): ParsedRange {
  const ranges: ByteRange[] = [];
  const items = bytes(input, "=").split(",", MAX_RANGES + 1);
  for (const [index, item] of items.entries()) {
    if (index >= MAX_RANGES) throw new RangeParseError("too-large");
    const value = trimOWS(item);
    if (!value) continue;
    const [start, end] = splitOnce(value, "-");
    if (!start) {
      ranges.push({ suffix: decimal(end) });
    } else {
      const first = decimal(start);
      const last = end ? decimal(end) : null;
      ranges.push({ first, last });
    }
  }
  if (
    !ranges.length ||
    ranges.some((r) => "first" in r && r.last !== null && r.last < r.first)
  ) throw new RangeParseError("invalid");
  const members = ranges.map((r) =>
    "suffix" in r ? `-${r.suffix}` : `${r.first}-${r.last ?? ""}`
  );
  return { ranges, canonical: "bytes=" + members.join(", ") };
}

/** Resolve one request against a representation length, or return null if unsatisfiable. */
export function resolveRange(
  range: ByteRange,
  length: bigint,
): [bigint, bigint] | null {
  unsigned(length);
  if (length === 0n) return null;
  if ("suffix" in range) {
    const suffix = unsigned(range.suffix);
    if (!suffix) return null;
    return [suffix >= length ? 0n : length - suffix, length - 1n];
  }
  const first = unsigned(range.first);
  const last = range.last === null ? length - 1n : unsigned(range.last);
  if (first >= length || last < first) return null;
  return [first, last >= length ? length - 1n : last];
}

/** A Content-Range response field. */
export interface ContentRange {
  /** Inclusive positions, or null for an unsatisfied range. */
  readonly interval: readonly [bigint, bigint] | null;
  /** Representation length, or null when unknown. */
  readonly completeLength: bigint | null;
  /** Normalized Content-Range field value. */
  readonly canonical: string;
}

/** Parse a satisfied or unsatisfied Content-Range response field. */
export function parseContentRange(input: string): ContentRange {
  const [range, total] = splitOnce(bytes(input, " "), "/");
  if (range === "*") {
    const completeLength = decimal(total);
    return {
      interval: null,
      completeLength,
      canonical: `bytes */${completeLength}`,
    };
  }
  const [start, end] = splitOnce(range, "-");
  const first = decimal(start);
  const last = decimal(end);
  const completeLength = total === "*" ? null : decimal(total);
  if (first > last || (completeLength !== null && last >= completeLength)) {
    throw new RangeParseError("invalid");
  }
  return {
    interval: [first, last],
    completeLength,
    canonical: `bytes ${first}-${last}/${completeLength ?? "*"}`,
  };
}

// Normalize the two obsolete HTTP-date formats before checking the calendar
// and weekday by round trip. Date.parse alone accepts unrelated date formats.
const rfc850 =
  /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d\d)-([A-Z][a-z]{2})-(\d\d) (\d\d:\d\d:\d\d) GMT$/;
const asctime =
  /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) ( [1-9]|\d\d) (\d\d:\d\d:\d\d) (\d{4})$/;

function httpDate(value: string): string {
  const old = rfc850.exec(value);
  const asc = asctime.exec(value);
  if (old) {
    const [, weekday, day, month, year, time] = old;
    const century = Number(year) < 70 ? "20" : "19";
    value = `${
      weekday.slice(0, 3)
    }, ${day} ${month} ${century}${year} ${time} GMT`;
  } else if (asc) {
    const [, weekday, month, day, time, year] = asc;
    value = `${weekday}, ${day.replace(" ", "0")} ${month} ${year} ${time} GMT`;
  }
  const date = new Date(value);
  if (
    !(date.getTime() >= 0) || date.getUTCFullYear() > 9999 ||
    date.toUTCString() !== value
  ) {
    throw new RangeParseError("invalid");
  }
  return value;
}

/**
 * Return a strong entity tag unchanged or an HTTP date in IMF-fixdate format.
 * Before sending a date with Range, the caller must establish that it is a
 * strong validator (RFC 9110 section 13.1.5).
 */
export function parseIfRange(input: string): string {
  const value = field(input);
  if (value.startsWith('W/"')) throw new RangeParseError("weak-validator");
  if (!value.startsWith('"')) return httpDate(value);
  if (!/^"[^" \t]*"$/.test(value)) throw new RangeParseError("invalid");
  return value;
}
