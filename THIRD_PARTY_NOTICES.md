# Third-party notices

OnCue is licensed under the Apache License, Version 2.0 (see `LICENSE`). Some
files in this repository began as material from other projects. This file
carries their notices, and says which trademarks appear in the repository.
Packages installed from the npm and PyPI registries are not listed here; each
ships its own licence.

## Vercel AI Elements

Files: `apps/web/src/components/ai-elements/code-block.tsx`, `commit.tsx`,
`conversation.tsx`, `file-tree.tsx`, and `message.tsx`.

Source: <https://github.com/vercel/ai-elements>

These files are derived from AI Elements and have been changed for OnCue: only
the components OnCue renders are kept, types the originals import from the
Vercel AI SDK are replaced by local ones in `types.ts`, and the components
resolve to OnCue's own Base UI primitives.

```
Copyright 2023 Vercel, Inc.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

## shadcn/ui

Files: `apps/web/src/components/ui/`, the `cn` helper in
`apps/web/src/lib/utils.ts`, and the configuration in `apps/web/components.json`.

Source: <https://github.com/shadcn-ui/ui>

The component files began as shadcn/ui source and have been changed for OnCue:
most are rewritten over Base UI primitives, and the resizable panels wrap
`react-resizable-panels`.

```
MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## OpenCode

File: `services/bridge/fixtures/opencode-openapi-1.18.30.json`.

Source: <https://github.com/anomalyco/opencode>

This file is an extract of the OpenAPI document OpenCode 1.18.30 serves, kept
so the bridge's contract tests can read the schemas they depend on. The
recordings beside it (`*-recorded.jsonl`) are output captured from running
OpenCode, Codex, Pi, and Claude Code, not their source. Claude Code's own
descriptions of its commands, agents, and models are blanked in its recording.

```
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Lucide

File: `services/bridge/annotate/picker.ts`, the `ARROW_UP` and `TRASH` icons,
which are Lucide's `arrow-up` and `trash` drawn inline. Both derive from
Feather.

Source: <https://github.com/lucide-icons/lucide>

```
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

```
The MIT License (MIT)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Trademarks and logos

OnCue shows no third party's logo. `packages/client/src/brand-marks.ts`, drawn
by `apps/web/src/components/brand/icons.tsx` and by the phone app, holds three
neutral shapes of OnCue's own (one for coding agents, one for model providers,
one for services) beside each product's plain name.

The names of GitHub, Anthropic, Claude, Claude Code, OpenAI, Codex, Google,
Gemini, Antigravity, xAI, Grok, Meta, Llama, Modal, Notion, OpenCode, Pi, and
other products mentioned in the code and documentation are trademarks of their
respective owners. They are used only to say which service a control or a
setting belongs to, are not licensed under the Apache License, and the licence
on this repository grants no right to use them. OnCue is not affiliated with,
sponsored by, or endorsed by any of these companies.

## Coding agents

The sandbox image downloads each coding agent from its vendor at build time;
none is included in this repository. OpenCode (MIT), Codex CLI (Apache-2.0),
and Pi (MIT) are installed by default. Claude Code and Antigravity
are proprietary and installed only when the operator names them. Each is
installed as its vendor publishes it and is never modified. Each stays
under its vendor's licence or terms, which whoever installs and offers it must
meet; see the [coding agents table](docs/self-hosting/reference.md#coding-agents).

- **Claude Code** is under Anthropic's Commercial Terms of Service. Anthropic's
  [legal and compliance page for Claude Code](https://code.claude.com/docs/en/legal-and-compliance)
  sets the conditions for running it in a product. OnCue supports it only
  with API keys, never with a Claude subscription or any other sign-in.
- **Antigravity** is under the Google Terms of Service and the Google
  Antigravity Additional Terms of Service
  ([Antigravity's terms](https://antigravity.google/terms)).

## Other software the sandbox image downloads

The image is built in each user's Modal workspace, and nothing below is
included in this repository. Beside the coding agents, the build downloads a
Debian base image with Python, Debian's packages for git, curl, Chromium,
PostgreSQL, Redis, and a few system tools, Node.js, pnpm, `playwright-core`,
Chrome for Testing's `chrome-headless-shell`, and two font packages. The
versions and checksums are in `services/sandbox-controller/images.py`. Each
stays under its own licence.

## Recordings and files written from documentation

`services/bridge/fixtures/` holds test data: recordings of what each coding
agent printed in a test run, and files whose name ends in `-docs-derived`,
which were written by hand from a vendor's published documentation and are
not recordings. Each has a `.meta.json` beside it that says which it is and
what it was made from.
