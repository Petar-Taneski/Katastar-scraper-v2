// @ts-check
// Turns what the user gives us (pasted text, cells copied from Excel, .txt, .csv,
// .xlsx) into rows of { ko, dept, parcel }. KO and department names are matched later.
import ExcelJS from "exceljs";

/**
 * @typedef {object} InputRow
 * @property {string} ko       Typed KO name (may also be the department, order is checked later).
 * @property {string} dept     Typed department name, or "".
 * @property {string} parcel   Normalised parcel number, e.g. "1898/1".
 * @property {string} where    Where it came from, for messages (e.g. "ред 5").
 */

/**
 * @typedef {object} Skipped
 * @property {string} where
 * @property {string} text
 * @property {string} reason
 */

/**
 * A KO named on a row without parcels (e.g. "/" in a tower list). Not looked up, but it
 * tells us which KOs lie along the route, for guessing where a missing parcel belongs.
 * @typedef {object} ContextKO
 * @property {string} ko
 * @property {string} dept
 * @property {number} position  Number of parcel rows before it.
 */

/** @typedef {{ rows: InputRow[], skipped: Skipped[], context: ContextKO[] }} ParseResult */

const PARCEL_RE = /^\d+(\/\d+)?$/;

/**
 * Cleans one parcel token: "1898 / 1" -> "1898/1", 2151 -> "2151".
 * @param {unknown} raw
 * @returns {string|null} null if it is not a parcel number.
 */
export function normalizeParcel(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (typeof raw === "number" && Number.isInteger(raw)) s = String(raw);
  s = s.replace(/\s*\/\s*/g, "/").replace(/\.$/, "");
  return PARCEL_RE.test(s) ? s : null;
}

function hasLetter(s) {
  return /\p{L}/u.test(s);
}

function hasDigit(s) {
  return /\d/.test(s);
}

/** Tokens of a cell that may hold several parcels ("1901,1902,\n1857"). "/" and "-" mean none. */
function parcelTokens(text) {
  return String(text)
    .replace(/\s*\/\s*/g, "/")
    .split(/[,;\s]+/)
    .filter((t) => t && t !== "/" && t !== "-");
}

/**
 * Splits a cell or field into parcel numbers; anything else is reported as skipped.
 * @param {string} text
 * @param {string} where
 * @param {Skipped[]} skipped
 */
