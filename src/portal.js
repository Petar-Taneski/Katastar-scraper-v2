// @ts-check
// Client for the public JSON API behind https://e-uslugi.katastar.gov.mk
//
// Every request goes through one queue with a minimum pause between requests,
// so the app never sends more than one request at a time. Requests that fail
// because the portal is down or crashing are retried with growing waits.

const BASE = "https://e-uslugi.katastar.gov.mk/api/v2/";

/** Waits between retries of one request, in ms. After the last one the request gives up. */
export const RETRY_WAITS_MS = [2000, 5000, 15000, 30000, 60000];

/** The portal is down, timing out or returning server errors. Worth retrying later. */
export class PortalUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "PortalUnavailableError";
  }
}

/** The portal refused us (403). The job must stop instead of retrying. */
export class PortalBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = "PortalBlockedError";
  }
}

/** The request was cancelled because the job was paused or stopped. */
export class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

/**
 * Sleeps, but wakes up early (throwing CancelledError) if the signal aborts.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(undefined);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new CancelledError());
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * @typedef {object} Municipality
 * @property {number} departmentID
 * @property {string} departmentName
 * @property {string} departmentNameEN
 * @property {number} municipalityID
 * @property {string} municipalityName
 * @property {string} municipalityNameEN
 */

/**
 * @typedef {object} ParcelPart
 * @property {number|null} propertyCertificate  Имотен лист number.
 * @property {string} parcel
 * @property {string} usageName
 * @property {string} usageFullName
 * @property {number} area
 * @property {string} location
 * @property {string} propertyRight
 */

/**
 * @typedef {object} RightHolder
 * @property {number} propertyCertificate
 * @property {string} firstAndLastName
 * @property {string} city
 * @property {string} street
 * @property {string} streetNumber
 * @property {string} partOwned
 */

export class Portal {
  /**
   * @param {object} opts
   * @param {number} opts.delayMs     Minimum pause between requests.
   * @param {number} opts.timeoutMs   Timeout for a single request.
   * @param {(msg: string) => void} [opts.log]
   * @param {typeof fetch} [opts.fetchImpl]  For tests.
   * @param {number[]} [opts.retryWaitsMs]   For tests.
   */
  constructor({ delayMs, timeoutMs, log = () => {}, fetchImpl = fetch, retryWaitsMs = RETRY_WAITS_MS }) {
    this.delayMs = delayMs;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.retryWaitsMs = retryWaitsMs;
    /** @type {Promise<unknown>} */
    this.queue = Promise.resolve();
    this.lastRequestAt = 0;
    this.requestCount = 0;
  }

