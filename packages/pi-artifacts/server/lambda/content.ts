import { readFile } from "node:fs/promises";
import { streamHandle } from "@hono/aws-lambda";
import { createContent } from "../content.ts";
import { openServices, taskFile } from "../services.ts";

const { accounts, blobs, report, settings, store } = openServices();

export const handler = streamHandle(
  createContent({
    url: settings.contentUrl,
    appOrigin: settings.appOrigin,
    accounts,
    store,
    blobs,
    report,
    readMermaid: async () => readFile(taskFile("mermaid.min.js")),
  }),
);
