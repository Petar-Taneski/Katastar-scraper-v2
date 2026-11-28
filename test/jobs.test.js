import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolated data folder; must be set before config.js is imported.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "katastar-test-"));
process.env.KATASTAR_DATA_DIR = tmp;

const { Portal, PortalUnavailableError } = await import("../src/portal.js");
const { JobManager } = await import("../src/jobs.js");
const { buildWorkbook } = await import("../src/excel.js");
const ExcelJS = (await import("exceljs")).default;

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Fake portal API: parcel 1 exists with certificate 61 (2 owners), parcel 2 does not exist. */
/** `exists` lists "municipalityID/parcel" that exist; by default parcel 1 exists everywhere. */
function fakeFetch({ failFirst = 0, exists = null } = {}) {
  let calls = 0;
  const has = (mun, p) => (exists ? exists.has(`${mun}/${p}`) : p === "1");
  const fn = async (url) => {
    calls++;
    if (calls <= failFirst) return new Response("<html>502</html>", { status: 502 });
    const u = new URL(url);
    const page = (content) => Response.json({ content, last: true, totalElements: content.length });
    if (u.pathname.includes("findByParcelNumber")) {
      const p = u.searchParams.get("parcelNumber");
      const mun = u.pathname.split("/").at(-1);
      return has(mun, p) ? Response.json({ id: 100, parcel: p }) : new Response("", { status: 200 });
    }
    if (u.pathname.includes("parcels/cache")) {
      const mun = u.pathname.split("/").at(-1);
      const prefix = u.searchParams.get("parcel");
      const list = [...(exists || [])]
        .map((k) => k.split(/\/(.*)/s))
        .filter(([m, p]) => m === mun && p.startsWith(prefix))
        .map(([, p]) => ({ id: 101, parcel: p }));
      return Response.json(list);
    }
    if (u.pathname.includes("findParcelParts")) return page([{ propertyCertificate: 61 }, { propertyCertificate: 61 }]);
    if (u.pathname.includes("findRightHolders")) {
      return page([
        { firstAndLastName: "ПЕТРОВСКИ ПЕТАР", city: "БИТОЛА", street: "ШИРОК СОКАК", streetNumber: "1", partOwned: "1/2" },
        { firstAndLastName: "ПЕТРОВСКА АНА", city: "БИТОЛА", street: "ШИРОК СОКАК", streetNumber: "1", partOwned: "1/2" },
      ]);
    }
    return new Response("", { status: 404 });
  };
  fn.calls = () => calls;
  return fn;
}

/** Value a cell shows (the result for formula cells such as links). */
const shown = (cell) => (cell.value && typeof cell.value === "object" && "formula" in cell.value ? cell.value.result : cell.value);

function item(parcel, extra = {}) {
  return {
    key: `2/49/${parcel}`, parcel, inputKo: "ЃАВАТО", inputDept: "БИТОЛА",
    departmentID: 2, municipalityID: 49, departmentName: "БИТОЛА", municipalityName: "ЃАВАТО",
    match: "exact", matchNote: "", state: "pending", certificates: [], attempts: 0, ...extra,
  };
}

