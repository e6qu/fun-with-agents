// The names the agent object and the egress Worker know each other by. The
// egress Worker has no route of its own: it is reached only by service
// binding, so these addresses never leave the deployment.

/** Where the agent object addresses the egress Worker. */
export const EGRESS_ORIGIN = 'https://egress.fwa.invalid';

/** The one caller the egress Worker serves, as the `Origin` of its calls. */
export const EGRESS_CALLER_ORIGIN = 'https://agent.fwa.invalid';
