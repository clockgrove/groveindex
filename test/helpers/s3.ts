import { createRequire } from "node:module";
import type { TestContext } from "node:test";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { cleanup, tempDir } from "./fixture.ts";

const S3rver: new (options: {
  address: string;
  port: number;
  directory: string;
  silent: boolean;
  configureBuckets: { name: string }[];
}) => {
  run(): Promise<{ port: number }>;
  close(): Promise<void>;
  store: {
    listObjects(
      bucket: string,
      options: { delimiter?: string; prefix?: string },
    ): Promise<{ objects: { key: string }[]; commonPrefixes: string[] }>;
    deleteObject(bucket: string, key: string): Promise<void>;
  };
} = createRequire(import.meta.url)("@20minutes/s3rver");

export async function startS3(t: TestContext) {
  const directory = await tempDir("s3");
  const bucket = "groveindex";
  const server = new S3rver({
    address: "127.0.0.1",
    port: 0,
    directory,
    silent: true,
    configureBuckets: [{ name: bucket }],
  });
  // S3rver 5.0.4 prunes nested keys before discovering their common prefixes.
  // Lance tables contain only nested objects. Group the emulator's actual keys instead.
  const { store } = server;
  const listOnce = store.listObjects.bind(store);
  // It looks at each file after it has found them all, and fails if one was deleted since.
  const list: typeof listOnce = async (...args) => {
    for (;;) {
      try {
        return await listOnce(...args);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  };
  // It clears folders that are left empty, and fails if another delete was faster.
  const remove = store.deleteObject.bind(store);
  store.deleteObject = (...args) =>
    remove(...args).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  store.listObjects = async (bucket, options) => {
    const { delimiter, prefix = "" } = options;
    if (delimiter !== "/") return list(bucket, options);
    const result = await list(bucket, { ...options, delimiter: "" });
    const prefixes = new Set<string>();
    result.objects = result.objects.filter(({ key }) => {
      const slash = key.indexOf("/", prefix.length);
      if (slash < 0) return true;
      prefixes.add(key.slice(0, slash + 1));
      return false;
    });
    result.commonPrefixes = [...prefixes].sort();
    return result;
  };
  const { port } = await server.run();
  const endpoint = `http://127.0.0.1:${port}`;
  const region = "us-east-1";
  const credentials = { accessKeyId: "S3RVER", secretAccessKey: "S3RVER" };
  const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(async () => {
    client.destroy();
    await server.close();
    await cleanup(directory);
  });
  return {
    endpoint,
    region,
    bucket,
    credentials,
    put: (key: string, bytes: Buffer) =>
      client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes })),
  };
}
