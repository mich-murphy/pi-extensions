import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type CallExpression = Parameters<NonNullable<Visitor["CallExpression"]>>[0];
type Expression = CallExpression["callee"];
type TSType = Extract<Expression, { type: "TSAsExpression" }>["typeAnnotation"];
type Context = Parameters<NonNullable<Rule["create"]>>[0];

const message =
  "Widening an array to string[] or ReadonlyArray<string> (or number) just to call includes() throws away its literal element types. Call isOneOf(values, value) from packages/shared/is-one-of.ts instead; it accepts a wider value and narrows it to the element type.";

const widenedPrimitives = new Set(["TSStringKeyword", "TSNumberKeyword"]);

function isWidenedElement(node: TSType): boolean {
  if (widenedPrimitives.has(node.type)) {
    return true;
  }

  return (
    node.type === "TSUnionType" &&
    node.types.some((member) => widenedPrimitives.has(member.type)) &&
    node.types.every(
      (member) => widenedPrimitives.has(member.type) || member.type === "TSUndefinedKeyword",
    )
  );
}

function isWidenedArrayType(node: TSType | null | undefined): boolean {
  if (node === null || node === undefined) {
    return false;
  }

  if (node.type === "TSArrayType") {
    return isWidenedElement(node.elementType);
  }

  if (node.type === "TSTypeOperator") {
    return node.operator === "readonly" && isWidenedArrayType(node.typeAnnotation);
  }

  if (
    node.type !== "TSTypeReference" ||
    node.typeName.type !== "Identifier" ||
    node.typeArguments === null
  ) {
    return false;
  }

  const [argument] = node.typeArguments.params;
  const { name } = node.typeName;

  return (
    (name === "Array" || name === "ReadonlyArray") &&
    argument !== undefined &&
    isWidenedElement(argument)
  );
}

function isAssertion(
  node: Expression,
): node is Extract<Expression, { type: "TSAsExpression" | "TSTypeAssertion" }> {
  return node.type === "TSAsExpression" || node.type === "TSTypeAssertion";
}

function isConstAssertion(node: Expression): boolean {
  return (
    node.type === "TSAsExpression" &&
    node.typeAnnotation.type === "TSTypeReference" &&
    node.typeAnnotation.typeName.type === "Identifier" &&
    node.typeAnnotation.typeName.name === "const"
  );
}

function copiesNarrowerArray(init: Expression | null): boolean {
  if (init === null || init.type === "ArrayExpression") {
    return false;
  }

  if (init.type === "TSAsExpression" || init.type === "TSSatisfiesExpression") {
    return init.expression.type !== "ArrayExpression" || isConstAssertion(init);
  }

  if (init.type === "CallExpression") {
    const { callee } = init;

    return (
      callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.type === "Identifier" &&
      callee.property.name === "map"
    );
  }

  return init.type === "Identifier" || init.type === "MemberExpression";
}

function isMembershipCall(node: CallExpression): boolean {
  const { callee } = node;

  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    (callee.property.name === "includes" || callee.property.name === "indexOf")
  );
}

function declaratorOf(context: Context, receiver: Expression) {
  if (receiver.type !== "Identifier") {
    return undefined;
  }

  let scope: ReturnType<Context["sourceCode"]["getScope"]> | null =
    context.sourceCode.getScope(receiver);
  let variable = scope.set.get(receiver.name);

  while (variable === undefined && scope !== null && scope.upper !== null) {
    scope = scope.upper;
    variable = scope.set.get(receiver.name);
  }

  const definition = variable?.defs[0];

  if (definition === undefined || definition.type !== "Variable") {
    return undefined;
  }

  const declarator = definition.node;

  return declarator.type === "VariableDeclarator" ? declarator : undefined;
}

const noWidenedIncludes = {
  meta: { type: "problem" },
  create(context) {
    return {
      CallExpression(node) {
        if (!isMembershipCall(node) || node.callee.type !== "MemberExpression") {
          return;
        }

        const receiver = node.callee.object;

        if (isAssertion(receiver) && isWidenedArrayType(receiver.typeAnnotation)) {
          context.report({ node: receiver, message });

          return;
        }

        const declarator = declaratorOf(context, receiver);

        if (declarator === undefined) {
          return;
        }

        const annotation = declarator.id.typeAnnotation?.typeAnnotation;
        const widenedCopy = isWidenedArrayType(annotation) && copiesNarrowerArray(declarator.init);
        const widenedAssertion =
          declarator.init !== null &&
          isAssertion(declarator.init) &&
          isWidenedArrayType(declarator.init.typeAnnotation);

        if (widenedCopy || widenedAssertion) {
          context.report({ node: declarator, message });
        }
      },
    };
  },
} satisfies Rule;

export default {
  meta: { name: "pi-includes" },
  rules: { "no-widened-includes": noWidenedIncludes },
};
