import { Schema } from "effect";

const Commit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));
const TestPath = Schema.String.check(
  Schema.makeFilter((file) => {
    const parts = file.split("/");
    return (
      (!/[\\:\0]/u.test(file) &&
        parts.every((part) => !["", ".", "..", ".git"].includes(part.toLowerCase()))) ||
      "Expected a repo-relative file path"
    );
  }),
);
const Arg = Schema.String.check(Schema.isPattern(/^[^\0]*$/u));
const Command = Schema.TupleWithRest(Schema.Tuple([Arg.check(Schema.isNonEmpty())]), [Arg]);

export const EvalTask = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^(?:[a-z0-9-]+-)?pr-[1-9]\d*$/u)),
  repo: Schema.String.check(Schema.isPattern(/^[a-z\d][a-z\d-]*\/[\w.-]+$/iu)),
  pr: Schema.Int.check(Schema.isGreaterThan(0)),
  base: Commit,
  reference: Commit,
  area: Schema.String,
  size: Schema.Literals(["small", "medium", "large"]),
  prompt: Schema.NonEmptyString,
  tests: Schema.UniqueArray(TestPath).check(Schema.isNonEmpty()),
  command: Command,
  setup: Schema.optionalKey(Schema.Array(Command)),
  shell: Schema.optionalKey(Command),
}).check(
  Schema.makeFilter(({ id, pr }) => {
    const suffix = `pr-${pr}`;
    return id === suffix || id.endsWith(`-${suffix}`) || "ID must match the PR number";
  }),
);

export type Task = typeof EvalTask.Type;
