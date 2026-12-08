const ID = /^[0-9a-f]{32}$/u;

export type MessageReference =
  | { kind: "taken"; key: string }
  | { kind: "message"; messageId: string };

export class MessageAliases {
  private readonly byKey = new Map<string, string>();
  private readonly byAlias = new Map<string, MessageReference>();
  private readonly retired = new Set<string>();
  constructor(private readonly limit = 4096) {}
  aliasMessage(messageId: string): string {
    return this.alias(messageId, { kind: "message", messageId });
  }
  aliasTaken(id: string, key: string): string {
    return this.alias(id, { kind: "taken", key });
  }
  private alias(id: string, reference: MessageReference): string {
    const key = reference.kind === "taken" ? reference.key : reference.messageId;
    const known = this.byKey.get(key);

    if (known !== undefined) {
      return known;
    }

    const alias = this.vacant(id);
    this.byKey.set(key, alias);
    this.byAlias.set(alias, reference);
    const oldest = this.byKey.entries().next();

    if (this.byKey.size > this.limit && oldest.done !== true) {
      this.byKey.delete(oldest.value[0]);
      this.byAlias.delete(oldest.value[1]);
      this.retired.add(oldest.value[1]);
    }

    return alias;
  }
  private vacant(id: string): string {
    for (let length = 4; length <= id.length; length += 2) {
      const alias = `m-${id.slice(0, length)}`;

      if (!this.used(alias)) {
        return alias;
      }
    }

    for (let serial = 2; ; serial += 1) {
      const alias = `m-${id}/${serial}`;

      if (!this.used(alias)) {
        return alias;
      }
    }
  }
  private used(alias: string): boolean {
    return this.byAlias.has(alias) || this.retired.has(alias);
  }
  resolve(reference: string): MessageReference | undefined {
    return (
      this.byAlias.get(reference) ??
      (ID.test(reference) ? { kind: "message", messageId: reference } : undefined)
    );
  }
}
