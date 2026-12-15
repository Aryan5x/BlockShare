// Exercise the real page script (static/js/app.js) with several selected files:
// serial queue, per-file rows, cancel, retry, and the end-of-run summary.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const script = fs.readFileSync(path.join(__dirname, "../static/js/app.js"), "utf8");

class Element {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase(); this.children = []; this.listeners = {};
    this.attrs = {}; this.style = {}; this.dataset = {}; this.disabled = false;
    this._text = ""; this.files = []; this.value = ""; this.hidden = false;
    this._classes = new Set();
    this.classList = {
      add: (...cs) => cs.forEach((c) => this._classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
      toggle: (c, on) => {
        const want = on === undefined ? !this._classes.has(c) : !!on;
        if (want) this._classes.add(c); else this._classes.delete(c);
        return want;
      },
      contains: (c) => this._classes.has(c),
    };
  }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this._classes].join(" "); }
  // Like a real DOM node: assigning textContent replaces all children.
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text; }
  appendChild(el) { this.children.push(el); return el; }
  append(...els) { this.children.push(...els); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  fire(t, values = {}) { for (const fn of this.listeners[t] || []) fn({ preventDefault() {}, ...values }); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  querySelector() { return null; }
}

function page(files) {
  const ids = Object.fromEntries(["upload-form", "dropzone", "drop-label", "progress-bar",
    "upload-progress", "upload-metrics", "upload-status", "upload-list", "upload-summary"]
    .map((id) => [id, new Element()]));
  const input = new Element("input"); input.files = files;
  const submit = new Element("button"), browse = new Element("button"), comment = new Element("input");
  const csrf = new Element("input"); csrf.value = "csrftoken-value"; comment.value = "batch";
  const form = ids["upload-form"];
  form.action = "/upload/"; form.dataset.mode = "conventional";
  form.querySelector = (selector) => ({
    "input[type=file]": input, "button[type=submit]": submit,
    "input[name=comment]": comment, "input[name=csrfmiddlewaretoken]": csrf,
  }[selector]);
  ids.dropzone.querySelector = () => browse;
  const requests = [];
  class XHR {
    constructor() { this.upload = {}; requests.push(this); }
    open() {} setRequestHeader() {}
    send(body) { this.body = body; }
    abort() { this.aborted = true; this.onabort?.(); }
  }
  const created = [];
  const document = { documentElement: new Element(), addEventListener() {},
    querySelectorAll: () => [], querySelector: () => null,
    createElement: (tag) => { const el = new Element(tag); created.push(el); return el; },
    getElementById: (id) => ids[id] || null };
  const window = { addEventListener() {}, location: "unchanged",
    BSUploadProgress: require("../static/js/upload-progress.js"),
    BSUploadQueue: require("../static/js/upload-queue.js") };
  vm.runInNewContext(script, { window, document, navigator: { onLine: true },
    XMLHttpRequest: XHR, performance: { now: () => 1000 },
    FormData: class { constructor() { this.entries = []; }
      append(k, v) { this.entries.push([k, v]); }
      get(k) { const hit = this.entries.find(([key]) => key === k); return hit ? hit[1] : null; } } });
  const row = (id) => ids["upload-list"].children.find((el) => el.dataset.id === String(id));
  return { ...ids, form, input, submit, browse, comment, requests, window, created, row,
    status: ids["upload-status"], metrics: ids["upload-metrics"], bar: ids["progress-bar"] };
}

const FILES = [{ name: "a.txt", size: 11 }, { name: "b.txt", size: 22 }, { name: "c.txt", size: 33 }];

test("several files are sent one at a time, in order, with their own rows", () => {
  const p = page(FILES.slice());
  p.form.fire("submit");
  // one row per file, in selection order, only the first request in flight
  assert.equal(p.requests.length, 1);
  assert.deepEqual(p["upload-list"].children.map((r) => r.dataset.name), ["a.txt", "b.txt", "c.txt"]);
  assert.equal(p.requests[0].body.get("file").name, "a.txt");
  assert.equal(p.requests[0].body.get("comment"), "batch");
  assert.equal(p.input.disabled, true);                  // fields locked while the run is active
  assert.equal(p.submit.textContent, "Cancel Upload");
  // browser progress of file 1 drives its own row and the global bar
  p.requests[0].upload.onprogress({ loaded: 55, total: 110, lengthComputable: true });
  assert.equal(p.row(1).children[3].children[0].style.width, "50%");
  assert.equal(p.bar.style.width, "50%");
  // file 1 processed and stored -> file 2 starts immediately
  p.requests[0].upload.onload();
  p.requests[0].status = 200;
  p.requests[0].responseText = JSON.stringify({ ok: true, redirect: "/files/1/" });
  p.requests[0].onload();
  assert.match(p.row(1).children[2].className, /done/);
  assert.equal(p.requests.length, 2);
  assert.equal(p.requests[1].body.get("file").name, "b.txt");
  p.requests[1].status = 200;
  p.requests[1].responseText = JSON.stringify({ ok: true, redirect: "/files/2/" });
  p.requests[1].onload();
  p.requests[2].status = 200;
  p.requests[2].responseText = JSON.stringify({ ok: true, redirect: "/files/3/" });
  p.requests[2].onload();
  // run finished: controls released, summary lists links to all three files
  assert.equal(p.requests.length, 3);
  assert.equal(p.input.disabled, false);
  assert.equal(p.submit.textContent, "Start Upload");
  assert.match(p.status.textContent, /Uploaded 3 of 3/);
  const links = p["upload-summary"].children.filter((el) => el.tagName === "A");
  assert.deepEqual(links.map((a) => [a.textContent, a.getAttribute("href")]),
    [["a.txt", "/files/1/"], ["b.txt", "/files/2/"], ["c.txt", "/files/3/"]]);
  assert.equal(p.window.location, "unchanged");          // no redirect in multi mode
});

test("a failed file is reported on its row and the rest continue", () => {
  const p = page(FILES.slice());
  p.form.fire("submit");
  p.requests[0].status = 400;
  p.requests[0].responseText = JSON.stringify({ error: "file too large" });
  p.requests[0].onload();
  assert.match(p.row(1).children[2].className, /failed/);
  assert.match(p.row(1).children[2].textContent, /file too large/);
  assert.equal(p.requests.length, 2);                    // b.txt started right away
  p.requests[1].status = 200;
  p.requests[1].responseText = JSON.stringify({ ok: true, redirect: "/files/2/" });
  p.requests[1].onload();
  p.requests[2].status = 200;
  p.requests[2].responseText = JSON.stringify({ ok: true, redirect: "/files/3/" });
  p.requests[2].onload();
  assert.match(p.status.textContent, /1 failed/);
  assert.equal(p.row(1).children[4].hidden, false);     // retry offered for the failed file
  assert.equal(p.row(2).children[4].hidden, true);      // done files have no retry
});

test("cancel stops the in-flight file, skips the rest and reports it", () => {
  const p = page(FILES.slice());
  p.form.fire("submit");
  p.submit.fire("click");
  assert.equal(p.requests[0].aborted, true);
  assert.equal(p.requests.length, 1);                   // no further files are sent
  assert.match(p.row(1).children[2].className, /cancelled/);
  assert.match(p.row(2).children[2].className, /cancelled/);
  assert.match(p.row(3).children[2].className, /cancelled/);
  assert.equal(p.input.disabled, false);
  assert.equal(p.submit.textContent, "Start Upload");
  assert.match(p.status.textContent, /Cancelled/);
  // late events from the aborted request cannot change anything
  p.requests[0].status = 200;
  p.requests[0].responseText = JSON.stringify({ ok: true, redirect: "/wrong/" });
  p.requests[0].onload();
  assert.match(p.row(1).children[2].className, /cancelled/);
  assert.equal(p.window.location, "unchanged");
});

test("retry re-sends only the failed file and late events stay ignored", () => {
  const p = page(FILES.slice());
  p.form.fire("submit");
  p.requests[0].status = 400;
  p.requests[0].responseText = JSON.stringify({ error: "server hiccup" });
  p.requests[0].onload();
  p.requests[1].status = 200;
  p.requests[1].responseText = JSON.stringify({ ok: true, redirect: "/files/2/" });
  p.requests[1].onload();
  p.requests[2].status = 200;
  p.requests[2].responseText = JSON.stringify({ ok: true, redirect: "/files/3/" });
  p.requests[2].onload();
  p.row(1).children[4].fire("click");                   // retry a.txt
  assert.equal(p.requests.length, 4);
  assert.equal(p.requests[3].body.get("file").name, "a.txt");
  // the old attempt answers far too late: it must not touch the fresh one
  p.requests[0].status = 200;
  p.requests[0].responseText = JSON.stringify({ ok: true, redirect: "/wrong/" });
  p.requests[0].onload();
  assert.match(p.row(1).children[2].className, /uploading|processing/);
  p.requests[3].status = 200;
  p.requests[3].responseText = JSON.stringify({ ok: true, redirect: "/files/1/" });
  p.requests[3].onload();
  assert.match(p.row(1).children[2].className, /done/);
  assert.match(p.status.textContent, /Uploaded 3 of 3/);
});

test("submitting again while a multi run is active is ignored", () => {
  const p = page(FILES.slice());
  p.form.fire("submit");
  p.form.fire("submit");
  assert.equal(p.requests.length, 1);
  p.dropzone.fire("drop", { dataTransfer: { files: [{ name: "other.txt", size: 5 }] } });
  assert.equal(p.requests.length, 1);
  assert.equal(p.row(1).dataset.name, "a.txt");
});

test("resubmitting the same selection retries only unfinished files", () => {
  const p = page(FILES.slice());
  p.form.fire("submit");
  p.requests[0].status = 400;
  p.requests[0].responseText = JSON.stringify({ error: "server hiccup" });
  p.requests[0].onload();
  p.requests[1].status = 200;
  p.requests[1].responseText = JSON.stringify({ ok: true, redirect: "/files/2/" });
  p.requests[1].onload();
  p.requests[2].status = 200;
  p.requests[2].responseText = JSON.stringify({ ok: true, redirect: "/files/3/" });
  p.requests[2].onload();
  // Start Upload again with the same three files still selected
  p.form.fire("submit");
  assert.equal(p.requests.length, 4);
  assert.equal(p.requests[3].body.get("file").name, "a.txt");   // only the failed file
  p.requests[3].status = 200;
  p.requests[3].responseText = JSON.stringify({ ok: true, redirect: "/files/1/" });
  p.requests[3].onload();
  assert.match(p.row(1).children[2].className, /done/);
  assert.match(p.status.textContent, /Uploaded 3 of 3/);
});

test("picking fresh files starts a new batch instead of retrying the old one", () => {
  const p = page(FILES.slice());
  p.form.fire("submit");
  p.requests[0].status = 400;
  p.requests[0].responseText = JSON.stringify({ error: "nope" });
  p.requests[0].onload();
  p.requests[1].status = 200;
  p.requests[1].responseText = JSON.stringify({ ok: true, redirect: "/files/2/" });
  p.requests[1].onload();
  p.requests[2].status = 200;
  p.requests[2].responseText = JSON.stringify({ ok: true, redirect: "/files/3/" });
  p.requests[2].onload();
  p.input.files = [{ name: "new.txt", size: 9 }, { name: "other.txt", size: 8 }];
  p.form.fire("submit");
  assert.equal(p.requests.length, 4);
  assert.equal(p.requests[3].body.get("file").name, "new.txt");
  assert.deepEqual(p["upload-list"].children.map((r) => r.dataset.name), ["new.txt", "other.txt"]);
});