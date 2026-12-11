import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type CallExpression = Parameters<NonNullable<Visitor["CallExpression"]>>[0];
type ImportDeclaration = Parameters<NonNullable<Visitor["ImportDeclaration"]>>[0];

const message =
  "Do not use os.tmpdir() in files that bind Unix or tmux sockets; long TMPDIR paths exceed the 104-byte sun_path limit. Use mkdtempSocket or mkdtempSocketSync from test-support/socket-temp-dir.";

function isNetModule(source: string): boolean {
  return source === "node:net" || source === "net";
}

function isOsModule(source: string): boolean {
  return source === "node:os" || source === "os";
}

function importsCreateServer(node: ImportDeclaration): boolean {
  if (!isNetModule(node.source.value)) {
    return false;
  }

  return node.specifiers.some(
    (specifier) =>
      specifier.type === "ImportSpecifier" &&
      specifier.imported.type === "Identifier" &&
      specifier.imported.name === "createServer",
  );
}

function collectOsBindings(
  node: ImportDeclaration,
  tmpdirLocals: Set<string>,
  osNamespaces: Set<string>,
): void {
  if (!isOsModule(node.source.value)) {
    return;
  }

  for (const specifier of node.specifiers) {
    if (
      specifier.type === "ImportSpecifier" &&
      specifier.imported.type === "Identifier" &&
      specifier.imported.name === "tmpdir"
    ) {
      tmpdirLocals.add(specifier.local.name);
    } else if (
      specifier.type === "ImportDefaultSpecifier" ||
      specifier.type === "ImportNamespaceSpecifier"
    ) {
      osNamespaces.add(specifier.local.name);
    }
  }
}

function isTmpdirCall(
  node: CallExpression,
  tmpdirLocals: ReadonlySet<string>,
  osNamespaces: ReadonlySet<string>,
): boolean {
  if (node.callee.type === "Identifier") {
    return tmpdirLocals.has(node.callee.name);
  }

  return (
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.object.type === "Identifier" &&
    osNamespaces.has(node.callee.object.name) &&
    node.callee.property.type === "Identifier" &&
    node.callee.property.name === "tmpdir"
  );
}

const noRawTmpdir = {
  meta: { type: "problem" },
  create(context) {
    const tmpdirLocals = new Set<string>();
    const osNamespaces = new Set<string>();
    const tmpdirCalls: Array<CallExpression> = [];
    let hasNetServer = false;
    let hasTmuxSocketFlag = false;
    let hasTmuxReference = false;

    return {
      ImportDeclaration(node) {
        if (importsCreateServer(node)) {
          hasNetServer = true;
        }

        collectOsBindings(node, tmpdirLocals, osNamespaces);
      },
      Literal(node) {
        if (node.value === "-S") {
          hasTmuxSocketFlag = true;
        } else if (typeof node.value === "string" && /\btmux\b/iu.test(node.value)) {
          hasTmuxReference = true;
        }
      },
      Identifier(node) {
        if (/tmux/iu.test(node.name)) {
          hasTmuxReference = true;
        }
      },
      CallExpression(node) {
        if (isTmpdirCall(node, tmpdirLocals, osNamespaces)) {
          tmpdirCalls.push(node);
        }
      },
      "Program:exit"() {
        const bindsSocket = hasNetServer || (hasTmuxSocketFlag && hasTmuxReference);

        if (!bindsSocket) {
          return;
        }

        for (const call of tmpdirCalls) {
          context.report({ node: call, message });
        }
      },
    };
  },
} satisfies Rule;

export default {
  meta: { name: "pi-socket" },
  rules: { "no-raw-tmpdir": noRawTmpdir },
};
