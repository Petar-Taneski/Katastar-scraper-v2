// @ts-check
// Turns parsed input rows into job items: matches KO names and removes duplicates.

/** @typedef {import("./parse.js").InputRow} InputRow */
/** @typedef {import("./parse.js").ContextKO} ContextKO */
/** @typedef {import("./jobs.js").JobItem} JobItem */
/** @typedef {import("./jobs.js").RouteKO} RouteKO */
/** @typedef {import("./matcher.js").Matcher} Matcher */

/**
 * @param {InputRow[]} rows
 * @param {Matcher} matcher
 * @param {ContextKO[]} [context]  KOs named on rows without parcels.
 * @returns {{ items: JobItem[], duplicates: number, route: RouteKO[] }}
 */
export function planItems(rows, matcher, context = []) {
  /** @type {JobItem[]} */
  const items = [];
  const seen = new Set();
  let duplicates = 0;
  /** items.length before each input row, to place context KOs among the items */
  const itemsBefore = [];

  for (const row of rows) {
    itemsBefore.push(items.length);
    const result = matcher.match(row.ko, row.dept);
    const base = {
      parcel: row.parcel,
      inputKo: row.ko,
      inputDept: row.dept,
      match: result.status,
      matchNote: result.note,
      certificates: [],
      attempts: 0,
    };
    if (result.status === "notfound") {
      const key = `?/${row.dept}/${row.ko}/${row.parcel}`;
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      seen.add(key);
      items.push({
        ...base,
        key,
        departmentID: null,
        municipalityID: null,
        departmentName: "",
        municipalityName: "",
        state: "ko_notfound",
      });
      continue;
    }
    // Ambiguous names are looked up in every candidate KO.
    for (const m of result.matches) {
      const key = `${m.departmentID}/${m.municipalityID}/${row.parcel}`;
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      seen.add(key);
      items.push({
        ...base,
        key,
        departmentID: m.departmentID,
        municipalityID: m.municipalityID,
        departmentName: m.departmentName,
        municipalityName: m.municipalityName,
        state: "pending",
      });
    }
  }
  itemsBefore.push(items.length);

  /** @type {RouteKO[]} */
  const route = [];
  for (const c of context) {
    const result = matcher.match(c.ko, c.dept);
    if (result.matches.length !== 1) continue;
    const m = result.matches[0];
    route.push({
      position: itemsBefore[Math.min(c.position, itemsBefore.length - 1)],
      departmentID: m.departmentID,
      municipalityID: m.municipalityID,
      departmentName: m.departmentName,
      municipalityName: m.municipalityName,
    });
  }
  return { items, duplicates, route };
}
