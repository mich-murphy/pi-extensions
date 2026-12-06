import { stdin, stdout } from "node:process";
import coffee from "../../index";
import { fakePi } from "../fake-pi";
import { readLines } from "./lines";
import { trackCaffeinate } from "./track-caffeinate";

async function handle(pi: ReturnType<typeof fakePi>, action: string): Promise<void> {
  if (action === "off" || action === "on") {
    await pi.command(action);
  } else {
    pi.setIdle(action !== "agent_start");
    await pi.emit(action);
  }
  stdout.write(`${JSON.stringify({ type: action, notes: pi.notifications })}\n`);
}

trackCaffeinate();
const pi = fakePi();
coffee(pi.pi);
readLines(stdin, (action) => {
  void handle(pi, action);
});
