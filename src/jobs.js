// @ts-check
// Jobs: a list of parcels to look up, saved to disk after every parcel so a
// crash, restart or portal outage never loses work. One job runs at a time.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { JOBS_DIR, DATA_DIR, APP_ROOT, writeFileAtomic } from "./config.js";
import { PortalBlockedError, PortalUnavailableError, CancelledError, sleep } from "./portal.js";
import { typoCandidates, twoParcelSplits, neighbourKOs, guessNote, MAX_GUESSES_PER_PARCEL } from "./guesses.js";

/** @typedef {import("./portal.js").Portal} Portal */
/** @typedef {import("./portal.js").RightHolder} RightHolder */

/**
 * @typedef {object} JobItem
 * @property {string} key            "dep/mun/parcel", or "?/KO/parcel" when the KO was not found.
 * @property {string} parcel
 * @property {string} inputKo        As typed.
 * @property {string} inputDept      As typed.
 * @property {number|null} departmentID
 * @property {number|null} municipalityID
 * @property {string} departmentName
 * @property {string} municipalityName
 * @property {"exact"|"corrected"|"ambiguous"|"notfound"} match
 * @property {string} matchNote
 * @property {"pending"|"done"|"notfound"|"failed"|"ko_notfound"} state
 * @property {number[]} certificates Имотен лист numbers of the parcel.
 * @property {number} attempts       Failed attempts so far.
 * @property {string} [error]
 * @property {number} [parcelId]     The portal's ID for the parcel (for the link to its page).
 * @property {string} [guessFor]     Set on guess items: key of the missing parcel this guesses.
 * @property {string} [guessNote]    Set on guess items: explanation in Macedonian.
 * @property {boolean} [guessed]     Set on missing parcels once guesses were searched.
 */

/**
 * @typedef {object} Job
 * @property {string} id
 * @property {string} name
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {"queued"|"running"|"waiting"|"paused"|"done"|"blocked"} status
 * @property {string} [statusNote]
 * @property {JobItem[]} items
 * @property {Record<string, RightHolder[]>} holders  Keyed "dep/mun/certificate".
 * @property {boolean} [guessPassDone]  Guesses were searched for all missing parcels.
 * @property {RouteKO[]} [route]         KOs named on input rows without parcels.
 */

/**
 * A KO from an input row without parcels (e.g. "/" in a tower list), placed between items.
 * @typedef {object} RouteKO
 * @property {number} position  Index of the first item after it.
 * @property {number} departmentID
 * @property {number} municipalityID
 * @property {string} departmentName
 * @property {string} municipalityName
 */

/** After this many failed attempts on one parcel (each with full retries) it is marked failed. */
const MAX_ITEM_ATTEMPTS = 3;
/** This many parcels in a row failing means the portal is down: wait instead of burning through the list. */
const DOWN_AFTER_CONSECUTIVE_FAILURES = 2;
/** How often to check whether the portal is back. */
const DOWN_PROBE_INTERVAL_MS = 2 * 60 * 1000;

export function holderKey(departmentID, municipalityID, certificate) {
  return `${departmentID}/${municipalityID}/${certificate}`;
}

/** Counts per state, for the UI. */
export function jobSummary(job) {
  const counts = { total: 0, pending: 0, done: 0, notfound: 0, failed: 0, ko_notfound: 0, flagged: 0, guesses: 0, guessedParcels: 0 };
  const guessed = new Set();
  for (const it of job.items) {
    if (it.guessFor) {
      counts.guesses++;
      guessed.add(it.guessFor);
      continue;
    }
    counts.total++;
    counts[it.state]++;
    if (it.match === "corrected" || it.match === "ambiguous") counts.flagged++;
  }
  counts.guessedParcels = guessed.size;
  return {
    id: job.id,
    name: job.name,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    status: job.status,
    statusNote: job.statusNote || "",
    counts,
  };
}

