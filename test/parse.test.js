import { test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { parseText, parseWorkbook, normalizeParcel, decodeText } from "../src/parse.js";

const simple = (rows) => rows.map((r) => [r.ko, r.dept, r.parcel]);

test("text formats from the old app", () => {
  const { rows, skipped } = parseText(
    [
      "# comment",
      "Скопје, 993",
      "Скопје, Нерези, 993, 993/4",
      "Конопница, 3583/1, 3585",
      "Битола;Кажани;447\t356",
      "",
    ].join("\r\n"),
  );
  assert.deepEqual(simple(rows), [
    ["Скопје", "", "993"],
    ["Скопје", "Нерези", "993"],
    ["Скопје", "Нерези", "993/4"],
    ["Конопница", "", "3583/1"],
    ["Конопница", "", "3585"],
    ["Битола", "Кажани", "447"],
    ["Битола", "Кажани", "356"],
  ]);
  assert.equal(skipped.length, 0);
});

test("parcel numbers are normalised and junk is reported", () => {
  assert.equal(normalizeParcel(" 1898 / 1 "), "1898/1");
  assert.equal(normalizeParcel(2151), "2151");
  assert.equal(normalizeParcel("Државно"), null);
  const { rows, skipped } = parseText("Ѓавато, Битола, 1901, Државно, 1902,");
  assert.deepEqual(rows.map((r) => r.parcel), ["1901", "1902"]);
  assert.equal(skipped.length, 1);
});

test("Windows-1251 text files are decoded", () => {
  const cp1251 = Buffer.from([0xc1, 0xe8, 0xf2, 0xee, 0xeb, 0xe0]); // "Битола"
  assert.equal(decodeText(cp1251), "Битола");
});

test("tower-style workbook with merged cells and multi-line parcel cells", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Table 1");
  ws.addRow(["Title row"]);
  ws.addRow(["Tower No.", "Length", "Cadastral parcel(s)", "Administrative municipality", "Cadastral municipality"]);
  ws.addRow([86, "432 m", "400,405,", "БИТОЛА", "КАЖАНИ"]);
  ws.addRow([null, null, "1898/1", null, "ЃАВАТО"]);
  ws.mergeCells("D3:D4");
  ws.addRow([87, "337 m", "1901,1902,\n1857", "БИТОЛА", "ЃАВАТО"]);
  ws.addRow([89, "298 m", "/", "БИТОЛА", "ЃАВАТО"]);
  ws.addRow([95, "96 m", 2151, "БИТОЛА", "ЃАВАТО"]);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());

  const { rows, skipped } = await parseWorkbook(buf);
  assert.deepEqual(simple(rows), [
    ["КАЖАНИ", "БИТОЛА", "400"],
    ["КАЖАНИ", "БИТОЛА", "405"],
    ["ЃАВАТО", "БИТОЛА", "1898/1"],
    ["ЃАВАТО", "БИТОЛА", "1901"],
    ["ЃАВАТО", "БИТОЛА", "1902"],
    ["ЃАВАТО", "БИТОЛА", "1857"],
    ["ЃАВАТО", "БИТОЛА", "2151"],
  ]);
  assert.equal(skipped.length, 0);
});

test("cells copied from Excel: parcels first, quoted multi-line cell, merged gap", () => {
  // Exactly what Excel puts on the clipboard for the tower table (columns C:E).
  const pasted = [
    "447, 356, 355, 367, 366\tБИТОЛА\tКАЖАНИ",
    "/\tБИТОЛА\tКАЖАНИ",
    "400,405,404,\tБИТОЛА\tКАЖАНИ",
    "1898/1\t\tЃАВАТО",
    '"1901,1902,1857,1830, 1831,1832,1833,1834,\n"\tБИТОЛА\tЃАВАТО',
    "1838, 1844\tБИТОЛА\tЃАВАТО",
    "Државнo\tРЕСЕН\tЈАНКОВЕЦ",
    "",
  ].join("\r\n");
  const { rows, skipped } = parseText(pasted);
  const byParcel = Object.fromEntries(rows.map((r) => [r.parcel, `${r.ko}|${r.dept}`]));
  assert.equal(rows.length, 5 + 3 + 1 + 8 + 2);
  assert.equal(byParcel["447"], "БИТОЛА|КАЖАНИ");
  assert.equal(byParcel["1898/1"], "БИТОЛА|ЃАВАТО"); // empty cell = merged with the row above
  assert.equal(byParcel["1834"], "БИТОЛА|ЃАВАТО");
  assert.deepEqual(skipped.map((s) => s.text), ["Државнo"]);
});

test("copied with the header row and extra columns (tower no., length)", () => {
  const pasted = [
    "Tower No.\tLength\tCadastral parcel(s)\tAdministrative municipality\tCadastral municipality",
    "84\t186 m\t447, 356\tБИТОЛА\tКАЖАНИ",
    "85\t225 m\t/\tБИТОЛА\tКАЖАНИ",
    "\t\t1898/1\t\tЃАВАТО",
  ].join("\n");
  const { rows } = parseText(pasted);
  assert.deepEqual(simple(rows), [
    ["КАЖАНИ", "БИТОЛА", "447"],
    ["КАЖАНИ", "БИТОЛА", "356"],
    ["ЃАВАТО", "БИТОЛА", "1898/1"],
  ]);
});

test("copied without header but with tower numbers: tower column is ignored", () => {
  const pasted = ["84\t186 m\t447, 356\tБИТОЛА\tКАЖАНИ", "86\t432 m\t400,405\tБИТОЛА\tКАЖАНИ"].join("\n");
  const { rows } = parseText(pasted);
  assert.deepEqual(rows.map((r) => r.parcel), ["447", "356", "400", "405"]);
});

test("old tab-separated line format still works", () => {
  const { rows } = parseText("Битола\tКажани\t447\t356\nБитола\tЃавато\t1898/1");
  assert.deepEqual(simple(rows), [
    ["Битола", "Кажани", "447"],
    ["Битола", "Кажани", "356"],
    ["Битола", "Ѓавато", "1898/1"],
  ]);
});

test("workbook without a header row is read like text", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("x");
  ws.addRow(["Ѓавато", "Битола", "1898/1"]);
  ws.addRow(["Кажани", 447]);
  const { rows } = await parseWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
  assert.deepEqual(simple(rows), [
    ["Ѓавато", "Битола", "1898/1"],
    ["Кажани", "", "447"],
  ]);
});
