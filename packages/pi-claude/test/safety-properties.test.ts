import assert from "node:assert/strict";
import type { ImageContent } from "@earendil-works/pi-ai";
import { arrays, integers, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { sanitizeBashToolResult, inspectBashCommand } from "../output-safety";
import type { SuspiciousOutputKind } from "../output-safety";
import { base64Notice, binaryNotice, textBlock, refusal } from "./safety-oracles";

function binaryKind(raw: number, controls: number) {
  return raw >= 4096 && raw <= 500 * controls ? "binary" : undefined;
}

function encodedKind(compact: number, whitespace: number) {
  return compact >= 8192 && compact >= 19 * whitespace ? "base64" : undefined;
}

describe("Bash output classification properties", () => {
  const png: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2VmYWtl" };

  function checkRepartition(
    input: string,
    marker: string,
    detected: SuspiciousOutputKind | undefined,
    notice: string,
    { cut, stride, splits }: { cut: number; stride: number; splits: number },
  ) {
    const parts = [input.slice(0, cut)];
    let cursor = cut;
    for (let count = 1; count < splits; count += 1) {
      parts.push(input.slice(cursor, cursor + stride));
      cursor += stride;
    }
    parts.push(input.slice(cursor));
    const whole = [textBlock(parts.join("\n"))];
    const split = parts.flatMap((part, index) =>
      index === 0 ? [textBlock(part)] : [png, textBlock(part)],
    );
    for (const content of [whole, split]) {
      const result = sanitizeBashToolResult(content);
      assert.deepEqual(result, {
        content: detected === undefined ? content : [textBlock(notice)],
        detected,
      });
      assert.equal(JSON.stringify(result).includes(marker), detected === undefined);
      if (detected !== undefined) {
        assert.ok(
          result.content.map((block) => (block.type === "text" ? block.text : "")).join("").length <
            500,
        );
        assert.deepEqual(sanitizeBashToolResult(result.content), {
          content: [textBlock(notice)],
          detected: undefined,
        });
      }
    }
  }

  test("agrees on quarantine and counts when splitting generated output around images", () => {
    assertHegel(propertySettings(65), (tc) => {
      const cut = tc.draw(integers({ minValue: 25, maxValue: 2000 }), "first split after marker");
      const stride = tc.draw(integers({ minValue: 1, maxValue: 190 }), "remaining block width");
      const splits = tc.draw(integers({ minValue: 1, maxValue: 59 }), "number of line breaks");
      const control = tc.draw(sampledFrom(["�", "\u0001", "\u001f", "\0"]), "binary control");
      const controls = tc.draw(integers({ minValue: 0, maxValue: 24 }), "control count");
      const raw = tc.draw(integers({ minValue: 3900, maxValue: 10_000 }), "binary length");
      const compact = tc.draw(
        integers({ minValue: 1000, maxValue: 12_000 }),
        "base64 compact length",
      );
      const pad = tc.draw(integers({ minValue: 0, maxValue: 2 }), "base64 trailing padding");
      const white = tc.draw(integers({ minValue: 0, maxValue: 900 }), "base64 whitespace count");
      const whiteChar = tc.draw(sampledFrom([" ", "\t", "\n"]), "base64 whitespace unit");
      const alphabet = tc
        .draw(
          arrays(sampledFrom("ABcd09+/".split("")), { minSize: 1, maxSize: 9 }),
          "base64 alphabet chunk",
        )
        .join("");
      const binaryMarker = "private-binary-payload";
      const base64Marker = "cXVhcmFudGluZW1l";
      const binary = `${binaryMarker}${control.repeat(controls)}`.padEnd(
        raw - splits,
        "hello, world.\n",
      );
      const base64 =
        `${base64Marker}${alphabet.repeat(Math.ceil(compact / alphabet.length))}`.slice(
          0,
          compact - pad,
        ) +
        "=".repeat(pad) +
        whiteChar.repeat(white);

      const partition = { cut, stride, splits };
      checkRepartition(
        binary,
        binaryMarker,
        binaryKind(raw, controls),
        binaryNotice(raw.toLocaleString("en-US")),
        partition,
      );
      checkRepartition(
        base64,
        base64Marker,
        encodedKind(compact, white + splits),
        base64Notice((compact + white + splits).toLocaleString("en-US")),
        partition,
      );
    });
  });

  test("recognizes generated valid CSI byte ranges without rewriting display text", () => {
    assertHegel(propertySettings(45), (tc) => {
      const params = tc.draw(
        arrays(integers({ minValue: 0x30, maxValue: 0x3f }), { maxSize: 8 }),
        "parameter bytes",
      );
      const intermediates = tc.draw(
        arrays(integers({ minValue: 0x20, maxValue: 0x2f }), { maxSize: 2 }),
        "intermediate bytes",
      );
      const final = tc.draw(integers({ minValue: 0x40, maxValue: 0x7e }), "final byte");
      const lines = tc.draw(integers({ minValue: 20, maxValue: 80 }), "decorated lines");
      const csi = `\u001b[${String.fromCodePoint(...params, ...intermediates, final)}`;
      const input = Array.from({ length: lines }, (_, index) => `${csi}line-${index}\u001b[0m\n`)
        .join("")
        .padEnd(4200, "plain.\n");
      const content = [textBlock(input)];
      assert.deepEqual(sanitizeBashToolResult(content), { content, detected: undefined });
    });
  });
});

const singleQuoted = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
const literalHeredoc = (value: string) => `cat <<'END'\n${value}\nEND`;

describe("Bash command inspection properties", () => {
  test("keeps injected cat operands inert inside generated quoted data", () => {
    assertHegel(propertySettings(65), (tc) => {
      const prose = tc.draw(text({ maxSize: 100 }), "prose");
      const sub = tc.draw(
        sampledFrom(["$(which x)", "$(command\t-v z)", "`which a b`"]),
        "discovery",
      );
      const command = `cat ${sub}`;
      const data = `${prose} 'quoted'
${command}`;
      const heredoc = data
        .split("\n")
        .map((line) => `prose ${line}`)
        .join("\n");
      assert.equal(inspectBashCommand(`printf '%s' ${singleQuoted(data)}`), undefined);
      assert.equal(inspectBashCommand(literalHeredoc(heredoc)), undefined);
      assert.equal(inspectBashCommand(`cat <<END\n$(${command})\nEND`), refusal);
    });
  });

  test("always returns no decision or the fixed refusal for generated malformed text", () => {
    assertHegel(propertySettings(100), (tc) => {
      const arbitrary = tc.draw(text({ maxSize: 200 }), "shell text");
      const tokens = tc.draw(
        arrays(sampledFrom(["cat ", "$(", "`", "which", ")", ";", "\n"]), { maxSize: 40 }),
        "partial tokens",
      );
      const decisions = new Set([undefined, refusal]);
      for (const command of [arbitrary, tokens.join("")]) {
        const decision = inspectBashCommand(command);
        assert.ok(decisions.has(decision));
      }
    });
  });

  const variants = [
    ["command -p --", "command --"],
    ["env --unset cat -- FIXTURE=1", "env -i --unset=cat FIXTURE=1"],
    ["sudo -n -u cat --", "sudo -g cat -H --"],
    ["exec -a cat --", "exec -c -l --"],
    ["nohup", "nohup --"],
    ["time --", "time -p --"],
  ] as const;

  test("follows nested wrappers without consuming another wrapper's arguments", () => {
    assertHegel(propertySettings(65), (tc) => {
      const wrappers = tc.draw(
        arrays(sampledFrom(["command --", "env -i", "/usr/bin/env --", "nohup --", "time -p"]), {
          minSize: 1,
          maxSize: 4,
        }),
        "outer wrappers",
      );
      const spacing = tc.draw(sampledFrom([" ", "  ", "\t"]), "spacing");
      const trailing = tc.draw(
        sampledFrom([[], ["exec -a cat --"], ["env -u cat --"]]),
        "inner suffix",
      );
      const discovery = tc.draw(
        sampledFrom([
          '"$(which node)"',
          '"$(command -v __pi_fixture_x)"',
          '"$(command -v __pi_fixture_y)"',
          "`which node`",
        ]),
        "discovery",
      );
      const opaque = tc.draw(sampledFrom(["command -V", "env -S", "sudo -l"]), "opaque wrapper");
      const index = tc.draw(integers({ minValue: 0, maxValue: 1 }), "family variant");
      for (const family of variants) {
        const prefix = [...wrappers, family[index], ...trailing].join(spacing);
        const command = `${prefix}${spacing}cat${spacing}${discovery}`;
        assert.equal(inspectBashCommand(command), refusal, command);
        assert.equal(inspectBashCommand(`${prefix}${spacing}cat notes.txt`), undefined);
        assert.equal(inspectBashCommand(`${prefix}${spacing}printf ${discovery}`), undefined);
        assert.equal(
          inspectBashCommand(`${prefix}${spacing}${opaque}${spacing}cat ${discovery}`),
          undefined,
        );
        assert.equal(inspectBashCommand(`printf '%s' ${singleQuoted(command)}`), undefined);
        assert.equal(inspectBashCommand(literalHeredoc(command)), undefined);
      }
    });
  });
});