export class JobManager {
  /**
   * @param {Portal} portal
   * @param {(msg: string) => void} log
   * @param {{ probeIntervalMs?: number }} [opts]
   */
  constructor(portal, log, opts = {}) {
    this.portal = portal;
    this.log = log;
    this.probeIntervalMs = opts.probeIntervalMs ?? DOWN_PROBE_INTERVAL_MS;
    /** @type {Map<string, Job>} */
    this.jobs = new Map();
    /** @type {string|null} */
    this.activeId = null;
    /** @type {AbortController|null} */
    this.abort = null;
    this.loopRunning = false;
  }

  /** Loads saved jobs. Jobs that were running when the app stopped continue. */
  load() {
    fs.mkdirSync(JOBS_DIR, { recursive: true });
    for (const f of fs.readdirSync(JOBS_DIR)) {
      if (!f.endsWith(".json")) continue;
      try {
        /** @type {Job} */
        const job = JSON.parse(fs.readFileSync(path.join(JOBS_DIR, f), "utf8"));
        if (job.status === "running" || job.status === "waiting") job.status = "queued";
        // Jobs finished before guesses existed: search guesses for their missing parcels.
        if (job.status === "done" && !job.guessPassDone && job.items.some((it) => it.state === "notfound" && !it.guessFor)) {
          job.status = "queued";
        }
        this.jobs.set(job.id, job);
      } catch (err) {
        this.log(`could not read job file ${f}: ${err.message}`);
      }
    }
    this.kick();
  }

  /** @param {Job} job */
  save(job) {
    job.updatedAt = new Date().toISOString();
    fs.mkdirSync(JOBS_DIR, { recursive: true });
    writeFileAtomic(path.join(JOBS_DIR, `${job.id}.json`), JSON.stringify(job));
  }

  list() {
    return [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(jobSummary);
  }

  /** @param {string} id */
  get(id) {
    return this.jobs.get(id) || null;
  }

  /**
   * Creates and queues a job.
   * @param {string} name
   * @param {JobItem[]} items
   * @param {RouteKO[]} [route]
   */
  create(name, items, route = []) {
    const now = new Date().toISOString();
    /** @type {Job} */
    const job = {
      id: `${now.slice(0, 10)}-${crypto.randomBytes(3).toString("hex")}`,
      name: name || `Пребарување ${now.slice(0, 16).replace("T", " ")}`,
      createdAt: now,
      updatedAt: now,
      status: "queued",
      items,
      holders: {},
      route,
    };
    this.jobs.set(job.id, job);
    this.save(job);
    this.log(`job ${job.id} created with ${items.length} parcels`);
    this.kick();
    return job;
  }

  /** @param {string} id */
  pause(id) {
    const job = this.jobs.get(id);
    if (!job || job.status === "done") return job;
    job.status = "paused";
    job.statusNote = "";
    this.save(job);
    if (this.activeId === id) this.abort?.abort();
    return job;
  }

  /** @param {string} id */
  resume(id) {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.items.some((it) => it.state === "pending")) {
      job.status = "queued";
      job.statusNote = "";
      this.save(job);
      this.kick();
    }
    return job;
  }

  /** Puts failed parcels back in the queue. @param {string} id */
  retryFailed(id) {
    const job = this.jobs.get(id);
    if (!job) return null;
    let n = 0;
    for (const it of job.items) {
      if (it.state === "failed") {
        it.state = "pending";
        it.attempts = 0;
        delete it.error;
        n++;
      }
    }
    if (n) {
      job.status = "queued";
      job.statusNote = "";
      this.save(job);
      this.kick();
    }
    return job;
  }

  /** Deletes a job and its saved data. @param {string} id */
  delete(id) {
    const job = this.jobs.get(id);
    if (!job) return false;
    if (this.activeId === id) {
      job.status = "paused";
      this.abort?.abort();
    }
    this.jobs.delete(id);
    fs.rmSync(path.join(JOBS_DIR, `${id}.json`), { force: true });
    this.log(`job ${id} deleted`);
    return true;
  }

