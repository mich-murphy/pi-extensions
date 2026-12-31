import { Predicate } from "effect";

const registryKey = Symbol.for("pi-skills.sessions");

export function cleanEmptyRegistry(): () => void {
  const originallyAbsent = !Object.hasOwn(globalThis, registryKey);
  return () => {
    const registry: unknown = Object.getOwnPropertyDescriptor(globalThis, registryKey)?.value;
    if (originallyAbsent && Predicate.isMap(registry) && registry.size === 0) {
      Reflect.deleteProperty(globalThis, registryKey);
    }
  };
}
