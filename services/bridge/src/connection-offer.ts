/**
 * Whether this sandbox's agent is offered OnCue's outside-connection tools
 * (record 06, "Tool connections"). The session object says so on each model
 * grant, from the deployment's own setting; an object that says nothing, and
 * so every deployment with connections off, offers neither the two tools nor
 * the standing paragraph about them. The model grant reaches the bridge
 * before any harness starts, so every start reads the answer it gave.
 */

/** The first words of the standing instructions' connections paragraph, so it can be left out. */
export const CONNECTIONS_PARAGRAPH_LEAD = "For a connected service such as Notion, call ";

let offered = false;

/** Set by the shell from each model grant; one bridge process serves one session. */
export function setConnectionsOffered(value: boolean): void {
  offered = value;
}

export function connectionsOffered(): boolean {
  return offered;
}

/** A harness's standing instructions as this session gets them: without the connections paragraph when they are off. */
export function standingForSession(block: string, withConnections = offered): string {
  if (withConnections) {
    return block;
  }
  return block
    .split("\n\n")
    .filter((paragraph) => !paragraph.startsWith(CONNECTIONS_PARAGRAPH_LEAD))
    .join("\n\n");
}
