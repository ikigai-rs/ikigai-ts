/**
 * Verbatim tests/vectors/range_vectors.json from ikigai-rs/ikigai-http
 * ea78fc9a5e17b4bbe22f8e8bf7dd1506b3083815 (version 2, ledger #5287).
 * Copy again to update. Keep LF and exclude from deno fmt.
 */
import { assertEquals, assertThrows } from "@std/assert";
import {
  parseContentRange,
  parseIfRange,
  parseRange,
  RangeParseError,
  resolveRange,
} from "../src/range.ts";

type FieldCase =
  & { name: string; input: string }
  & (
    { canonical: string } | { error: string }
  );
const raw = await Deno.readTextFile(
  new URL("./range_vectors.json", import.meta.url),
);
const vectors: {
  version: number;
  range: FieldCase[];
  content_range: FieldCase[];
  if_range: FieldCase[];
  resolve: {
    name: string;
    range: string;
    length: string;
    expect: string[] | null;
  }[];
} = JSON.parse(raw);

Deno.test("range vectors: upstream SHA-256 and sections", async () => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(raw),
  );
  assertEquals(
    Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
      .join(""),
    "c5366c600bdd76899e4b7237534899037c9ec496c497ea7de76a176e6c377b6f",
  );
  assertEquals(vectors.version, 2);
  assertEquals(Object.keys(vectors).sort(), [
    "content_range",
    "if_range",
    "notes",
    "numeric_encoding",
    "range",
    "resolve",
    "source",
    "version",
  ]);
});

const parsers = {
  range: (input: string) => parseRange(input).canonical,
  content_range: (input: string) => parseContentRange(input).canonical,
  if_range: parseIfRange,
};
for (const section of ["range", "content_range", "if_range"] as const) {
  const parse = parsers[section];
  for (const c of vectors[section]) {
    Deno.test(`range vectors: ${section} ${c.name}`, () => {
      if ("error" in c) {
        assertEquals(
          assertThrows(() => parse(c.input), RangeParseError).code,
          c.error,
        );
      } else {
        assertEquals(parse(c.input), c.canonical);
        assertEquals(parse(c.canonical), c.canonical);
      }
    });
  }
}
for (const c of vectors.resolve) {
  Deno.test(`range vectors: resolve ${c.name}`, () => {
    const { ranges } = parseRange(c.range);
    assertEquals(ranges.length, 1);
    const interval = resolveRange(ranges[0], BigInt(c.length));
    assertEquals(interval?.map(String) ?? null, c.expect);
  });
}

Deno.test("range: member and UTF-8 byte limits include empty elements and quotes", () => {
  const full = "bytes=" + ",".repeat(127) + "1-";
  assertEquals(parseRange(full).canonical, "bytes=1-");
  assertEquals(
    assertThrows(() => parseRange(full + ","), RangeParseError).code,
    "too-large",
  );
  const tag = '"' + "é".repeat(8191) + '"';
  assertEquals(parseIfRange(tag), tag);
  assertEquals(
    assertThrows(() => parseIfRange(tag + " "), RangeParseError).code,
    "too-large",
  );
});

Deno.test("range: structured byte positions retain full precision", () => {
  const max = (1n << 64n) - 1n;
  assertEquals(parseContentRange(`bytes 1-${max}/*`).interval, [1n, max]);
  assertEquals(parseContentRange(`bytes */${max}`).completeLength, max);
  assertEquals(
    assertThrows(() => resolveRange({ suffix: 1n }, max + 1n), RangeParseError)
      .code,
    "overflow",
  );
});

Deno.test("range: later parse errors take precedence over inverted intervals", () => {
  for (
    const [input, code] of [
      ["bytes=9-1,0-18446744073709551616", "overflow"],
      ["bytes=9-1," + "0-1,".repeat(129) + "0-1", "too-large"],
      ["bytes=9-1", "invalid"],
    ]
  ) {
    assertEquals(
      assertThrows(() => parseRange(input), RangeParseError).code,
      code,
    );
  }
});

Deno.test("range: If-Range requires an HTTP date with a matching weekday", () => {
  assertEquals(
    parseIfRange("Fri, 31 Dec 9999 23:59:59 GMT"),
    "Fri, 31 Dec 9999 23:59:59 GMT",
  );
  for (
    const input of [
      "Sat, 01 Jan 10000 00:00:00 GMT",
      "1994-11-06",
      "Mon, 06 Nov 1994 08:49:37 GMT",
      "Thu, 31 Feb 2022 00:00:00 GMT",
      "Invalid Date",
    ]
  ) {
    assertThrows(() => parseIfRange(input), RangeParseError);
  }
});

Deno.test("range: a weak validator refusal explains recovery without the field value", () => {
  const error = assertThrows(
    () => parseIfRange('W/"private"'),
    RangeParseError,
  );
  assertEquals(
    error.message,
    "weak-validator: Use a strong entity tag for If-Range.",
  );
  assertEquals(JSON.stringify(error).includes("private"), false);
});
