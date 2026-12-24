// What a page draws about its connection — up or down, when the next dial is, whether the node runs
// a newer build — and who is told when one of the three moves.

export interface StatusChange {
  readonly connected?: boolean;
  readonly reconnectAt?: number | null;
  readonly update?: string | null;
}

export class ClientStatus {
  connected = false;
  reconnectAt: number | null = null;
  update: string | null = null;
  readonly #listeners = new Set<() => void>();

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** One write, one notification — and none for a write that changed nothing. */
  set(next: StatusChange): void {
    const {
      connected = this.connected,
      reconnectAt = this.reconnectAt,
      update = this.update,
    } = next;
    const moved =
      connected !== this.connected || reconnectAt !== this.reconnectAt || update !== this.update;
    if (!moved) return;
    this.connected = connected;
    this.reconnectAt = reconnectAt;
    this.update = update;
    for (const listener of this.#listeners) listener();
  }
}
