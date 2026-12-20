import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";

/** The page's main content as markdown and its title, by defuddle over a linkedom DOM of the HTML. */
export async function extractMarkdown(
  html: string,
  url: string,
): Promise<{ markdown: string; title: string }> {
  const { document } = parseHTML(html);
  const result = await Defuddle(document as unknown as Parameters<typeof Defuddle>[0], url, {
    markdown: true,
  });
  return { markdown: (result.content ?? "").trim(), title: (result.title ?? "").trim() };
}
