// Run by Media bench after gidx setup. Keep the same fixture on both revisions.
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { browserExecutable } from "../../src/baseline.ts";
import { folderSource } from "../../src/folder.ts";
import { defaultModelsDir } from "../../src/paths.ts";
import { closeIndex, openSurfaceIndex, type SharedModels } from "../../src/surface.ts";
import { syncSource } from "../../src/sync-source.ts";

// Note title, answer, question, screenshot name and visible controls.
const cases: [string, string, string, string, string][] = [
  [
    "Device pairing",
    "Turn on cloud sync and sign in with the same account on every device.",
    "How do I keep my notes the same on my phone and laptop",
    "sync devices",
    "Phone and laptop | Last update | Sync now",
  ],
  [
    "Transclusion",
    "To embed another note inline, put its title inside double brackets with an exclamation mark in front.",
    "Make a note show up inside another note",
    "insert note",
    "New note | Link to note | Insert",
  ],
  [
    "Recovery",
    "Restore accidentally deleted pages from the trash within thirty days.",
    "Can I get back a page I removed by mistake",
    "deleted pages",
    "Recently removed | Empty trash | Restore",
  ],
  [
    "Revision history",
    "Open the timeline and select an earlier version to undo edits from yesterday.",
    "How can I see what I wrote before my changes",
    "recent changes",
    "Yesterday | Last edited | Show changes",
  ],
  [
    "Publishing",
    "Create a public link in the share menu. Anyone with the link can read the page without an account.",
    "Let a friend read a page without signing in",
    "share page",
    "People with access | Copy link | Send",
  ],
  [
    "Offline access",
    "Mark a folder for local download before travelling. Its contents remain available without an internet connection.",
    "How can I read my files on a plane with no wifi",
    "download files",
    "Available offline | Download all | Cancel",
  ],
  [
    "Appearance",
    "Select the dark theme under display preferences to switch the editor to a black background.",
    "How do I make the screen less bright at night",
    "dark mode",
    "Display | Light or dark | Night settings",
  ],
  [
    "Templates",
    "Save the meeting agenda as a template and insert it each time you create minutes.",
    "Reuse the same layout for each meeting",
    "meeting layout",
    "Meeting notes | Choose layout | Create",
  ],
  [
    "Keyboard shortcuts",
    "Assign a hotkey to the desired command in preferences to run it without a mouse.",
    "Can I open search with a key combination",
    "search shortcuts",
    "Open search | Press keys | Reset",
  ],
  [
    "Storage",
    "Check disk usage by file size and remove large attachments to free up space.",
    "What is taking up so much room on my drive",
    "drive space",
    "Used space | Attachments | Manage storage",
  ],
  [
    "Reminders",
    "Add a due date and enable notifications for the task to receive an alert.",
    "Tell me when a task is due",
    "task alerts",
    "Due today | Time | Notify me",
  ],
  [
    "Backlinks",
    "The incoming links panel lists every page that points to the current one.",
    "Which other pages refer to this one",
    "linked pages",
    "References | Incoming links | Show more",
  ],
  [
    "Export",
    "Use save as PDF to make a printable copy that preserves the formatting.",
    "Send a formatted copy someone can print",
    "print preview",
    "Paper size | Print copies | Save",
  ],
  [
    "Bookmarks",
    "Star a frequently used page to pin it to the top of the sidebar.",
    "Keep my favourite pages handy",
    "favourite pages",
    "Pinned pages | Add favourite | Organize",
  ],
  [
    "Spelling",
    "Choose a dictionary language and enable spell checking to underline typos.",
    "How do I spot mistakes while typing",
    "typing settings",
    "Language | Check spelling | Autocorrect",
  ],
  [
    "Encryption",
    "Lock the notebook with a passphrase so only people who know the password can open it.",
    "Stop anyone else from reading my private notes",
    "private notes",
    "Password | Lock notebook | Confirm",
  ],
];
const picture = "a bright red pie chart with a small yellow slice on a white dashboard";
const target = "drive space.png";

