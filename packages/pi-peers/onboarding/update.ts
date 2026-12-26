import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { decodeConfiguration } from "../adapter/config.js";
import { executableDigest, setupPaths } from "./backend.js";
import { createPrivate, digest, durableUnlink, regularBytes, withSetupLock } from "./files.js";
import type { ManagedSetup } from "./managed.js";
import { replaceOwned } from "./owned-file.js";
import type { LocalPlan } from "./plan.js";
import { SETTINGS_CHANGED } from "./refusal.js";
import { decodeManaged, decodeRecord, parseJson } from "./schema.js";

export async function saveOwnedPlan(
  agentDir: string,
  previous: ManagedSetup,
  plan: LocalPlan,
  allowAdapterChange = false,
): Promise<ManagedSetup> {
  const paths = setupPaths(agentDir);
  return withSetupLock(paths.lock, previous.executable, async () => {
    const metadata = await regularBytes(paths.metadata);
    const adapter = await regularBytes(paths.adapter);
    const gateway = await regularBytes(paths.gateway);
    const pairing = await regularBytes(join(paths.directory, "pairing.json"));

    if (
      metadata === undefined ||
      adapter === undefined ||
      gateway === undefined ||
      digest(adapter) !== previous.adapterSha256 ||
      digest(gateway) !== previous.gatewaySha256 ||
      (pairing === undefined ? undefined : digest(pairing)) !== previous.pairingSha256
    ) {
      throw SETTINGS_CHANGED();
    }

    const current = decodeManaged(parseJson(metadata));

    if (!sameManaged(current, previous)) {
      throw SETTINGS_CHANGED();
    }

    const nextAdapter = `${JSON.stringify(plan.adapter, null, 2)}\n`;
    const nextGateway = `${JSON.stringify(plan.gateway, null, 2)}\n`;

    if (
      !allowAdapterChange &&
      !isDeepStrictEqual(decodeConfiguration(parseJson(adapter)), plan.adapter)
    ) {
      throw new Error(
        "This change would also change this Pi's peer permissions, so nothing was saved.",
      );
    }

    const next = { ...previous };
    next.adapterSha256 = digest(nextAdapter);
    next.gatewaySha256 = digest(nextGateway);
    await createPrivate(
      paths.journal,
      JSON.stringify({
        ...next,
        phase: "reviewed-config-update",
        previousAdapterSha256: previous.adapterSha256,
        previousGatewaySha256: previous.gatewaySha256,
      }),
    );

    await replaceOwned(paths.gateway, previous.gatewaySha256, nextGateway);
    await replaceOwned(paths.adapter, previous.adapterSha256, nextAdapter);
    await replaceOwned(paths.metadata, digest(metadata), `${JSON.stringify(next, null, 2)}\n`);
    await durableUnlink(paths.journal);

    return next;
  });
}

function sameManaged(current: ManagedSetup, previous: ManagedSetup): boolean {
  const fields = [
    "version",
    "executable",
    "executableSha256",
    "adapterSha256",
    "gatewaySha256",
    "pairingSha256",
    "gatewayPath",
    "socketPath",
  ] as const;

  return fields.every((field) => current[field] === previous[field]);
}

export async function savedEditComplete(
  paths: ReturnType<typeof setupPaths>,
): Promise<ManagedSetup | undefined> {
  try {
    const [journal, metadata, adapter, gateway, pairing] = await Promise.all(
      [
        paths.journal,
        paths.metadata,
        paths.adapter,
        paths.gateway,
        join(paths.directory, "pairing.json"),
      ].map(async (path) => regularBytes(path)),
    );

    if (
      journal === undefined ||
      metadata === undefined ||
      adapter === undefined ||
      gateway === undefined
    ) {
      return undefined;
    }

    const { phase, previousAdapterSha256, previousGatewaySha256, ...next } = decodeRecord(
      parseJson(journal),
    );

    const record = decodeManaged(parseJson(metadata));

    const complete =
      phase === "reviewed-config-update" &&
      typeof previousAdapterSha256 === "string" &&
      typeof previousGatewaySha256 === "string" &&
      isDeepStrictEqual(next, record) &&
      digest(adapter) === record.adapterSha256 &&
      digest(gateway) === record.gatewaySha256 &&
      (pairing === undefined ? undefined : digest(pairing)) === record.pairingSha256 &&
      (await executableDigest(record.executable)) === record.executableSha256;

    return complete ? record : undefined;
  } catch {
    return undefined;
  }
}

export async function finishSavedEdit(agentDir: string): Promise<boolean> {
  const paths = setupPaths(agentDir);
  const record = await savedEditComplete(paths);

  if (record === undefined) {
    return false;
  }

  return withSetupLock(paths.lock, record.executable, async () => {
    if ((await savedEditComplete(paths)) === undefined) {
      return false;
    }

    await durableUnlink(paths.journal);

    return true;
  });
}
