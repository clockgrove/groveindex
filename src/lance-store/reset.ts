/** Empties an index, a collection or an origin. */
import { syncFolders } from "../durable.ts";
import { cachePrefix } from "../embedder.ts";
import { EMBEDDERS_KEY } from "../documents-table.ts";
import { BESIDE } from "../ledger.ts";
import { existsSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { resetOriginPaths } from "../store.ts";
import { sqlList, sqlString } from "./rows.ts";
import { DROPPING, HAS } from "./layout.ts";
import { LanceUpkeep } from "./upkeep.ts";

export abstract class LanceReset extends LanceUpkeep {
  async reset(o: { keepVectors: boolean; tree?: string }): Promise<void> {
    await this.guard("modify");
    const names = [this.layout.rowsName, ...(o.keepVectors ? [] : ["vectors"])];
    if (await this.table(this.layout.rowsName, "read"))
      await this.forgetUnused(undefined, o.keepVectors ? o.tree : undefined);
    if (o.tree !== undefined) await this.leaveEarlier([o.tree], o.keepVectors ? o.tree : undefined);
    // What the dropped rows leave behind is recorded before they go, and nothing waits for them.
    await this.commit();
    if (!o.keepVectors) (await this.ledger())?.clearVendorJobs();
    // The record of the embedders is the folder's, wherever it was written.
    for (const name of await this.documentTables())
      if (name !== this.layout.rowsName)
        await (await this.table(name, "modify"))?.delete(`key = ${sqlString(EMBEDDERS_KEY)}`);
    return this.quiet(() => this.drop(names));
  }

  protected async drop(names: string[]): Promise<void> {
    // In the ledger first: a reset that is killed in a drop is finished by the next step.
    const ledger = await this.ledger();
    ledger?.write(() => {
      // A save prepared across the drop is judged again.
      ledger.dropping();
      for (const name of names) {
        ledger.fact(HAS + name, false);
        ledger.fact(BESIDE + name, false);
        if (existsSync(join(this.dir, `${name}.lance`))) ledger.fact(DROPPING + name);
      }
    });
    let dropped = false;
    for (const name of names) {
      this.tables.delete(name);
      this.unshow(name);
      const folder = join(this.dir, `${name}.lance`);
      if (
        await stat(folder).then(
          () => true,
          () => false,
        )
      ) {
        await (await this.connection()).dropTable(name).catch(() => undefined);
        await rm(folder, { recursive: true, force: true });
        dropped = true;
      }
    }
    // Else a power cut can bring the tables back.
    if (dropped) await syncFolders(this.dir, this.dir);
    ledger?.write(() => {
      for (const name of names) ledger.fact(DROPPING + name, false);
      // Said by name: a copy of the folder lets go only of a table that a reset dropped.
      ledger.dropped(names);
    });
  }

  async resetOrigin(tree: string, origin: string, o: { keepVectors: boolean }): Promise<void> {
    const scope = `tree = ${sqlString(tree)}`;
    return this.batch(async () => {
      if (await this.table(this.layout.rowsName, "read"))
        await this.forgetUnused(tree, o.keepVectors ? tree : undefined);
      await this.leaveEarlier([tree], o.keepVectors ? tree : undefined);
      const { rowsName } = this.layout;
      // A collection can hold more documents than one commit should name, so each page is one.
      const paged = {
        removePaths: (tree: string, paths: string[]) =>
          this.removePaths(tree, paths).then(() => this.commit()),
        removeSources: (tree: string, paths: string[]) =>
          this.removeSources(tree, paths).then(() => this.commit()),
        sourcePaths: (tree: string, origin: string) => this.sourcePaths(tree, origin),
      };
      await resetOriginPaths(
        paged,
        tree,
        origin,
        this.paths(rowsName, this.parts(scope)!),
        async (paths) => {
          const keep = new Set<string>();
          const where = `${scope} AND _origin != ${sqlString(origin)} AND path IN (${sqlList(paths)})`;
          for await (const page of this.paths(rowsName, where)) {
            for (const path of page) keep.add(path);
          }
          return keep;
        },
        // What the cached vectors leave in their files is recorded before they go.
        () => this.commit().then(() => this.clearBuild(tree, o)),
      );
    });
  }

  async resetTree(tree: string, o: { keepVectors: boolean }): Promise<void> {
    return this.batch(async () => {
      await this.forgetUnused(tree, o.keepVectors ? tree : undefined);
      await this.removingTree(this.layout.rowsName, tree);
      // This takes the collection's parts, documents and build record.
      await this.change((changes) => changes.remove({ tree }));
      // What the cached vectors leave in their files is recorded before they go.
      await this.commit();
      await this.clearBuild(tree, o);
    });
  }

  private async clearBuild(tree: string, o: { keepVectors: boolean }): Promise<void> {
    await this.clearBuiltFrom(tree);
    if (!o.keepVectors) {
      const own = `starts_with(embedder, ${sqlString(cachePrefix(tree))})`;
      await this.cacheSources(this.startRemoval(), own);
      await this.deleteFrom("vectors", own);
      (await this.ledger())?.clearVendorJobs(cachePrefix(tree));
    }
  }
}
