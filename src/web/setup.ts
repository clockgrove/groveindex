import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { GroveIndexError } from "../errors.ts";

/** GroveIndex's state directory: GIDX_STATE, else $XDG_STATE_HOME/groveindex, else %LOCALAPPDATA%\groveindex\state on Windows, else ~/.local/state/groveindex. */
export function defaultStateDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string {
  if (env.GIDX_STATE) return env.GIDX_STATE;
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, "groveindex");
  if (platform === "win32" && env.LOCALAPPDATA) return `${env.LOCALAPPDATA}\\groveindex\\state`;
  return join(homedir(), ".local", "state", "groveindex");
}

export interface BrowserChoice {
  channel?: string;
  connect?: string;
  connectOverCDP?: string;
}

/** `<stateDir>/web/browser.json`. */
export function browserChoiceFile(stateDir: string): string {
  return join(stateDir, "web", "browser.json");
}

/** The recorded choice; {} when none was recorded. Unreadable JSON → invalid_input naming the file. */
export async function readBrowserChoice(stateDir: string): Promise<BrowserChoice> {
  const file = browserChoiceFile(stateDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("not an object");
    const choice: BrowserChoice = {};
    for (const key of ["channel", "connect", "connectOverCDP"] as const) {
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === "string") choice[key] = value;
    }
    return choice;
  } catch (error) {
    throw new GroveIndexError(
      "invalid_input",
      `The browser choice in ${file} is not readable JSON.`,
      {
        cause: error,
      },
    );
  }
}

export interface SetupWebOptions extends BrowserChoice {
  stateDir: string;
  /** Runs playwright-core's installer with these arguments; tests pass a stand-in. */
  install?: (args: string[]) => Promise<void>;
  onProgress?: (message: string) => void;
}

const RETRY_HINT =
  "Retry `gidx setup web`, or use an installed Chrome with `gidx setup web --channel chrome`.";

function playwrightInstaller(onProgress?: (message: string) => void) {
  return (args: string[]): Promise<void> => {
    const cli = join(
      dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")),
      "cli.js",
    );
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] });
      const forward = (chunk: Buffer) => {
        const text = chunk.toString().trim();
        if (text) onProgress?.(text);
      };
      child.stdout.on("data", forward);
      child.stderr.on("data", forward);
      child.on("error", (error) =>
        reject(
          new GroveIndexError(
            "download_failed",
            `Could not run the browser installer: ${error.message}`,
            {
              hint: RETRY_HINT,
              cause: error,
            },
          ),
        ),
      );
      child.on("close", (code) => {
        if (code === 0) resolve();
        else
          reject(
            new GroveIndexError(
              "download_failed",
              `The browser installer exited with code ${code}.`,
              {
                hint: RETRY_HINT,
              },
            ),
          );
      });
    });
  };
}

/** With no choice, installs the Chromium headless shell through playwright-core's installer; with a channel or a remote browser, installs nothing. Records the choice either way. */
export async function setupWeb(
  o: SetupWebOptions,
): Promise<{ browser: BrowserChoice; file: string; installed: string[] }> {
  const browser: BrowserChoice = {};
  if (o.channel !== undefined) browser.channel = o.channel;
  if (o.connect !== undefined) browser.connect = o.connect;
  if (o.connectOverCDP !== undefined) browser.connectOverCDP = o.connectOverCDP;
  const keys = Object.keys(browser);
  if (keys.length > 1) {
    throw new GroveIndexError(
      "invalid_input",
      "Choose one of channel, connect and connectOverCDP.",
    );
  }
  if (browser.channel !== undefined && browser.channel.trim() === "") {
    throw new GroveIndexError("invalid_input", "The channel must not be empty.");
  }
  if (browser.connect !== undefined && !/^wss?:\/\//.test(browser.connect)) {
    throw new GroveIndexError("invalid_input", "connect must be a ws:// or wss:// endpoint.");
  }
  if (browser.connectOverCDP !== undefined && !/^(https?|wss?):\/\//.test(browser.connectOverCDP)) {
    throw new GroveIndexError(
      "invalid_input",
      "connectOverCDP must be an http(s):// or ws(s):// endpoint.",
    );
  }
  const installed: string[] = [];
  if (keys.length === 0) {
    o.onProgress?.("Installing the Chromium headless shell");
    await (o.install ?? playwrightInstaller(o.onProgress))(["install", "chromium-headless-shell"]);
    installed.push("chromium-headless-shell");
  }
  const file = browserChoiceFile(o.stateDir);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(browser, null, 2)}\n`);
  return { browser, file, installed };
}
