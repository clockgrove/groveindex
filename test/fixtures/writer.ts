/** A writer process: indexes one folder into a store, waiting its turn for the write lock. */
import { SearchIndex } from "../../src/find.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { treeKey } from "../helpers/fixture.ts";
import { FIELDS, folderSource } from "../helpers/source.ts";

const [dir, worktree] = process.argv.slice(2) as [string, string];
const index = await SearchIndex.open({
  dir,
  embedder: new ScriptedEmbedder(),
  source: folderSource(worktree),
  fields: FIELDS,
  tree: treeKey(worktree),
});
const stats = await index.index();
index.close();
process.stdout.write(JSON.stringify(stats));
