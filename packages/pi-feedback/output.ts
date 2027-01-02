import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export function writeSkipped(skipped: number, write: (text: string) => void): void {
  if (skipped === 0) {
    return;
  }

  write(`Skipped ${skipped} unreadable ledger lines.\n`);
}

export const FEEDBACK_OUTPUT = Type.Object({
  status: StringEnum(["recorded", "duplicate", "off", "failed"] as const, {
    description: "What happened to the report.",
  }),
  group: Type.Optional(Type.String({ description: "The group the report joined, when recorded." })),
  owner: Type.Optional(Type.String({ description: "The report's owner, when recorded." })),
});
