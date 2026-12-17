import process from "node:process";
import { createSocketTransport, resolveHerdrEnvironment } from "./client.ts";
import { registerHerdr } from "./herdr.ts";
import type { HerdrRegistration } from "./herdr.ts";

export default function herdr(pi: HerdrRegistration): void {
  registerHerdr(pi, {
    environment: resolveHerdrEnvironment(process.env, process.platform),
    createTransport: createSocketTransport,
  });
}
