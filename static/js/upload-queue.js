// Serial upload queue for the upload page: sends several files one at a time
// through the existing endpoint and tracks per-file progress and status.
// The queue never touches the DOM or XHR; the page supplies send(item, hooks),
// which performs one request and may call hooks, in any order and even late:
//   progress(percent, text) — the browser is sending this file's bytes
//   processing()            — all bytes sent, the server is chunking/replicating
//   succeed(redirect)       — the server stored the file; redirect links to it
//   fail(message)           — this attempt failed, the queue moves to the next file
//   cancel()                — the request aborted on its own (unexpected)
// send returns { abort() } which cancelAll() uses to stop the live attempt.
// Events from a settled or superseded attempt are ignored, so late XHR events
// cannot corrupt a retry.
(function (root) {
  const formatBytes = (value) => {
    if (value < 1024) return `${Math.round(value)} B`;
    if (value < 1048576) return `${(value / 1024).toFixed(1)} KiB`;
    return `${(value / 1048576).toFixed(1)} MiB`;
  };

  function Queue(send) {
    if (typeof send !== "function") throw new TypeError("Queue(send): send must be a function");
    this.send = send;
    this.items = [];      // one entry per file, in selection order
    this.current = null;  // item with an attempt in flight
    this.running = false;
    this.token = 0;       // per-attempt guard; stale hook calls are ignored
    this.aborter = null;  // abort() of the live attempt
    this.nextId = 0;
    this.onchange = null;  // (item) => void, after every visible item change
    this.onsummary = null; // (summary) => void, when a run has nothing left to do
  }

  Queue.prototype.add = function (files) {
    const added = [];
    for (const file of Array.from(files || [])) {
      this.nextId += 1;
      const item = {
        id: this.nextId,
        file: file,
        name: file.name,
        size: typeof file.size === "number" ? file.size : 0,
        status: "waiting",
        percent: null,
        speedText: "",
        error: "",
        redirect: "",
      };
      this.items.push(item);
      this.emit(item);
    }
    return added;
  };

  Queue.prototype.emit = function (item) {
    if (this.onchange) this.onchange(item);
  };

  // Settling an item releases the queue slot and immediately pulls in the next
  // waiting file, so one failure or completion never stalls the rest.
  Queue.prototype.settle = function (item, status, extra) {
    item.status = status;
    if (extra) Object.assign(item, extra);
    this.emit(item);
    if (this.current === item) {
      this.current = null;
      this.running = false;
      this.aborter = null;
      this.start();
    }
  };

  // Starts the next waiting file if none is in flight. Returns whether one started.
  Queue.prototype.start = function () {
    if (this.running) return false;
    const item = this.items.find((it) => it.status === "waiting");
    if (!item) {
      this.maybeSummary();
      return false;
    }
    this.running = true;
    this.current = item;
    this.token += 1;
    const attempt = this.token;
    const live = () => this.current === item && this.token === attempt;
    item.status = "uploading";
    item.percent = null;
    item.speedText = "";
    item.error = "";
    this.emit(item);
    const hooks = {
      progress: (percent, text) => {
        if (!live() || item.status !== "uploading") return;
        item.percent = percent;
        item.speedText = text || "";
        this.emit(item);
      },
      processing: () => {
        if (!live() || item.status !== "uploading") return;
        item.status = "processing";
        item.percent = 100;
        item.speedText = "";
        this.emit(item);
      },
      succeed: (redirect) => {
        if (!live() || item.status === "done") return;
        this.settle(item, "done", { redirect: redirect || "" });
      },
      fail: (message) => {
        if (!live() || item.status === "done") return;
        this.settle(item, "failed", { error: message || "Upload failed." });
      },
      cancel: () => {
        if (!live() || item.status === "done") return;
        this.settle(item, "cancelled", { error: "Transfer stopped before the server confirmed the file." });
      },
    };
    let aborter = null;
    try {
      aborter = this.send(item, hooks);
    } catch (err) {
      this.settle(item, "failed", { error: "Could not start the upload. Please try again." });
      return true;
    }
    // send() may settle synchronously (immediate errors, mocks); only remember
    // the aborter while this attempt is still the live one.
    if (live() && aborter && typeof aborter.abort === "function") this.aborter = aborter.abort;
    return true;
  };

  // Cancels the in-flight transfer and skips every still-waiting file. Refused
  // while the server is processing the current file: an abort cannot undo work
  // the server has already begun (same rule as the single-file flow).
  Queue.prototype.cancelAll = function () {
    const item = this.current;
    if (item && item.status !== "uploading") return false;
    let touched = false;
    if (item) {
      this.token += 1; // invalidate the attempt before aborting
      const aborter = this.aborter;
      this.current = null;
      this.running = false;
      this.aborter = null;
      item.status = "cancelled";
      item.error = "Cancelled before the browser finished sending.";
      this.emit(item);
      if (aborter) aborter();
      touched = true;
    }
    for (const it of this.items) {
      if (it.status === "waiting") {
        it.status = "cancelled";
        it.error = "Skipped because an earlier upload was cancelled.";
        this.emit(it);
        touched = true;
      }
    }
    if (touched) this.maybeSummary();
    return touched;
  };

  // Puts one failed or cancelled file back in the queue, keeping its position.
  Queue.prototype.retry = function (id) {
    const item = this.items.find((it) => it.id === id && (it.status === "failed" || it.status === "cancelled"));
    if (!item) return false;
    item.status = "waiting";
    item.error = "";
    item.percent = null;
    item.speedText = "";
    this.emit(item);
    return true;
  };

  Queue.prototype.retryAll = function () {
    let count = 0;
    for (const it of this.items) {
      if (it.status === "failed" || it.status === "cancelled") {
        this.retry(it.id);
        count += 1;
      }
    }
    return count;
  };

  Queue.prototype.maybeSummary = function () {
    if (!this.items.length || this.running) return;
    const pending = this.items.some((it) => it.status !== "done" && it.status !== "failed" && it.status !== "cancelled");
    if (pending) return;
    const summary = { total: this.items.length, done: 0, failed: 0, cancelled: 0, links: [] };
    for (const it of this.items) {
      if (it.status === "done") {
        summary.done += 1;
        if (it.redirect) summary.links.push({ id: it.id, name: it.name, redirect: it.redirect });
      } else if (it.status === "failed") summary.failed += 1;
      else if (it.status === "cancelled") summary.cancelled += 1;
    }
    if (this.onsummary) this.onsummary(summary);
  };

  const api = { Queue, formatBytes };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.BSUploadQueue = api;
})(typeof window !== "undefined" ? window : globalThis);