import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after } from "node:test";
import { createKey } from "../../src/keys.ts";
import { cleanup, tempDir } from "./fixture.ts";

const credential = createKey({ scope: "write", label: "test" });
export const bearer = credential.secret;
export const keys = [credential.entry];

const directories: string[] = [];
after(async () => {
  for (const dir of directories) await cleanup(dir);
});

export async function configFile(settings: object = {}) {
  const dir = await tempDir("server-config");
  directories.push(dir);
  const file = join(dir, "server.json");
  await writeFile(file, JSON.stringify({ keys, ...settings }));
  return file;
}
