import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Matcher, skeleton, koLabel } from "../src/matcher.js";

const municipalities = JSON.parse(fs.readFileSync(new URL("../resources/municipalities.json", import.meta.url), "utf8")).list;
const m = new Matcher(municipalities);
const names = (r) => r.matches.map((x) => `${x.departmentName}/${x.municipalityName}`);

test("skeleton treats Cyrillic, Latin, dashes and spaces alike", () => {
  assert.equal(skeleton("Ресен-Вонград"), skeleton("RESEN VONGRAD"));
  assert.equal(skeleton("Ѓавато"), skeleton("Gjavato"));
  assert.equal(skeleton("Ѓавато"), skeleton("GAVATO"));
  assert.equal(skeleton("Мешеишта"), skeleton("Mešeišta"));
});

test("exact Cyrillic name with department", () => {
  const r = m.match("ЃАВАТО", "БИТОЛА");
  assert.equal(r.status, "exact");
  assert.deepEqual(names(r), ["БИТОЛА/ЃАВАТО"]);
});

test("department picks the right KO when the name exists twice", () => {
  assert.deepEqual(names(m.match("Ѓавато", "Гевгелија")), ["ГЕВГЕЛИЈА/ЃАВАТО"]);
});

test("same name in several departments without a department is ambiguous", () => {
  const r = m.match("Нерези");
  assert.equal(r.status, "ambiguous");
  assert.deepEqual(names(r).sort(), ["СКОПЈЕ/НЕРЕЗИ", "СТРУГА/НЕРЕЗИ"]);
});

test("НЕРЕЗИ does not match НЕРЕЗИ-ВОНГРАД", () => {
  assert.deepEqual(names(m.match("Нерези", "Скопје")), ["СКОПЈЕ/НЕРЕЗИ"]);
});

test("order of KO and department does not matter", () => {
  assert.deepEqual(names(m.match("Скопје", "Нерези")), ["СКОПЈЕ/НЕРЕЗИ"]);
});

test("Latin input matches without being flagged", () => {
  for (const [ko, dept, want] of [
    ["OPENICA", "ОХРИД", "ОХРИД/ОПЕНИЦА"],
    ["MESEISTA", "ОХРИД", "ОХРИД/МЕШЕИШТА"],
    ["Gjavato", "Bitola", "БИТОЛА/ЃАВАТО"],
    ["Kazani", "Bitola", "БИТОЛА/КАЖАНИ"],
  ]) {
    const r = m.match(ko, dept);
    assert.equal(r.status, "exact", `${ko}: ${r.note}`);
    assert.deepEqual(names(r), [want]);
  }
});

test("spaces vs dashes are not a correction", () => {
  const r = m.match("РЕСЕН ВОНГРАД", "РЕСЕН");
  assert.equal(r.status, "exact");
  assert.deepEqual(names(r), ["РЕСЕН/РЕСЕН-ВОНГРАД"]);
});

test("typo is corrected and flagged", () => {
  const r = m.match("СВИЊИШТА", "ОХРИД");
  assert.equal(r.status, "corrected");
  assert.deepEqual(names(r), ["ОХРИД/СВИНИШТА"]);
  assert.match(r.note, /СВИНИШТА/);
});

test("unknown name is not found", () => {
  assert.equal(m.match("Измислено Село", "Битола").status, "notfound");
});

test("KO label matches the old Excel format", () => {
  assert.equal(koLabel({ departmentName: "СКОПЈЕ", municipalityName: "НЕРЕЗИ" }), "СКОПЈЕ-НЕРЕЗИ");
  assert.equal(koLabel({ departmentName: "РЕСЕН", municipalityName: "РЕСЕН" }), "РЕСЕН");
});
