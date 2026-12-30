import { isDeepStrictEqual } from "node:util";
import { inputMarker } from "../fixtures/delivery-oracle.ts";
import type { EndingWindow } from "./ending-window.ts";

function questionInput(w: EndingWindow, text: string) {
  const ending = w.endings.get(text);
  return typeof ending === "object" && ending.unread !== true ? [text] : [];
}

function expectedInputs(w: EndingWindow) {
  const oldReport = w.config.first === "report" && w.firstTaken() ? w.reports[0] : undefined;
  const oldQuestion = w.firstTaken() ? w.questions.find(({ first }) => first) : undefined;
  const old = oldReport?.id ?? oldQuestion?.text;
  const later = w.arrivals.flatMap((entry) => {
    if ("report" in entry) {
      return entry.report === old && !w.hadMissingEvidence() ? [] : [entry.report];
    }
    return entry.question === old && !w.hadMissingEvidence()
      ? []
      : questionInput(w, entry.question);
  });
  const required = old === undefined ? later : [old, ...later];
  return oldReport === undefined || !w.hadMissingEvidence()
    ? [required]
    : [[oldReport.id, ...later.filter((id) => id !== oldReport.id)], required];
}

export function inputOrderDefects(w: EndingWindow) {
  const reports = new Map(w.reports.map(({ id, text }) => [id, text]));
  const actual = w.b
    .inspect("A")
    .flatMap(({ id, text }) =>
      id?.startsWith("report:") === true
        ? [reports.get(id) === text ? id : `${id}: wrong report text`]
        : (inputMarker(text) ?? []),
    );
  const allowed = expectedInputs(w).map((order) => [...w.setupInputs, ...order]);
  return allowed.some((order) => isDeepStrictEqual(order, actual))
    ? []
    : [
        `A: combined input order/count expected ${JSON.stringify(allowed)}, got ${JSON.stringify(actual)}`,
      ];
}
