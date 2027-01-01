import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type CallExpression = Parameters<NonNullable<Visitor["CallExpression"]>>[0];
type Expression = CallExpression["callee"];
type NewExpression = Extract<Expression, { type: "NewExpression" }>;
type Declarator = Parameters<NonNullable<Visitor["VariableDeclarator"]>>[0];
type TSType = Extract<Expression, { type: "TSAsExpression" }>["typeAnnotation"];
type Context = Parameters<NonNullable<Rule["create"]>>[0];
type Variable = ReturnType<Context["sourceCode"]["getScope"]>["variables"][number];
type ReportNode = Expression | Declarator;

const message =
  "Widening a Set of literal values to Set<string> or ReadonlySet<string> (or number) just to call has() throws away its literal element types. Keep the literal types with as const and call isOneOf(values, value) from packages/shared/is-one-of.ts instead; it accepts a wider value and narrows it to the element type.";

const primitives = new Set(["TSStringKeyword", "TSNumberKeyword"]);
const upperCase = /^[A-Z][A-Z0-9_]*$/u;

function isWideElement(node: TSType): boolean {
  if (node.type !== "TSUnionType") {
    return primitives.has(node.type);
  }

  return (
    node.types.some((member) => primitives.has(member.type)) &&
    node.types.every(
      (member) =>
        primitives.has(member.type) ||
        member.type === "TSUndefinedKeyword" ||
        (member.type === "TSLiteralType" &&
          member.literal.type === "Literal" &&
          member.literal.value === null),
    )
  );
}

function methodName(node: Expression): string | undefined {
  if (node.type !== "MemberExpression") {
    return undefined;
  }

  if (!node.computed) {
    return node.property.type === "Identifier" ? node.property.name : undefined;
  }

  return node.property.type === "Literal" && typeof node.property.value === "string"
    ? node.property.value
    : undefined;
}

function isAssertion(
  node: Expression,
): node is Extract<Expression, { type: "TSAsExpression" | "TSTypeAssertion" }> {
  return node.type === "TSAsExpression" || node.type === "TSTypeAssertion";
}

function wrapped(node: Expression): Expression | undefined {
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "ParenthesizedExpression"
  ) {
    return node.expression;
  }

  return undefined;
}

function unwrap(node: Expression): Expression {
  const inner = wrapped(node);

  return inner === undefined ? node : unwrap(inner);
}

function isNewSet(node: Expression): node is NewExpression {
  return (
    node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.name === "Set"
  );
}

function annotationOf(node: Declarator): TSType | undefined {
  return node.id.type === "Identifier"
    ? (node.id.typeAnnotation?.typeAnnotation ?? undefined)
    : undefined;
}

function isLiteral(node: Expression): boolean {
  if (node.type === "Literal") {
    return typeof node.value === "string" || typeof node.value === "number";
  }

  if (node.type === "TemplateLiteral") {
    return node.expressions.length === 0;
  }

  return (
    node.type === "UnaryExpression" &&
    (node.operator === "-" || node.operator === "+") &&
    node.argument.type === "Literal" &&
    typeof node.argument.value === "number"
  );
}

function typeName(type: TSType): string | undefined {
  return type.type === "TSTypeReference" && type.typeName.type === "Identifier"
    ? type.typeName.name
    : undefined;
}

