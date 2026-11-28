// @ts-check
// Guesses for parcels that were not found: common typing mistakes and mix-ups.
// Every guess is checked on the portal; only parcels that really exist are kept,
// and they are shown separately so a person can confirm them.

/** @typedef {import("./jobs.js").JobItem} JobItem */

/** How many guesses (that exist) we keep per missing parcel. */
export const MAX_GUESSES_PER_PARCEL = 5;
/** How many input rows before/after a missing parcel count as its "neighbours". */
const NEIGHBOUR_WINDOW = 10;

/**
 * @typedef {object} TypoCandidate
 * @property {string} parcel
 * @property {"slash_missing"|"slash_extra"|"part_dropped"} kind
 */

/**
 * Other ways the same parcel number may have been meant, in the same KO:
 *   8726  -> 8/726, 87/26, 872/6      (forgot the "/")
 *   538/3 -> 5383                     (typed "/" by mistake)
 *   538/3 -> 538                      (part number that doesn't exist)
 * @param {string} parcel
 * @returns {TypoCandidate[]}
 */
export function typoCandidates(parcel) {
  /** @type {TypoCandidate[]} */
  const out = [];
  if (/^\d{3,}$/.test(parcel)) {
    // Most likely split first: parcel numbers usually have a longer base than part.
    for (let k = parcel.length - 1; k >= 1; k--) {
      const base = parcel.slice(0, k);
      const part = parcel.slice(k);
      if (part.startsWith("0")) continue;
      out.push({ parcel: `${base}/${part}`, kind: "slash_missing" });
    }
  }
  const m = parcel.match(/^(\d+)\/(\d+)$/);
  if (m) {
    out.push({ parcel: m[1] + m[2], kind: "slash_extra" });
    out.push({ parcel: m[1], kind: "part_dropped" });
  }
  return out;
}

/**
 * KOs that appear near this parcel in the input list (same department), closest first.
 * In lists that follow a route, a parcel written under the wrong KO usually belongs
 * to the KO of the rows around it.
 * KOs named on rows without parcels (`route`) count too: a tower list often crosses a KO
 * without touching private parcels there.
 * @param {JobItem[]} items  The job's items in input order.
 * @param {number} index     Position of the missing parcel.
 * @param {import("./jobs.js").RouteKO[]} [route]
 * @returns {{departmentID: number|null, municipalityID: number|null, departmentName: string, municipalityName: string}[]}
 *   One entry per neighbouring KO, closest first.
 */
export function neighbourKOs(items, index, route = []) {
  const me = items[index];
  /** @type {Map<number, {ko: any, distance: number}>} */
  const found = new Map();
  const consider = (ko, distance) => {
    if (!ko || ko.guessFor || ko.departmentID === null || distance > NEIGHBOUR_WINDOW) return;
    if (ko.departmentID !== me.departmentID || ko.municipalityID === me.municipalityID) return;
    const prev = found.get(ko.municipalityID);
    if (!prev || distance < prev.distance) found.set(ko.municipalityID, { ko, distance });
  };
  for (let d = 1; d <= NEIGHBOUR_WINDOW; d++) {
    consider(items[index - d], d);
    consider(items[index + d], d);
  }
  // A route KO at position p sits just before items[p].
  for (const r of route) consider(r, r.position > index ? r.position - index : index - r.position + 1);
  return [...found.values()].sort((a, b) => a.distance - b.distance).map((x) => x.ko);
}

/**
 * Two parcels written without a separator: 8077 -> 80 and 77.
 * @param {string} parcel
 * @returns {[string, string][]}
 */
export function twoParcelSplits(parcel) {
  if (!/^\d{4,}$/.test(parcel)) return [];
  /** @type {[string, string][]} */
  const out = [];
  // Both parts need at least 2 digits: single digits exist in nearly every KO.
  for (let k = 2; k <= parcel.length - 2; k++) {
    const a = parcel.slice(0, k);
    const b = parcel.slice(k);
    if (b.startsWith("0")) continue;
    out.push([a, b]);
  }
  return out;
}

/**
 * @typedef {"slash_missing"|"slash_extra"|"part_dropped"|"subdivided"|"other_ko"|"two_parcels"} GuessKind
 */

/**
 * Explanation shown in the Забелешка column for a guess: what wasn't found, what was
 * tried, and that these results are shown.
 * @param {{ parcel: string, municipalityName: string }} original
 * @param {{ parcels: string[], municipalityName: string }} guess  `parcels` has 2 entries for "two_parcels".
 * @param {GuessKind} kind
 */
export function guessNote(original, guess, kind) {
  const start = `Не можев да најдам парцела ${original.parcel} во ${original.municipalityName}, `;
  const p = guess.parcels[0];
  const tried = {
    slash_missing: `па пробав со ${p} (можеби недостасува „/“) и ја пронајдов.`,
    slash_extra: `па пробав со ${p} (без „/“) и ја пронајдов.`,
    part_dropped: `па пробав со основната парцела ${p} (без „/${original.parcel.split("/")[1]}“) и ја пронајдов.`,
    subdivided: `па пробав со ${p} (парцелата веројатно е поделена) и ја пронајдов.`,
    other_ko: `па го пробав истиот број во соседната катастарска општина ${guess.municipalityName} (од истата листа) и го пронајдов.`,
    two_parcels: `па пробав со ${guess.parcels.join(" и ")} (можеби недостасува запирка) во истата катастарска општина и ги пронајдов.`,
  }[kind];
  const shown =
    kind === "two_parcels"
      ? "Прикажани се тие резултати – провери дали се точните."
      : kind === "other_ko"
        ? `Прикажани се резултатите од ${guess.municipalityName} – провери дали е точната.`
        : `Прикажани се резултатите за ${p} – провери дали е точната.`;
  return `${start}${tried} ${shown}`;
}
