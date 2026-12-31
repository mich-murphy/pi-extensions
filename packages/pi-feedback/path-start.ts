const PATH_START = String.raw`(?<=(?:^|[\s'"\x60\u2018\u201C,;:(\[{<>|&=@]|\\[nrt])(?:\/\/(?:localhost)?|-\w{1,20}|\\)?)`;
const PATH_CHAR = /[^\s'"`,;:()[\]{}<>]/u;
const STARTS_HERE = new RegExp(PATH_START, "uy");

export const ABSOLUTE_RUN = new RegExp(
  String.raw`${PATH_START}[/~][^\s'"\x60,;:()[\]{}<>|&\\]*`,
  "gu",
);

export function escapeRegExp(text: string): string {
  return text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);
}

export function startsPath(path: string, after: string): RegExp {
  return new RegExp(`${PATH_START}${escapeRegExp(path)}${after}`, "gu");
}

export function mentions(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
    const next = text[at + path.length];
    STARTS_HERE.lastIndex = at;

    if ((next === undefined || !PATH_CHAR.test(next)) && STARTS_HERE.test(text)) {
      return true;
    }
  }

  return false;
}
