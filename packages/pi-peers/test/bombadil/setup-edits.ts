import { always, eventually, next } from "@antithesishq/bombadil";
import type { Formula } from "@antithesishq/bombadil";
import { actions, extract } from "@antithesishq/bombadil/terminal";
import type { State } from "@antithesishq/bombadil/terminal";
import { typedText } from "../../../../test-support/bombadil-screen.ts";
import { readScreen } from "./peers-screen.ts";
import type { Screen } from "./peers-screen.ts";
import {
  approve,
  choose,
  compact,
  ENTER,
  ESCAPE,
  idle,
  issue,
  key,
  lastKey,
  ui,
  wait,
  wide,
} from "./setup-keys.ts";

const INVALID_MACHINE = /starting with a letter \(at most 32\)/u;
const GENERATED_MACHINE = /^node-[a-z0-9-]{1,12}$/u;
const REVIEWED_PERMISSIONS = "Same-machine grants: discover";
const READY = "Apply: Ready";

const seen = { invalid: false, machine: "", permission: false, cancelled: false };
let previous: Screen | undefined;

function recordPermissions(view: Screen, pressed: ReturnType<typeof typedText>) {
  seen.permission ||=
    previous?.dialog?.selected?.startsWith("push: On") === true &&
    pressed === ENTER &&
    view.dialog?.options.some((option) => option.startsWith("push: Off")) === true;
  seen.cancelled ||=
    previous?.dialog?.title === "Review Apply" &&
    previous.height === 20 &&
    previous.dialog.lines.includes(REVIEWED_PERMISSIONS) &&
    pressed === ESCAPE &&
    view.dialog?.title === "Setup" &&
    previous.consent?.count === view.consent?.count;
}

const edits = extract((sample: State) => {
  const view = readScreen(sample);
  const pressed = typedText(sample);
  const typed = previous?.dialog?.inputText ?? "";
  seen.invalid ||= view.dialog?.input === true && INVALID_MACHINE.test(view.text);
  if (
    view.dialog?.title === "Setup" &&
    pressed === ENTER &&
    GENERATED_MACHINE.test(typed) &&
    view.dialog.options.includes(`Machine: ${typed}`)
  ) {
    seen.machine = typed;
  }
  recordPermissions(view, pressed);
  previous = view;
  return { ...seen };
});

export const setupEditsDone = (): boolean => {
  const facts = edits.current;
  return (
    facts !== undefined &&
    facts.invalid &&
    facts.machine !== "" &&
    facts.permission &&
    facts.cancelled
  );
};

function machineInput(view: Screen) {
  if (view.dialog?.inputText !== "") {
    return [key(ENTER)];
  }
  return [
    {
      TypeText: {
        Regexp: edits.current?.invalid ? "node-[a-z0-9-]{1,12}" : "[A-Z][a-z0-9]{1,12}",
      },
    },
  ];
}

function editOrOpen(view: Screen) {
  if (view.dialog === null) {
    return idle() ? [issue(" setup")] : [wait];
  }
  return view.dialog.input ? machineInput(view) : [wide];
}

export const setupEdits = actions(() => {
  const view = ui.current;
  const facts = edits.current;
  if (view === undefined || facts === undefined) {
    return [wait];
  }
  if (!facts.invalid && view.height !== 20) {
    return [compact];
  }
  switch (view.dialog?.title ?? "") {
    case "Peers": {
      return choose(view, "Setup:");
    }
    case "Setup": {
      if (facts.machine === "") {
        return choose(view, "Machine:");
      }
      return choose(view, facts.permission ? READY : "Permissions:");
    }
    case "Permissions": {
      return choose(view, facts.permission ? "Back" : "push: On");
    }
    case "Review Apply": {
      return facts.cancelled ? approve(view) : [key(ESCAPE)];
    }
    default: {
      return editOrOpen(view);
    }
  }
});

export const setupEditsReached: Formula = eventually(setupEditsDone).within(90, "seconds");

export const cancelledReviewDoesNotConsent: Formula = always(() => {
  const view = ui.current;
  if (view?.dialog?.title?.startsWith("Review ") !== true) {
    return true;
  }
  const before = view.consent?.count ?? 0;
  const back = view.dialog.selected === "Back";
  return next(
    () =>
      (lastKey.current !== ESCAPE && !(back && lastKey.current === ENTER)) ||
      (ui.current?.consent?.count ?? 0) === before,
  );
});
