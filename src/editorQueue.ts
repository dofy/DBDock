// One queue per editor session. Waiting jobs have not reached the database.
export class QueueCancelled extends Error {}
export type QueryJob = { id: string; cancel: () => Promise<void> };

export class EditorQueue {
  private active = false;
  private waiting: Array<() => void> = [];

  submit<T>(run: (id: string) => Promise<T>, stop: (id: string) => Promise<void>, status: (queued: boolean) => void) {
    const id = crypto.randomUUID();
    let phase: "waiting" | "active" | "done" = "waiting";
    let start: () => void;
    let abandon: () => void;
    const promise = new Promise<T>((resolve, reject) => {
      abandon = () => reject(new QueueCancelled());
      start = () => {
        phase = "active";
        this.active = true;
        status(false);
        const finish = () => {
          phase = "done";
          this.active = false;
          this.waiting.shift()?.();
        };
        void (async () => run(id))().then(
          value => { finish(); resolve(value); },
          error => { finish(); reject(error); },
        );
      };
      if (this.active) {
        this.waiting.push(start);
        status(true);
      } else start();
    });
    const cancel = async () => {
      if (phase === "waiting") {
        this.waiting.splice(this.waiting.indexOf(start), 1);
        phase = "done";
        abandon();
      } else if (phase === "active") await stop(id);
    };
    return { id, promise, cancel };
  }
}
