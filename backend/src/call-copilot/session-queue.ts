/** Runs the work of one key (a call) one piece at a time, in the order it was added; different keys run side by side. */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    // One piece failing never stops the ones behind it.
    const result = (this.tails.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    const tail = result.catch(() => undefined).finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    this.tails.set(key, tail);
    return result;
  }

  /** Resolves once everything added for this key so far (and while waiting) has finished. */
  async idle(key: string): Promise<void> {
    while (this.tails.has(key)) await this.tails.get(key);
  }
}
