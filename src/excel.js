// @ts-check
// Builds the results workbook in the same layout as the old app:
// Имотен лист | Име и презиме | Град | Улица | Број | КП | KO | столб број | (3 empty) | Забелешка
import ExcelJS from "exceljs";
import { holderKey } from "./jobs.js";
import { koLabel } from "./matcher.js";

/** @typedef {import("./jobs.js").Job} Job */
/** @typedef {import("./jobs.js").JobItem} JobItem */

const HEADER = ["Имотен лист", "Име и презиме", "Град", "Улица", "Број", "КП", "KO", "столб број", null, null, null, "Забелешка"];
const ORANGE = "FFF4B183"; // light orange outline for rows that need checking
const GUESS_FILL = "FFFCE4D6"; // faint orange fill for guesses (parcels found by trying likely mistakes)
const GUESS_LINE = "FFF4B183";
const OUTLINED_COLUMNS = [1, 2, 3, 4, 5, 6, 7, 8, 12]; // A..H and the note column (L)

const NOTE_COLUMN = 12; // L

/**
 * Merges runs of identical notes in the Забелешка column into one cell, shown at the top.
 * @param {import("exceljs").Worksheet} ws
 */
function mergeRepeatedNotes(ws) {
  const noteAt = (r) => ws.getRow(r).getCell(NOTE_COLUMN).value;
  let start = 2;
  for (let r = 3; r <= ws.rowCount + 1; r++) {
    const value = noteAt(start);
    if (r <= ws.rowCount && value && noteAt(r) === value) continue;
    if (value && r - 1 > start) {
      ws.mergeCells(start, NOTE_COLUMN, r - 1, NOTE_COLUMN);
      ws.getRow(start).getCell(NOTE_COLUMN).alignment = { vertical: "top" };
    }
    start = r;
  }
}

/**
 * Makes the КП cell a link to the parcel's page on the portal.
 * Uses the HYPERLINK formula so a number stays a number (no "stored as text" warning);
 * works in Excel, Numbers and Google Sheets.
 * @param {import("exceljs").Cell} cell
 * @param {string} parcel
 * @param {number} parcelId
 */
function linkToPortal(cell, parcel, parcelId) {
  const url = `https://e-uslugi.katastar.gov.mk/imotenList/parcela/${parcelId}/0/10`;
  const shown = asNumber(parcel);
  const label = typeof shown === "number" ? String(shown) : `"${String(parcel).replace(/"/g, '""')}"`;
  cell.value = { formula: `HYPERLINK("${url}",${label})`, result: shown };
  cell.font = { color: { argb: "FF0563C1" }, underline: true };
}

/**
 * Whole numbers become real numbers so Excel doesn't mark them "number stored as text".
 * "1898/1", "13/" or "2-А" stay text.
 * @param {string|null} v
 */
function asNumber(v) {
  return typeof v === "string" && /^(0|[1-9]\d{0,14})$/.test(v.trim()) ? Number(v.trim()) : v;
}

/** @param {JobItem} item */
function itemKo(item) {
  if (item.state === "ko_notfound") return [item.inputDept, item.inputKo].filter(Boolean).join("-");
  return koLabel(item);
}

/** @param {JobItem} item */
function isFlagged(item) {
  return item.match === "corrected" || item.match === "ambiguous" || item.state === "ko_notfound";
}

/**
 * @param {Job} job
 * @returns {Promise<Buffer>}
 */
export async function buildWorkbook(job) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("results");
  ws.addRow(HEADER).font = { bold: true };

  // Guesses first (orange fill), then rows that need checking (orange), then the rest; input order otherwise.
  const guesses = job.items.filter((it) => it.guessFor);
  const normal = job.items.filter((it) => !it.guessFor);
  const ordered = [...guesses, ...normal.filter(isFlagged), ...normal.filter((it) => !isFlagged(it))];
  const hasGuess = new Set(guesses.map((g) => g.guessFor));

  for (const item of ordered) {
    const ko = itemKo(item);
    /** @type {(string|null)[][]} */
    const rows = [];
    if (item.state === "done" && item.certificates.length) {
      for (const cert of item.certificates) {
        const holders = job.holders[holderKey(item.departmentID, item.municipalityID, cert)] || [];
        if (!holders.length) rows.push([String(cert), null, null, null, null, item.parcel, ko, null, null, null, null]);
        for (const h of holders) {
          rows.push([
            String(cert),
            h.firstAndLastName ?? null,
            h.city ?? null,
            h.street ?? null,
            h.streetNumber ?? null,
            item.parcel,
            ko,
            null,
            null,
            null,
            null,
          ]);
        }
      }
    } else {
      rows.push([null, null, null, null, null, item.parcel, ko, null, null, null, null]);
    }

    // Explanation for unusual rows, in its own column on every row of that parcel:
    // what wasn't found, what was tried, and what is shown.
    const notes = [];
    if (item.guessNote) notes.push(item.guessNote);
    if (item.matchNote) notes.push(item.matchNote);
    if (!item.guessFor) {
      if (item.state === "notfound") {
        let t = `Не можев да најдам парцела ${item.parcel} во ${item.municipalityName}.`;
        if (item.guessed) {
          t += hasGuess.has(item.key)
            ? " Пробав со слични броеви и соседни катастарски општини – она што го најдов е прикажано најгоре во табелата (со портокалова позадина)."
            : " Пробав и со слични броеви и соседни катастарски општини, но не најдов ништо.";
        }
        notes.push(t);
      } else if (item.state === "failed") {
        notes.push("Порталот не одговори за оваа парцела, па не е пребарана. Притисни „Повтори неуспешни“.");
      } else if (item.state === "pending") {
        notes.push("Оваа парцела сè уште не е пребарана.");
      }
    }
    const note = notes.join(" ") || null;

    for (const values of rows) {
      const row = ws.addRow([asNumber(values[0]), ...values.slice(1, 4), asNumber(values[4]), asNumber(values[5]), ...values.slice(6), note]);
      if (item.parcelId) linkToPortal(row.getCell(6), item.parcel, item.parcelId);
      if (item.guessFor) {
        for (const c of OUTLINED_COLUMNS) {
          const side = { style: /** @type {const} */ ("thin"), color: { argb: GUESS_LINE } };
          const cell = row.getCell(c);
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: GUESS_FILL } };
          cell.border = { top: side, left: side, bottom: side, right: side };
        }
      } else if (isFlagged(item)) {
        for (const c of OUTLINED_COLUMNS) {
          const side = { style: /** @type {const} */ ("thin"), color: { argb: ORANGE } };
          row.getCell(c).border = { top: side, left: side, bottom: side, right: side };
        }
      }
    }
  }

  // Column widths like the old app: longest line + 2, max 60.
  // Забелешка is as wide as its longest note: merged cells don't spill into the next column.
  ws.columns.forEach((col, i) => {
    let max = 0;
    col.eachCell?.({ includeEmpty: false }, (cell) => {
      const text = cell.value === null || cell.value === undefined ? "" : String(cell.value);
      for (const line of text.split("\n")) max = Math.max(max, line.length);
    });
    col.width = Math.min(max + 2, i + 1 === NOTE_COLUMN ? 255 : 60);
  });

  mergeRepeatedNotes(ws);

  // @ts-ignore writeBuffer returns an ArrayBuffer-like Buffer in Node.
  return Buffer.from(await wb.xlsx.writeBuffer());
}
