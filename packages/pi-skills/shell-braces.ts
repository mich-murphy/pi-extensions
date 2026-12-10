import type { Piece } from "./shell-word";

const MAX_BRACE_WORDS = 256;
const MAX_BRACE_NESTING = 8;
const MAX_BRACE_PIECES = 1024;

const SIGNED_NUMBER = /^-?\d{1,15}$/u;

const NUMBER_SEQUENCE = /^(?<from>-?\d+)\.\.(?<to>-?\d+)(?:\.\.(?<step>-?\d+))?$/u;
const LETTER_SEQUENCE = /^(?<from>[A-Za-z])\.\.(?<to>[A-Za-z])(?:\.\.(?<step>-?\d+))?$/u;

export type Expansion = ReadonlyArray<ReadonlyArray<Piece>>;

export function expandBraces(pieces: ReadonlyArray<Piece>, depth: number): Expansion | undefined {
  if (pieces.length > MAX_BRACE_PIECES || depth > MAX_BRACE_NESTING) {
    return undefined;
  }

  const closes = matchingBraces(pieces);

  for (let open = 0; open < pieces.length; open += 1) {
    const close = closes[open] ?? -1;

    if (close === -1) {
      continue;
    }

    const inner = pieces.slice(open + 1, close);
    const options = braceAlternatives(inner) ?? braceSequence(inner);

    if (options === null) {
      return undefined;
    }

    if (options !== undefined) {
      return combineBraces(pieces.slice(0, open), options, pieces.slice(close + 1), depth);
    }
  }

  return [pieces];
}

function matchingBraces(pieces: ReadonlyArray<Piece>): ReadonlyArray<number> {
  const closes = pieces.map(() => -1);
  const opens: Array<number> = [];

  for (const [index, piece] of pieces.entries()) {
    if (piece.plain && piece.text === "{") {
      opens.push(index);
    } else if (piece.plain && piece.text === "}") {
      closes[opens.pop() ?? index] = index;
    }
  }

  return closes;
}

function braceAlternatives(
  inner: ReadonlyArray<Piece>,
): ReadonlyArray<ReadonlyArray<Piece>> | undefined {
  const options: Array<Array<Piece>> = [[]];
  let depth = 0;
  let commas = 0;

  for (const piece of inner) {
    if (piece.plain && piece.text === "," && depth === 0) {
      commas += 1;
      options.push([]);
      continue;
    }

    depth += piece.plain && piece.text === "{" ? 1 : 0;
    depth -= piece.plain && piece.text === "}" ? 1 : 0;
    options.at(-1)?.push(piece);
  }

  return commas === 0 ? undefined : options;
}

function braceSequence(inner: ReadonlyArray<Piece>): Expansion | null | undefined {
  if (!inner.every((piece) => piece.plain && piece.text.length === 1)) {
    return undefined;
  }

  const body = inner.map((piece) => piece.text).join("");
  const numbers = NUMBER_SEQUENCE.exec(body)?.groups;
  const letters = LETTER_SEQUENCE.exec(body)?.groups;

  if (numbers !== undefined) {
    return numberSequence(numbers.from ?? "", numbers.to ?? "", numbers.step ?? "1");
  }

  if (letters === undefined) {
    return undefined;
  }

  const values = sequenceValues(
    (letters.from ?? "").codePointAt(0) ?? 0,
    (letters.to ?? "").codePointAt(0) ?? 0,
    letters.step ?? "1",
  );

  return values?.map((value) => [sequencePiece(String.fromCodePoint(value))]) ?? null;
}

function numberSequence(from: string, to: string, step: string): Expansion | null {
  if (![from, to, step].every((part) => SIGNED_NUMBER.test(part))) {
    return null;
  }

  const values = sequenceValues(Number(from), Number(to), step);
  const width = /^-?0\d/u.test(from) || /^-?0\d/u.test(to) ? Math.max(from.length, to.length) : 0;

  return values?.map((value) => [sequencePiece(paddedNumber(value, width))]) ?? null;
}

function paddedNumber(value: number, width: number): string {
  const digits = String(Math.abs(value));

  return value < 0 ? `-${digits.padStart(width - 1, "0")}` : digits.padStart(width, "0");
}

function sequencePiece(text: string): Piece {
  return { text, literal: true, plain: false };
}

function sequenceValues(from: number, to: number, step: string): ReadonlyArray<number> | undefined {
  const size = Math.abs(Number(step)) || 1;
  const count = Math.floor(Math.abs(to - from) / size) + 1;

  if (count > MAX_BRACE_WORDS) {
    return undefined;
  }

  const direction = to < from ? -size : size;

  return Array.from({ length: count }, (_, index) => from + index * direction);
}

function combineBraces(
  before: ReadonlyArray<Piece>,
  options: Expansion,
  after: ReadonlyArray<Piece>,
  depth: number,
): Expansion | undefined {
  const middle: Array<ReadonlyArray<Piece>> = [];

  for (const option of options) {
    const expanded = expandBraces(option, depth + 1);

    if (expanded === undefined || middle.length + expanded.length > MAX_BRACE_WORDS) {
      return undefined;
    }

    middle.push(...expanded);
  }

  const tail = expandBraces(after, depth);

  if (tail === undefined || middle.length * tail.length > MAX_BRACE_WORDS) {
    return undefined;
  }

  return middle.flatMap((head) => tail.map((rest) => [...before, ...head, ...rest]));
}
