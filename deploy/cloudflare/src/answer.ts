/**
 * The server's answer. Without one, as when the Container is starting or stops during the request,
 * the caller gets an error that GroveIndex's clients know and try a read again on, and the reason goes
 * to the Worker's log.
 */
export async function answered(ask: () => Promise<Response>): Promise<Response> {
  try {
    return await ask();
  } catch (error) {
    console.error(`The server did not answer: ${error}`);
    return Response.json(
      {
        error: {
          code: "unavailable",
          message: "The server did not answer.",
          hint: "It may be starting. Try again in a few seconds. If that does not help, the Worker's log says why.",
        },
      },
      { status: 503 },
    );
  }
}
