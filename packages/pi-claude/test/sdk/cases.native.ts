import { z } from "zod";

export const families = ["sonnet", "opus", "fable", "haiku"] as const;
export const textCases = [
  { suffix: "0", split: 1 },
  { suffix: "lfls", split: 16 },
] as const;
export const recoveryCases = [
  { suffix: "0", split: 1 },
  { suffix: "lfls", split: 32 },
] as const;
export const cacheCases = [
  { suffix: "0", padding: 120, extra: 0, base: 20 },
  { suffix: "lfls", padding: 260, extra: 3, base: 50 },
] as const;

export const bashPrefix = String.raw`find . \( -name '*.ts' \) `;
export const escapes = ["'", '"\\\n(x)λ\'"'] as const;
export const deferred = [
  { family: "fable", name: "contract_probe", field: "value" },
  { family: "fable", name: "read", field: "path" },
  { family: "haiku", name: "bash", field: "command" },
] as const;

const suffix = z.string().regex(/^[0-9a-z]{1,4}$/u);
const integer = (min: number, max: number) => z.number().int().min(min).max(max);
export const generatedPlan = z.strictObject({
  text: z.strictObject({ suffix, split: integer(1, 16) }),
  escape: z.string().min(1).max(16),
  recovery: z.strictObject({ suffix, split: integer(1, 32) }),
  cache: z.strictObject({
    suffix,
    padding: integer(120, 260),
    extra: integer(0, 3),
    base: integer(20, 50),
  }),
});
export type GeneratedPlan = z.infer<typeof generatedPlan>;
