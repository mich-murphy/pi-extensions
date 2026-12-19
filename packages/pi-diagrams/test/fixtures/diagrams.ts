export const HORIZONTAL =
  "flowchart LR\nA[Receive a request] --> B[Check the input] --> C[Write the response]";
export const ANNOTATED =
  "flowchart TD\naccTitle: A title\naccDescr: A description\naccDescr {\n  A longer description\n}\nA --> B";
export const FITTING = "flowchart TD\nA --> B";
export const WIDE = [
  "flowchart TB",
  "A --> B[one]",
  "A --> C[two]",
  "A --> D[three]",
  "A --> E[four]",
  "A --> F[five]",
  "A --> G[six]",
  "A --> H[seven]",
].join("\n");
export const UNSUPPORTED = "gantt\ntitle Work";

export function fenced(source: string): string {
  return `\`\`\`mermaid\n${source}\n\`\`\``;
}
