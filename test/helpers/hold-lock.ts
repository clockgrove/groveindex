/** Takes a lock of the folder in its first argument, says so, and holds it until it is killed. */
import { type LockName, tryLock } from "../../src/ledger-lock.ts";

const [dir, name] = process.argv.slice(2);
// Kept for the program's life: a lock that nothing refers to is freed with its memory.
const held = tryLock(dir!, name as LockName);
if (!held) process.exit(1);
console.log("held");
setInterval(() => held, 1000);
