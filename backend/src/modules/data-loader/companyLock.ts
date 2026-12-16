/**
 * Serializes async operations per companyId within a single process so concurrent
 * HTTP/worker requests for the same tenant never interleave snapshots or writes.
 */
export class CompanyLockManager {
  private readonly tails = new Map<string, Promise<void>>();

  async acquire(companyId: string): Promise<() => void> {
    const previous = this.tails.get(companyId) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(companyId, tail);

    await previous;

    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      releaseCurrent();
      if (this.tails.get(companyId) === tail) {
        this.tails.delete(companyId);
      }
    };
  }
}
