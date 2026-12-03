import { expect, test } from "bun:test";
import { parseJsonExact, parseJsonWithRawNumbers } from "./exact_json";

// The same boundary fixtures protect the shared service parser and this portable copy.
test("exact JSON keeps ordinary numbers and preserves unsafe source text", () => {
  const tokens = ["9007199254740992", "9007199254740993", "-9223372036854775808", "0.123456789012345678901", "1e309", "1e-400"];
  for (const token of tokens) {
    expect(parseJsonExact<unknown[]>(`[${token},42,0.1]`)).toEqual([token, 42, 0.1]);
    expect(JSON.stringify(parseJsonWithRawNumbers(`[${token},42,0.1]`))).toBe(`[${token},42,0.1]`);
  }
});
