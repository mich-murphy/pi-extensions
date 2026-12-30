import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { resolveAllowlist } from "./allowlist.ts";
import {
  LOCAL_MACHINE,
  MAIN_NAME,
  isMissingTranscript,
  Refusal,
  STRICT,
  SUBAGENTS_NAMESPACE,
  TEXT,
  TOOL_ANSWERS,
  TOOL_ARGS,
  TOOL_DEFAULTS,
  TOOL_NAMES,
  messageText,
  spawnRefusal,
} from "./contract.ts";
import type {
  WaitedAnswer,
  ChildRequest,
  ChildResponse,
  ChildRun,
  ChildSessions,
  Endpoint,
  ModelChoice,
  OwedMessage,
  RunOutcome,
  RunTranscript,
  SavedAgent,
  SavedState,
  StartChild,
  ToolAction,
  ToolAnswer,
  ToolArgs,
  ToolInventory,
} from "./contract.ts";
import { claimRuns, owedTo, patchAgent, settleAgent } from "./state.ts";
import type { Ending, Settled, openStore } from "./state.ts";
import { toolSchema } from "./tool-schema.ts";

const descriptions = {
  spawn: "Start a named subagent on a task. Wait for its answer or let it report back later.",
  send: "Steer a subagent or start its next run. Optionally wait for its answer.",
  answer: "Read a subagent's state and latest final answer without waiting.",
  update: "Change a subagent's model, working folder or tool allowlist.",
  stop: "Stop a subagent's work, optionally archiving it.",
  list: "List subagents, their settings and the tools you can give them.",
};
const instructions =
  "Without wait, spawn and send return at once and the answer reaches you later as a message: finish the script and end your turn. Never poll with answer or list. When a script needs the answer, as in a Promise.all, use wait: true, or once: true on spawn to archive the subagent afterwards. The call then resolves with { text }, { result } with a schema, or { error }.";
type Call = { [A in ToolAction]: { action: A; args: ToolArgs<A> } }[ToolAction];
type Invoke = (
  action: ToolAction,
  args: unknown,
  from: Endpoint,
  signal: AbortSignal,
) => Promise<ToolAnswer<ToolAction>>;

