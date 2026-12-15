type Listener = () => void;

class ExternalValueStore<T> {
  private value: T;
  private listeners = new Set<Listener>();

  constructor(initial: T) {
    this.value = initial;
  }

  get = (): T => this.value;

  set = (next: T): void => {
    if (Object.is(this.value, next)) return;
    this.value = next;
    for (const l of this.listeners) l();
  };

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

class TickBus {
  private seq = 0;
  private listeners = new Set<Listener>();

  get = (): number => this.seq;

  bump = (): void => {
    if (this.listeners.size === 0) return;
    this.seq = (this.seq + 1) & 0x7fffffff;
    for (const l of this.listeners) l();
  };

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

export const zoomReadoutStore = new ExternalValueStore<string>("0.28");
export const replayClockStore = new ExternalValueStore<string>("ライブ監視中");
export const arrivalTickStore = new TickBus();
