// @ts-check
// Matches what people type ("Ѓавато", "GAVATO", "Ресен Вонград", "СВИЊИШТА")
// to the portal's list of cadastral municipalities (KO) and departments (кат. одд.).

/** @typedef {import("./portal.js").Municipality} Municipality */

// Cyrillic -> simplified Latin "skeleton". Letters that people write in several
// ways (Ж/ZH/Ž/Z, Ѓ/GJ/G, Љ/LJ/L...) collapse to the same skeleton letter.
const CYR = {
  А: "a", Б: "b", В: "v", Г: "g", Д: "d", Ѓ: "g", Е: "e", Ж: "z", З: "z", Ѕ: "z",
  И: "i", Ј: "j", К: "k", Л: "l", Љ: "l", М: "m", Н: "n", Њ: "n", О: "o", П: "p",
  Р: "r", С: "s", Т: "t", Ќ: "k", У: "u", Ф: "f", Х: "h", Ц: "c", Ч: "c", Џ: "dz",
  Ш: "s",
  // Serbian / Russian letters people sometimes type by mistake.
  Ђ: "g", Ћ: "k", Й: "j", Ы: "i", Э: "e", Ё: "e", Щ: "s", Ю: "ju", Я: "ja", Ь: "", Ъ: "",
};

// Latin digraphs and accented letters, applied before single letters.
const LATIN_MULTI = [
  ["dzh", "dz"], ["dž", "dz"], ["xh", "dz"],
  ["zh", "z"], ["sh", "s"], ["ch", "c"], ["gj", "g"], ["kj", "k"], ["lj", "l"], ["nj", "n"],
];
const LATIN_SINGLE = {
  ž: "z", š: "s", č: "c", ć: "k", ǵ: "g", ḱ: "k", đ: "g", ѓ: "g", x: "dz", w: "v", y: "j", q: "k",
};

/** True when the text contains Latin letters. */
export function hasLatin(text) {
  return /[a-z]/i.test(text);
}

/** Uppercase Cyrillic with spaces, dashes and punctuation removed. */
export function normalizeCyrillic(text) {
  return String(text || "").toUpperCase().replace(/[^\p{L}]/gu, "");
}

/**
 * Simplified Latin form used for comparing names written in any alphabet.
 * "Ресен-Вонград", "RESEN VONGRAD" and "resen vongrad" all give "resenvongrad".
 * @param {string} text
 */
export function skeleton(text) {
  let s = String(text || "").toUpperCase();
  s = Array.from(s, (ch) => (ch in CYR ? CYR[ch] : ch)).join("").toLowerCase();
  for (const [from, to] of LATIN_MULTI) s = s.split(from).join(to);
  s = Array.from(s, (ch) => (ch in LATIN_SINGLE ? LATIN_SINGLE[ch] : ch)).join("");
  s = s.normalize("NFD").replace(/\p{M}/gu, "");
  return s.replace(/[^a-z]/g, "");
}

/** Edit distance between two strings. */
export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** How many typos we accept for a name of this length. */
function allowedDistance(len) {
  if (len <= 4) return 0;
  if (len <= 6) return 1;
  if (len <= 11) return 2;
  return 3;
}

/**
 * Compares typed text with an official name (+ its English spelling).
 * @returns {{ exact: boolean, distance: number }}
 */
function compareName(input, cyrName, enName) {
  const inSkel = skeleton(input);
  if (!inSkel) return { exact: false, distance: Infinity };
  if (!hasLatin(input) && normalizeCyrillic(input) === normalizeCyrillic(cyrName)) {
    return { exact: true, distance: 0 };
  }
  const d = Math.min(levenshtein(inSkel, skeleton(cyrName)), enName ? levenshtein(inSkel, skeleton(enName)) : Infinity);
  // Latin input that matches the skeleton is just another way of writing the name.
  // Cyrillic input that only matches after simplifying (Ѓ vs Г, Њ vs Н) is a typo we corrected.
  return { exact: d === 0 && hasLatin(input), distance: d };
}

/**
 * @typedef {object} MatchResult
 * @property {"exact"|"corrected"|"ambiguous"|"notfound"} status
 * @property {Municipality[]} matches   One KO, or several when ambiguous.
 * @property {string} note              Explanation in Macedonian, empty when exact.
 */

export class Matcher {
  /** @param {Municipality[]} municipalities */
  constructor(municipalities) {
    this.municipalities = municipalities;
    /** @type {Map<string, {name: string, nameEN: string}>} */
    const deps = new Map();
    for (const m of municipalities) {
      deps.set(m.departmentName, { name: m.departmentName, nameEN: m.departmentNameEN });
    }
    this.departments = [...deps.values()];
    /** @type {Map<string, MatchResult>} */
    this.cache = new Map();
  }