  /**
   * One HTTP GET, no retries. Runs inside the shared queue.
   * @param {string} pathAndQuery
   * @param {AbortSignal} [signal]
   * @returns {Promise<any>} Parsed JSON, or null when the portal answers with an empty body (= not found).
   */
  async getOnce(pathAndQuery, signal) {
    const run = async () => {
      const wait = this.lastRequestAt + this.delayMs - Date.now();
      if (wait > 0) await sleep(wait, signal);
      if (signal?.aborted) throw new CancelledError();
      this.lastRequestAt = Date.now();
      this.requestCount++;

      const timeout = AbortSignal.timeout(this.timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let res;
      try {
        res = await this.fetchImpl(BASE + pathAndQuery, {
          headers: { Accept: "application/json" },
          signal: combined,
        });
      } catch (err) {
        if (signal?.aborted) throw new CancelledError();
        throw new PortalUnavailableError(`network error: ${err?.message || err}`);
      } finally {
        this.lastRequestAt = Date.now();
      }

      if (res.status === 403) throw new PortalBlockedError(`portal answered 403 for ${pathAndQuery}`);
      if (res.status === 429 || res.status >= 500) {
        throw new PortalUnavailableError(`portal answered ${res.status}`);
      }
      if (!res.ok) throw new Error(`portal answered ${res.status} for ${pathAndQuery}`);

      const text = await res.text();
      if (!text.trim()) return null;
      try {
        return JSON.parse(text);
      } catch {
        // An HTML error page instead of JSON means the backend is struggling.
        throw new PortalUnavailableError("portal returned something that is not JSON");
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  /**
   * GET with retries on PortalUnavailableError.
   * @param {string} pathAndQuery
   * @param {AbortSignal} [signal]
   */
  async get(pathAndQuery, signal) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.getOnce(pathAndQuery, signal);
      } catch (err) {
        if (!(err instanceof PortalUnavailableError) || attempt >= this.retryWaitsMs.length) throw err;
        const wait = this.retryWaitsMs[attempt];
        this.log(`portal problem (${err.message}), retry ${attempt + 1}/${this.retryWaitsMs.length} in ${wait / 1000}s`);
        await sleep(wait, signal);
      }
    }
  }

  /**
   * All cadastral municipalities (about 1900). An empty search returns the full list.
   * @param {AbortSignal} [signal]
   * @returns {Promise<Municipality[]>}
   */
  async listMunicipalities(signal) {
    const list = await this.get("cadastreMunicipalities/search?searchString=", signal);
    if (!Array.isArray(list) || list.length < 100) {
      throw new PortalUnavailableError("municipality list looks incomplete");
    }
    return list;
  }

  /**
   * Exact parcel lookup. Returns null if the parcel does not exist in that KO.
   * @param {number} departmentID
   * @param {number} municipalityID
   * @param {string} parcelNumber  e.g. "1898/1"
   * @param {AbortSignal} [signal]
   * @returns {Promise<{id: number, parcel: string} | null>}
   */
  async findParcel(departmentID, municipalityID, parcelNumber, signal) {
    const q = new URLSearchParams({ parcelNumber });
    const found = await this.get(`parcels/findByParcelNumber/${departmentID}/${municipalityID}?${q}`, signal);
    if (!found || typeof found.id !== "number") return null;
    // Guard against the API ever returning a near match.
    if (String(found.parcel).trim() !== parcelNumber) return null;
    return found;
  }

  /**
   * Parcels whose number starts with the given text (the portal's autocomplete; at most ~20).
   * @param {number} departmentID
   * @param {number} municipalityID
   * @param {string} prefix
   * @param {AbortSignal} [signal]
   * @returns {Promise<{id: number, parcel: string}[]>}
   */
  async parcelsStartingWith(departmentID, municipalityID, prefix, signal) {
    const q = new URLSearchParams({ parcel: prefix });
    const list = await this.get(`parcels/cache/department/${departmentID}/municipality/${municipalityID}?${q}`, signal);
    return Array.isArray(list) ? list : [];
  }

  /**
   * Fetches every page of a pageable endpoint.
   * @param {string} pathWithoutPage  Path + query, without page/size.
   * @param {AbortSignal} [signal]
   */
  async getAllPages(pathWithoutPage, signal) {
    const all = [];
    for (let page = 0; page < 100; page++) {
      const sep = pathWithoutPage.includes("?") ? "&" : "?";
      const data = await this.get(`${pathWithoutPage}${sep}page=${page}&size=1000`, signal);
      if (!data || !Array.isArray(data.content)) break;
      all.push(...data.content);
      if (data.last !== false || data.content.length === 0) break;
    }
    return all;
  }

  /**
   * Parts of a parcel; each part names its имотен лист.
   * @param {number} parcelId
   * @param {AbortSignal} [signal]
   * @returns {Promise<ParcelPart[]>}
   */
  parcelParts(parcelId, signal) {
    return this.getAllPages(`parcels/findParcelParts?idParc=${parcelId}`, signal);
  }

  /**
   * All right holders on one имотен лист.
   * @param {number} departmentID
   * @param {number} municipalityID
   * @param {number|string} propertyCertificate
   * @param {AbortSignal} [signal]
   * @returns {Promise<RightHolder[]>}
   */
  rightHolders(departmentID, municipalityID, propertyCertificate, signal) {
    const q = new URLSearchParams({ propertyCertificate: String(propertyCertificate) });
    return this.getAllPages(
      `propertyCertificates/findRightHoldersPageable/${departmentID}/${municipalityID}?${q}`,
      signal,
    );
  }
}
