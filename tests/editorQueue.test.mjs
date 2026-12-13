import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorQueue, QueueCancelled } from "../src/editorQueue.ts";

test("cancelling a queued editor request never interrupts its owner or dispatches later", async () => {
  const queue = new EditorQueue(), calls = [], cancelled = [], states = [];
  const blocker = Promise.withResolvers();
  const track = id => { cancelled.push(id); return Promise.resolve(); };
  const a = queue.submit(id => { calls.push(id); return blocker.promise; }, track, x => states.push(x));
  const b = queue.submit(async id => calls.push(id), track, x => states.push(x));
  const c = queue.submit(async id => calls.push(id), track, x => states.push(x));
  await b.cancel();
  await assert.rejects(b.promise, QueueCancelled);
  assert.deepEqual(cancelled, []);
  assert.deepEqual(calls, [a.id]);
  await a.cancel();
  blocker.resolve();
  await c.promise;
  await a.cancel();
  assert.deepEqual(cancelled, [a.id]);
  assert.deepEqual(calls, [a.id, c.id]);
  assert.deepEqual(states, [false, true, true, false]);
});
