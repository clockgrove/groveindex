import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { applyChanges } from "../src/bucket-copy.ts";

test("a restored ledger takes all its change files in one transaction, or none of them", (t) => {
  const table = () => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE works(seq INTEGER PRIMARY KEY)");
    return db;
  };
  const writer = table();
  const [first, second, third] = [1, 2, 3].map((seq) => {
    const session = writer.createSession();
    writer.exec(`INSERT INTO works VALUES (${seq})`);
    const file = session.changeset();
    session.close();
    return file;
  }) as [Uint8Array, Uint8Array, Uint8Array];
  const rows = (db: DatabaseSync) => db.prepare("SELECT seq FROM works").all().length;

  const whole = table();
  assert.equal(applyChanges(whole, [first, second, third]), undefined);
  assert.equal(rows(whole), 3);

  // The row that the second file adds is there already.
  const wrong = table();
  wrong.exec("INSERT INTO works VALUES (2)");
  assert.equal(applyChanges(wrong, [first, second, third]), 1);
  assert.equal(rows(wrong), 1);
});
