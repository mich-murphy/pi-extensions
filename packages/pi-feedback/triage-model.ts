import { Result } from "effect";

export type ListedModel = { readonly provider: string; readonly id: string };

export type ExtensionSource = { readonly path: string; readonly text: string };

export const DEFAULT_PROVIDER = "openai";

export const DEFAULT_SEARCH = "sol";

const SOL_MODEL = /^gpt-(?<version>\d+(?:\.\d+)*)-sol$/u;

export function parseModelList(text: string): ReadonlyArray<ListedModel> {
  return text.split("\n").flatMap((line) => {
    const [provider, id] = line.trim().split(/\s+/u);

    return provider === undefined || id === undefined || provider === "provider" || id === ""
      ? []
      : [{ provider, id }];
  });
}

function versionOf(id: string): ReadonlyArray<number> | undefined {
  return SOL_MODEL.exec(id)?.groups?.version?.split(".").map(Number);
}

function compareVersions(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const length = Math.max(a.length, b.length);
  const index = Array.from({ length }, (_, at) => at).find((at) => (a[at] ?? 0) !== (b[at] ?? 0));

  return index === undefined ? 0 : (a[index] ?? 0) - (b[index] ?? 0);
}

export function latestSol(models: ReadonlyArray<ListedModel>): string | undefined {
  const [best] = models
    .flatMap((model) => {
      const version = model.provider === DEFAULT_PROVIDER ? versionOf(model.id) : undefined;

      return version === undefined ? [] : [{ id: model.id, version }];
    })
    .toSorted(
      (a, b) => compareVersions(b.version, a.version) || Number(a.id > b.id) - Number(a.id < b.id),
    );

  return best === undefined ? undefined : `${DEFAULT_PROVIDER}/${best.id}`;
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