  /** Starts the worker loop if it is not already running. */
  kick() {
    if (this.loopRunning) return;
    this.loopRunning = true;
    this.#loop()
      .catch((err) => this.log(`worker loop crashed: ${err?.stack || err}`))
      .finally(() => {
        this.loopRunning = false;
      });
  }

  async #loop() {
    for (;;) {
      if ([...this.jobs.values()].some((j) => j.status === "blocked")) return; // never continue after a block
      const next = [...this.jobs.values()]
        .filter((j) => j.status === "queued")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (!next) return;
      await this.#run(next);
    }
  }

  /** @param {Job} job */
  async #run(job) {
    this.activeId = job.id;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    job.status = "running";
    job.statusNote = "";
    this.save(job);
    this.log(`job ${job.id} started`);
    let consecutiveFailures = 0;

    try {
      for (;;) {
        const item = job.items.find((it) => it.state === "pending");
        if (!item) break;
        try {
          await this.#lookup(job, item, signal);
          consecutiveFailures = 0;
        } catch (err) {
          if (err instanceof CancelledError) throw err;
          if (err instanceof PortalBlockedError) throw err;
          item.attempts = (item.attempts || 0) + 1;
          item.error = err.message;
          if (!(err instanceof PortalUnavailableError) || item.attempts >= MAX_ITEM_ATTEMPTS) {
            item.state = "failed";
          }
          if (err instanceof PortalUnavailableError) {
            consecutiveFailures++;
            if (consecutiveFailures >= DOWN_AFTER_CONSECUTIVE_FAILURES) {
              await this.#waitForPortal(job, signal);
              consecutiveFailures = 0;
            }
          }
        }
        this.save(job);
      }
      await this.#guessPass(job, signal);
      job.guessPassDone = true;
      job.status = "done";
      job.statusNote = "";
      this.log(`job ${job.id} done (${this.portal.requestCount} portal requests so far)`);
    } catch (err) {
      if (err instanceof CancelledError) {
        // Paused or deleted; status was already set by pause()/delete().
        this.log(`job ${job.id} paused`);
      } else if (err instanceof PortalBlockedError) {
        job.status = "blocked";
        job.statusNote = "Порталот го одби барањето (403). Запрено е за да не се влоши. Пробај подоцна.";
        this.log(`job ${job.id} blocked: ${err.message}`);
      } else {
        job.status = "paused";
        job.statusNote = `Неочекувана грешка: ${err.message}`;
        this.log(`job ${job.id} error: ${err?.stack || err}`);
      }
    } finally {
      if (this.jobs.has(job.id)) this.save(job);
      this.activeId = null;
      this.abort = null;
    }
  }

  /**
   * Looks up one parcel: exact parcel -> its имотен листови -> right holders of each.
   * @param {Job} job
   * @param {JobItem} item
   * @param {AbortSignal} signal
   */
  async #lookup(job, item, signal) {
    const dep = /** @type {number} */ (item.departmentID);
    const mun = /** @type {number} */ (item.municipalityID);
    const parcel = await this.portal.findParcel(dep, mun, item.parcel, signal);
    if (!parcel) {
      item.state = "notfound";
      item.certificates = [];
      return;
    }
    const parts = await this.portal.parcelParts(parcel.id, signal);
    const certs = [...new Set(parts.map((p) => p.propertyCertificate).filter((c) => c !== null && c !== undefined))];
    for (const cert of certs) {
      const key = holderKey(dep, mun, cert);
      if (!job.holders[key]) job.holders[key] = await this.portal.rightHolders(dep, mun, cert, signal);
    }
    item.certificates = certs;
    item.parcelId = parcel.id;
    item.state = "done";
    delete item.error;
  }

  /**
   * Second pass: for every parcel that does not exist, try likely mistakes
   * (missing or extra "/", subdivided parcel, neighbouring KO from the same list)
   * and look up the ones that exist. They are added as separate "guess" items.
   * @param {Job} job
   * @param {AbortSignal} signal
   */
  async #guessPass(job, signal) {
    const missing = job.items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.state === "notfound" && !item.guessFor && !item.guessed);
    if (!missing.length) return;
    this.log(`job ${job.id}: looking for guesses for ${missing.length} missing parcels`);
    for (const { item, index } of missing) {
      for (let attempt = 1; ; attempt++) {
        job.statusNote = `Барам предлози за парцелите што не постојат (${item.parcel}, ${item.municipalityName}).`;
        try {
          await this.#guessFor(job, item, index, signal);
          break;
        } catch (err) {
          if (err instanceof CancelledError || err instanceof PortalBlockedError) throw err;
          if (err instanceof PortalUnavailableError && attempt < MAX_ITEM_ATTEMPTS) {
            await this.#waitForPortal(job, signal);
            continue;
          }
          this.log(`job ${job.id}: guesses for ${item.key} failed: ${err.message}`);
          break;
        }
      }
      item.guessed = true;
      this.save(job);
    }
    job.statusNote = "";
  }

  /**
   * @param {Job} job
   * @param {JobItem} item   A parcel that does not exist.
   * @param {number} index   Its position in the input.
   * @param {AbortSignal} signal
   */
  async #guessFor(job, item, index, signal) {
    const dep = /** @type {number} */ (item.departmentID);
    const mun = /** @type {number} */ (item.municipalityID);
    const known = new Set(job.items.map((it) => it.key));
    /** @type {{ key: string, parcel: string, target: any, kind: any, pair?: string[] }[]} */
    const found = [];
    const take = (target, parcel, kind) => {
      const key = `${target.departmentID}/${target.municipalityID}/${parcel}`;
      // Skip parcels already in the list (they have their own rows) and guesses already made.
      if (known.has(key) || known.has(`${key}#guess`) || found.some((f) => f.key === key)) return null;
      return { key, parcel, target, kind };
    };

    // 1) Typos in the same KO: missing "/", extra "/", part number that doesn't exist.
    for (const c of typoCandidates(item.parcel)) {
      if (found.length >= MAX_GUESSES_PER_PARCEL) break;
      const cand = take(item, c.parcel, c.kind);
      if (cand && (await this.portal.findParcel(dep, mun, c.parcel, signal))) found.push(cand);
    }
    // 2) Subdivided parcel: 1834 -> 1834/1, 1834/2 ...
    if (!item.parcel.includes("/") && found.length < MAX_GUESSES_PER_PARCEL) {
      const list = await this.portal.parcelsStartingWith(dep, mun, item.parcel, signal);
      for (const p of list) {
        if (found.length >= MAX_GUESSES_PER_PARCEL) break;
        if (!String(p.parcel).startsWith(`${item.parcel}/`)) continue;
        const cand = take(item, String(p.parcel), "subdivided");
        if (cand) found.push(cand);
      }
    }
    // 3) Same number in a neighbouring KO from the same list.
    for (const other of neighbourKOs(job.items, index, job.route || [])) {
      if (found.length >= MAX_GUESSES_PER_PARCEL) break;
      const cand = take(other, item.parcel, "other_ko");
      if (cand && (await this.portal.findParcel(/** @type {number} */ (other.departmentID), /** @type {number} */ (other.municipalityID), item.parcel, signal))) {
        found.push(cand);
      }
    }
    // 4) Last resort: two parcels written together (missing comma), 8077 -> 80 and 77.
    //    Short numbers exist almost everywhere, so only when nothing better was found,
    //    only the first split where both exist, and both parts need 2+ digits.
    if (!found.length) {
      for (const [a, b] of twoParcelSplits(item.parcel)) {
        const ca = take(item, a, "two_parcels");
        const cb = take(item, b, "two_parcels");
        if (!ca && !cb) continue; // both already in the list
        if (!(await this.portal.findParcel(dep, mun, a, signal))) continue;
        if (!(await this.portal.findParcel(dep, mun, b, signal))) continue;
        for (const c of [ca, cb]) if (c) found.push({ ...c, pair: [a, b] });
        break;
      }
    }

    for (const f of found) {
      /** @type {JobItem} */
      const guess = {
        key: `${f.key}#guess`,
        parcel: f.parcel,
        inputKo: item.inputKo,
        inputDept: item.inputDept,
        departmentID: f.target.departmentID,
        municipalityID: f.target.municipalityID,
        departmentName: f.target.departmentName,
        municipalityName: f.target.municipalityName,
        match: "exact",
        matchNote: "",
        state: "pending",
        certificates: [],
        attempts: 0,
        guessFor: item.key,
        guessNote: guessNote(item, { parcels: f.pair || [f.parcel], municipalityName: f.target.municipalityName }, f.kind),
      };
      await this.#lookup(job, guess, signal);
      job.items.push(guess);
      this.save(job);
    }
    this.log(`job ${job.id}: ${found.length} guesses for ${item.key}`);
  }

  /**
   * The portal looks down: pause the job and check every few minutes until it answers.
   * @param {Job} job
   * @param {AbortSignal} signal
   */
  async #waitForPortal(job, signal) {
    job.status = "waiting";
    job.statusNote = "Порталот не одговара. Чекам и ќе продолжам автоматски од каде што застана.";
    this.save(job);
    this.log(`job ${job.id}: portal looks down, waiting`);
    for (;;) {
      await sleep(this.probeIntervalMs, signal);
      try {
        await this.portal.getOnce("cadastreMunicipalities/search?searchString=%D0%A0%D0%95%D0%A1%D0%95%D0%9D", signal);
        break;
      } catch (err) {
        if (!(err instanceof PortalUnavailableError)) {
          if (err instanceof CancelledError || err instanceof PortalBlockedError) throw err;
          break; // any other answer means the portal is responding again
        }
        this.log(`job ${job.id}: portal still down (${err.message})`);
      }
    }
    job.status = "running";
    job.statusNote = "";
    this.save(job);
    this.log(`job ${job.id}: portal is back, continuing`);
  }
}

