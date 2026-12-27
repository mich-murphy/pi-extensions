import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errnoCode } from "../shared/errno.ts";

const TOKEN = /^[\w-]{43}$/u;

export type Tokens = ReturnType<typeof openTokens>;

export function openTokens(directory: string) {
  const fileFor = (url: string): string => join(directory, `${encodeURIComponent(url)}.token`);

  return {
    read: async (url: string): Promise<string | undefined> => {
      try {
        const token = await readFile(fileFor(url), "utf8");

        return TOKEN.test(token) ? token : undefined;
      } catch (error) {
        if (errnoCode(error) === "ENOENT") {
          return undefined;
        }

        throw error;
      }
    },

    write: async (url: string, token: string): Promise<void> => {
      const file = fileFor(url);
      const draft = `${file}.${process.pid}.tmp`;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await rm(draft, { force: true });
      await writeFile(draft, token, { mode: 0o600, flag: "wx" });
      await rename(draft, file);
    },

    remove: async (url: string): Promise<void> => {
      await rm(fileFor(url), { force: true });
    },
  };
}
