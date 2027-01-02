function contains(set: ReadonlySet<unknown>, value: unknown): boolean {
  return set.has(value);
}

export function isOneOf<T>(values: ReadonlyArray<T> | ReadonlySet<T>, value: unknown): value is T {
  if ("has" in values) {
    return contains(values, value);
  }

  return values.some(
    (candidate) => candidate === value || (Number.isNaN(candidate) && Number.isNaN(value)),
  );
}
