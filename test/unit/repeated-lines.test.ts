import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { syncSource } from "../../src/index.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

/** A PDF with one text line per entry, from the top of each page down. */
function pdf(pages: string[][]): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const [i, lines] of pages.entries()) {
    const text = lines.map((line) => `(${line}) Tj 0 -24 Td`).join("\n");
    const stream = `BT /F1 12 Tf 72 720 Td\n${text}\nET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  let out = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return String(at).padStart(10, "0");
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${o} 00000 n \n`).join("")}`;
  return Buffer.from(
    `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
}

for (const converter of ["liteparse", "pdf"])
  it(`finds each amount of a line that recurs on every page of a PDF read by ${converter}`, async (t) => {
    const dir = await tempDir("repeated-lines");
    cleanupLast(t, dir);
    const amounts = ["1240.17", "2351.28", "3462.39", "4573.41", "5684.52", "6795.63"];
    const pages = amounts.map((amount, i) => [
      `Invoice number ${7001 + i} for the harbour works`,
      `Dredging of berth ${i + 11} was completed on schedule.`,
      "Payment is due within thirty days of the date above.",
      `Total for this invoice: ${amount}`,
      `Delivered by crew ${"ABCDEF"[i]} on the morning tide.`,
    ]);
    await writeFile(join(dir, "invoices.pdf"), pdf(pages));
    const index = await LocalIndex.open({
      dir: join(dir, ".gidx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    t.after(() => index.close());
    await syncSource(index, folderSource(dir, { convertWith: [converter] }));

    const stored = await index.get({ id: "invoices.pdf", text: {} });
    const count = (text: string) => stored!.text!.content.split(text).length - 1;
    assert.equal(count("Payment is due within thirty days"), pages.length);
    for (const [i, amount] of amounts.entries()) {
      assert.equal(count(amount), 1, amount);
      const { hits } = await index.find({ words: `"${amount}"`, mode: "keyword" });
      assert.equal(hits[0]?.id, "invoices.pdf", amount);
      const anchor = hits[0]?.anchor;
      assert.equal(anchor && "page" in anchor && anchor.page, i + 1, amount);
    }
  });
