/**
 * The loopback ports harnesses serve on in the sandbox. OpenCode serves its
 * own HTTP server on 4096. Every other harness runs under the runtime host,
 * and they all share 4098: the supervisor refuses a second agent while one is
 * live, and a change of harness starts a new sandbox generation, so two never
 * hold the port at once.
 */
export const OPENCODE_HARNESS_PORT = 4096;
export const HOSTED_HARNESS_PORT = 4098;
