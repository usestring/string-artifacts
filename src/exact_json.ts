// Kept aligned with the zero-dependency exact JSON parser used by service adapters.
export type RawJsonNumber = { readonly rawJSON: string };
const nativeJSON = JSON as typeof JSON & {
  rawJSON: (text: string) => RawJsonNumber;
  isRawJSON: (value: unknown) => value is RawJsonNumber;
};

export function isRawJsonNumber(value: unknown): value is RawJsonNumber {
  return typeof nativeJSON.isRawJSON === "function" && nativeJSON.isRawJSON(value);
}

export function rawNumberSource(value: unknown): string | undefined {
  return isRawJsonNumber(value) ? value.rawJSON : undefined;
}

const DECIMAL_PATTERN = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

function normalizedDecimal(text: string): string | undefined {
  const match = DECIMAL_PATTERN.exec(text);
  if (!match || !(match[2] || match[3])) return undefined;
  const digits = `${match[2]}${match[3] ?? ""}`.replace(/^0+/, "");
  if (!digits) return "0";
  const coefficient = digits.replace(/0+$/, "");
  const exponent = BigInt(match[4] ?? "0") - BigInt((match[3] ?? "").length) + BigInt(digits.length - coefficient.length);
  return `${match[1] === "-" ? "-" : ""}${coefficient}e${exponent}`;
}

// Decimal round trips keep everyday fractions numeric without discarding source digits.
export function isExactNumber(text: string): boolean {
  const normalized = normalizedDecimal(text);
  if (normalized === undefined) return false;
  const value = Number(text);
  return (
    Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) && normalized === normalizedDecimal(String(value))
  );
}

export function parseExactNumber(text: string): number | string {
  if (normalizedDecimal(text) === undefined) throw new SyntaxError(`Invalid decimal number: ${text}`);
  return isExactNumber(text) ? Number(text) : text;
}

function parseJsonNumbers<T>(text: string, preserveRaw: boolean): T {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number") return value;
    if (context?.source === undefined) throw new Error("Exact JSON parsing requires reviver source support");
    if (isExactNumber(context.source)) return value;
    return preserveRaw ? nativeJSON.rawJSON(context.source) : context.source;
  }) as T;
}

// Object consumers use strings; JSON transformation pipelines use raw numbers to retain numeric types.
export function parseJsonExact<T = unknown>(text: string): T {
  return parseJsonNumbers<T>(text, false);
}

export function parseJsonWithRawNumbers<T = unknown>(text: string): T {
  return parseJsonNumbers<T>(text, true);
}
