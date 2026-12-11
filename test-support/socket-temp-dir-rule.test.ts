import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import plugin from "../config/oxlint/socket-temp-dir.ts";

RuleTester.describe = (text, fn) => {
  void describe(text, fn);
};

RuleTester.it = (text, fn) => {
  void it(text, fn);
};

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const rawTmpdir = {
  message: /^Do not use os\.tmpdir\(\) in files that bind Unix or tmux sockets/u,
};

tester.run("no-raw-tmpdir", plugin.rules["no-raw-tmpdir"], {
  valid: [
    'import { tmpdir } from "node:os";\nconst root = tmpdir();',
    'import { createServer } from "node:net";\nimport { mkdtempSocket } from "./socket-temp-dir";\nconst dir = await mkdtempSocket("g-");\ncreateServer().listen(dir);',
    'import { createServer } from "node:http";\nimport { tmpdir } from "node:os";\nconst dir = tmpdir();\ncreateServer().listen(0, "127.0.0.1");',
    'import { spawnSync } from "node:child_process";\nimport { tmpdir } from "node:os";\nconst root = tmpdir();\nspawnSync("tmux", ["-V"]);',
    'import { tmpdir } from "node:os";\nconst root = tmpdir();\nconst flags = ["env -S"];',
  ],
  invalid: [
    {
      code: 'import { createServer } from "node:net";\nimport { tmpdir } from "node:os";\nconst dir = tmpdir();\ncreateServer().listen(dir);',
      errors: [rawTmpdir],
    },
    {
      code: 'import { createServer } from "node:net";\nimport os from "node:os";\nconst dir = os.tmpdir();\ncreateServer().listen(dir);',
      errors: [rawTmpdir],
    },
    {
      code: 'import { createServer } from "node:net";\nimport * as os from "node:os";\nconst dir = os.tmpdir();\ncreateServer().listen(dir);',
      errors: [rawTmpdir],
    },
    {
      code: 'import { spawnSync } from "node:child_process";\nimport { tmpdir } from "node:os";\nconst root = tmpdir();\nspawnSync("tmux", ["-S", root]);',
      errors: [rawTmpdir],
    },
    {
      code: 'import { execFileSync } from "node:child_process";\nimport { tmpdir as osTmpdir } from "node:os";\nconst tmuxBin = "tmux";\nconst root = osTmpdir();\nexecFileSync(tmuxBin, ["-S", root]);',
      errors: [rawTmpdir],
    },
  ],
});
