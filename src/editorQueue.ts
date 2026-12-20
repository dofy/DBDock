// One queue per editor session. Waiting jobs have not reached the database.
export class QueueCancelled extends Error {}
export type QueryJob = { id: string; cancel: () => Promise<void> };

export class EditorQueue {
  private active = false;
  private waiting: Array<{ start: () => void; onPosition?: (position: number) => void }> = [];

  private notifyPositions() {
    this.waiting.forEach((entry, index) => entry.onPosition?.(index + 1));
  }

  submit<T>(
    run: (id: string) => Promise<T>,
    stop: (id: string) => Promise<void>,
    status: (queued: boolean) => void,
    onPosition?: (position: number) => void,
  ) {
    const id = crypto.randomUUID();
    let phase: "waiting" | "active" | "done" = "waiting";
    let entry: { start: () => void; onPosition?: (position: number) => void };
    let abandon: () => void;
    const promise = new Promise<T>((resolve, reject) => {
      abandon = () => reject(new QueueCancelled());
      const start = () => {
        phase = "active";
        this.active = true;
        status(false);
        onPosition?.(0);
        this.notifyPositions();
        const finish = () => {
          phase = "done";
          this.active = false;
          this.waiting.shift()?.start();
        };
        void (async () => run(id))().then(
          value => { finish(); resolve(value); },
          error => { finish(); reject(error); },
        );
      };
      entry = { start, onPosition };
      if (this.active) {
        this.waiting.push(entry);
        status(true);
        onPosition?.(this.waiting.length);
      } else start();
    });
    const cancel = async () => {
      if (phase === "waiting") {
        const index = this.waiting.indexOf(entry);
        if (index >= 0) this.waiting.splice(index, 1);
        phase = "done";
        onPosition?.(0);
        this.notifyPositions();
        abandon();
      } else if (phase === "active") await stop(id);
    };
    return { id, promise, cancel };
  }
}
