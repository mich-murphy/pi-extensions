import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type AssignmentExpression = Parameters<NonNullable<Visitor["AssignmentExpression"]>>[0];
type ImportDeclaration = Parameters<NonNullable<Visitor["ImportDeclaration"]>>[0];
type MemberExpression = Parameters<NonNullable<Visitor["MemberExpression"]>>[0];
type VariableDeclarator = Parameters<NonNullable<Visitor["VariableDeclarator"]>>[0];
type ASTNode = MemberExpression["parent"];
type Expression = MemberExpression["object"];
type DestructuringTarget = VariableDeclarator["id"] | AssignmentExpression["left"];
type ObjectPattern = Extract<DestructuringTarget, { type: "ObjectPattern" }>;
type PropertyNode = Extract<ObjectPattern["properties"][number], { type: "Property" }>;
type DestructuringCheck = {
  readonly target: DestructuringTarget;
  readonly source: Expression;
};

const ALLOWED_RELATIVE_PATH = "packages/shared/node-runtime.ts";
const ALLOWED_FUNCTION_NAME = "nodeEvenWhenPiIsBunCompiled";

const message =
  "process.execPath is the pi binary itself when pi is compiled with Bun, and it rejects Node flags such as --experimental-strip-types. Use nodeEvenWhenPiIsBunCompiled() from packages/shared/node-runtime.ts instead.";

function isProcessModule(source: string): boolean {
  return source === "node:process" || source === "process";
}

function isAllowedFile(filename: string): boolean {
  const normalized = filename.replaceAll("\\", "/");

  return normalized === ALLOWED_RELATIVE_PATH || normalized.endsWith(`/${ALLOWED_RELATIVE_PATH}`);
}

function isInsideAllowedHelperBody(node: ASTNode): boolean {
  let child: ASTNode = node;
  let current: ASTNode | null = node.parent;

  while (current !== null) {
    if (
      (current.type === "FunctionDeclaration" || current.type === "FunctionExpression") &&
      current.id?.name === ALLOWED_FUNCTION_NAME &&
      current.body === child
    ) {
      return true;
    }

    child = current;
    current = current.parent;
  }

  return false;
}

function unwrapExpression(node: Expression): Expression {
  let current = node;

  while (
    current.type === "ChainExpression" ||
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSTypeAssertion"
  ) {
    current = current.expression;
  }

  return current;
}

function staticStringValue(node: Expression | PropertyNode["key"]): string | undefined {
  if (node.type === "Literal") {
    return typeof node.value === "string" ? node.value : undefined;
  }

  if (
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }

  if (
    node.type === "ChainExpression" ||
    node.type === "ParenthesizedExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSTypeAssertion"
  ) {
    return staticStringValue(node.expression);
  }

  return undefined;
}

function memberPropertyName(node: MemberExpression): string | undefined {
  if (node.computed) {
    return staticStringValue(node.property);
  }

  return node.property.type === "Identifier" ? node.property.name : undefined;
}

function patternPropertyName(node: PropertyNode): string | undefined {
  if (node.computed) {
    return staticStringValue(node.key);
  }

  if (node.key.type === "Identifier") {
    return node.key.name;
  }

  if (node.key.type === "Literal" && typeof node.key.value === "string") {
    return node.key.value;
  }

  return undefined;
}

function isGlobalThis(node: Expression): boolean {
  const unwrapped = unwrapExpression(node);

  if (unwrapped.type === "Identifier") {
    return unwrapped.name === "globalThis";
  }

  return (
    unwrapped.type === "MemberExpression" &&
    isGlobalThis(unwrapped.object) &&
    memberPropertyName(unwrapped) === "globalThis"
  );
}

function isProcessExpression(node: Expression, processBindings: ReadonlySet<string>): boolean {
  const unwrapped = unwrapExpression(node);

  if (unwrapped.type === "Identifier") {
    return processBindings.has(unwrapped.name);
  }

  return (
    unwrapped.type === "MemberExpression" &&
    isGlobalThis(unwrapped.object) &&
    memberPropertyName(unwrapped) === "process"
  );
}

function execPathProperties(pattern: ObjectPattern): Array<PropertyNode> {
  const matches: Array<PropertyNode> = [];

  for (const property of pattern.properties) {
    if (property.type === "Property" && patternPropertyName(property) === "execPath") {
      matches.push(property);
    }
  }

  return matches;
}

function unwrapPattern(node: PropertyNode["value"]): DestructuringTarget {
  return node.type === "AssignmentPattern" ? node.left : node;
}

function findDestructuredExecPath(
  target: DestructuringTarget,
  source: Expression,
  processBindings: ReadonlySet<string>,
): Array<PropertyNode> {
  if (target.type !== "ObjectPattern") {
    return [];
  }

  if (isProcessExpression(source, processBindings)) {
    return execPathProperties(target);
  }

  if (!isGlobalThis(source)) {
    return [];
  }

  const matches: Array<PropertyNode> = [];

  for (const property of target.properties) {
    if (property.type === "Property" && patternPropertyName(property) === "process") {
      const nested = unwrapPattern(property.value);

      if (nested.type === "ObjectPattern") {
        matches.push(...execPathProperties(nested));
      }
    }
  }

  return matches;
}

function collectProcessImports(
  node: ImportDeclaration,
  processBindings: Set<string>,
  execPathImports: Array<ASTNode>,
): void {
  if (!isProcessModule(node.source.value) || node.importKind === "type") {
    return;
  }

  for (const specifier of node.specifiers) {
    if (specifier.type === "ImportSpecifier") {
      const importedName =
        specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value;

      if (specifier.importKind !== "type" && importedName === "execPath") {
        execPathImports.push(specifier);
      }
    } else {
      processBindings.add(specifier.local.name);
    }
  }
}

const noProcessExecPath = {
  meta: { type: "problem" },
  create(context) {
    const allowedFile = isAllowedFile(context.filename);
    const processBindings = new Set<string>(["process"]);
    const execPathImports: Array<ASTNode> = [];
    const memberExpressions: Array<MemberExpression> = [];
    const destructurings: Array<DestructuringCheck> = [];

    function reportIfDisallowed(node: ASTNode): void {
      if (!allowedFile || !isInsideAllowedHelperBody(node)) {
        context.report({ node, message });
      }
    }

    return {
      ImportDeclaration(node) {
        collectProcessImports(node, processBindings, execPathImports);
      },
      MemberExpression(node) {
        if (memberPropertyName(node) === "execPath") {
          memberExpressions.push(node);
        }
      },
      VariableDeclarator(node) {
        if (node.init !== null && node.id.type === "ObjectPattern") {
          destructurings.push({ target: node.id, source: node.init });
        }
      },
      AssignmentExpression(node) {
        if (node.left.type === "ObjectPattern") {
          destructurings.push({ target: node.left, source: node.right });
        }
      },
      AssignmentPattern(node) {
        if (node.left.type === "ObjectPattern") {
          destructurings.push({ target: node.left, source: node.right });
        }
      },
      "Program:exit"() {
        for (const imported of execPathImports) {
          reportIfDisallowed(imported);
        }

        for (const member of memberExpressions) {
          if (isProcessExpression(member.object, processBindings)) {
            reportIfDisallowed(member);
          }
        }

        for (const { target, source } of destructurings) {
          for (const property of findDestructuredExecPath(target, source, processBindings)) {
            reportIfDisallowed(property);
          }
        }
      },
    };
  },
} satisfies Rule;

export default {
  meta: { name: "pi-runtime" },
  rules: { "no-process-exec-path": noProcessExecPath },
};