async function waitFor(fn, ms = 5000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("portal retries server errors and then succeeds", async () => {
  const fetchImpl = fakeFetch({ failFirst: 2 });
  const portal = new Portal({ delayMs: 0, timeoutMs: 1000, fetchImpl, retryWaitsMs: [1, 1, 1] });
  assert.deepEqual(await portal.findParcel(2, 49, "1"), { id: 100, parcel: "1" });
  assert.equal(fetchImpl.calls(), 3);
});

test("portal gives up after its retries", async () => {
  const portal = new Portal({ delayMs: 0, timeoutMs: 1000, fetchImpl: fakeFetch({ failFirst: 99 }), retryWaitsMs: [1, 1] });
  await assert.rejects(portal.findParcel(2, 49, "1"), PortalUnavailableError);
});

test("job finds owners, marks missing parcels, and writes the old Excel layout", async () => {
  const portal = new Portal({ delayMs: 0, timeoutMs: 1000, fetchImpl: fakeFetch() });
  const jm = new JobManager(portal, () => {});
  const job = jm.create("test", [item("1"), item("2"), item("3", { match: "corrected", matchNote: "поправено" })]);
  await waitFor(() => job.status === "done");
  assert.deepEqual(job.items.map((i) => i.state), ["done", "notfound", "notfound"]);
  assert.deepEqual(job.items[0].certificates, [61]);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildWorkbook(job));
  const ws = wb.worksheets[0];
  const rows = [];
  // Columns A..L as plain values ("" for empty).
  ws.eachRow((row) => rows.push(Array.from({ length: 12 }, (_, i) => shown(row.getCell(i + 1)) ?? "")));
  // Found parcels link to their page on the portal; the cell still shows the number.
  assert.equal(ws.getRow(3).getCell(6).value.formula, 'HYPERLINK("https://e-uslugi.katastar.gov.mk/imotenList/parcela/100/0/10",1)');
  assert.equal(ws.getRow(5).getCell(6).value, 2); // not found: no page, no link
  assert.deepEqual(rows[0], ["Имотен лист", "Име и презиме", "Град", "Улица", "Број", "КП", "KO", "столб број", "", "", "", "Забелешка"]);
  // Flagged (corrected) row comes first, with an orange outline and the reason in column L.
  assert.deepEqual(rows[1].slice(0, 11), ["", "", "", "", "", 3, "БИТОЛА-ЃАВАТО", "", "", "", ""]);
  assert.match(rows[1][11], /^поправено Не можев да најдам парцела 3 во ЃАВАТО\./);
  assert.equal(ws.getRow(2).getCell(1).border?.top?.color?.argb, "FFF4B183");
  assert.equal(ws.getRow(2).getCell(7).note, undefined);
  // One row per owner; certificate listed once even though two parts share it. No note when all is fine.
  // Whole numbers are real numbers (no "number stored as text" warnings).
  assert.deepEqual(rows[2], [61, "ПЕТРОВСКИ ПЕТАР", "БИТОЛА", "ШИРОК СОКАК", 1, 1, "БИТОЛА-ЃАВАТО", "", "", "", "", ""]);
  assert.deepEqual(rows[3], [61, "ПЕТРОВСКА АНА", "БИТОЛА", "ШИРОК СОКАК", 1, 1, "БИТОЛА-ЃАВАТО", "", "", "", "", ""]);
  // Parcel that does not exist: what wasn't found and what was tried, in column L.
  assert.deepEqual(rows[4], [
    "", "", "", "", "", 2, "БИТОЛА-ЃАВАТО", "", "", "", "",
    "Не можев да најдам парцела 2 во ЃАВАТО. Пробав и со слични броеви и соседни катастарски општини, но не најдов ништо.",
  ]);
  assert.equal(rows.length, 5);
});

test("a job interrupted mid-way resumes where it stopped after a restart", async () => {
  // What a crash leaves on disk: status "running", first parcel finished, the rest pending.
  const job = {
    id: "crashed-job",
    name: "resume",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    status: "running",
    items: [
      item("1", { state: "done", certificates: [61] }),
      item("2"),
      item("1", { key: "2/50/1", municipalityID: 50 }),
    ],
    holders: { "2/49/61": [{ firstAndLastName: "X" }] },
  };
  fs.mkdirSync(path.join(tmp, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "jobs", `${job.id}.json`), JSON.stringify(job));

  // Restart: a new process loads the jobs and continues.
  const fetch2 = fakeFetch();
  const jm2 = new JobManager(new Portal({ delayMs: 0, timeoutMs: 1000, fetchImpl: fetch2 }), () => {});
  jm2.load();
  const resumed = jm2.get(job.id);
  await waitFor(() => resumed.status === "done");
  assert.deepEqual(resumed.items.map((i) => i.state), ["done", "notfound", "done"]);
  // The first parcel was not fetched again: only parcels 2 and 3 hit the portal.
  // parcel 2: 1 call (not found); parcel 3: find + parts + holders (new KO) = 3 calls;
  // then guesses for parcel 2: subdivided-parcel search (1) + same number in neighbour KO 50 (1, not there) = 2.
  assert.equal(fetch2.calls(), 6);
  for (const j of jm2.list()) jm2.delete(j.id);
});

