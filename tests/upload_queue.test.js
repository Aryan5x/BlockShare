// Unit tests for the multi-file upload queue (static/js/upload-queue.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { Queue, formatBytes } = require("../static/js/upload-queue.js");

// A send() fake that records every attempt and keeps the hooks so tests can
// settle them like real XHR events would.
function recorder() {
  const calls = [];
  const send = (item, hooks) => {
    calls.push({ item, hooks });
    return { abort() { calls.aborted = (calls.aborted || 0) + 1; } };
  };
  return { calls, send };
}

test("add records files in order and starts them one at a time", () => {
  const { calls, send } = recorder();
  const q = new Queue(send);
  q.add([{ name: "a.txt", size: 10 }, { name: "b.txt", size: 20 }, { name: "c.txt", size: 30 }]);
  assert.equal(q.items.length, 3);
  assert.deepEqual(q.items.map((it) => it.name), ["a.txt", "b.txt", "c.txt"]);
  assert.deepEqual(q.items.map((it) => it.status), ["waiting", "waiting", "waiting"]);
  assert.equal(q.start(), true);
  assert.equal(calls.length, 1);                       // only the first file
  assert.equal(q.items[0].status, "uploading");
  assert.equal(q.items[1].status, "waiting");
  assert.equal(q.start(), false);                      // second start is a no-op mid-flight
  assert.equal(calls.length, 1);
});

test("settling a file immediately starts the next one; all five run in order", () => {
  const { calls, send } = recorder();
  const q = new Queue(send);
  const files = [1, 2, 3, 4, 5].map((n) => ({ name: `f${n}`, size: n * 1024 }));
  q.add(files);
  q.start();
  for (let n = 1; n <= 5; n++) {
    assert.equal(calls[n - 1].item.name, `f${n}`);
    calls[n - 1].hooks.succeed(`/files/${n}/`);
    assert.equal(q.items[n - 1].status, "done");
    assert.equal(q.items[n - 1].redirect, `/files/${n}/`);
  }
  assert.equal(calls.length, 5);
  assert.equal(q.running, false);
});

test("progress and processing update only the current file", () => {
  const { calls, send } = recorder();
  const q = new Queue(send);
  q.add([{ name: "a", size: 100 }, { name: "b", size: 100 }]);
  q.start();
  calls[0].hooks.progress(42, "42% · 1 KiB/s");
  assert.equal(q.items[0].percent, 42);
  assert.equal(q.items[0].speedText, "42% · 1 KiB/s");
  assert.equal(q.items[1].percent, null);
  calls[0].hooks.processing();
  assert.equal(q.items[0].status, "processing");
  assert.equal(q.items[0].percent, 100);
  assert.equal(q.items[0].speedText, "");
  // late progress after the file moved to processing is ignored
  calls[0].hooks.progress(80, "late");
  assert.equal(q.items[0].status, "processing");
});

test("a failed file does not stop the others", () => {
  const { calls, send } = recorder();
  const q = new Queue(send);
  q.add([{ name: "a" }, { name: "b" }, { name: "c" }]);
  q.start();
  calls[0].hooks.fail("Upload failed: too large");
  assert.equal(q.items[0].status, "failed");
  assert.equal(q.items[0].error, "Upload failed: too large");
  assert.equal(calls.length, 2);                        // b started right away
  calls[1].hooks.succeed("/files/b/");
  assert.equal(q.items[1].status, "done");
  assert.equal(calls.length, 3);                         // c started
  calls[2].hooks.succeed("/files/c/");
  assert.deepEqual(q.items.map((it) => it.status), ["failed", "done", "done"]);
});

test("cancel marks the current file cancelled, skips the rest and aborts the request", () => {
  const { calls, send } = recorder();
  const q = new Queue(send);
  q.add([{ name: "a" }, { name: "b" }, { name: "c" }]);
  q.start();
  calls[0].hooks.progress(10, "10%");
  assert.equal(q.cancelAll(), true);
  assert.equal(calls.aborted, 1);
  assert.deepEqual(q.items.map((it) => it.status), ["cancelled", "cancelled", "cancelled"]);
  assert.equal(q.running, false);
  assert.equal(q.current, null);
  // late events from the aborted attempt cannot resurrect it
  calls[0].hooks.progress(90, "late");
  calls[0].hooks.succeed("/wrong/");
  assert.equal(q.items[0].status, "cancelled");
  assert.equal(q.items[0].redirect, "");
});

