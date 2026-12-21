import { main } from "../../src/cli.ts";

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

export async function gidx(args: string[]): Promise<Run> {
  let stdout = "";
  let stderr = "";
  const code = await main(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
  });
  return { code, stdout, stderr };
}