  /**
   * Finds the department (кат. одд.) a typed name refers to.
   * @param {string} input
   * @returns {string|null} Official department name.
   */
  findDepartment(input) {
    if (!input || !skeleton(input)) return null;
    let best = null;
    let bestD = Infinity;
    for (const d of this.departments) {
      const { distance } = compareName(input, d.name, d.nameEN);
      if (distance < bestD) {
        best = d.name;
        bestD = distance;
      }
    }
    return bestD <= allowedDistance(skeleton(input).length) ? best : null;
  }

  /**
   * Best KOs for a typed name, optionally only within one department.
   * @param {string} koInput
   * @param {string|null} department
   */
  rankKO(koInput, department) {
    const pool = department ? this.municipalities.filter((m) => m.departmentName === department) : this.municipalities;
    let bestD = Infinity;
    let exactHits = [];
    let best = [];
    for (const m of pool) {
      const { exact, distance } = compareName(koInput, m.municipalityName, m.municipalityNameEN);
      if (exact) exactHits.push(m);
      if (distance < bestD) {
        bestD = distance;
        best = [m];
      } else if (distance === bestD) {
        best.push(m);
      }
    }
    return { exactHits, best, bestD, limit: allowedDistance(skeleton(koInput).length) };
  }

  /**
   * Resolves one input row. The two names may come in either order
   * ("Нерези, Скопје" or "Скопје, Нерези"); the order that makes sense wins.
   * @param {string} first   KO (or department, if the user swapped them).
   * @param {string} [second] Department (or KO), optional.
   * @returns {MatchResult}
   */
  match(first, second = "") {
    first = String(first || "").trim();
    second = String(second || "").trim();
    const cacheKey = `${first}\u0000${second}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const result = this.#match(first, second);
    this.cache.set(cacheKey, result);
    return result;
  }

  /** @returns {MatchResult} */
  #match(first, second) {
    const typed = second ? `${first}, ${second}` : first;
    /** @type {{ko: string, dep: string|null}[]} */
    const orientations = [];
    if (second) {
      const depOfSecond = this.findDepartment(second);
      const depOfFirst = this.findDepartment(first);
      if (depOfSecond) orientations.push({ ko: first, dep: depOfSecond });
      if (depOfFirst) orientations.push({ ko: second, dep: depOfFirst });
    }
    if (!orientations.length) orientations.push({ ko: first, dep: null });

    // 1) Exact name (in the given department, if any).
    for (const o of orientations) {
      const r = this.rankKO(o.ko, o.dep);
      if (r.exactHits.length === 1) return { status: "exact", matches: r.exactHits, note: "" };
      if (r.exactHits.length > 1) {
        return {
          status: "ambiguous",
          matches: r.exactHits,
          note:
            `Катастарска општина „${o.ko}“ постои во повеќе катастарски оддели ` +
            `(${r.exactHits.map((m) => m.departmentName).join(", ")}), па пребарав во сите. ` +
            `Прикажани се резултатите од секоја посебно – провери која е точната.`,
        };
      }
    }

    // 2) Closest name within the typo limit.
    let pick = null;
    for (const o of orientations) {
      const r = this.rankKO(o.ko, o.dep);
      if (r.bestD <= r.limit && (!pick || r.bestD < pick.bestD)) pick = { ...r, ko: o.ko };
    }
    if (pick && pick.best.length === 1) {
      const m = pick.best[0];
      return {
        status: "corrected",
        matches: [m],
        note:
          `Не можев да најдам катастарска општина „${pick.ko}“, па пробав со „${m.municipalityName}“ ` +
          `(кат. одд. ${m.departmentName}) и таа даде резултат. Прикажани се резултатите од ${m.municipalityName}.`,
      };
    }
    if (pick && pick.best.length > 1 && pick.best.length <= 5) {
      return {
        status: "ambiguous",
        matches: pick.best,
        note:
          `Не можев да најдам катастарска општина „${pick.ko}“, а неколку имиња се подеднакво слични ` +
          `(${pick.best.map((m) => `${m.municipalityName} – ${m.departmentName}`).join(", ")}), па пребарав во сите. ` +
          `Прикажани се резултатите од секоја посебно – провери која е точната.`,
      };
    }
    return {
      status: "notfound",
      matches: [],
      note: `Не можев да најдам катастарска општина „${typed}“, ниту слично име, па оваа парцела не е пребарана.`,
    };
  }
}

/**
 * KO label for the Excel "KO" column, same format as the old app: "ОДДЕЛ-ОПШТИНА",
 * or just the name when department and KO are the same (e.g. "РЕСЕН").
 * @param {{departmentName: string, municipalityName: string}} m
 */
export function koLabel(m) {
  return m.departmentName === m.municipalityName ? m.municipalityName : `${m.departmentName}-${m.municipalityName}`;
}
