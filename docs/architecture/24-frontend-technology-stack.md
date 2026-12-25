# Frontend Technology Stack

**Status:** Approved foundation

## Purpose

This record defines how the browser application is built, and the client package it shares with the phone. The application must carry a long-running conversation, live session events, approvals, diffs, check output, settings, and repository setup without becoming a browser IDE.

## Decisions

- The frontend lives in `apps/web`, written in React 19 and strict TypeScript.
- Vite builds it and serves it locally; the Cloudflare Vite plugin (`@cloudflare/vite-plugin`) runs the Worker in the Workers runtime during development and builds the deployable Worker and assets.
- It is a client-rendered single-page application. No server rendering or React Server Components.
- Routing is React Router in library mode: a route array passed to `createBrowserRouter` (`src/routes/routes.tsx`). The router holds no session state.
- Tailwind CSS 4 provides styling and design tokens.
- shadcn/ui provides component source copied into the repository and owned by OnCue.
- Base UI (`@base-ui-components/react`) is the single interactive-primitive layer under those components.
- Vercel AI Elements provides session-timeline and agent-output component source, copied in on the same terms as shadcn/ui.
- The Vercel AI SDK is not a dependency of the browser application or the control plane. It is installed only as a peer of the `agents` package.

## Why a client-rendered React application on Vite

OnCue is an authenticated application, not a content site. Almost everything that matters happens after sign-in and depends on live state: streamed events, approvals, reconnects, and user instructions. A client-rendered React application keeps that direct, while the Cloudflare control plane stays responsible for authentication, authorization, durable session state, and APIs.

Vite is a focused build layer with first-party Cloudflare support, so local development runs the same Worker code and bindings as the hosted build. A full-stack server-rendering framework would add a second application model without meeting a need OnCue has.

## Why shadcn/ui and Base UI

shadcn/ui components are source files in `apps/web/src/components/ui/`, edited and tested like any other code, which suits specialized surfaces such as the timeline, activity rows, approval controls, and diff views. OnCue's tokens, spacing, typography, and composition define the appearance, not the library. `components.json` configures the `new-york` style with CSS variables and `rsc: false`.

Base UI handles focus, keyboard operation, dismissal, overlays, and accessibility semantics, and shadcn supports it as a primitive layer for new projects. Only one primitive foundation is used, because similar-looking components from different foundations have different composition and event APIs. `apps/web` depends on no `@radix-ui` package.

## Why Vercel AI Elements

AI Elements is an Apache 2.0 component registry for agent interfaces, installed by copying source into `apps/web/src/components/ai-elements/`. OnCue keeps only the components it renders.

OnCue takes the presentation, not the data model. A component that imports AI SDK message types imports a local replacement from `src/components/ai-elements/types.ts` instead, and the timeline passes it data derived from OnCue's own protocol. Shared building blocks resolve to OnCue's Base UI components.

Re-running the install command overwrites local edits, so a component is updated deliberately and reviewed, never re-copied wholesale.

### Why not the Vercel AI SDK

In the browser, the SDK's chat state assumes the client owns the message list and streams from an HTTP route. OnCue's history is an ordered event log owned by the session Durable Object, with sequence numbers, replay after reconnect, gap detection, and many non-message events. In the control plane, the Model Broker is a credential proxy, not a model client: the harness in the sandbox speaks the provider's API, and re-serializing through a general abstraction would lose fidelity (record 06). The control plane makes one model call of its own, to name a session (`worker/broker/title.ts`, record 15), and that needs no SDK.

## What is in the repository

- **AI Elements** (`src/components/ai-elements/`): Code Block, Commit, Conversation, File Tree, and Message. The change card and the review panel's file tree build on Commit and File Tree. Neither registry has a line-level diff view, so the diff renderer and unified-diff parser in `src/features/diff/` are OnCue's own.
- **Decision card** (`src/components/decision/`): OnCue's own frame and rows for the cards that ask the person something (record 13).
- **shadcn/ui** (`src/components/ui/`): Button, Collapsible, Dialog, Dropdown Menu, Popover, Resizable, and Tooltip. Collapsible is written over Base UI so AI Elements resolves to it; Resizable wraps `react-resizable-panels`, a layout component with no Base UI equivalent.
- **Brand** (`src/components/brand/`): OnCue's own neutral marks for providers, harnesses and services (`icons.tsx`, drawn from the shapes in `packages/client/src/brand-marks.ts`; no third party's logo) and the wordmarks.
- Other runtime dependencies the copied components bring: `streamdown` (Markdown), `shiki` (code highlighting), `use-stick-to-bottom`, and `lucide-react` icons.
- **Streamdown's classes.** Streamdown styles its elements with Tailwind utility classes named in its build, and Tailwind skips `node_modules`, so `styles/globals.css` names that build with `@source`. Without it an answer is drawn with only the classes the app happens to use elsewhere: lists lose their markers and the link dialog its layout. `styles/answer.css` then decides how an answer reads (record 13, "Answers"). Streamdown's separate highlighting package is not installed; `components/ai-elements/answer-highlighter.ts` gives it the `shiki` already here.
- **`dark:`** follows `data-theme`, which `ThemeProvider` sets from the person's choice, through a `@custom-variant` in `styles/globals.css`. Tailwind's default would follow the system's preference alone.
- **xterm.js**: `@xterm/xterm` 6.0.0, the terminal emulator the Terminal tab draws in, and `@xterm/addon-fit` 0.11.0, which fits its rows and columns to the panel (record 13). Both are MIT with no dependencies, pinned to exact versions, and loaded in their own chunk only when a terminal opens. No other xterm add-on is used: none for links, the clipboard, or images, so the escapes those would act on stay off (`features/session/terminal/emulator.ts`).

