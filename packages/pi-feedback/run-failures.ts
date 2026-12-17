export type RunFailure = {
  readonly session: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly area: string | undefined;
  readonly owner: string;
  readonly group: string;
};

type Run = {
  readonly failures: Array<RunFailure>;
  readonly writes: Set<Promise<RunFailure | undefined>>;
};

function landedOf(
  settled: ReadonlyArray<PromiseSettledResult<RunFailure | undefined>>,
): ReadonlyArray<RunFailure> {
  return settled.flatMap((write) =>
    write.status === "fulfilled" && write.value !== undefined ? [write.value] : [],
  );
}

export function createRunFailures() {
  let run: Run = { failures: [], writes: new Set() };

  const track = async (write: Promise<RunFailure | undefined>): Promise<void> => {
    const current = run;
    current.writes.add(write);

    try {
      const saved = await write;

      if (saved !== undefined) {
        current.failures.push(saved);
      }
    } finally {
      current.writes.delete(write);
    }
  };

  const snapshot = (): (() => Promise<ReadonlyArray<RunFailure>>) => {
    const landed = [...run.failures];
    const writes = [...run.writes];

    return async () => [...landed, ...landedOf(await Promise.allSettled(writes))];
  };

  return {
    start: (): void => {
      run = { failures: [], writes: new Set() };
    },
    current: (): ReadonlyArray<RunFailure> => run.failures,
    track,
    snapshot,
  };
}
