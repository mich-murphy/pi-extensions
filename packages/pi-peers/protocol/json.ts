import { Schema } from "effect";

const ScannedJson = Schema.JsonObject.pipe(Schema.brand("ScannedJson"));

export type ScannedJson = typeof ScannedJson.Type;

const decodeObject = Schema.decodeUnknownSync(ScannedJson);

export const MAX_BODY_BYTES = 32_764;
const MAX_ARRAY_ITEMS = 64;
const MAX_NESTING_DEPTH = 16;

export class ProtocolError extends Error {
  constructor() {
    super("Invalid session communication frame");
    this.name = "ProtocolError";
  }
}

function requireValid(condition: boolean): void {
  if (!condition) {
    throw new ProtocolError();
  }
}

function escapedQuote(text: string, quote: number): boolean {
  let slashes = 0;

  while (text[quote - slashes - 1] === "\\") {
    slashes++;
  }

  return slashes % 2 === 1;
}

function closingQuote(text: string, from: number): number {
  let end = text.indexOf('"', from);

  while (end >= 0 && escapedQuote(text, end)) {
    end = text.indexOf('"', end + 1);
  }

  return end;
}

export type ObjectBytesVisitor = (path: ReadonlyArray<string | number>, byteLength: number) => void;

class JsonEvidence {
  private position = 0;
  constructor(
    private readonly text: string,
    private readonly onObject?: ObjectBytesVisitor,
  ) {}

  private whitespace(): void {
    let code = this.text.codePointAt(this.position);

    while (code === 32 || code === 10 || code === 13 || code === 9) {
      this.position++;
      code = this.text.codePointAt(this.position);
    }
  }

  private consume(expected: string): void {
    this.whitespace();
    requireValid(this.text[this.position++] === expected);
  }

  private string(): string {
    this.whitespace();
    const start = this.position;
    requireValid(this.text[start] === '"');
    const end = closingQuote(this.text, start + 1);
    requireValid(end >= 0);
    this.position = end + 1;
    const value: unknown = JSON.parse(this.text.slice(start, this.position));

    if (typeof value === "string" && value.isWellFormed()) {
      return value;
    }

    throw new ProtocolError();
  }

  private object(depth: number, path: ReadonlyArray<string | number>): void {
    const start = this.position;
    this.consume("{");
    const keys = new Set<string>();
    this.whitespace();

    if (this.text[this.position] !== "}") {
      do {
        const key = this.string();
        requireValid(!keys.has(key));
        keys.add(key);
        this.consume(":");
        this.value(depth, [...path, key]);
        this.whitespace();
      } while (this.text[this.position] === "," && ++this.position > 0);
    }

    this.consume("}");
    this.onObject?.(path, Buffer.byteLength(this.text.slice(start, this.position), "utf8"));
  }

  private array(depth: number, path: ReadonlyArray<string | number>): void {
    this.consume("[");
    let count = 0;
    this.whitespace();

    if (this.text[this.position] !== "]") {
      do {
        requireValid(++count <= MAX_ARRAY_ITEMS);
        this.value(depth, [...path, count - 1]);
        this.whitespace();
      } while (this.text[this.position] === "," && ++this.position > 0);
    }

    this.consume("]");
  }

  private scalar(): void {
    const remainder = this.text.slice(this.position);
    const token = /^(?:true|false|0|[1-9][0-9]*)/u.exec(remainder)?.[0];

    if (token === undefined) {
      throw new ProtocolError();
    }

    if (token !== "true" && token !== "false") {
      requireValid(Number.isSafeInteger(Number(token)));
    }

    this.position += token.length;
  }

  private value(parentDepth: number, path: ReadonlyArray<string | number>): void {
    this.whitespace();
    const next = this.text[this.position];

    if (next === "{" || next === "[") {
      requireValid(parentDepth < MAX_NESTING_DEPTH);

      if (next === "{") {
        this.object(parentDepth + 1, path);
      } else {
        this.array(parentDepth + 1, path);
      }
    } else if (next === '"') {
      this.string();
    } else {
      this.scalar();
    }
  }

  check(): void {
    this.whitespace();
    requireValid(this.text[this.position] === "{");
    this.value(0, []);
    this.whitespace();
    requireValid(this.position === this.text.length);
  }
}

export function scanJson(text: string, onObject?: ObjectBytesVisitor): void {
  new JsonEvidence(text, onObject).check();
}

export function decodeJson(bytes: Uint8Array, onObject?: ObjectBytesVisitor): ScannedJson {
  try {
    requireValid(bytes.length > 0 && bytes.length <= MAX_BODY_BYTES);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    scanJson(text, onObject);

    return decodeObject(JSON.parse(text));
  } catch {
    throw new ProtocolError();
  }
}
