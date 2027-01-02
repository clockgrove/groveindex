import { hash } from "node:crypto";

const SIZE = 32;

/** Keep the least hashes so the sample spans the collection and survives a change in storage order. */
export class PictureSample {
  private held: { key: string; priority: string }[] = [];

  add(key: string) {
    const priority = hash("sha256", key);
    if (this.held.length === SIZE && priority >= this.held[SIZE - 1]!.priority) return;
    const at = this.held.findIndex((p) => priority < p.priority);
    this.held.splice(at < 0 ? this.held.length : at, 0, { key, priority });
    if (this.held.length > SIZE) this.held.pop();
  }

  keys() {
    return this.held.map((p) => p.key);
  }
}
