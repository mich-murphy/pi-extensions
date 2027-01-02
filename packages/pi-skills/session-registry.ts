import { Option, Predicate, Schema } from "effect";
import type { ToggleResource } from "./resources";

const REGISTRY = Symbol.for("pi-skills.sessions");

export type SessionResource = {
  readonly promptToken?: object;
  readonly id: string;
  readonly kind: ToggleResource["kind"];
  readonly name: string;
};

export type SessionPolicy = {
  readonly version: 1;
  readonly match: (path: string) => string | undefined;
  readonly desiredVisible: (resource: SessionResource) => boolean | undefined;
};

const RegistryMap = Schema.instanceOf(Map<string, SessionPolicy>);

const decodeRegistry = Schema.decodeUnknownOption(
  Schema.Struct({ [REGISTRY]: Schema.optional(RegistryMap) }),
);

const Policy = Schema.Struct({
  version: Schema.Literal(1),
  match: Schema.declare<SessionPolicy["match"]>((value): value is SessionPolicy["match"] =>
    Predicate.isFunction(value),
  ),
  desiredVisible: Schema.declare<SessionPolicy["desiredVisible"]>(
    (value): value is SessionPolicy["desiredVisible"] => Predicate.isFunction(value),
  ),
});

const decodePolicy = Schema.decodeUnknownOption(Policy);

function sessions(create: boolean): typeof RegistryMap.Type | undefined {
  const registry = decodeRegistry(globalThis);

  if (Option.isNone(registry)) {
    return undefined;
  }

  const existing = registry.value[REGISTRY];

  if (existing !== undefined || !create) {
    return existing;
  }

  const map = new Map<string, SessionPolicy>();

  return Reflect.set(globalThis, REGISTRY, map) ? map : undefined;
}

export function registerSession(id: string, policy: SessionPolicy): boolean {
  try {
    return sessions(true)?.set(id, policy) !== undefined;
  } catch {
    return false;
  }
}

export function unregisterSession(id: string, policy: SessionPolicy): boolean {
  try {
    const map = sessions(false);

    return map?.get(id) === policy && map.delete(id);
  } catch {
    return false;
  }
}

const readPolicy = Option.liftThrowable((id: string) => decodePolicy(sessions(false)?.get(id)));

export function sessionPolicy(id: string): SessionPolicy | undefined {
  const decoded = Option.flatten(readPolicy(id));
  return Option.isSome(decoded) ? safePolicy(decoded.value) : undefined;
}

function safePolicy({ match, desiredVisible }: SessionPolicy): SessionPolicy {
  const readVisibility = Option.liftThrowable(desiredVisible);
  return {
    version: 1,
    match: (path) => {
      try {
        const result = match(path);

        return typeof result === "string" ? result : undefined;
      } catch {
        return path;
      }
    },
    desiredVisible: (resource) => {
      const result = Option.getOrUndefined(readVisibility(resource));
      return typeof result === "boolean" ? result : undefined;
    },
  };
}
