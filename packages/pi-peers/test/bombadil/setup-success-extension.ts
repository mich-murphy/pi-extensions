import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  GATEWAY_MANAGED_CAPABILITY,
  GATEWAY_REMOTE_SETUP_CAPABILITIES,
} from "../../onboarding/catalog.js";
import { probedPeers } from "./setup-probe.ts";

export default function bombadilSuccessHarness(pi: ExtensionAPI): void {
  probedPeers(
    pi,
    {
      acquire: async (directory, progress) => {
        const source = process.env.PEERS_TEST_GATEWAY;

        if (source === undefined || source === "") {
          throw new Error("PEERS_TEST_GATEWAY is not set; run through setup-success.fixture.ts");
        }

        await mkdir(directory, { mode: 0o700 });
        const copyKeepsRecordedSha256WhenCargoRebuilds = join(directory, "pi-gateway");
        await copyFile(source, copyKeepsRecordedSha256WhenCargoRebuilds);
        await chmod(copyKeepsRecordedSha256WhenCargoRebuilds, 0o500);
        progress("Copied the local debug gateway");

        if (directory.split("/").at(-1)?.startsWith("repair-install-") === true) {
          return copyKeepsRecordedSha256WhenCargoRebuilds;
        }

        const old = join(directory, "previous-gateway");
        const version = JSON.stringify({
          name: "pi-gateway",
          version: "0.0.1",
          wireVersions: [2],
          capabilities: [GATEWAY_MANAGED_CAPABILITY, ...GATEWAY_REMOTE_SETUP_CAPABILITIES],
        });
        await writeFile(
          old,
          `#!/bin/sh\nif [ "$1" = --version ]; then echo '${version}'; exit 0; fi\nexec ${JSON.stringify(copyKeepsRecordedSha256WhenCargoRebuilds)} "$@"\n`,
          { mode: 0o500 },
        );

        return old;
      },
    },
    "Bombadil test backend: copies the local debug gateway build.",
  );
}
