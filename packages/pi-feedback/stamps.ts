export type Stamp = { readonly at: string; readonly id: string };

export const compareText = (a: string, b: string): number => Number(a > b) - Number(a < b);

export const byTime = (a: Stamp, b: Stamp): number =>
  compareText(a.at, b.at) || compareText(a.id, b.id);

export const isEarlier = (a: Stamp, b: Stamp): boolean => byTime(a, b) < 0;
