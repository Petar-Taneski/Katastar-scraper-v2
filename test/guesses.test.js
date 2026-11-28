import { test } from "node:test";
import assert from "node:assert/strict";
import { typoCandidates, twoParcelSplits, neighbourKOs, guessNote } from "../src/guesses.js";

test("two parcels written together: both parts 2+ digits, no leading-zero second part", () => {
  assert.deepEqual(twoParcelSplits("8077"), [["80", "77"]]); // "807"+"7" and "8"+"077" skipped
  assert.deepEqual(twoParcelSplits("23750"), [["23", "750"], ["237", "50"]]);
  assert.deepEqual(twoParcelSplits("475"), []);
});

test("missing slash: every split, longest base first, no leading-zero parts", () => {
  assert.deepEqual(typoCandidates("8726").map((c) => c.parcel), ["872/6", "87/26", "8/726"]);
  assert.deepEqual(typoCandidates("2105").map((c) => c.parcel), ["210/5", "2/105"]); // "21/05" skipped
  assert.deepEqual(typoCandidates("47"), []); // too short to be a missing slash
});

test("extra slash and dropped part", () => {
  assert.deepEqual(typoCandidates("538/3"), [
    { parcel: "5383", kind: "slash_extra" },
    { parcel: "538", kind: "part_dropped" },
  ]);
});

const it = (mun, dep = 19, extra = {}) => ({ departmentID: dep, municipalityID: mun, municipalityName: `KO${mun}`, ...extra });

test("neighbour KOs: same department, closest first, one per KO", () => {
  const items = [it(41), it(41), it(40), it(41), it(41), it(33), it(33, 23), it(44)];
  assert.deepEqual(neighbourKOs(items, 2).map((x) => x.municipalityID), [41, 33, 44]);
  // Guess rows and other departments never count.
  const withGuess = [it(41), it(40), it(50, 19, { guessFor: "x" })];
  assert.deepEqual(neighbourKOs(withGuess, 1).map((x) => x.municipalityID), [41]);
});

test("guess notes say what wasn't found, what was tried, and what is shown", () => {
  assert.equal(
    guessNote({ parcel: "8726", municipalityName: "СОПОТСКО" }, { parcels: ["87/26"], municipalityName: "СОПОТСКО" }, "slash_missing"),
    "Не можев да најдам парцела 8726 во СОПОТСКО, па пробав со 87/26 (можеби недостасува „/“) и ја пронајдов. " +
      "Прикажани се резултатите за 87/26 – провери дали е точната.",
  );
  assert.equal(
    guessNote({ parcel: "8077", municipalityName: "СИРУЛА" }, { parcels: ["80", "77"], municipalityName: "СИРУЛА" }, "two_parcels"),
    "Не можев да најдам парцела 8077 во СИРУЛА, па пробав со 80 и 77 (можеби недостасува запирка) во истата " +
      "катастарска општина и ги пронајдов. Прикажани се тие резултати – провери дали се точните.",
  );
  assert.match(
    guessNote({ parcel: "2375", municipalityName: "ЗЛАТАРИ" }, { parcels: ["2375"], municipalityName: "РЕСЕН-ВОНГРАД" }, "other_ko"),
    /соседната катастарска општина РЕСЕН-ВОНГРАД .* Прикажани се резултатите од РЕСЕН-ВОНГРАД/,
  );
});
