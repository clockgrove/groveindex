/**
 * The server answers errors in JSON. A text in place of one is the container's own: it could not
 * start, or its connection dropped while it started or stopped. The caller gets an error that
 * GroveIndex's clients know and try a read again on, and the text goes to the Worker's log.
 */
export async function answered(response: Response): Promise<Response> {
  const text = response.headers.get("content-type")?.startsWith("text/plain");
  if (!text || (response.status < 500 && response.status !== 429)) return response;
  const said = await response.text();
  console.error(`The container answered ${response.status}: ${said}`);
  return Response.json(
    {
      error: {
        code: "unavailable",
        message: "The server's container did not answer.",
        hint: said.includes("no Container instance")
          ? "Cloudflare has not provided the Container yet. After a deploy this can take about 15 minutes."
          : "It may be starting. Try again in a few seconds.",
      },
    },
    { status: 503 },
  );
}