async function prepare(folder: string) {
  await mkdir(folder);
  const browser = await chromium.launch({ executablePath: browserExecutable(defaultModelsDir()) });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
    for (const [title, answer, , name, labels] of cases) {
      await writeFile(join(folder, title + ".md"), "# " + title + "\n\n" + answer + "\n");
      const [heading, field, action] = labels.split(" | ");
      await page.setContent(`<style>
        body{margin:0;font:24px sans-serif;color:#172947}
        main{padding:36px;border-top:16px solid #264d91}
        aside{float:right;width:300px;height:300px;border-radius:50%;background:conic-gradient(gold 15%,red 15%)}
        button,input{display:block;font:inherit;margin:24px 0;padding:12px;border-radius:8px}
        button{background:#2650ac;color:white}
        </style><main>${name + ".png" === target ? "<aside></aside>" : ""}
        Settings / ${name}<h2>${heading}</h2>${field}<input placeholder="Default"><button>${action}</button></main>`);
      await page.screenshot({ path: join(folder, name + ".png") });
    }
  } finally {
    await browser.close();
  }
}

const root = await mkdtemp(join(tmpdir(), "mixed-"));
const folder = join(root, "folder");
const sharedModels: SharedModels = {};
async function measure(omit: "none" | "names" | "ocr" | "pictures") {
  const index = await openSurfaceIndex({ folder, index: join(root, omit) }, { sharedModels });
  try {
    const source = folderSource(folder, { stateDir: join(root, "state") });
    const ocr = new Set<string>();
    const synced = await syncSource(index, {
      origin: source.origin,
      async list() {
        const docs = await source.list();
        return docs.map((doc, i) =>
          omit === "names" && doc.fields?.ext === "png"
            ? { ...doc, fields: { ...doc.fields, name: i + ".png" }, passageTitle: i + ".png" }
            : doc,
        );
      },
      async load(doc, model) {
        if (doc.fields?.ext !== "png") return source.load(doc, model);
        // The folder reads by path. The id also labels OCR passages, so neutralize
        // it during conversion only, retaining the same result ids for comparison.
        const loaded = await source.load(
          omit === "names" ? { ...doc, id: String(doc.fields.name) } : doc,
          model,
        );
        if (loaded.views.some((v) => v.text?.trim())) ocr.add(doc.id);
        if (omit === "pictures") loaded.views = loaded.views.filter((v) => !v.image);
        if (omit === "ocr") loaded.views = loaded.views.filter((v) => v.image);
        return loaded;
      },
    });
    if (
      synced.written !== cases.length * 2 ||
      ocr.size !== cases.length ||
      synced.embeddedImages !== (omit === "pictures" ? 0 : cases.length) ||
      synced.unread?.length ||
      synced.failed
    )
      throw new Error(JSON.stringify({ synced, ocr: [...ocr] }));
    async function query(words: string, id: string, where?: string) {
      const { hits } = await index.find({ words, limit: 5, where });
      return {
        words,
        id,
        rank: hits.find((h) => h.id === id)?.rank ?? null,
        top: hits.map(({ id, score, signals }) => ({ id, score, signals })),
      };
    }
    const notes = [];
    const filtered = [];
    for (const [title, , words] of cases) {
      notes.push(await query(words, title + ".md"));
      if (omit === "none") filtered.push(await query(words, title + ".md", "ext=md"));
    }
    return { omit, notes, filtered, picture: await query(picture, target) };
  } finally {
    await closeIndex(index);
  }
}
try {
  await prepare(folder);
  const reports = [];
  for (const omit of ["none", "names", "ocr", "pictures"] as const)
    reports.push(await measure(omit));
  console.log(JSON.stringify(reports));
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary && process.argv.includes("--diagnose")) {
    const [full] = reports;
    if (!full) throw new Error("Missing baseline");
    const rows = [
      "### Baseline note ranks (— means outside the first five)",
      "",
      "| Note | Markdown only | " + reports.map((r) => "Omit " + r.omit).join(" | ") + " |",
      "| --- | ---: | " + reports.map(() => "---:").join(" | ") + " |",
    ];
    for (const [i, note] of full.notes.entries()) {
      const ranks = [full.filtered[i], ...reports.map((r) => r.notes[i])];
      rows.push(`| ${note.id} | ${ranks.map((q) => q?.rank ?? "—").join(" | ")} |`);
    }
    await appendFile(summary, rows.join("\n") + "\n");
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
