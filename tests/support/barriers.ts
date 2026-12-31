export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

/** Test-only single-settlement promise used to build explicit barriers. */
export function deferred<T = void>(): Deferred<T> {
  let settled = false;
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve(value: T): void {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    },
    reject(error: unknown): void {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    },
  };
}

export interface Gate {
  readonly entered: Promise<void>;
  readonly released: Promise<void>;
  readonly isEntered: boolean;
  readonly isReleased: boolean;
  /** Signals entry and resolves once the test releases the gate. */
  enter(): Promise<void>;
  release(): void;
}

/** Explicit test-only barrier: no timers, no production fault command. */
export function createGate(): Gate {
  const entered = deferred<void>();
  const released = deferred<void>();
  const waiters: (() => void)[] = [];
  let hasEntered = false;
  let hasReleased = false;
  return {
    entered: entered.promise,
    released: released.promise,
    get isEntered(): boolean {
      return hasEntered;
    },
    get isReleased(): boolean {
      return hasReleased;
    },
    enter(): Promise<void> {
      if (!hasEntered) {
        hasEntered = true;
        entered.resolve();
      }
      if (hasReleased) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
    release(): void {
      if (hasReleased) return;
      hasReleased = true;
      released.resolve();
      for (const resolve of waiters.splice(0)) resolve();
    },
  };
}
