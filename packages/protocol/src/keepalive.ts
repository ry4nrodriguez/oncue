/**
 * The session socket's keepalive (record 01). A phone sends the request text
 * while its socket is open and the app is in the foreground, because mobile
 * networks drop an idle socket without telling either end. The session
 * object's runtime answers it with the reply text itself, without waking the
 * object or reading a row. Neither text is an event or a command, so no parser
 * admits them, and neither starts with a terminal or preview frame's prefix.
 */
export const KEEPALIVE_REQUEST = '{"type":"keepalive.ping"}';
export const KEEPALIVE_REPLY = '{"type":"keepalive.pong"}';
