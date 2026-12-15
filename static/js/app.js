// BlockShare front-end helpers: theme, navigation, page filter, tabs, charts,
// drag & drop upload with progress, confirmations.
(function () {
  const root = document.documentElement;

  // ---------------------------------------------------------------- theme
  const BS = (window.BS = window.BS || {});
  BS.palette = ["#6366f1", "#14b8a6", "#f59e0b", "#a855f7", "#ec4899", "#0ea5e9", "#64748b"];
  BS.isDark = () => root.getAttribute("data-theme") === "dark";
  BS.css = (name) => getComputedStyle(root).getPropertyValue(name).trim();

  const syncThemeColor = () => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", BS.isDark() ? "#0d1324" : "#ffffff");
  };
  document.addEventListener("bs:theme", syncThemeColor);
  const setTheme = (t) => {
    root.setAttribute("data-theme", t);
    try { localStorage.setItem("bs-theme", t); } catch (e) { /* storage blocked */ }
    document.dispatchEvent(new CustomEvent("bs:theme", { detail: t }));
  };
  document.querySelectorAll("[data-theme-toggle]").forEach((b) =>
    b.addEventListener("click", () => setTheme(BS.isDark() ? "light" : "dark"))
  );
  // follow the OS setting until the user picks a theme explicitly
  if (window.matchMedia) {
    matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", (e) => {
      let saved = null;
      try { saved = localStorage.getItem("bs-theme"); } catch (err) { /* ignore */ }
      if (!saved) {
        root.setAttribute("data-theme", e.matches ? "dark" : "light");
        document.dispatchEvent(new CustomEvent("bs:theme"));
      }
    });
  }

  // Charts are (re)built from a factory so they pick up theme colours on toggle.
  const charts = [];
  const applyChartDefaults = () => {
    if (!window.Chart) return;
    const d = window.Chart.defaults;
    d.color = BS.css("--muted");
    d.borderColor = BS.css("--line");
    d.font.family = "Inter, system-ui, sans-serif";
    d.font.size = 12;
    d.plugins.legend.labels.usePointStyle = true;
    d.plugins.legend.labels.boxWidth = 8;
    d.plugins.legend.labels.boxHeight = 8;
    d.plugins.legend.labels.padding = 14;
    d.plugins.tooltip.backgroundColor = BS.isDark() ? "#e2e8f0" : "#0f172a";
    d.plugins.tooltip.titleColor = BS.isDark() ? "#0f172a" : "#fff";
    d.plugins.tooltip.bodyColor = BS.isDark() ? "#1e293b" : "#e2e8f0";
    d.plugins.tooltip.padding = 10;
    d.plugins.tooltip.cornerRadius = 8;
    d.plugins.tooltip.boxPadding = 4;
  };
  BS.chart = (canvas, factory) => {
    if (!canvas || !window.Chart) return null;
    applyChartDefaults();
    const entry = { canvas, factory, chart: new window.Chart(canvas, factory()) };
    charts.push(entry);
    return entry.chart;
  };
  document.addEventListener("bs:theme", () => {
    applyChartDefaults();
    charts.forEach((e) => { e.chart.destroy(); e.chart = new window.Chart(e.canvas, e.factory()); });
  });

  // ---------------------------------------------------------------- toast
  let toastEl, toastTimer;
  BS.toast = (msg) => {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "toast";
      toastEl.setAttribute("role", "status");
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 1600);
  };

  // ---------------------------------------------------------------- PWA
  const swMeta = document.querySelector('meta[name="bs-sw"]');
  if ("serviceWorker" in navigator && swMeta && window.isSecureContext) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register(swMeta.content, { scope: "/" }).catch((err) => console.warn("Service worker:", err));
    });
  }
  let installEvent = null;
  const installButtons = document.querySelectorAll("[data-install]");
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installEvent = e;
    installButtons.forEach((b) => (b.hidden = false));
  });
  installButtons.forEach((b) =>
    b.addEventListener("click", async () => {
      if (!installEvent) return;
      installEvent.prompt();
      await installEvent.userChoice;
      installEvent = null;
      installButtons.forEach((x) => (x.hidden = true));
    })
  );
  window.addEventListener("appinstalled", () => {
    installButtons.forEach((b) => (b.hidden = true));
    BS.toast("BlockShare installed");
  });
  const syncOnline = (announce) => {
    root.classList.toggle("is-offline", !navigator.onLine);
    if (announce) BS.toast(navigator.onLine ? "Back online" : "You're offline");
  };
  window.addEventListener("online", () => syncOnline(true));
  window.addEventListener("offline", () => syncOnline(true));
  syncOnline(false);

  // ---------------------------------------------------------------- sidebar (mobile)
  const sidebar = document.querySelector(".sidebar");
  const scrim = document.querySelector(".scrim");
  const toggleMenu = (open) => {
    if (!sidebar) return;
    const on = open === undefined ? !sidebar.classList.contains("open") : open;
    sidebar.classList.toggle("open", on);
    scrim && scrim.classList.toggle("show", on);
  };
  document.querySelectorAll("[data-menu]").forEach((b) => b.addEventListener("click", () => toggleMenu()));
  scrim && scrim.addEventListener("click", () => toggleMenu(false));

  document.querySelectorAll("form[data-confirm]").forEach((f) =>
    f.addEventListener("submit", (e) => {
      if (!confirm(f.dataset.confirm)) e.preventDefault();
    })
  );

  // copy-to-clipboard for hashes / addresses
  document.querySelectorAll("[data-copy]").forEach((el) => {
    el.classList.add("copyable");
    el.title = "Click to copy";
    el.addEventListener("click", () => {
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(el.dataset.copy).then(() => BS.toast("Copied to clipboard"));
    });
  });

  // ---------------------------------------------------------------- page filter + tabs
  const dataRows = () =>
    Array.from(document.querySelectorAll(".content table tbody tr")).filter(
      (tr) => !(tr.children.length === 1 && tr.children[0].hasAttribute("colspan"))
    );
  const search = document.getElementById("page-search");
  if (search) {
    const apply = () => {
      const q = search.value.trim().toLowerCase();
      dataRows().forEach((tr) =>
        tr.classList.toggle("is-search-hidden", !!q && !tr.textContent.toLowerCase().includes(q))
      );
    };
    search.addEventListener("input", apply);
    document.addEventListener("keydown", (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
      if (e.key === "/" && !typing) { e.preventDefault(); search.focus(); }
      if (e.key === "Escape" && document.activeElement === search) { search.value = ""; apply(); search.blur(); }
    });
  }

  document.querySelectorAll("[data-tabs]").forEach((tabs) => {
    const target = document.getElementById(tabs.dataset.tabs);
    if (!target) return;
    const rows = Array.from(target.querySelectorAll("tbody tr[data-group]"));
    const buttons = Array.from(tabs.querySelectorAll("button[data-filter]"));
    buttons.forEach((b) => {
      const f = b.dataset.filter;
      const n = f === "all" ? rows.length : rows.filter((r) => r.dataset.group === f).length;
      const c = b.querySelector(".count");
      if (c) c.textContent = n;
      if (f !== "all" && n === 0 && b.hasAttribute("data-hide-empty")) b.hidden = true;
      b.addEventListener("click", () => {
        buttons.forEach((x) => x.classList.toggle("active", x === b));
        rows.forEach((r) => r.classList.toggle("is-tab-hidden", f !== "all" && r.dataset.group !== f));
      });
    });
  });

  // ---------------------------------------------------------------- upload
  const form = document.getElementById("upload-form");
  if (!form) return;
  const zone = document.getElementById("dropzone");
  const input = form.querySelector("input[type=file]");
  const label = document.getElementById("drop-label");
  const bar = document.getElementById("progress-bar");
  const progress = document.getElementById("upload-progress");
  const metrics = document.getElementById("upload-metrics");
  const status = document.getElementById("upload-status");
  const button = form.querySelector("button[type=submit]");
  const browse = zone.querySelector("button");
  const comment = form.querySelector("input[name=comment]");
  let activeUpload = null;
  // A multi-file batch lives until the user picks new files: the queue keeps the
  // file objects, so Retry works even after the input is cleared.
  let multiRun = null;
  const list = document.getElementById("upload-list");
  const summaryBox = document.getElementById("upload-summary");
  const setAction = (phase) => {
    button.type = phase === "idle" ? "submit" : "button";
    button.disabled = phase === "processing";
    button.textContent = phase === "sending" ? "Cancel Upload" : phase === "processing" ? "Processing…" : "Start Upload";
    button.classList.toggle("danger", phase === "sending");
    button.classList.toggle("primary", phase !== "sending");
  };

  const setProgress = (pct) => {
    bar.style.width = (pct === null ? 0 : pct) + "%";
    if (pct === null) progress.removeAttribute("aria-valuenow");
    else progress.setAttribute("aria-valuenow", pct);
  };
  const setBusy = (busy) => {
    setAction(busy ? "sending" : "idle");
    input.disabled = busy;
    browse.disabled = busy;
    comment.disabled = busy;
    zone.setAttribute("aria-disabled", String(busy));
    form.setAttribute("aria-busy", String(busy));
  };
  const finish = (message) => {
    activeUpload = null;
    setBusy(false);
    setProgress(0);
    metrics.textContent = "";
    status.textContent = message;
  };
  // busy() covers both upload styles: the single-file transfer and a running batch.
  const busy = () => !!activeUpload || !!(multiRun && multiRun.queue.running);
  button.addEventListener("click", (event) => {
    if (multiRun && multiRun.queue.running) {
      // Cancel the batch: abort the in-flight transfer, skip the files still
      // waiting. Refused while the server is processing, same as the single flow.
      event.preventDefault();
      multiRun.queue.cancelAll();
      return;
    }
    if (!activeUpload || activeUpload.phase !== "sending") return;
    event.preventDefault();
    const xhr = activeUpload.xhr;
    // Invalidate this request first: abort and queued events must not change a retry.
    finish("Transfer cancelled. You can upload the selected file again. If the server already received it, it may still appear in My Files; check there before retrying.");
    xhr.abort();
  });

  const show = () => {
    if (input.files.length) {
      // A finished batch is stale once the user picks something new: drop its rows.
      if (multiRun && !multiRun.queue.running) {
        multiRun = null;
        list.textContent = "";
        summaryBox.hidden = true;
      }
      label.innerHTML = "";
      const name = document.createElement("strong");
      const total = Array.from(input.files).reduce((n, f) => n + (f.size || 0), 0);
      name.textContent = input.files.length > 1 ? `${input.files.length} files selected` : input.files[0].name;
      const size = document.createElement("span");
      size.textContent = `${(total / 1048576).toFixed(2)} MB · ready to upload`;
      label.append(name, size);
      zone.classList.add("has-file");
    }
  };
  zone.addEventListener("click", () => { if (!busy()) input.click(); });
  zone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!busy()) input.click(); }
  });
  input.addEventListener("change", show);
  ["dragenter", "dragover"].forEach((ev) =>
    zone.addEventListener(ev, (e) => { e.preventDefault(); if (!busy()) zone.classList.add("drag"); })
  );
  ["dragleave", "drop"].forEach((ev) =>
    zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove("drag"); })
  );
  zone.addEventListener("drop", (e) => {
    if (!busy() && e.dataTransfer.files.length) {
      input.files = e.dataTransfer.files;
      show();
    }
  });

  // ------------------------------------------------------------- multi-file batch
  // Several selected files are uploaded one at a time through the same endpoint.
  // Each file gets its own row; the global bar mirrors the file being sent.
  const sendQueued = (item, hooks) => {
    // FormData(form) would include every selected file, so build the body per
    // file and copy the CSRF token from the form by hand.
    const body = new FormData();
    const csrf = form.querySelector("input[name=csrfmiddlewaretoken]");
    if (csrf && csrf.value) body.append("csrfmiddlewaretoken", csrf.value);
    body.append("comment", comment.value);
    body.append("file", item.file);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", form.action);
    xhr.setRequestHeader("X-Requested-With", "XMLHttpRequest");
    const started = performance.now();
    let processing = false; // one processing() per attempt, even across events
    const enterProcessing = () => {
      if (processing) return;
      processing = true;
      hooks.processing();
    };
    xhr.upload.onprogress = (ev) => {
      if (processing) return;
      const info = window.BSUploadProgress.describe(ev.loaded, ev.lengthComputable ? ev.total : null,
                                                    performance.now() - started);
      hooks.progress(info.percent, info.text);
      if (info.complete) enterProcessing();
    };
    xhr.upload.onload = enterProcessing;
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch (err) { /* not json */ }
      if (xhr.status === 200 && data.ok) hooks.succeed(data.redirect);
      else hooks.fail("Upload failed: " + (data.error || xhr.statusText));
    };
    xhr.onerror = () => hooks.fail("Network error during upload.");
    xhr.onabort = () => hooks.cancel();
    xhr.send(body);
    return { abort: () => xhr.abort() };
  };

  const buildRow = (item) => {
    const row = document.createElement("div");
    row.className = "upload-row";
    row.dataset.id = String(item.id);
    row.dataset.name = item.name;
    const name = document.createElement("strong");
    name.textContent = item.name;
    const size = document.createElement("span");
    size.className = "upload-size";
    size.textContent = window.BSUploadQueue.formatBytes(item.size);
    const badge = document.createElement("span");
    const track = document.createElement("div");
    track.className = "progress";
    const fill = document.createElement("div");
    track.appendChild(fill);
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn sm";
    retry.textContent = "Retry";
    retry.hidden = true;
    retry.addEventListener("click", () => {
      if (!multiRun || multiRun.queue.running) return;
      if (multiRun.queue.retry(item.id)) {
        summaryBox.hidden = true;
        setBusy(true);
        multiRun.queue.start();
      }
    });
    row.append(name, size, badge, track, retry);
    return { row, badge, fill, retry };
  };

  const renderRow = (item, els) => {
    const labels = { waiting: "waiting", uploading: "uploading", processing: "processing…",
                     done: "done", cancelled: "cancelled" };
    els.badge.className = "upload-badge " + item.status;
    els.badge.textContent = item.status === "failed" ? `failed: ${item.error}` : labels[item.status];
    els.fill.style.width = (item.percent === null ? 0 : item.percent) + "%";
    els.retry.hidden = !(item.status === "failed" || item.status === "cancelled");
  };

  const startMulti = (files) => {
    const queue = new window.BSUploadQueue.Queue(sendQueued);
    const rows = new Map();
    queue.add(files);
    list.textContent = "";
    summaryBox.textContent = "";
    summaryBox.hidden = true;
    for (const item of queue.items) {
      const els = buildRow(item);
      rows.set(item.id, els);
      list.appendChild(els.row);
      renderRow(item, els);
    }
    queue.onchange = (item) => {
      const els = rows.get(item.id);
      if (els) renderRow(item, els);
      if (queue.current === item && (item.status === "uploading" || item.status === "processing")) {
        setAction(item.status === "processing" ? "processing" : "sending");
        setProgress(item.percent);
        metrics.textContent = item.speedText || (item.status === "uploading" ? "Calculating speed…" : "");
        if (item.status === "uploading") {
          status.textContent = item.percent === null ? `Sending ${item.name} to server…`
            : `Sending ${item.name} to server… ${item.percent}%`;
        } else {
          status.textContent = `Processing ${item.name}: chunking, hashing, replicating` +
            (form.dataset.mode === "blockchain" ? " and registering on-chain…" : "…");
        }
      }
    };
    queue.onsummary = (summary) => {
      setBusy(false);
      setProgress(0);
      metrics.textContent = "";
      const bits = [`Uploaded ${summary.done} of ${summary.total} file(s)`];
      if (summary.failed) bits.push(`${summary.failed} failed`);
      if (summary.cancelled) bits.push(`${summary.cancelled} cancelled`);
      status.textContent = summary.cancelled && !summary.done && !summary.failed
        ? `Cancelled ${summary.cancelled} of ${summary.total} file(s).`
        : `${bits.join(", ")}. Retry failed rows or pick files again to start over.`;
      summaryBox.textContent = "";
      summaryBox.hidden = false;
      const head = document.createElement("span");
      head.className = "summary-head";
      head.textContent = summary.failed || summary.cancelled
        ? "Uploaded files (failed and cancelled rows can be retried above):"
        : "All files uploaded. Open them:";
      summaryBox.appendChild(head);
      for (const link of summary.links) {
        const a = document.createElement("a");
        a.textContent = link.name;
        a.setAttribute("href", link.redirect);
        summaryBox.appendChild(a);
      }
      if (summary.done === summary.total) input.value = ""; // fully done: nothing to resubmit
    };
    multiRun = { queue, rows };
    setBusy(true);
    setProgress(0);
    status.textContent = `Sending ${queue.items[0].name} to server…`;
    queue.start();
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (activeUpload || button.disabled || (multiRun && multiRun.queue.running)) return;
    if (!input.files.length) {
      status.textContent = "Choose a file first.";
      return;
    }
    if (input.files.length > 1) {
      // Same selection as a finished batch? Retry the unfinished rows instead of
      // re-sending files the server already stored.
      const selection = Array.from(input.files);
      const sameBatch = multiRun && !multiRun.queue.running &&
        multiRun.queue.items.length === selection.length &&
        multiRun.queue.items.every((it) => selection.indexOf(it.file) !== -1);
      if (sameBatch) {
        if (multiRun.queue.retryAll()) {
          summaryBox.hidden = true;
          setBusy(true);
          multiRun.queue.start();
        } else {
          status.textContent = "All selected files are already uploaded.";
        }
      } else {
        startMulti(selection);
      }
      return;
    }
    // Build the body before disabling fields: disabled inputs are omitted by FormData.
    const body = new FormData(form);
    const xhr = new XMLHttpRequest();
    const request = { xhr, phase: "sending" };
    activeUpload = request;
    const current = () => activeUpload === request;
    const started = performance.now();
    const processing = () => {
      if (!current()) return;
      request.phase = "processing";
      setAction("processing");
      setProgress(100);
      metrics.textContent = "";
      status.textContent = "Chunking, hashing, replicating to storage nodes" + (form.dataset.mode === "blockchain" ? " and registering on-chain…" : "…");
    };
    const failed = (message) => {
      if (current()) finish(message);
    };
    setProgress(0);
    metrics.textContent = "Calculating speed…";
    status.textContent = "Sending to server…";
    xhr.open("POST", form.action);
    xhr.setRequestHeader("X-Requested-With", "XMLHttpRequest");
    xhr.upload.onprogress = (ev) => {
      if (!current() || request.phase !== "sending") return;
      const info = window.BSUploadProgress.describe(ev.loaded, ev.lengthComputable ? ev.total : null,
                                                    performance.now() - started);
      setProgress(info.percent);
      metrics.textContent = info.text;
      status.textContent = info.percent === null ? "Sending to server…" : `Sending to server… ${info.percent}%`;
      if (info.complete) processing();
    };
    xhr.upload.onload = processing;
    xhr.onload = () => {
      if (!current()) return;
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch (err) { /* not json */ }
      if (xhr.status === 200 && data.ok) {
        activeUpload = null;
        setAction("processing");
        window.location = data.redirect;
      } else {
        failed("Upload failed: " + (data.error || xhr.statusText));
      }
    };
    xhr.onerror = () => failed("Network error during upload.");
    xhr.onabort = () => failed("Transfer stopped. Check My Files before retrying if the server already received the file.");
    setBusy(true);
    try {
      xhr.send(body);
    } catch (err) {
      failed("Could not start the upload. Please try again.");
    }
  });
})();
