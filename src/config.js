// @ts-check
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Root of the app (folder that holds package.json). */
export const APP_ROOT = path.resolve(here, "..");

/** All runtime data (jobs, caches, config, log) lives here. Override with KATASTAR_DATA_DIR. */
export const DATA_DIR = path.resolve(process.env.KATASTAR_DATA_DIR || path.join(APP_ROOT, "data"));
export const JOBS_DIR = path.join(DATA_DIR, "jobs");

const CONFIG_PATH = path.join(DATA_DIR, "config.json");

/**
 * @typedef {object} Config
 * @property {number} port              Port the server listens on.
 * @property {boolean} allowOtherDevices  Let phones/laptops on the same network open the app.
 *                                        Off: only this computer can (no firewall prompt).
 * @property {boolean} requirePassword  Ask other devices for the password.
 * @property {string} password          Password asked by the browser (any username).
 * @property {number} requestDelayMs    Minimum pause between two requests to the portal.
 * @property {number} requestTimeoutMs  Give up on a single request after this long.
 */

/** @type {Config} */
const DEFAULTS = {
  port: 8765,
  allowOtherDevices: false,
  requirePassword: false,
  password: "",
  requestDelayMs: 400,
  requestTimeoutMs: 30000,
};

/** Writes a file atomically (temp file + rename) so a crash never leaves half a file. */
export function writeFileAtomic(file, contents) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, file);
}

/**
 * Loads data/config.json, creating it with a random password on first run.
 * @returns {{ config: Config, created: boolean }}
 */
export function loadConfig() {
  fs.mkdirSync(JOBS_DIR, { recursive: true });
  let stored = {};
  let created = false;
  if (fs.existsSync(CONFIG_PATH)) {
    stored = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  }
  /** @type {Config} */
  const config = { ...DEFAULTS, ...stored };
  if (config.requirePassword && !config.password) {
    // Short, easy to type, no ambiguous characters.
    const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
    config.password = Array.from(crypto.randomBytes(8), (b) => alphabet[b % alphabet.length]).join("");
    created = true;
  }
  if (created || Object.keys(DEFAULTS).some((k) => !(k in stored))) {
    writeFileAtomic(CONFIG_PATH, JSON.stringify(config, null, 2));
  }
  if (process.env.KATASTAR_PORT) config.port = Number(process.env.KATASTAR_PORT);
  return { config, created };
}

export const CONFIG_FILE = CONFIG_PATH;
