export function isOneOf<T>(values: ReadonlyArray<T>, value: unknown): value is T {
  return values.some(
    (candidate) => candidate === value || (Number.isNaN(candidate) && Number.isNaN(value)),
  );
}
