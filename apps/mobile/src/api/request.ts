/**
 * Every request the app makes to the control plane. Each carries the bearer
 * token in its `Authorization` header and `credentials: "omit"`, because React
 * Native otherwise attaches its shared cookie store, and the Worker refuses a
 * bearer that arrives beside a session cookie (record 05). The token never goes
 * in the URL. A 401 is answered with one fresh token and one retry; a second
 * 401 signs the app out.
 *
 * Nothing here logs, and no error it returns carries a request's body, so a
 * key or secret the person typed goes to the Worker and nowhere else.
 */
import type { Auth } from "../auth/auth";

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

/**
 * A file on the device sent as the raw request body. React Native's `fetch`
 * reads the file at `uri` itself, so the app never holds its bytes.
 */
export type FileSource = { readonly uri: string };

/** The part of a request the wrapper sets; the platform's `fetch` takes it as it is. */
export type HttpInit = {
  readonly method: HttpMethod;
  readonly headers: Readonly<Record<string, string>>;
  readonly credentials: "omit";
  readonly body?: string | FileSource;
};

export type HttpResponse = {
  readonly status: number;
  json(): Promise<unknown>;
  /** The rest are what a raw read uses; the platform's response has them all. */
  text?(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
  readonly headers?: { get(name: string): string | null };
};

export type HttpFetch = (url: string, init: HttpInit) => Promise<HttpResponse>;

export type ApiAnswer =
  | { readonly kind: "answered"; readonly status: number; readonly body: unknown }
  /** No token, or the server refused a fresh one too. */
  | { readonly kind: "signed_out" }
  /** No answer at all: no network, or the control plane is down. */
  | { readonly kind: "unreachable" };

/** A raw answer: the response itself, for a body that is not JSON (a file, a diff). */
export type RawAnswer =
  | { readonly kind: "answered"; readonly status: number; readonly response: HttpResponse }
  | { readonly kind: "signed_out" }
  | { readonly kind: "unreachable" };

export type Api = {
  readonly request: (
    path: string,
    options?: { readonly method?: HttpMethod; readonly body?: unknown },
  ) => Promise<ApiAnswer>;
};

export type RawApi = {
  /**
   * The same request with the response left unread, and the body sent as it
   * is: a string, or a file the platform reads. `headers` are added, and can
   * never replace the sign-in header.
   */
  readonly requestRaw: (
    path: string,
    options?: {
      readonly method?: HttpMethod;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string | FileSource;
    },
  ) => Promise<RawAnswer>;
};

/** What `createApi` returns: JSON requests, and raw ones for files and uploads. */
export type PhoneApi = Api & RawApi;

function checkPath(path: string): void {
  // A path is the app's own constant, never user input or a token.
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error("a request path starts with a single /");
  }
}

export function createApi(input: {
  readonly origin: string;
  readonly fetch: HttpFetch;
  readonly auth: Auth;
}): PhoneApi {
  const { origin, fetch, auth } = input;

  async function send(
    path: string,
    token: string,
    method: HttpMethod,
    extra: Readonly<Record<string, string>>,
    body: string | FileSource | undefined,
  ): Promise<RawAnswer> {
    // The sign-in header is set last, so no caller's header can replace it.
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...extra,
      Authorization: `Bearer ${token}`,
    };
    const init: HttpInit =
      body === undefined
        ? { method, headers, credentials: "omit" }
        : { method, headers, credentials: "omit", body };
    try {
      const response = await fetch(`${origin}${path}`, init);
      return { kind: "answered", status: response.status, response };
    } catch {
      return { kind: "unreachable" };
    }
  }

  /** One request, one fresh token on a 401, and sign-out on a second 401. */
  async function withToken(
    path: string,
    method: HttpMethod,
    extra: Readonly<Record<string, string>>,
    body: string | FileSource | undefined,
  ): Promise<RawAnswer> {
    checkPath(path);
    const token = await auth.token();
    if (token === null) {
      return { kind: "signed_out" };
    }
    const first = await send(path, token, method, extra, body);
    if (first.kind !== "answered" || first.status !== 401) {
      return first;
    }
    if (!(await auth.refresh())) {
      return { kind: "signed_out" };
    }
    const fresh = await auth.token();
    if (fresh === null) {
      return { kind: "signed_out" };
    }
    const second = await send(path, fresh, method, extra, body);
    if (second.kind === "answered" && second.status === 401) {
      await auth.signOut();
      return { kind: "signed_out" };
    }
    return second;
  }

  return {
    async request(path, options = {}) {
      const json = options.body === undefined ? undefined : JSON.stringify(options.body);
      const answer = await withToken(
        path,
        options.method ?? "GET",
        json === undefined ? {} : { "Content-Type": "application/json" },
        json,
      );
      if (answer.kind !== "answered") {
        return answer;
      }
      const parsed: unknown = await answer.response.json().catch(() => null);
      return { kind: "answered", status: answer.status, body: parsed };
    },
    requestRaw(path, options = {}) {
      return withToken(path, options.method ?? "GET", options.headers ?? {}, options.body);
    },
  };
}