export function registerTools(
  pi: ExtensionAPI,
  invoke: (
    action: ToolAction,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<ToolAnswer<ToolAction>>,
) {
  for (const action of ["spawn", "send", "answer", "update", "stop", "list"] as const) {
    pi.registerTool({
      name: TOOL_NAMES[action],
      label: action,
      description: descriptions[action],
      namespace: {
        name: SUBAGENTS_NAMESPACE,
        description:
          "Start, message and wait on subagents, for work that clearly splits or when asked.",
        instructions,
      },
      exposure: "codemode",
      parameters: toolSchema(TOOL_ARGS[action]),
      outputSchema: toolSchema(TOOL_ANSWERS[action]),
      async execute(_id, args, signal) {
        const answer = await invoke(action, args, signal ?? new AbortController().signal);
        return {
          content: [{ type: "text", text: JSON.stringify(answer) }],
          structuredContent: answer,
          details: {},
        };
      },
    });
  }
}

export type ToolRuntimePorts = {
  main: Extract<Endpoint, { kind: "main" }>;
  file: string;
  cwd: string;
  model: () => ModelChoice | undefined;
  hasModel: (choice: ModelChoice) => boolean;
  inventory: () => ToolInventory;
  trusted: () => boolean;
  forkPoint: () => string | undefined;
  start: StartChild;
  sessions: ChildSessions;
  store: Pick<ReturnType<typeof openStore>, "get" | "commit">;
  changed: () => void;
  error: (error: unknown) => void;
};

type Slot = {
  conversation: string;
  run: string;
  child?: ChildRun;
  stop: "quiet" | "user" | null;
  ending?: Exit;
  hold?: ReadonlySet<string>;
  steered: Set<string>;
  exited: PromiseWithResolvers<undefined>;
};

type Exit = Omit<Ending, keyof RunTranscript> & { transcript?: RunTranscript };

const noTranscript: RunTranscript = { taken: new Map(), outcomes: [], ended: false };
const hasRecords = ({ taken, outcomes }: RunTranscript) => taken.size > 0 || outcomes.length > 0;
const saveRetry = 1000;
const interrupted: RunOutcome = { state: "failed", text: TEXT.interrupted };
const stopped: RunOutcome = { state: "stopped", text: TEXT.userStopped };
const toEndpoint = ({
  name,
  conversation,
}: SavedAgent): Extract<Endpoint, { kind: "subagent" }> => ({
  kind: "subagent",
  name,
  conversation,
});

export function agentState(agent: SavedAgent): "working" | "idle" | "failed" | "stopped" {
  if (agent.run !== null) {
    return "working";
  }
  const state = agent.latestOutcome?.state;
  return state === "failed" || state === "stopped" ? state : "idle";
}

function answerOf(agent: SavedAgent): ToolAnswer<"answer"> {
  const state = agentState(agent);
  if (state === "working") {
    return { state };
  }
  const outcome = agent.latestOutcome;
  if (outcome === null) {
    return { state: "idle" };
  }
  return outcome.state === "answered"
    ? {
        state: "idle",
        text: outcome.text,
        ...(outcome.reply === undefined ? null : { result: outcome.reply }),
      }
    : { state: outcome.state, text: outcome.text };
}

async function localPlace(place: ToolArgs<"spawn">["location"]) {
  if (place === undefined || place === null) {
    return null;
  }
  if (place.machine !== undefined && place.machine !== LOCAL_MACHINE) {
    throw new Refusal(TEXT.remoteMachine(place.machine));
  }
  const folder = resolve(place.folder);
  const found = await stat(folder).catch(() => undefined);
  if (found?.isDirectory() !== true) {
    throw new Refusal(TEXT.unavailableFolder(place.folder));
  }
  return { folder, machine: LOCAL_MACHINE } as const;
}

function decodeCall(action: ToolAction, raw: unknown): Call {
  switch (action) {
    case "spawn": {
      return { action, args: Schema.decodeUnknownSync(TOOL_ARGS.spawn)(raw, STRICT) };
    }
    case "send": {
      return { action, args: Schema.decodeUnknownSync(TOOL_ARGS.send)(raw, STRICT) };
    }
    case "answer": {
      return { action, args: Schema.decodeUnknownSync(TOOL_ARGS.answer)(raw, STRICT) };
    }
    case "update": {
      return { action, args: Schema.decodeUnknownSync(TOOL_ARGS.update)(raw, STRICT) };
    }
    case "stop": {
      return { action, args: Schema.decodeUnknownSync(TOOL_ARGS.stop)(raw, STRICT) };
    }
    case "list": {
      return { action, args: Schema.decodeUnknownSync(TOOL_ARGS.list)(raw, STRICT) };
    }
  }
  throw new Refusal(TEXT.invalidChildRequest);
}

const question = (
  agent: SavedAgent,
  from: Endpoint,
  text: string,
  answer: OwedMessage["answer"],
): OwedMessage => ({
  id: randomUUID(),
  from,
  to: toEndpoint(agent),
  text: messageText(from, text),
  answer,
});

function forkNote(
  fork: string | undefined,
  model: ModelChoice | null | undefined,
  tools: SavedAgent["tools"],
) {
  return fork !== undefined && ((model !== undefined && model !== null) || tools !== null)
    ? TEXT.forkUncached
    : undefined;
}

export function openTools(ports: ToolRuntimePorts) {
  const { sessions, main, store } = ports;
  const live = new Map<string, Slot>();
  const updates = new Map<string, Promise<unknown>>();
  const waiters = new Map<string, (answer: WaitedAnswer) => void>();
  const reserved = new Set<string>();
  const warned = new Set<string>();
  let closing = false;

  function open() {
    if (closing) {
      throw new Refusal(TEXT.noSession);
    }
  }

  const byConversation = (conversation: string) =>
    store.get().agents.find((agent) => agent.conversation === conversation);

  function byName(name: string) {
    const agents = store.get().agents.filter((agent) => agent.name === name);
    return agents.find(({ archived }) => !archived) ?? agents.at(-1);
  }

  function named(name: string) {
    const agent = byName(name);
    if (agent === undefined) {
      throw new Refusal(TEXT.unknownName(name));
    }
    return agent;
  }

  function modelChoice(selected: ModelChoice | null | undefined) {
    const model = selected ?? ports.model();
    if (model === undefined) {
      throw new Refusal("subagents: the main agent has no model selected");
    }
    if (!ports.hasModel(model)) {
      throw new Refusal(TEXT.modelNotOffered(model, main.conversation));
    }
    return model;
  }

  function grant(selectors: SavedAgent["tools"], reply: boolean) {
    return resolveAllowlist(ports.inventory(), selectors, reply);
  }

  async function childRequest(
    from: Endpoint,
    request: ChildRequest,
    signal: AbortSignal,
  ): Promise<ChildResponse> {
    switch (request.action) {
      case "send": {
        return { action: "send", answer: await send(request.args, from, signal) };
      }
      case "answer": {
        return { action: "answer", answer: answerOf(named(request.args.name)) };
      }
      case "list": {
        return { action: "list", answer: list(request.args, from) };
      }
    }
    throw new Refusal(TEXT.invalidChildRequest);
  }

  function projectApproval(cwd: string): "approve" | "no-approve" | "saved" {
    if (resolve(cwd) !== resolve(ports.cwd)) {
      return "saved";
    }
    return ports.trusted() ? "approve" : "no-approve";
  }

  function startRun(agent: SavedAgent, slot: Slot, first: OwedMessage, cwd: string): ChildRun {
    const { replySchema } = agent;
    const tools = grant(agent.tools, replySchema !== undefined);
    return ports.start({
      agent,
      bootstrap: {
        version: 1,
        parentSession: main.conversation,
        conversation: agent.conversation,
        run: slot.run,
        askReply: first.task?.reply === true,
        allowedCallableTools: tools.allowedCallableTools,
        ...(replySchema === undefined ? null : { replySchema }),
      },
      cwd,
      projectApproval: projectApproval(cwd),
      tools,
      first: first.text,
      error: ports.error,
      async onRequest(request, signal) {
        if (
          closing ||
          live.get(agent.conversation) !== slot ||
          slot.stop !== null ||
          signal.aborted
        ) {
          return { error: TEXT.invalidChildRequest };
        }
        return childRequest(toEndpoint(agent), request, signal);
      },
    });
  }

  function runningChild(conversation: string) {
    const slot = live.get(conversation);
    return slot?.ending === undefined ? slot?.child : undefined;
  }

  function steerPending(conversation: string, slot: Slot) {
    if (slot.child === undefined || slot.stop !== null || slot.ending !== undefined) {
      return;
    }
    const first = byConversation(conversation)?.run?.first;
    for (const { id, text } of owedTo(store.get(), conversation)) {
      if (id !== first && !slot.steered.has(id)) {
        slot.steered.add(id);
        slot.child.steer({ id, text });
      }
    }
  }

  async function perform(conversation: string, slot: Slot): Promise<RunOutcome> {
    const before = byConversation(conversation);
    if (before === undefined) {
      return stopped;
    }
    const cwd = before.location?.folder ?? ports.cwd;
    const { sessionFile } = await sessions.relocate(before, cwd);
    warned.delete(conversation);
    const agent = byConversation(conversation);
    const first = store.get().messages.find(({ id }) => id === agent?.run?.first);
    if (agent === undefined || first === undefined || slot.stop !== null || closing) {
      return stopped;
    }
    if (!ports.hasModel(agent.model)) {
      return { state: "failed", text: TEXT.modelNotSent(agent.model) };
    }
    if (sessionFile !== agent.sessionFile) {
      store.commit(patchAgent(store.get(), conversation, { sessionFile }));
    }
    slot.child = startRun({ ...agent, sessionFile }, slot, first, cwd);
    afterSave(() => {
      steerPending(conversation, slot);
    });
    const reason = await slot.child.exited;
    if (reason === undefined && slot.stop !== null) {
      return stopped;
    }
    return { state: "failed", text: reason ?? TEXT.failed(TEXT.childExited) };
  }

  function afterSave(effect: () => void) {
    try {
      effect();
    } catch (error) {
      ports.error(error);
    }
  }

  const changed = () => {
    afterSave(ports.changed);
  };

  function save(state: SavedState, recovering = false) {
    const held = new Set(
      state.agents
        .filter(({ archived }) => recovering || archived)
        .map(({ conversation }) => conversation),
    );
    const next = {
      ...state,
      messages: state.messages.map((message) =>
        message.answer === "none" && held.has(message.to.conversation)
          ? { ...message, held: true as const }
          : message,
      ),
    };
    store.commit(recovering ? next : claimRuns(next));
  }

  function commit({ state, answers }: Settled) {
    save(state);
    publish(answers);
  }

  function publish(answers: Settled["answers"], ended?: Slot) {
    if (ended !== undefined) {
      live.delete(ended.conversation);
      if (byConversation(ended.conversation)?.run === null) {
        warned.delete(ended.conversation);
      }
    }
    for (const [id, answer] of answers) {
      waiters.get(id)?.(answer);
    }
    for (const { conversation, run } of store.get().agents) {
      afterSave(() => {
        const slot = live.get(conversation);
        if (slot !== undefined) {
          steerPending(conversation, slot);
        } else if (run !== null) {
          launch(conversation, run.id);
        }
      });
    }
    changed();
  }

  const change = (state: SavedState) => {
    commit({ state, answers: new Map() });
  };

  function launch(conversation: string, run: string) {
    const slot: Slot = {
      conversation,
      run,
      stop: null,
      steered: new Set(),
      exited: Promise.withResolvers<undefined>(),
    };
    live.set(conversation, slot);
    void perform(conversation, slot)
      .catch((error: unknown): RunOutcome => {
        if (!isMissingTranscript(error) || !warned.has(conversation)) {
          ports.error(error);
        }
        if (isMissingTranscript(error)) {
          warned.add(conversation);
        }
        return { state: "failed", text: TEXT.failed(TEXT.notStarted) };
      })
      .then((otherwise) => {
        slot.ending = {
          otherwise,
          outstanding: cutoff(conversation),
          ...(slot.child === undefined ? { transcript: noTranscript } : null),
        };
        slot.exited.resolve(undefined);
        settleLater(slot);
        return undefined;
      });
  }

  const cutoff = (conversation: string) =>
    new Set(owedTo(store.get(), conversation).map(({ id }) => id));

  function finish(
    slot: Slot,
    request?: { archive: boolean; hold: ReadonlySet<string> | undefined },
  ) {
    const { conversation, ending } = slot;
    const agent = byConversation(conversation);
    if (
      closing ||
      ending === undefined ||
      live.get(conversation) !== slot ||
      agent === undefined ||
      agent.run === null
    ) {
      return;
    }
    const { run } = agent;
    const transcript = ending.transcript ?? sessions.readRun(agent.sessionFile, run.id, run.first);
    if (hasRecords(transcript)) {
      ending.transcript = transcript;
    }
    const settled = settleAgent(
      store.get(),
      { ...agent, run: { ...run, stop: slot.stop } },
      {
        ending: { ...ending, ...transcript },
        archive: request?.archive === true,
        hold: request?.hold ?? slot.hold,
      },
    );
    save(settled.state);
    publish(settled.answers, slot);
  }

  function settleLater(slot: Slot, told = false) {
    try {
      finish(slot);
    } catch (error) {
      if (!told) {
        ports.error(error);
      }
      setTimeout(settleLater, saveRetry, slot, true).unref();
    }
  }

  async function submit(
    state: SavedState,
    message: OwedMessage,
    signal: AbortSignal,
  ): Promise<WaitedAnswer | undefined> {
    const { id, answer } = message;
    const result = Promise.withResolvers<WaitedAnswer>();
    const waits = answer === "wait";
    if (waits) {
      waiters.set(id, result.resolve);
    }
    const abort = () => {
      waiters.delete(id);
      result.resolve({ error: TEXT.endedWithoutAnswer("aborted") });
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      change({ ...state, messages: [...state.messages, message] });
      if (signal.aborted) {
        abort();
      }
      return waits ? await result.promise : undefined;
    } finally {
      waiters.delete(id);
      signal.removeEventListener("abort", abort);
    }
  }

  async function spawn(args: ToolArgs<"spawn">, signal: AbortSignal): Promise<ToolAnswer<"spawn">> {
    const {
      name,
      task,
      schema,
      model: selection,
      context = TOOL_DEFAULTS.context,
      tools = null,
      once = false,
      wait = false,
    } = args;
    const refusal = spawnRefusal(args);
    if (refusal !== undefined) {
      throw new Refusal(refusal);
    }
    if (reserved.has(name) || byName(name)?.archived === false) {
      throw new Refusal(TEXT.nameInUse(name));
    }
    const model = modelChoice(selection);
    const replySchema =
      schema?.type === "object" ? { ...schema, type: "object" as const } : undefined;
    const given = grant(tools, replySchema !== undefined);
    const forkBeforeEntryId = context === "fork" ? ports.forkPoint() : undefined;
    let submitted: Promise<WaitedAnswer | undefined>;
    let conversation: string;
    reserved.add(name);
    try {
      const location = await localPlace(args.location);
      open();
      const prepared = await sessions.create({
        parentSession: main.conversation,
        parentSessionFile: ports.file,
        cwd: location?.folder ?? ports.cwd,
        context,
        ...(forkBeforeEntryId === undefined ? null : { forkBeforeEntryId }),
      });
      open();
      signal.throwIfAborted();
      const agent: SavedAgent = {
        ...prepared,
        name,
        model,
        location,
        tools: given.selectors,
        archived: false,
        run: null,
        latestOutcome: null,
        ...(replySchema === undefined ? null : { replySchema }),
      };
      const message = question(agent, main, task, wait || once ? "wait" : "report");
      const state = store.get();
      conversation = agent.conversation;
      submitted = submit(
        { ...state, agents: [...state.agents, agent] },
        once || replySchema !== undefined
          ? { ...message, task: { reply: replySchema !== undefined, archive: once } }
          : message,
        signal,
      );
    } finally {
      reserved.delete(name);
    }
    const result = await submitted;
    if (result !== undefined) {
      return result;
    }
    const note = ports.hasModel(model)
      ? forkNote(forkBeforeEntryId, selection, given.selectors)
      : TEXT.neverRan(model);
    return { name, conversation, tools: given.reported, ...(note === undefined ? null : { note }) };
  }

  async function send(
    args: ToolArgs<"send">,
    from: Endpoint,
    signal: AbortSignal,
  ): Promise<ToolAnswer<"send">> {
    open();
    if (args.to === MAIN_NAME && args.wait === true) {
      throw new Refusal(TEXT.waitForMain);
    }
    if (args.to === MAIN_NAME && from.kind === "subagent") {
      const state = store.get();
      const text = messageText(from, args.message);
      const note: OwedMessage = { id: randomUUID(), from, to: main, text, answer: "none" };
      store.commit({ ...state, messages: [...state.messages, note] });
      changed();
      return { sent: true };
    }
    const agent = named(args.to);
    if (args.wait === true && from.conversation === agent.conversation) {
      throw new Refusal(TEXT.waitForSelf);
    }
    if (agent.archived && from.kind === "subagent") {
      throw new Refusal(TEXT.archivedSibling(agent.name));
    }
    const answer = args.wait === true ? "wait" : "report";
    const response = await submit(
      restored(agent),
      question(agent, from, args.message, answer),
      signal,
    );
    if (response !== undefined && "result" in response) {
      throw new Refusal(TEXT.invalidChildRequest);
    }
    return response ?? { sent: true };
  }

  function restored(agent: SavedAgent): SavedState {
    if (!agent.archived) {
      return store.get();
    }
    if (reserved.has(agent.name) || byName(agent.name)?.archived === false) {
      throw new Refusal(TEXT.restoreNameInUse(agent.name));
    }
    const state = store.get();
    return {
      ...state,
      agents: [
        ...state.agents.filter(({ conversation }) => conversation !== agent.conversation),
        { ...agent, archived: false },
      ],
    };
  }

  async function update(args: ToolArgs<"update">): Promise<ToolAnswer<"update">> {
    const agent = named(args.name);
    const model = args.model === undefined ? undefined : modelChoice(args.model);
    const location = args.location === undefined ? undefined : await localPlace(args.location);
    const given =
      args.tools === undefined ? undefined : grant(args.tools, agent.replySchema !== undefined);
    const changes = {
      ...(model === undefined ? null : { model }),
      ...(location === undefined ? null : { location }),
      ...(given === undefined ? null : { tools: given.selectors }),
    };
    const { conversation } = agent;
    const saveModel = async () => {
      open();
      const child = model === undefined ? undefined : runningChild(conversation);
      if (child !== undefined && model !== undefined) {
        await child.setModel(model);
      }
      try {
        open();
        store.commit(patchAgent(store.get(), conversation, changes));
      } catch (error) {
        if (child !== undefined && runningChild(conversation) === child && !closing) {
          await stop(conversation, "quiet", false).catch(ports.error);
        }
        throw error;
      }
    };
    const pending = Promise.resolve(updates.get(conversation))
      .catch(() => undefined)
      .then(saveModel);
    updates.set(conversation, pending);
    try {
      await pending;
    } finally {
      if (updates.get(conversation) === pending) {
        updates.delete(conversation);
      }
    }
    changed();
    return {
      updated: true,
      note: TEXT.updateNote,
      ...(given === undefined ? null : { tools: given.reported }),
    };
  }

  function saveStop(
    conversation: string,
    slot: Slot | undefined,
    request: { policy: "quiet" | "user"; archive: boolean; hold: ReadonlySet<string> },
  ) {
    const { archive, hold, policy } = request;
    if (slot?.ending !== undefined) {
      finish(slot, { archive, hold: archive ? slot.hold : hold });
      return;
    }
    const agent = byConversation(conversation);
    if (agent === undefined) {
      return;
    }
    if (slot !== undefined) {
      slot.stop ??= policy;
    }
    const run = agent.run === null ? null : { ...agent.run, stop: slot?.stop ?? policy };
    const settled = settleAgent(store.get(), { ...agent, run }, archive ? { archive } : { hold });
    if (archive) {
      commit(settled);
    } else {
      store.commit(settled.state);
      changed();
    }
  }

  async function stop(conversation: string, policy: "quiet" | "user", archive: boolean) {
    open();
    const hold = cutoff(conversation);
    const slot = live.get(conversation);
    let unsaved: { error: unknown } | undefined;
    try {
      saveStop(conversation, slot, { policy, archive, hold });
    } catch (error) {
      unsaved = { error };
      if (slot !== undefined) {
        slot.hold = hold;
      }
    }
    try {
      if (slot?.ending === undefined) {
        await slot?.child?.stop();
        await slot?.exited.promise;
      }
    } catch (error) {
      if (unsaved === undefined) {
        throw error;
      }
      ports.error(error);
    }
    if (unsaved !== undefined) {
      throw unsaved.error;
    }
  }

  function list(args: ToolArgs<"list">, from: Endpoint): ToolAnswer<"list"> {
    const inventory = ports.inventory();
    return {
      agents: store
        .get()
        .agents.filter(({ archived }) => !archived || (args.archived ?? TOOL_DEFAULTS.archived))
        .map(({ name, conversation, model, location, tools, archived, ...state }) => ({
          name,
          conversation,
          state: agentState({ name, conversation, model, location, tools, archived, ...state }),
          model,
          location,
          archived,
          tools:
            from.kind === "main" ? grant(tools, state.replySchema !== undefined).reported : tools,
        })),
      ...(from.kind === "subagent"
        ? null
        : {
            tools: [
              ...inventory.direct,
              ...(inventory.codemode === null ? [] : [inventory.codemode]),
              ...inventory.namespaces.map(({ name, about }) => ({ name, about })),
            ],
          }),
    };
  }

  const invoke: Invoke = async (action, raw, from, signal) => {
    open();
    const call = decodeCall(action, raw);
    if (
      from.kind === "subagent" &&
      (call.action === "spawn" || call.action === "update" || call.action === "stop")
    ) {
      throw new Refusal(TEXT.mainOnly(action));
    }
    switch (call.action) {
      case "spawn": {
        return spawn(call.args, signal);
      }
      case "send": {
        return send(call.args, from, signal);
      }
      case "answer": {
        return answerOf(named(call.args.name));
      }
      case "update": {
        return update(call.args);
      }
      case "stop": {
        await stop(
          named(call.args.name).conversation,
          "quiet",
          call.args.archive ?? TOOL_DEFAULTS.archive,
        );
        return { stopped: true };
      }
      case "list": {
        return list(call.args, from);
      }
    }
    throw new Refusal(TEXT.invalidChildRequest);
  };

  function recoveredEnding(agent: SavedAgent, run: NonNullable<SavedAgent["run"]>) {
    const transcript = sessions.readRun(agent.sessionFile, run.id, run.first);
    const final = transcript.outcomes.at(-1);
    const cut = final?.state === "stopped" && final.cause !== "provider" && run.stop === null;
    return {
      ...transcript,
      ...(cut ? { outcomes: transcript.outcomes.slice(0, -1), ended: false } : null),
      otherwise: run.stop === null ? interrupted : stopped,
      outstanding: new Set<string>(),
    };
  }

  function recover() {
    let state = store.get();
    for (const agent of state.agents) {
      const { run } = agent;
      const ending = run === null ? undefined : recoveredEnding(agent, run);
      ({ state } = settleAgent(state, agent, {
        recovering: true,
        ...(ending === undefined ? null : { ending }),
      }));
    }
    save(state, true);
    changed();
  }

  return {
    invoke,
    recover,
    list: () => store.get().agents,
    owedToMain: () => owedTo(store.get(), main.conversation),
    delivered(ids: ReadonlySet<string>) {
      const state = store.get();
      store.commit({ ...state, messages: state.messages.filter(({ id }) => !ids.has(id)) });
    },
    sendFromView(conversation: string, text: string) {
      open();
      const agent = byConversation(conversation);
      if (agent === undefined) {
        throw new Refusal(TEXT.noSession);
      }
      const state = restored(agent);
      change({ ...state, messages: [...state.messages, question(agent, main, text, "report")] });
    },
    stopFromView: async (conversation: string, archive: boolean) =>
      stop(conversation, "user", archive),
    restoreFromView(conversation: string) {
      open();
      const agent = byConversation(conversation);
      if (agent !== undefined) {
        store.commit(restored(agent));
        changed();
      }
    },
    async close(released: () => void) {
      closing = true;
      for (const answer of waiters.values()) {
        answer({ error: TEXT.endedWithoutAnswer("aborted") });
      }
      const slots = [...live.values()];
      live.clear();
      const results = await Promise.allSettled(slots.map(async ({ child }) => child?.stop()));
      for (const result of results) {
        if (result.status === "rejected") {
          ports.error(result.reason);
        }
      }
      const gone = Promise.all(slots.map(async ({ exited }) => exited.promise)).then(released);
      if (results.every(({ status }) => status === "fulfilled")) {
        await gone;
      }
    },
  };
}
