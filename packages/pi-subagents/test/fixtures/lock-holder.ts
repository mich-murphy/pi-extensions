import { openStore } from "../../state.ts";

openStore(process.argv[2] ?? "", "owner", () => undefined).claim();
process.stdout.write("claimed\n");
process.stdin.resume();