function splitParcels(text, where, skipped) {
  /** @type {string[]} */
  const out = [];
  for (const token of parcelTokens(text)) {
    const p = normalizeParcel(token);
    if (p) out.push(p);
    else skipped.push({ where, text: token, reason: "не е број на парцела" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Line format: "KO, [Department], Parcel, Parcel, ..."
// ---------------------------------------------------------------------------

/**
 * One entry per line, fields separated by comma or semicolon:
 *   KO, Parcel
 *   KO, Department, Parcel1, Parcel2, ...
 *   KO, Parcel1, Parcel2, ...          (2nd field without letters = parcel)
 * Lines starting with # are comments.
 * @param {string[]} lines
 * @param {(i: number) => string} whereOf
 * @returns {ParseResult}
 */
function parseLines(lines, whereOf) {
  /** @type {InputRow[]} */
  const rows = [];
  /** @type {Skipped[]} */
  const skipped = [];
  /** @type {ContextKO[]} */
  const context = [];
  lines.forEach((raw, i) => {
    const line = raw.trim();
    const where = whereOf(i);
    if (!line || line.startsWith("#")) return;
    const fields = line.split(/[,;\t]/).map((f) => f.trim()).filter(Boolean);
    if (fields.length < 2 || !hasLetter(fields[0])) {
      skipped.push({ where, text: line, reason: "очекувано: Кат. општина, [Кат. оддел], Парцела(и)" });
      return;
    }
    const ko = fields[0];
    let dept = "";
    let parcelFields = fields.slice(1);
    if (fields.length >= 3 && hasLetter(fields[1])) {
      dept = fields[1];
      parcelFields = fields.slice(2);
    }
    const parcels = parcelFields.flatMap((f) => splitParcels(f, where, skipped));
    if (!parcels.length) {
      context.push({ ko, dept, position: rows.length });
      if (!/^[\s/,;-]*$/.test(parcelFields.join(""))) {
        skipped.push({ where, text: line, reason: "нема број на парцела" });
      }
      return;
    }
    for (const parcel of parcels) rows.push({ ko, dept, parcel, where });
  });
  return { rows, skipped, context };
}

// ---------------------------------------------------------------------------
// Table format: cells copied from Excel, or an .xlsx sheet.
// ---------------------------------------------------------------------------

/**
 * Splits tab-separated text the way Excel puts it on the clipboard: cells with line
 * breaks or quotes are wrapped in "...", with "" for a quote inside.
 * @param {string} text
 * @returns {string[][]}
 */
export function splitTsv(text) {
  /** @type {string[][]} */
  const grid = [];
  let row = [];
  let cell = "";
  let i = 0;
  let atCellStart = true;
  while (i < text.length) {
    const ch = text[i];
    if (atCellStart && ch === '"') {
      // Quoted cell: read until the closing quote.
      i++;
      for (;;) {
        if (i >= text.length) break;
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        cell += text[i++];
      }
      atCellStart = false;
      continue;
    }
    if (ch === "\t") {
      row.push(cell);
      cell = "";
      atCellStart = true;
      i++;
    } else if (ch === "\r" || ch === "\n") {
      row.push(cell);
      grid.push(row);
      row = [];
      cell = "";
      atCellStart = true;
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
    } else {
      cell += ch;
      atCellStart = false;
      i++;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    grid.push(row);
  }
  return grid;
}

const HEADER_PATTERNS = {
  ko: /катастарска\s*општина|кат\.?\s*општина|cadastral\s*municipality|^к\.?\s*о\.?$|^k\.?\s*o\.?$/i,
  parcel: /парцел|parcel|^к\.?\s*п\.?$|^k\.?\s*p\.?$/i,
  dept: /оддел|department|administrative\s*municipality|^општина$|^municipality$/i,
};

/**
 * Looks for a header row naming the KO and parcel columns.
 * @param {string[][]} grid
 * @returns {{ row: number, nameCols: number[], parcelCols: number[] } | null}
 */
function findHeader(grid) {
  for (let r = 0; r < Math.min(grid.length, 15); r++) {
    /** @type {{ko?: number, parcel?: number, dept?: number}} */
    const cols = {};
    grid[r].forEach((raw, c) => {
      const t = raw.trim();
      if (!t) return;
      if (cols.ko === undefined && HEADER_PATTERNS.ko.test(t)) cols.ko = c;
      else if (cols.parcel === undefined && HEADER_PATTERNS.parcel.test(t)) cols.parcel = c;
      else if (cols.dept === undefined && HEADER_PATTERNS.dept.test(t)) cols.dept = c;
    });
    if (cols.ko !== undefined && cols.parcel !== undefined) {
      const nameCols = [cols.ko];
      if (cols.dept !== undefined) nameCols.push(cols.dept);
      return { row: r, nameCols, parcelCols: [cols.parcel] };
    }
  }
  return null;
}

/**
 * Without a header: works out which columns hold names (letters, no digits) and which
 * hold parcels (only parcel numbers). Columns like "Tower No." (one number per row)
 * are ignored when another column has several parcels per cell.
 * @param {string[][]} grid
 */
function guessColumns(grid) {
  const width = Math.max(0, ...grid.map((r) => r.length));
  const nameCols = [];
  const parcelish = [];
  for (let c = 0; c < width; c++) {
    let filled = 0;
    let names = 0;
    let parcels = 0;
    let multi = 0;
    for (const row of grid) {
      const t = (row[c] || "").trim();
      if (!t) continue;
      filled++;
      if (hasLetter(t) && !hasDigit(t)) names++;
      const tokens = parcelTokens(t);
      if (tokens.every((tok) => normalizeParcel(tok))) {
        parcels++;
        if (tokens.length > 1) multi++;
      }
    }
    if (!filled) continue;
    if (names / filled >= 0.6) nameCols.push(c);
    else if (parcels / filled >= 0.6) parcelish.push({ c, multi });
  }
  const withMulti = parcelish.filter((p) => p.multi > 0);
  const parcelCols = (withMulti.length ? withMulti : parcelish).map((p) => p.c);
  return { nameCols: nameCols.slice(0, 2), parcelCols };
}

/**
 * Reads a table (rows x columns of text). Finds the columns by header or by content.
 * An empty name cell takes the value from the row above: that is what merged cells
 * look like when copied out of Excel.
 * @param {string[][]} grid
 * @param {(r: number) => string} whereOf
 * @returns {ParseResult}
 */
export function parseGrid(grid, whereOf) {
  const header = findHeader(grid);
  if (header) return readColumns(grid, header.row + 1, header.nameCols, header.parcelCols, whereOf);

  // No header: try reading by column and reading each row as a "KO, Dept, Parcels" line,
  // and keep whichever understands more of the input.
  const asLines = parseLines(
    grid.map((cells) => cells.map((c) => c.trim()).filter(Boolean).join(", ")),
    whereOf,
  );
  const { nameCols, parcelCols } = guessColumns(grid);
  if (!nameCols.length || !parcelCols.length) return asLines;
  const asColumns = readColumns(grid, 0, nameCols, parcelCols, whereOf);
  return asColumns.rows.length >= asLines.rows.length ? asColumns : asLines;
}

/**
 * @param {string[][]} grid
 * @param {number} startRow
 * @param {number[]} nameCols  KO column first, then department (if any).
 * @param {number[]} parcelCols
 * @param {(r: number) => string} whereOf
 * @returns {ParseResult}
 */
function readColumns(grid, startRow, nameCols, parcelCols, whereOf) {
  /** @type {InputRow[]} */
  const rows = [];
  /** @type {Skipped[]} */
  const skipped = [];
  /** @type {ContextKO[]} */
  const context = [];
  /** @type {Record<number, string>} */
  const lastName = {};
  for (let r = startRow; r < grid.length; r++) {
    const cells = grid[r];
    const where = whereOf(r);
    const names = nameCols.map((c) => {
      const t = (cells[c] || "").trim();
      if (t) lastName[c] = t;
      return t || lastName[c] || "";
    });
    const parcelText = parcelCols.map((c) => cells[c] || "").join(",");
    if (!parcelText.replace(/[,\s]/g, "")) continue;
    const parcels = splitParcels(parcelText, where, skipped);
    const [ko, dept = ""] = names;
    if (!parcels.length) {
      if (ko) context.push({ ko, dept, position: rows.length });
      continue;
    }
    if (!ko) {
      skipped.push({ where, text: parcelText.trim(), reason: "нема катастарска општина" });
      continue;
    }
    for (const parcel of parcels) rows.push({ ko, dept, parcel, where });
  }
  return { rows, skipped, context };
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Pasted text or a .txt/.csv file. Text with tabs (copied from Excel) is read as a
 * table; anything else as "KO, [Department], Parcel, ..." lines.
 * @param {string} text
 * @returns {ParseResult}
 */
export function parseText(text) {
  const clean = String(text).replace(/^﻿/, "");
  if (clean.includes("\t")) {
    const grid = splitTsv(clean).filter((row) => !(row.length === 1 && row[0].trim().startsWith("#")));
    return parseGrid(grid, (r) => `ред ${r + 1}`);
  }
  return parseLines(clean.split(/\r?\n|\r/), (i) => `ред ${i + 1}`);
}

/** Plain text of an ExcelJS cell value (rich text, formulas, numbers...). */
function cellText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((r) => r.text).join("");
    if ("result" in value) return cellText(value.result);
    if ("text" in value) return String(value.text);
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return "";
  }
  return String(value);
}

/**
 * Excel input. Each sheet is read as a table: by header ("Cadastral parcel(s) |
 * Administrative municipality | Cadastral municipality", "Парцела | Кат. оддел | КО"...)
 * or, without one, by what the columns contain. Merged cells count for every row
 * they cover.
 * @param {Buffer} buffer
 * @returns {Promise<ParseResult>}
 */
export async function parseWorkbook(buffer) {
  const wb = new ExcelJS.Workbook();
  // @ts-ignore ExcelJS accepts a Node Buffer.
  await wb.xlsx.load(buffer);
  /** @type {InputRow[]} */
  const rows = [];
  /** @type {Skipped[]} */
  const skipped = [];
  /** @type {ContextKO[]} */
  const context = [];
  const multiSheet = wb.worksheets.length > 1;

  for (const ws of wb.worksheets) {
    const prefix = multiSheet ? `${ws.name}, ` : "";
    /** @type {string[][]} */
    const grid = [];
    for (let r = 1; r <= ws.rowCount; r++) {
      const cells = [];
      for (let c = 1; c <= ws.columnCount; c++) {
        const cell = ws.getCell(r, c);
        cells.push(cellText(cell.isMerged ? cell.master.value : cell.value).trim());
      }
      grid.push(cells);
    }
    const parsed = parseGrid(grid, (r) => `${prefix}ред ${r + 1}`);
    for (const c of parsed.context) context.push({ ...c, position: c.position + rows.length });
    rows.push(...parsed.rows);
    skipped.push(...parsed.skipped);
  }
  return { rows, skipped, context };
}

/**
 * Parses an uploaded file by its name.
 * @param {string} filename
 * @param {Buffer} buffer
 */
export async function parseFile(filename, buffer) {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".xlsm")) return parseWorkbook(buffer);
  if (lower.endsWith(".xls")) {
    throw new Error("Старите .xls датотеки не се поддржани. Отвори ја во Excel и зачувај како .xlsx.");
  }
  return parseText(decodeText(buffer));
}

/** Decodes text files saved as UTF-8 (with or without BOM), UTF-16, or Windows-1251. */
export function decodeText(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder("utf-16le").decode(buffer);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder("utf-16be").decode(buffer);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    // Older Windows tools save Cyrillic as Windows-1251.
    return new TextDecoder("windows-1251").decode(buffer);
  }
}
