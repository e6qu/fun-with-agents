// The names the agent object and the egress Worker know each other by. The
// egress Worker has no route of its own: it is reached only by service
// binding, so these addresses never leave the deployment.

/** Where the agent object addresses the egress Worker. */
export const EGRESS_ORIGIN = 'https://egress.fwa.invalid';

/** The one caller the egress Worker serves, as the `Origin` of its calls. */
export const EGRESS_CALLER_ORIGIN = 'https://agent.fwa.invalid';

/**
 * The fetch the agent object's relay client calls the egress Worker with,
 * over its service binding (`service`). The relay client asks that a redirect
 * be an error; this platform has no such mode, so a redirect is not followed
 * and is refused here (the egress Worker never answers with one). The egress
 * Worker serves one caller, named by its origin, and asks for its token as
 * well.
 */
export function egressWorkerFetch(service: { readonly fetch: (request: Request) => Promise<Response> }): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, { ...init, redirect: 'manual' });
    const headers = new Headers(request.headers);
    headers.set('origin', EGRESS_CALLER_ORIGIN);
    const response = await service.fetch(new Request(request, { headers }));
    if (response.status >= 300 && response.status < 400) throw new TypeError(`the egress Worker answered with a redirect (${response.status})`);
    return response;
  };
}
