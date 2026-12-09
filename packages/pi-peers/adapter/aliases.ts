import type { PeerRef } from "../protocol/schema.js";
import type { Delivery } from "../state/types.js";

const ID = /^[0-9a-f]{32}$/u;

export type MessageReference =
  | { kind: "taken"; peer: PeerRef; scopeId: string; messageId: string }
  | { kind: "message"; messageId: string };

export class MessageAliases {
  private readonly byKey = new Map<string, string>();
  private readonly byAlias = new Map<string, MessageReference>();
  private readonly retired = new Set<string>();
  constructor(private readonly limit = 4096) {}
  aliasMessage(messageId: string): string {
    return this.alias(messageId, messageId, { kind: "message", messageId });
  }
  aliasTaken({
    key,
    from,
    scopeId,
    message,
  }: Pick<Delivery, "key" | "from" | "scopeId" | "message">): string {
    return this.alias(message.id, key, {
      kind: "taken",
      peer: from,
      scopeId,
      messageId: message.id,
    });
  }
  private alias(id: string, key: string, reference: MessageReference): string {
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
