import { cpSync } from "node:fs";

cpSync(
  new URL("../src/tokenizers/", import.meta.url),
  new URL("../dist/tokenizers/", import.meta.url),
  {
    recursive: true,
  },
);
