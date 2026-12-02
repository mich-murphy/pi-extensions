import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type CallExpression = Parameters<NonNullable<Visitor["CallExpression"]>>[0];
type Expression = CallExpression["arguments"][number];
type Node<T extends Expression["type"]> = Extract<Expression, { type: T }>;
type Constants = ReadonlyMap<string, string>;

const NOTIFY_MAX_LENGTH = 100;

const unknownPart = "…";

function literalText(node: Node<"Literal">): string | undefined {
  return typeof node.value === "string" ? node.value : undefined;
}

function templateText(node: Node<"TemplateLiteral">): string {
  return node.quasis.map((quasi) => quasi.value.cooked ?? "").join(unknownPart);
}

function concatenatedText(node: Node<"BinaryExpression">, constants: Constants) {
  if (node.operator !== "+") {
    return undefined;
  }

  const left = staticText(node.left, constants);
  const right = staticText(node.right, constants);

  return left === undefined && right === undefined
    ? undefined
    : `${left ?? unknownPart}${right ?? unknownPart}`;
}

function staticText(node: Expression | null | undefined, constants: Constants): string | undefined {
  if (node === null || node === undefined) {
    return undefined;
  }

  if (node.type === "Literal") {
    return literalText(node);
  }

  if (node.type === "TemplateLiteral") {
    return templateText(node);
  }

  if (node.type === "Identifier") {
    return constants.get(node.name);
  }

  return node.type === "BinaryExpression" ? concatenatedText(node, constants) : undefined;
}

function isNotifyCall(node: CallExpression): boolean {
  return (
    node.callee.type === "MemberExpression" &&
    node.callee.property.type === "Identifier" &&
    node.callee.property.name === "notify"
  );
}

const maxLength = {
  meta: { type: "suggestion" },
  create(context) {
    const constants = new Map<string, string>();
    const calls: Array<CallExpression> = [];

    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier") {
          return;
        }

        const text = staticText(node.init, constants);

        if (text !== undefined) {
          constants.set(node.id.name, text);
        }
      },
      CallExpression(node) {
        if (isNotifyCall(node)) {
          calls.push(node);
        }
      },
      "Program:exit"() {
        for (const call of calls) {
          const text = staticText(call.arguments[0], constants);

          if (text !== undefined && text.length > NOTIFY_MAX_LENGTH) {
            context.report({
              node: call,
              message: `Notification text is ${text.length} characters; keep it to ${NOTIFY_MAX_LENGTH} so it fits on one line. Say what happened, and name a command only if the user must act.`,
            });
          }
        }
      },
    };
  },
} satisfies Rule;

export default {
  meta: { name: "pi-notify" },
  rules: { "max-length": maxLength },
};
