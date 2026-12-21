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
}) => { run(): Promise<{ port: number }>; close(): Promise<void> } = createRequire(import.meta.url)(
  "@20minutes/s3rver",
);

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
