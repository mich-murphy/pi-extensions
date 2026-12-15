import { Result } from "effect";

export type ListedModel = { readonly provider: string; readonly id: string };

export type ExtensionSource = { readonly path: string; readonly text: string };

export const OPUS_PROVIDER = "claude";

const DATE_SUFFIX = /-\d{8}$/u;

export function parseModelList(text: string): ReadonlyArray<ListedModel> {
  return text.split("\n").flatMap((line) => {
    const [provider, id] = line.trim().split(/\s+/u);

    return provider === undefined || id === undefined || provider === "provider" || id === ""
      ? []
      : [{ provider, id }];
  });
}

function versionOf(id: string): ReadonlyArray<number> {
  return (id.replace(DATE_SUFFIX, "").match(/\d+/gu) ?? []).map(Number);
}

function compareVersions(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  for (const [index, part] of a.entries()) {
    const other = b[index];

    if (other === undefined) {
      return 1;
    }

    if (part !== other) {
      return part - other;
    }
  }

  return a.length - b.length;
}

export function latestOpus(models: ReadonlyArray<ListedModel>): string | undefined {
  const [best] = models
    .filter((model) => model.provider === OPUS_PROVIDER && model.id.includes("opus"))
    .toSorted(
      (a, b) =>
        compareVersions(versionOf(b.id), versionOf(a.id)) ||
        Number(a.id > b.id) - Number(a.id < b.id),
    );

  return best === undefined ? undefined : `${best.provider}/${best.id}`;
}

export function splitModel(model: string): ListedModel | undefined {
  const slash = model.indexOf("/");

  return slash <= 0 || slash === model.length - 1
    ? undefined
    : { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

export function providerExtensions(
  provider: string,
  sources: ReadonlyArray<ExtensionSource>,
  builtin: ReadonlySet<string>,
): Result.Result<ReadonlyArray<string>, string> {
  const call = `registerProvider("${provider}"`;
  const found = sources.flatMap((source) => (source.text.includes(call) ? [source.path] : []));

  if (found.length > 0) {
    return Result.succeed(found);
  }

  return builtin.has(provider)
    ? Result.succeed([])
    : Result.fail(
        `No extension registers the provider "${provider}", and Pi lists no models for it. Log in to it, or name its extension in PI_FEEDBACK_TRIAGE_EXTENSIONS.`,
      );
}
