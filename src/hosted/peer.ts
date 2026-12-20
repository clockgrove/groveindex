import { GroveIndexError } from "../errors.ts";

/** The optional peer packages hosted routes load, each at the one version this release is tested with. */
export const PEERS = {
  ai: "7.1.1",
  "@aws-sdk/client-bedrock-runtime": "3.1194.0",
  "@aws-sdk/credential-provider-ini": "3.974.2",
  "@ai-sdk/cohere": "4.0.101",
  "@ai-sdk/gateway": "4.0.163",
  "@ai-sdk/google": "4.0.146",
  "@ai-sdk/openai": "4.0.141",
  "@mistralai/mistralai": "4.2.0",
  "@openrouter/sdk": "1.5.261",
  "twelvelabs-js": "1.3.8",
  "voyage-ai-provider": "5.0.0",
} as const;

export type PeerName = keyof typeof PEERS;

/** Imports a peer package, refusing with `dependency_missing` and the install command when that package is not installed. */
export async function loadPeer<T = unknown>(
  name: PeerName,
  importer: (specifier: string) => Promise<unknown> = (s) => import(s),
): Promise<T> {
  try {
    return (await importer(name)) as T;
  } catch (err) {
    if (!isMissingPackage(err, name)) throw err;
    const version = PEERS[name];
    const install = `npm install ${name}@${version}`;
    throw new GroveIndexError("dependency_missing", `${name}@${version} is not installed`, {
      hint: install,
      details: { package: name, version, install },
      cause: err,
    });
  }
}

function isMissingPackage(err: unknown, name: string): boolean {
  if (!(err instanceof Error) || (err as { code?: unknown }).code !== "ERR_MODULE_NOT_FOUND")
    return false;
  return err.message.includes(`Cannot find package '${name}'`);
}
