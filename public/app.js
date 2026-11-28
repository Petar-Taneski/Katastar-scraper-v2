"use strict";

const $ = (id) => document.getElementById(id);
let pendingInput = null; // body sent to /api/preview, reused to start the job
let requestDelayMs = 400;

const STATUS_LABELS = {
  queued: "Чека на ред",
  running: "Се пребарува",
  waiting: "Порталот не одговара",
  paused: "Паузирано",
  done: "Завршено",
  blocked: "Одбиено од порталот",
};
const MATCH_LABELS = { corrected: "поправено", ambiguous: "повеќе можни", notfound: "не е пронајдена" };

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: options.body ? { "Content-Type": "application/json" } : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Грешка ${res.status}`);
  return data;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const c of children) node.append(c);
  return node;
}

function showError(msg) {
  $("input-error").textContent = msg;
  $("input-error").hidden = !msg;
}

// ---------- Input ----------

$("pick-file").addEventListener("click", () => $("file").click());

$("file").addEventListener("change", async () => {
  const file = $("file").files[0];
  if (!file) return;
  const buf = await file.arrayBuffer();
  let binary = "";
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  pendingInput = { filename: file.name, contentBase64: btoa(binary) };
  $("file-name").textContent = file.name;
  $("text").value = "";
  if (!$("job-name").value) $("job-name").value = file.name.replace(/\.[^.]+$/, "");
  $("file").value = "";
  preview();
});

$("text").addEventListener("input", () => {
  $("file-name").textContent = "";
  pendingInput = null;
  $("preview").hidden = true;
});

$("preview-btn").addEventListener("click", () => {
  if (!pendingInput || $("text").value.trim()) pendingInput = { text: $("text").value };
  preview();
});

$("cancel-preview").addEventListener("click", () => {
  $("preview").hidden = true;
});

async function preview() {
  showError("");
  $("preview").hidden = true;
  if (!pendingInput || (pendingInput.text !== undefined && !pendingInput.text.trim())) {
    showError("Внеси текст или вчитај датотека.");
    return;
  }
  $("preview-btn").disabled = true;
  try {
    const data = await api("/api/preview", { method: "POST", body: JSON.stringify(pendingInput) });
    renderPreview(data);
  } catch (err) {
    showError(err.message);
  } finally {
    $("preview-btn").disabled = false;
  }
}

function renderPreview(data) {
  const { items, duplicates, skipped } = data;
  if (!items.length) {
    showError("Не се пронајдени парцели во внесеното.");
    return;
  }
  // Group by typed KO + department.
  const groups = new Map();
  for (const it of items) {
    const key = `${it.inputKo}\u0000${it.inputDept}`;
    if (!groups.has(key)) groups.set(key, { it, targets: new Set(), count: 0, parcels: [] });
    const g = groups.get(key);
    g.count++;
    if (!g.parcels.includes(it.parcel)) g.parcels.push(it.parcel);
    if (it.municipalityName) g.targets.add(`${it.municipalityName} (кат. одд. ${it.departmentName})`);
  }
  const flagged = items.filter((it) => it.match !== "exact").length;
  const pending = items.filter((it) => it.state === "pending").length;
  const minutes = Math.max(1, Math.round((pending * 3 * (requestDelayMs + 250)) / 60000));

  const summary = [`${items.length} парцели`];
  if (flagged) summary.push(`${flagged} за проверка (ќе бидат најгоре во Excel, со портокалова рамка)`);
  if (duplicates) summary.push(`${duplicates} дупликати отстранети`);
  summary.push(`приближно ${minutes} мин`);
  $("preview-summary").textContent = summary.join(" · ");

  const tbody = $("preview-rows");
  tbody.replaceChildren();
  const sorted = [...groups.values()].sort((a, b) => (a.it.match === "exact") - (b.it.match === "exact"));
  for (const g of sorted) {
    const typed = [g.it.inputKo, g.it.inputDept].filter(Boolean).join(", ");
    const found = el("td", {}, g.targets.size ? [...g.targets].join(" / ") : "—");
    if (g.it.match !== "exact") {
      found.append(el("span", { className: `badge ${g.it.match}`, textContent: MATCH_LABELS[g.it.match] }));
    }
    const tr = el("tr", { className: g.it.match === "exact" ? "" : "flag", title: g.it.matchNote || "" },
      el("td", { textContent: typed }), found,
      el("td", { className: "parcels small", textContent: g.parcels.join(", ") }),
      el("td", { className: "num", textContent: String(g.count) }));
    tbody.append(tr);
  }

  $("skipped-box").hidden = !skipped.length;
  $("skipped-title").textContent = `${skipped.length} прескокнати делови (не се број на парцела)`;
  $("skipped-list").replaceChildren(...skipped.map((s) => el("li", { textContent: `${s.where}: „${s.text}“ – ${s.reason}` })));
  $("preview").hidden = false;
}

$("start-btn").addEventListener("click", async () => {
  if (!pendingInput) return;
  $("start-btn").disabled = true;
  try {
    await api("/api/jobs", { method: "POST", body: JSON.stringify({ ...pendingInput, name: $("job-name").value }) });
    $("preview").hidden = true;
    $("text").value = "";
    $("job-name").value = "";
    $("file-name").textContent = "";
    pendingInput = null;
    refreshJobs();
  } catch (err) {
    showError(err.message);
  } finally {
    $("start-btn").disabled = false;
  }
});

// ---------- Jobs ----------

function renderJob(job) {
  const node = $("job-template").content.firstElementChild.cloneNode(true);
  const c = job.counts;
  const finished = c.total - c.pending;
  node.querySelector(".job-name").textContent = job.name;
  node.querySelector(".job-date").textContent = new Date(job.createdAt).toLocaleString("mk-MK");
  const chip = node.querySelector(".job-status");
  chip.textContent = STATUS_LABELS[job.status] || job.status;
  chip.classList.add(job.status);
  node.querySelector(".bar-fill").style.width = `${c.total ? (finished / c.total) * 100 : 0}%`;

  const parts = [`${finished} / ${c.total} пребарани`, `${c.done} пронајдени`];
  if (c.notfound) parts.push(`${c.notfound} не постојат`);
  if (c.ko_notfound) parts.push(`${c.ko_notfound} со непозната кат. општина`);
  if (c.failed) parts.push(`${c.failed} неуспешни`);
  if (c.flagged) parts.push(`${c.flagged} за проверка`);
  if (c.guesses) parts.push(`${c.guesses} предлози за ${c.guessedParcels} непостоечки парцели (најгоре во Excel, со портокалова позадина)`);
  if (c.pending && ["running", "queued", "waiting"].includes(job.status)) {
    parts.push(`уште ~${Math.max(1, Math.round((c.pending * 3 * (requestDelayMs + 250)) / 60000))} мин`);
  }
  node.querySelector(".job-counts").textContent = parts.join(" · ");
  node.querySelector(".job-note").textContent = job.statusNote;

  const active = ["running", "queued", "waiting"].includes(job.status);
  const show = {
    pause: active,
    resume: !active && c.pending > 0,
    "retry-failed": !active && c.failed > 0,
    excel: finished > 0,
    delete: true,
  };
  for (const btn of node.querySelectorAll("[data-act]")) {
    const act = btn.dataset.act;
    btn.hidden = !show[act];
    if (act === "excel") {
      btn.href = `/api/jobs/${job.id}/excel`;
      btn.textContent = job.status === "done" ? "Преземи Excel" : "Преземи досегашно (Excel)";
      continue;
    }
    btn.addEventListener("click", () => jobAction(job, act));
  }
  return node;
}

async function jobAction(job, act) {
  try {
    if (act === "delete") {
      if (!confirm(`Да се избрише „${job.name}“ заедно со сите резултати?`)) return;
      await api(`/api/jobs/${job.id}`, { method: "DELETE" });
    } else {
      await api(`/api/jobs/${job.id}/${act}`, { method: "POST" });
    }
  } catch (err) {
    alert(err.message);
  }
  refreshJobs();
}

let lastJobsJson = "";
async function refreshJobs() {
  try {
    const list = await api("/api/jobs");
    const json = JSON.stringify(list);
    if (json === lastJobsJson) return;
    lastJobsJson = json;
    const box = $("jobs");
    box.replaceChildren(...(list.length ? list.map(renderJob) : [el("p", { className: "muted", textContent: "Нема листи." })]));
  } catch {
    /* server restarting; try again on next tick */
  }
}

async function init() {
  try {
    const info = await api("/api/info");
    requestDelayMs = info.requestDelayMs;
    $("server-info").textContent = `Адреса: ${info.addresses[0]}`;
  } catch {
    /* ignore */
  }
  refreshJobs();
  setInterval(refreshJobs, 2000);
}
init();