test("missing parcels get checked guesses, shown first with an orange fill and a Macedonian note", async () => {
  const exists = new Set(["49/1", "49/87/26", "49/1834/1", "49/1834/2", "50/2375", "50/1", "49/80", "49/77"]);
  const portal = new Portal({ delayMs: 0, timeoutMs: 1000, fetchImpl: fakeFetch({ exists }) });
  const jm = new JobManager(portal, () => {});
  const otherKO = { departmentID: 2, municipalityID: 50, departmentName: "БИТОЛА", municipalityName: "КАЖАНИ" };
  const job = jm.create("guesses", [
    item("1"),
    item("8726"), // forgot the slash -> 87/26
    item("1834"), // subdivided -> 1834/1, 1834/2
    item("2375"), // belongs to the neighbouring KO
    item("8077"), // two parcels without a comma -> 80 and 77
    item("1", { key: "2/50/1", ...otherKO }),
    item("9999"), // nothing to suggest
  ]);
  await waitFor(() => job.status === "done");
  const guesses = job.items.filter((i) => i.guessFor);
  assert.deepEqual(
    guesses.map((g) => `${g.guessFor} -> ${g.municipalityName} ${g.parcel}`),
    [
      "2/49/8726 -> ЃАВАТО 87/26",
      "2/49/1834 -> ЃАВАТО 1834/1",
      "2/49/1834 -> ЃАВАТО 1834/2",
      "2/49/2375 -> КАЖАНИ 2375",
      "2/49/8077 -> ЃАВАТО 80",
      "2/49/8077 -> ЃАВАТО 77",
    ],
  );
  assert.ok(guesses.every((g) => g.state === "done"));
  assert.ok(job.items.filter((i) => i.state === "notfound").every((i) => i.guessed));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildWorkbook(job));
  const ws = wb.worksheets[0];
  // Rows 2.. : 6 guesses x 2 owners = 12 orange-filled rows first, each explaining itself.
  for (let r = 2; r <= 13; r++) {
    assert.equal(ws.getRow(r).getCell(1).fill?.fgColor?.argb, "FFFCE4D6", `row ${r} should have the faint orange guess fill`);
    assert.match(String(ws.getRow(r).getCell(12).value), /^Не можев да најдам парцела /);
  }
  assert.equal(ws.getRow(14).getCell(1).fill?.fgColor?.argb, undefined);
  assert.equal(shown(ws.getRow(2).getCell(6)), "87/26");
  assert.match(ws.getRow(2).getCell(6).value.formula, /^HYPERLINK\(".*\/parcela\/100\/0\/10","87\/26"\)$/);
  assert.match(String(ws.getRow(2).getCell(12).value), /8726 во ЃАВАТО, па пробав со 87\/26 \(можеби недостасува „\/“\)/);
  assert.equal(ws.getRow(8).getCell(7).value, "БИТОЛА-КАЖАНИ");
  assert.match(String(ws.getRow(8).getCell(12).value), /соседната катастарска општина КАЖАНИ/);
  assert.equal(shown(ws.getRow(10).getCell(6)), 80);
  // Repeated notes are merged: both owners of 87/26 share one Забелешка cell (L2:L3).
  assert.equal(ws.getCell("L3").isMerged, true);
  assert.equal(ws.getCell("L3").master.address, "L2");
  assert.equal(ws.getCell("L4").isMerged && ws.getCell("L4").master.address, "L4"); // next guess starts a new cell
  assert.match(String(ws.getRow(10).getCell(12).value), /8077 во ЃАВАТО, па пробав со 80 и 77/);
  // The original missing rows say what was tried and where the results are.
  const notes = [];
  ws.eachRow((row) => notes.push([shown(row.getCell(6)), row.getCell(12).value]));
  assert.match(String(notes.find(([kp]) => kp === 8726)[1]), /прикажано најгоре во табелата \(со портокалова позадина\)/);
  assert.match(String(notes.find(([kp]) => kp === 9999)[1]), /но не најдов ништо/);
  jm.delete(job.id);
});

test("when the portal is down the job waits and then continues", async () => {
  let down = true;
  const ok = fakeFetch();
  const fetchImpl = async (url) => (down ? new Response("", { status: 503 }) : ok(url));
  const portal = new Portal({ delayMs: 0, timeoutMs: 1000, fetchImpl, retryWaitsMs: [1] });
  const jm = new JobManager(portal, () => {}, { probeIntervalMs: 20 });
  const job = jm.create("down", [item("1"), item("2")]);
  await waitFor(() => job.status === "waiting");
  down = false;
  await waitFor(() => job.status === "done");
  assert.deepEqual(job.items.map((i) => i.state), ["done", "notfound"]);
  jm.delete(job.id);
});
