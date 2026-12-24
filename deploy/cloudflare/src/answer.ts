/** Why a request got no answer after it waited for the server's start. */
export const STARTING = "It did not start in time.";

/** The operations that change nothing and have a short answer, by the last part of their path. */
const READS = /\/(warm|describe|status|pending|held-views|find|example-vector|outliers|get|list)$/;
/** The largest request that is kept to be sent again. */
const REPEATED_BYTES = 1_000_000;

/**
 * Asks once more when a search or another read is cut off: a deploy ends what is in flight in every
 * Durable Object, whichever server takes the requests. The answer is read here, so that one cut off
 * in the middle counts too. A write may have been done, so it is the caller's to repeat.
 */
export async function repeated(
  request: Request,
  ask: (request: Request) => Promise<Response>,
): Promise<Response> {
  // A caller in the same account may send no length.
  const bytes = Number(request.headers.get("content-length") ?? 0);
  if (!READS.test(new URL(request.url).pathname) || bytes > REPEATED_BYTES) return ask(request);
  const whole = async (request: Request) => {
    const answer = await ask(request);
    return new Response(await answer.arrayBuffer(), answer);
  };
  const again = request.clone();
  try {
    return await whole(request);
  } catch (error) {
    if (error instanceof Error && error.message.includes(STARTING)) throw error;
    console.error(`Asked again, as the server did not answer: ${error}`);
    return whole(again);
  }
}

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
