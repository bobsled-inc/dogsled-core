/** The longest text a number in a vector may be written as. */
const MAX_NUMBER_TEXT = 64;

// No nested quantifiers on one character class, so a long string can't make the test backtrack.
const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * One value of a vector as a number: a number, or a short string that is a decimal number.
 * Anything else (null, an empty string, a boolean, hexadecimal, a long string) is undefined.
 */
export function vectorNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || value.length > MAX_NUMBER_TEXT) return undefined;
  const text = value.trim();
  return DECIMAL_NUMBER.test(text) ? Number(text) : undefined;
}

/** The numbers of a vector, or `undefined` when one is no number or doesn't fit a Float32. */
export function float32Numbers(values: readonly unknown[]): number[] | undefined {
  const numbers: number[] = [];
  for (const value of values) {
    const number = vectorNumber(value);
    if (number === undefined || !Number.isFinite(Math.fround(number))) return undefined;
    numbers.push(number);
  }
  return numbers;
}