const noWidenedHas = {
  meta: { type: "problem" },
  create(context) {
    const calls: Array<CallExpression> = [];
    const reported = new Set<ReportNode>();

    function lookup(
      node: Parameters<Context["sourceCode"]["getScope"]>[0] & { readonly name: string },
    ): Variable | undefined {
      let scope: ReturnType<Context["sourceCode"]["getScope"]> | null =
        context.sourceCode.getScope(node);

      while (scope !== null) {
        const variable = scope.set.get(node.name);

        if (variable !== undefined) {
          return variable;
        }

        scope = scope.upper;
      }

      return undefined;
    }

    function declaration(node: Expression): Declarator | undefined {
      if (node.type !== "Identifier") {
        return undefined;
      }

      const definition = lookup(node)?.defs.find(
        (candidate) => candidate.type === "Variable" || candidate.type === "ImportBinding",
      );

      if (
        definition?.node.type === "VariableDeclarator" &&
        definition.parent?.type === "VariableDeclaration" &&
        definition.parent.kind === "const"
      ) {
        return definition.node;
      }

      return undefined;
    }

    function isImported(node: Expression): boolean {
      return (
        node.type === "Identifier" &&
        (lookup(node)?.defs.some((definition) => definition.type === "ImportBinding") ?? false)
      );
    }

    function importedConstant(node: Expression): boolean {
      return node.type === "Identifier" && upperCase.test(node.name) && isImported(node);
    }

    function resolveAlias(type: TSType, seen: Set<TSType>): TSType {
      seen.add(type);

      if (type.type !== "TSTypeReference") {
        return type;
      }

      const alias =
        type.typeName.type === "Identifier"
          ? lookup(type.typeName)?.defs.find(
              (definition) => definition.node.type === "TSTypeAliasDeclaration",
            )?.node
          : undefined;

      if (alias?.type === "TSTypeAliasDeclaration" && !seen.has(alias.typeAnnotation)) {
        return resolveAlias(alias.typeAnnotation, seen);
      }

      return type;
    }

    function wideSet(type: TSType | null | undefined): boolean {
      if (type === null || type === undefined) {
        return false;
      }

      const resolved = resolveAlias(type, new Set());

      if (resolved.type !== "TSTypeReference") {
        return false;
      }

      const name = typeName(resolved);
      const argument = resolved.typeArguments?.params[0];

      return (
        (name === "Set" || name === "ReadonlySet") &&
        argument !== undefined &&
        isWideElement(argument)
      );
    }

    function recordArguments(type: TSType | null | undefined): TSType | undefined {
      if (type === null || type === undefined) {
        return undefined;
      }

      const resolved = resolveAlias(type, new Set());

      if (resolved.type !== "TSTypeReference") {
        return undefined;
      }

      const args = resolved.typeArguments?.params ?? [];
      const name = typeName(resolved);

      if (name === "Record") {
        return args[1];
      }

      return name === "Readonly" || name === "Partial" ? recordArguments(args[0]) : undefined;
    }

    function widening(node: Expression): boolean {
      let current: Expression | undefined = node;

      while (current !== undefined) {
        if (isAssertion(current) && wideSet(current.typeAnnotation)) {
          return true;
        }

        if (isNewSet(current)) {
          const argument = current.typeArguments?.params[0];

          return argument !== undefined && isWideElement(argument);
        }

        current = wrapped(current);
      }

      return false;
    }

    function fixed(node: Expression | null | undefined, seen = new Set<Declarator>()): boolean {
      if (node === null || node === undefined) {
        return false;
      }

      const inner = wrapped(node);

      if (inner !== undefined) {
        return fixed(inner, seen);
      }

      if (isLiteral(node)) {
        return true;
      }

      if (node.type === "ArrayExpression") {
        const elements = new Set(
          node.elements.map((element) => {
            if (element === null) {
              return "unknown";
            }

            if (element.type === "SpreadElement") {
              if (fixed(element.argument, seen)) {
                return "fixed";
              }

              return isImported(element.argument) ? "imported" : "unknown";
            }

            return fixed(element, seen) ? "fixed" : "unknown";
          }),
        );

        return elements.has("fixed") && !elements.has("unknown");
      }

      if (node.type === "ObjectExpression") {
        return (
          node.properties.length > 0 &&
          node.properties.every(
            (property) => property.type === "Property" && fixed(property.value, seen),
          )
        );
      }

      if (isNewSet(node)) {
        const source = node.arguments[0];

        return source !== undefined && source.type !== "SpreadElement" && fixed(source, seen);
      }

      if (node.type === "CallExpression") {
        return fixedCall(node, seen);
      }

      if (node.type === "MemberExpression") {
        return fixed(node.object, seen) && isObjectConstant(node.object);
      }

      return node.type === "Identifier" && fixedIdentifier(node, seen);
    }

    function fixedIdentifier(node: Expression, seen: Set<Declarator>): boolean {
      const declared = declaration(node);

      if (declared === undefined) {
        return importedConstant(node);
      }

      if (seen.has(declared)) {
        return false;
      }

      seen.add(declared);
      const result = fixed(declared.init, seen);
      seen.delete(declared);

      return result;
    }

    function isObjectConstant(node: Expression): boolean {
      const inner = unwrap(node);

      if (inner.type === "ObjectExpression") {
        return true;
      }

      const declared = declaration(inner);

      return declared?.init
        ? unwrap(declared.init).type === "ObjectExpression"
        : importedConstant(inner);
    }

    function fixedCall(
      node: Extract<Expression, { type: "CallExpression" }>,
      seen: Set<Declarator>,
    ): boolean {
      const { callee } = node;

      if (callee.type !== "MemberExpression") {
        return false;
      }

      const method = methodName(callee);
      const first = node.arguments[0];

      if (
        callee.object.type === "Identifier" &&
        callee.object.name === "Object" &&
        first !== undefined &&
        first.type !== "SpreadElement"
      ) {
        if (method === "values") {
          return fixed(first, seen);
        }

        if (method === "keys") {
          return isObjectConstant(first);
        }
      }

      return (
        (method === "flat" || method === "filter" || method === "values") &&
        fixed(callee.object, seen)
      );
    }

    function fixedSet(node: Expression, seen = new Set<Declarator>()): boolean {
      const inner = unwrap(node);

      if (isNewSet(inner) || importedConstant(inner)) {
        return fixed(inner);
      }

      const declared = declaration(inner);

      if (declared === undefined || declared.init === null || seen.has(declared)) {
        return false;
      }

      seen.add(declared);

      return fixedSet(declared.init, seen);
    }

    function canGrow(node: Declarator): boolean {
      const variable = node.id.type === "Identifier" ? lookup(node.id) : undefined;

      return (
        variable?.references.some(({ identifier }) => {
          const parent = identifier.parent;

          return (
            parent?.type === "MemberExpression" &&
            parent.start === identifier.start &&
            methodName(parent) === "add"
          );
        }) ?? false
      );
    }

    function report(node: ReportNode): void {
      if (!reported.has(node)) {
        reported.add(node);
        context.report({ node, message });
      }
    }

    function checkRecord(receiver: Extract<Expression, { type: "MemberExpression" }>): void {
      const owner = declaration(unwrap(receiver.object));

      if (
        owner === undefined ||
        owner.init === null ||
        !wideSet(recordArguments(annotationOf(owner)))
      ) {
        return;
      }

      const object = unwrap(owner.init);

      if (
        object.type === "ObjectExpression" &&
        object.properties.some(
          (property) => property.type === "Property" && fixedSet(property.value),
        )
      ) {
        report(owner);
      }
    }

    function checkDeclaration(declared: Declarator, seen: Set<Declarator>): void {
      if (declared.init === null || seen.has(declared)) {
        return;
      }

      seen.add(declared);

      if (wideSet(annotationOf(declared)) || widening(declared.init)) {
        if (fixedSet(declared.init) && !canGrow(declared)) {
          report(declared);
        }

        return;
      }

      const initial = unwrap(declared.init);

      if (initial.type === "Identifier") {
        check(initial, seen);
      }
    }

    function check(receiver: Expression, seen = new Set<Declarator>()): void {
      const inner = wrapped(receiver);

      if (inner !== undefined) {
        if (isAssertion(receiver) && wideSet(receiver.typeAnnotation) && fixedSet(inner)) {
          report(receiver);
        } else {
          check(inner, seen);
        }

        return;
      }

      if (isNewSet(receiver) && widening(receiver) && fixedSet(receiver)) {
        report(receiver);
      } else if (receiver.type === "MemberExpression") {
        checkRecord(receiver);
      } else {
        const declared = declaration(receiver);

        if (declared !== undefined) {
          checkDeclaration(declared, seen);
        }
      }
    }

    return {
      CallExpression(node) {
        if (methodName(node.callee) === "has") {
          calls.push(node);
        }
      },
      "Program:exit"() {
        for (const call of calls) {
          if (call.callee.type === "MemberExpression") {
            check(call.callee.object);
          }
        }
      },
    };
  },
} satisfies Rule;

export default {
  meta: { name: "pi-sets" },
  rules: { "no-widened-has": noWidenedHas },
};
