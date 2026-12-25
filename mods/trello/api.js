import * as fs from "fs/promises";
import { home, appHome, exec, readTextFile, shared, setShared } from "herdr";

// Settings live in ~/.config/herdr-app/data/trello/settings.json (edited by hand); these are the defaults.
export const DEFAULTS = {
  envFile: "~/.config/trello/.env",       // holds TRELLO_KEY and TRELLO_TOKEN
  folders: ["~/Sites/clients"],           // where a board's repo is guessed from its name
  attachments: "~/Downloads/trello",      // a card's uploads go to "<board> #<number>" in here
  agent: ["claude"],                      // what a card's tab runs: the agent and its arguments
  deploy: false,                          // true: the agent also puts its work live, without asking
  repos: {},                              // board name → folder, for boards the guess gets wrong
  current: ["Doing"],                     // the list(s) of open requests; a board with one is a client board
  done: ["Done", "Approved", "Archive"],  // finished lists, shown dimmed
};

// Shared between the panel and the card dialog (both copies of this mod), kept across restarts.
export const CHANGED = "trello.changed";  // { board, at }: the dialog wrote to a card on that board
const PICKED = "trello.repos";            // board name → folder picked in the panel

export const data = () => `${appHome()}/data/trello`;
export const expand = (p) => p.replace(/^~(?=\/|$)/, home());
export const short = (path) => path.split("/").slice(-2).join("/");
// `path` is `dir` or somewhere inside it; not a sibling that starts with the same letters.
export const inside = (path, dir) => path === dir || Boolean(path?.startsWith(`${dir}/`));
// The local date of a Trello timestamp (Trello stores UTC), as YYYY-MM-DD.
export const localDay = (iso) => { const d = new Date(iso), p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };

// A list's name as the settings name it: without the emoji in front ("⚡️ Doing" is "Doing"),
// case and spacing aside. Lists match by their whole name; "Undone" is not "Done".
const bare = (name) => name.replace(/^[^\p{L}\p{N}]+/u, "").replace(/\s+/g, " ").trim().toLowerCase();
const named = (names) => { const set = new Set([names].flat().map(bare)); return (list) => set.has(bare(list)); };

let config = null, auth = null;

// The settings over the defaults. Read once per mod load; Refresh reads them again.
export async function settings() {
  if (!config) {
    config = { ...DEFAULTS, ...await readTextFile(`${data()}/settings.json`).then((t) => JSON.parse(t ?? "{}")).catch(() => ({})) };
    config.isCurrent = named(config.current);
    config.isDone = named(config.done);
    config.currentName = [config.current].flat()[0];
  }
  return config;
}

// The agent a card's tab runs, as a command line and as a name for buttons ("codex" is "Codex").
export const agentArgv = (c) => [c.agent].flat();
export const agentName = () => {
  const cmd = agentArgv(config ?? DEFAULTS)[0].split("/").pop();
  return cmd[0].toUpperCase() + cmd.slice(1);
};

// Read settings.json and the env file again on next use.
export function reload() { config = null; auth = null; }

// Folders picked in the panel, on top of the settings' `repos`.
export const picked = () => shared(PICKED) ?? {};
export const pick = (board, folder) => setShared(PICKED, { ...picked(), [board]: folder });

function parseEnv(text) {
  const env = {};
  for (const line of (text ?? "").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return env;
}

// The key and token from the env file the settings name.
export async function credentials() {
  if (!auth) {
    const file = (await settings()).envFile, env = parseEnv(await readTextFile(expand(file)));
    if (!env.TRELLO_KEY || !env.TRELLO_TOKEN) throw new Error(`TRELLO_KEY and TRELLO_TOKEN are missing in ${file}`);
    auth = { key: env.TRELLO_KEY, token: env.TRELLO_TOKEN };
  }
  return auth;
}

// Trello's REST API. `params` go in the query string, as Trello takes them for writes too. The key and
// token go in the OAuth header, not the URL: a failed fetch puts its whole URL in the error, and that
// error is drawn in the panel.
export async function trello(path, { method = "GET", params = {} } = {}) {
  const { key, token } = await credentials();
  const query = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  const url = `https://api.trello.com/1/${path}${query ? (path.includes("?") ? "&" : "?") + query : ""}`;
  const where = path.split("?")[0];
  let r;
  try {
    r = await fetch(url, { method, headers: { Authorization: `OAuth oauth_consumer_key="${key}", oauth_token="${token}"` } });
  } catch (e) {
    // Offline, asleep, DNS: say so, without the URL and its query.
    const why = String(e?.message ?? e).replace(/\s*\(?https?:\/\/\S+/g, "").replace(/\bfetching\b\s*failed:?\s*/i, "").trim();
    throw new Error(`Trello unreachable on ${where}${why ? `: ${why}` : ""}`);
  }
  if (!r.ok) throw new Error(`Trello ${r.status} on ${where}${r.status === 401 ? ": check the key and token" : ""}`);
  return r.json();
}

// Trello serves uploads only to its key and token; every other host gets no credentials.
const trelloHost = (url) => /^https:\/\/(api\.)?trello\.com\//.test(url);
let headers = 0;

// Header files that outlived their download (Herdr stopped the task before `finally` ran) hold the
// key and token in plain text. Once per session, the first download clears any older than a minute;
// a younger one may belong to a download still running in another copy.
let swept = false;
async function sweepHeaders() {
  swept = true;
  const dir = data(), now = Date.now();
  for (const f of await fs.readdir(dir).catch(() => [])) {
    const made = Number(/^\.auth-(\d+)-/.exec(f)?.[1]);  // the name holds when it was written
    if (made && now - made > 60000) await fs.unlink(`${dir}/${f}`).catch(() => null);
  }
}

// Downloads `url` to `out` with curl (fetch gives no bytes). For Trello's own URLs the OAuth header
// goes through a file of its own, so the token never shows up in a process
// list, and the file goes again right after. curl drops that header when a redirect leaves the host.
// Resolves true when saved.
export async function download(url, out, { seconds = 30 } = {}) {
  const args = ["-sfL", "--max-time", String(seconds), "-o", out, "--", url];
  const header = trelloHost(url) ? `${data()}/.auth-${Date.now()}-${headers++}` : null;
  if (header) {
    const { key, token } = await credentials();
    await fs.mkdir(data(), { recursive: true });
    if (!swept) await sweepHeaders();
    await fs.writeFile(header, `Authorization: OAuth oauth_consumer_key="${key}", oauth_token="${token}"\n`);
    args.unshift("-H", `@${header}`);
  }
  try { return (await exec("curl", args).catch(() => null))?.code === 0; }
  finally { if (header) await fs.unlink(header).catch(() => null); }
}