test("cancel is refused while the server is processing the current file", () => {
  const { calls, send } = recorder();
  const q = new Queue(send);
  q.add([{ name: "a" }, { name: "b" }]);
  q.start();
  calls[0].hooks.processing();
  assert.equal(q.cancelAll(), false);
  assert.equal(calls.aborted, undefined);
  assert.equal(q.items[0].status, "processing");
  assert.equal(q.items[1].status, "waiting");
});

test("cancel with only waiting files (nothing in flight) cancels them all", () => {
  const q = new Queue(recorder().send);
  q.add([{ name: "a" }, { name: "b" }]);
  assert.equal(q.cancelAll(), true);
  assert.deepEqual(q.items.map((it) => it.status), ["cancelled", "cancelled"]);
  assert.equal(q.cancelAll(), false);                   // nothing left to cancel
});

test("retry requeues failed and cancelled files and keeps their list position", () => {
  const { calls, send } = recorder();
  const q = new Queue(send);
  q.add([{ name: "a" }, { name: "b" }, { name: "c" }]);
  q.start();
  calls[0].hooks.succeed("/files/a/");
  calls[1].hooks.fail("boom");
  calls[2].hooks.cancel();
  assert.equal(q.retry(2), true);                      // b by id
  assert.equal(q.items[1].status, "waiting");
  assert.equal(q.items[1].error, "");
  assert.equal(q.retry(1), false);                      // done files cannot be retried
  assert.equal(q.retryAll(), 1);                        // only c is still not uploaded
  q.start();
  // b (index 1) comes first among the waiting files: list position is kept
  assert.equal(calls[3].item.name, "b");
  assert.equal(calls[3].item.id, 2);
});

test("stale events from a superseded attempt cannot corrupt a retry", () => {
  const { calls, send } = recorder();
  const q = new Queue(send);
  q.add([{ name: "a" }]);
  q.start();
  const first = calls[0].hooks;
  first.fail("server error");
  assert.equal(q.items[0].status, "failed");
  q.retry(1);
  q.start();
  first.succeed("/wrong/");                             // too late: attempt 1 is dead
  assert.equal(q.items[0].status, "uploading");
  assert.equal(q.items[0].redirect, "");
  calls[1].hooks.succeed("/right/");
  assert.equal(q.items[0].status, "done");
  assert.equal(q.items[0].redirect, "/right/");
});

test("a send that throws fails the file and the queue continues", () => {
  let throwOnce = true;
  const q = new Queue((item, hooks) => {
    if (throwOnce) { throwOnce = false; throw new Error("no network"); }
    return { abort() {} };
  });
  q.add([{ name: "a" }, { name: "b" }]);
  q.start();
  assert.equal(q.items[0].status, "failed");
  assert.match(q.items[0].error, /Could not start/);
  assert.equal(q.items[1].status, "uploading");         // queue moved on
  assert.equal(q.running, true);
});

test("summary reports done, failed and cancelled counts with links to uploads", () => {
  const { calls, send } = recorder();
  const q = new Queue(send);
  const summaries = [];
  q.onsummary = (s) => summaries.push(s);
  q.add([{ name: "a" }, { name: "b" }, { name: "c" }]);
  q.start();
  assert.equal(summaries.length, 0);                    // nothing finished yet
  calls[0].hooks.succeed("/files/a/");
  assert.equal(summaries.length, 0);                   // b and c still pending
  calls[1].hooks.fail("too large");
  calls[2].hooks.cancel();
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0], {
    total: 3, done: 1, failed: 1, cancelled: 1,
    links: [{ id: 1, name: "a", redirect: "/files/a/" }],
  });
});

test("formatBytes renders B, KiB and MiB", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KiB");
  assert.equal(formatBytes(3 * 1048576), "3.0 MiB");
});