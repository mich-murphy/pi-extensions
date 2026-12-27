import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { connectPi } from "./connect.ts";
import type { Destination } from "./destinations.ts";
import { openService } from "./service.ts";
import type { Service } from "./service.ts";
import type { Tokens } from "./tokens.ts";

export type SignIn = (
  destination: Destination,
  ui: Pick<ExtensionContext["ui"], "notify"> | undefined,
  signal?: AbortSignal,
) => Promise<Service>;

export function createSignIn(tokens: Tokens, openPage: (page: string) => Promise<void>): SignIn {
  return async ({ name, url }, ui, signal) => {
    const saved = await tokens.read(url);

    if (saved !== undefined) {
      const service = openService(url, saved);

      if (await service.isSignedIn(signal)) {
        return service;
      }

      await tokens.remove(url);
    }

    if (ui === undefined) {
      throw new Error(`Pi isn't signed in to ${name}. Run /artifacts in Pi's terminal UI first.`);
    }

    const token = await connectPi(
      url,
      async (page) => {
        ui.notify(`Sign in to ${name} in your browser: ${page}`, "info");
        await openPage(page);
      },
      signal,
    );
    await tokens.write(url, token);

    return openService(url, token);
  };
}
