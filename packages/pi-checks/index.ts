import { registerChecks } from "./checks";
import type { ChecksRegistration } from "./checks";

export default function checks(pi: ChecksRegistration): void {
  registerChecks(pi);
}
