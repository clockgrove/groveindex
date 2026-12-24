/** Takes a lock of the folder in its first argument, says so, and holds it until it is killed. */
import { type LockName, tryLock } from "../../src/ledger-lock.ts";

const [dir, name] = process.argv.slice(2);
if (!tryLock(dir!, name as LockName)) process.exit(1);
console.log("held");
setInterval(() => undefined, 1000);