/** Cached list of all KOs, refreshed weekly. */
export async function loadMunicipalities(portal, log) {
  /** @returns {{ fetchedAt: string, list: any[] } | null} */
  const read = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  // The list ships with the app; a newer copy fetched from the portal wins.
  const bundled = read(BUNDLED_MUNICIPALITIES);
  const refreshed = read(REFRESHED_MUNICIPALITIES);
  const best = [bundled, refreshed]
    .filter((x) => x && Array.isArray(x.list) && x.list.length > 100)
    .sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt))[0];
  if (!best) throw new Error("KO list is missing: resources/municipalities.json");

  // Refresh quietly in the background about once a month, in case KOs were added or renamed.
  // Takes effect on the next start; failures change nothing.
  if (Date.now() - Date.parse(best.fetchedAt) > MUNICIPALITIES_MAX_AGE_MS) {
    portal
      .listMunicipalities()
      .then((list) => {
        writeFileAtomic(REFRESHED_MUNICIPALITIES, JSON.stringify({ fetchedAt: new Date().toISOString(), list }));
        log(`refreshed the KO list from the portal (${list.length} KOs), used from the next start`);
      })
      .catch((err) => log(`could not refresh the KO list (${err.message}); using the saved one`));
  }
  return best.list;
}

const BUNDLED_MUNICIPALITIES = path.join(APP_ROOT, "resources", "municipalities.json");
const REFRESHED_MUNICIPALITIES = path.join(DATA_DIR, "municipalities.json");
const MUNICIPALITIES_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