## Directory layout

```text
apps/web/
├── src/
│   ├── components/{ui,ai-elements,brand,decision}/
│   ├── features/     product areas (session, diff, verification, settings, setup, ...)
│   ├── routes/       route table and shell
│   ├── lib/          API clients and browser utilities
│   ├── styles/       globals.css and tokens.css
│   ├── dev/          dev-only harnesses the build refuses to ship
│   └── main.tsx
├── vite-plugins/     dev-only inspector and harness plugins
├── worker/           the control plane (record 01)
├── e2e/              Playwright suite (record 23)
├── components.json
└── vite.config.ts
```

Product-specific components stay with their feature; reusable primitives stay in `components/ui`. `pnpm build` fails if the bundle contains the dev inspector, a dev harness, or anything shaped like a secret.

## The shared client package

Client logic that draws nothing lives in `packages/client` (`@oncue/client`), so the browser and the phone (record 25) share it:

- the session socket's frame parser and event store, the command builders, and the timeline fold;
- status and policy words, the context meter, the Git button states, and the sidebar groups;
- the parsers for the control plane's answers (`src/api/`), and the diff parser with the review panel's model (`src/diff/`);
- the terminal's socket half (`terminal-client.ts`), and the neutral provider, harness and service marks as data (`brand-marks.ts`).

It names no browser, Node, or React Native global. What a platform provides (the WebSocket, timers, the online signal, storage, ids, base64 decoding) is a port the app passes in (`src/ports.ts`): the browser's are in `apps/web/src/lib/platform.ts`, the phone's in `apps/mobile/src/platform/ports.ts`. `utf8.ts` stands in for `TextEncoder` and `TextDecoder`, which React Native does not promise.

Its React hooks (`useSession`, `useCommands`, `useCommandAction`) are the separate entry `@oncue/client/react`, with React a peer dependency so each app brings its own copy; `@oncue/client/testing` holds shared fixtures. `apps/web/src/lib/api/` keeps only the browser's `fetch` calls.

## Design-system rules

- Use semantic tokens for surfaces, text, borders, status, and focus, not raw colors; light and dark themes share token names.
- Keep keyboard behavior, visible focus, reduced motion, and screen-reader labels intact when customizing components.
- Prefer composition over changing a shared primitive for one screen.
- Add only components the product uses.
- Treat copied shadcn and AI Elements files as maintained source, covered by tests and review (`ai-elements.test.tsx`, `review-elements.test.tsx`, `ui.test.tsx`).

## Boundaries

- The browser requests actions; the control plane makes authorization and policy decisions.
- No provider credential, repository secret, GitHub App credential, or infrastructure key enters the bundle. Only the Clerk publishable key, which is public, is inlined.
- Durable history comes from committed server events. Streaming state in React is not the system of record, and no frontend library duplicates the Durable Object's ownership of the session.
- Large logs and artifacts load through authorized references, not the main payload.
- Repository code never runs on the application's origin. The preview panel is a cross-origin frame of the sandbox's own tunnel host (record 09).

## Sources

- [Cloudflare Vite plugin](https://developers.cloudflare.com/workers/vite-plugin/)
- [shadcn/ui documentation](https://ui.shadcn.com/docs)
- [Vercel AI Elements](https://elements.ai-sdk.dev)

## Conditions for reconsideration

Revisit if the product gains public content that needs server rendering, the Cloudflare Vite integration stops supporting a required Worker capability, build performance becomes a real constraint, a necessary component ecosystem cannot work with Base UI, AI Elements changes its primitive layer in a way that conflicts with Base UI, or the control plane needs to call models for more than a session's name.
