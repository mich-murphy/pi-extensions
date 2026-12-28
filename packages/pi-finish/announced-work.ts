const STARTING =
  /\bI(?:['’]m| am) (?:now |currently |also |then )?(?!doing nothing\b|(?:waiting|standing|awaiting|pausing|watching|monitoring|holding|stopping|asking|leaving|recommending|assuming|treating|keeping)\b)\w+ing\b/iu;

const HANDS_BACK =
  /\b(?:pending|subject to|as soon as|once|when|if|after|until|unless|before)\b[^.\n]{0,80}\b(?:approval|you|your|you['’]ve|they|they['’]re|reviewers?|subagents?|agents?|reports?|finish\w*|back)\b|\b(?:for you to|reply|tell me|let me know|your (?:call|decision|approval))\b/iu;

export function announcesWork(text: string): boolean {
  const prose = text
    .replaceAll(/```.*?```/gsu, "")
    .replaceAll(/`[^`\n]*`/gu, "CODE")
    .replaceAll(/https?:\/\/\S+/gu, "URL")
    .trim();

  const ending = prose.split(/\n\s*\n/u).at(-1) ?? "";

  return !prose.includes("?") && STARTING.test(ending) && !HANDS_BACK.test(ending);
}
