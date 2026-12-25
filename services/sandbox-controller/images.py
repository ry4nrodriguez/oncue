"""The base coding image and the sandbox specification built from it.

The bridge is a Unix user, not a sidecar: sidecars are available but would need
new supervisor file verbs to host the bridge (record 02), so one container
holds a bridge user and a separate, unprivileged agent user with a cleared
environment. This is weaker than process-level isolation.

The network policy is a domain allowlist with no CIDR list. An allowlist must
be present at creation to be adjustable later, but `outbound_cidr_allowlist=
["0.0.0.0/0"]` would permit every protocol to every address, including the
cloud metadata endpoint. `["*"]` on domains alone permits only TLS on 443
(record 09). That is the default; a repository's narrow preset replaces `"*"`
with its host list (`network.py`).
"""

from __future__ import annotations

import hashlib
import os
import tempfile
from pathlib import Path
from typing import Any

import modal

from errors import error
from models import CreateSpec

# The default policy: TLS to any host on 443, and nothing else. No `outbound_cidr_allowlist` and
# no `block_network` key: `block_network=True` cannot be combined with an
# allowlist, and an explicit `False` invites adding a CIDR list beside it.
# `test_images.py` asserts on this dictionary.
NETWORK_POLICY: dict[str, Any] = {"outbound_domain_allowlist": ["*"]}

# The live preview's tunnel port (record 09): `PREVIEW_RELAY_PORT` in
# `services/bridge/src/supervisor-protocol.ts` and `packages/protocol`. The
# root supervisor holds it from its first moment when the container's
# environment names it, which this controller does only for a sandbox it
# created with the tunnel.
PREVIEW_PORT = 4097
PREVIEW_PORT_ENV_KEY = "ONCUE_PREVIEW_PORT"

# Where the entrypoint, the bridge bundle, and the credential live. Owned by
# the bridge user; the agent user has no read access to any of it.
BRIDGE_HOME = "/opt/oncue"

BRIDGE_UID = 1000
AGENT_UID = 1001
AGENT_HOME = "/home/oncue-agent"
# The agent's own temporary directory, handed to OpenCode and every check as
# `TMPDIR` (`agentTmpDir` in `services/bridge/src/opencode.ts`). A sandbox's
# `/tmp` arrives 777 with no sticky bit; the entrypoint sets it to 1777
# (`STICKY_TMP_COMMAND`), but the agent still gets a directory of its own.
# Created agent-owned and 0700 before any agent process starts. Only processes
# running as the agent user may be given it, never root or the bridge user.
AGENT_TMP_DIR = f"{AGENT_HOME}/.tmp"
AGENT_TMP_DIR_COMMAND = f"install -d -m 0700 -o {AGENT_UID} -g {AGENT_UID} {AGENT_TMP_DIR}"
# Where each Codex start's own `CODEX_HOME` is made, by the runtime host as
# the agent (`codexStateRoot` in `codex.ts`); the agent's alone.
AGENT_CODEX_HOME = f"{AGENT_HOME}/.codex"
AGENT_CODEX_HOME_COMMAND = (
    f"install -d -m 0700 -o {AGENT_UID} -g {AGENT_UID} {AGENT_CODEX_HOME}"
)

# The agent's working tree. Agent-owned, so OpenCode can write a checkout
# without the bridge's files being writable.
AGENT_WORKDIR = "/workspace"

# The Modal Secret key the bootstrap credential arrives under. Every process
# would inherit it from the environment, so the entrypoint moves it to a file
# only the bridge user can read and drops it from the environment before
# anything else starts (record 02).
BOOTSTRAP_ENV_KEY = "ONCUE_BRIDGE_BOOTSTRAP"

ENTRYPOINT_PATH = f"{BRIDGE_HOME}/entrypoint.sh"
BRIDGE_BUNDLE_PATH = f"{BRIDGE_HOME}/bridge.mjs"
SUPERVISOR_BUNDLE_PATH = f"{BRIDGE_HOME}/supervisor.mjs"
# The runtime host (`services/bridge/src/runtime-host.ts`), which the
# supervisor starts as the agent user for a harness that talks over stdio.
# Outside the bridge's 0700 home so the agent can read it; root-owned and
# read-only so neither the agent nor the bridge can change it. Must equal
# `RUNTIME_HOST_PATH` in `supervisor-protocol.ts`; a test holds the two equal.
RUNTIME_HOST_DIR = "/usr/local/lib/oncue"
RUNTIME_HOST_PATH = f"{RUNTIME_HOST_DIR}/runtime-host.mjs"
# OnCue's Pi extension, beside the runtime host and held the same way, so
# neither the agent nor the bridge can change what Pi loads into itself.
# `PI_EXTENSION_PATH` in `supervisor-protocol.ts`; a test holds the two equal.
PI_EXTENSION_PATH = f"{RUNTIME_HOST_DIR}/pi-extension.mjs"
# The terminal host (`sandbox/terminal_host.py`), which the supervisor's
# `start_terminal` runs as the agent user under the image's own Python, held
# like the runtime host. `TERMINAL_HOST_PATH` and `PYTHON_BINARY` in
# `supervisor-protocol.ts`; a test holds them equal.
TERMINAL_HOST_PATH = f"{RUNTIME_HOST_DIR}/terminal-host.py"
TERMINAL_PYTHON_PATH = "/usr/local/bin/python3"
# The build fails unless the host's Python and shell are where it expects them,
# with the standard modules it uses.
TERMINAL_HOST_CHECK = (
    f"{TERMINAL_PYTHON_PATH} -I -S -B -c "
    "'import fcntl, pty, selectors, termios' && test -x /bin/bash"
)
BOOTSTRAP_FILE_PATH = f"{BRIDGE_HOME}/bootstrap"
ASKPASS_PATH = f"{BRIDGE_HOME}/askpass"

# OpenCode, installed as a standalone checksummed binary: the release is a
# compiled Bun binary with no runtime dependencies and publishes no checksum
# file, so the size and SHA-256 here are OnCue's own record of the pinned
# release. Upgrading it requires re-running test C, since the agent user
# executes this binary.
OPENCODE_VERSION = "1.19.4"
OPENCODE_URL = (
    "https://github.com/anomalyco/opencode/releases/download/"
    f"v{OPENCODE_VERSION}/opencode-linux-x64.tar.gz"
)
OPENCODE_ARCHIVE_SIZE_BYTES = 79667571
OPENCODE_SHA256 = "849bd6b3d959a1d2ef200ed1634a51c79a45ca236aa26665d75debd694805cce"

# Codex, the second harness, from npm's linux-x64 package, pinned by the
# registry's sha512 integrity for that tarball and unpacked root-owned. It
# starts only when a session's harness is Codex, and `ONCUE_RUNTIME_ALLOWLIST`
# keeps it off until named. Upgrading it requires re-running test C.
CODEX_VERSION = "0.164.0"
CODEX_PACKAGE_URL = (
    f"https://registry.npmjs.org/@openai/codex/-/codex-{CODEX_VERSION}-linux-x64.tgz"
)
CODEX_PACKAGE_SHA512 = (
    "5cb028696b06393da487397e3f81580cf4e4cc0afd5b45455c569592a9457643"
    "34b286b5807ff84b4c120f9ec49371c7c248ab0041b3dbf3307a1b1e87e97932"
)
CODEX_PACKAGE_TRIPLE_DIR = "package/vendor/x86_64-unknown-linux-musl"
CODEX_INSTALL_DIR = "/opt/codex"
# `CODEX_BINARY` in `supervisor-protocol.ts`; a test holds the two equal.
CODEX_BIN_PATH = f"{CODEX_INSTALL_DIR}/bin/codex"
CODEX_INSTALL_COMMANDS = (
    f"curl -fsSL -o /tmp/codex.tgz {CODEX_PACKAGE_URL}",
    f"echo '{CODEX_PACKAGE_SHA512}  /tmp/codex.tgz' | sha512sum -c -",
    f"mkdir -p {CODEX_INSTALL_DIR}",
    (
        f"tar -xzf /tmp/codex.tgz -C {CODEX_INSTALL_DIR} --strip-components=3 --no-same-owner "
        f"{CODEX_PACKAGE_TRIPLE_DIR}"
    ),
    "rm /tmp/codex.tgz",
    f"chown -R root:root {CODEX_INSTALL_DIR}",
    f"chmod -R go-w {CODEX_INSTALL_DIR}",
    f'"{CODEX_BIN_PATH}" --version | grep -qF "{CODEX_VERSION}"',
)

# Claude Code, the native binary npm's linux-x64 package of the Agent SDK
# carries (glibc, which debian_slim is), pinned by the registry's sha512 and
# unpacked root-owned. Installed only when the operator names it in
# `ONCUE_SANDBOX_HARNESSES`, and offered only when `ONCUE_RUNTIME_ALLOWLIST`
# names it too.
CLAUDE_VERSION = "2.1.310"
CLAUDE_SDK_VERSION = "0.3.310"
CLAUDE_PACKAGE_URL = (
    "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-x64/-/"
    f"claude-agent-sdk-linux-x64-{CLAUDE_SDK_VERSION}.tgz"
)
CLAUDE_PACKAGE_SHA512 = (
    "8f1edac073e8a1f5ee13a7114504b32d41725ba6945db603f40b673480d41e69"
    "8f3eb809f674a7aa33daa9c36139d6991fba27514ba3100ab6e8ddadc76f5f62"
)
CLAUDE_INSTALL_DIR = "/opt/claude"
# `CLAUDE_BINARY` in `supervisor-protocol.ts`; a test holds the two equal.
CLAUDE_BIN_PATH = f"{CLAUDE_INSTALL_DIR}/bin/claude"
CLAUDE_INSTALL_COMMANDS = (
    f"curl -fsSL -o /tmp/claude.tgz {CLAUDE_PACKAGE_URL}",
    f"echo '{CLAUDE_PACKAGE_SHA512}  /tmp/claude.tgz' | sha512sum -c -",
    f"mkdir -p {CLAUDE_INSTALL_DIR}/bin",
    (
        f"tar -xzf /tmp/claude.tgz -C {CLAUDE_INSTALL_DIR}/bin --strip-components=1 "
        "--no-same-owner package/claude"
    ),
    "rm /tmp/claude.tgz",
    f"chown -R root:root {CLAUDE_INSTALL_DIR}",
    f"chmod -R go-w {CLAUDE_INSTALL_DIR}",
    f'"{CLAUDE_BIN_PATH}" --version | grep -qF "{CLAUDE_VERSION}"',
)

# Pi, a Node program with about a hundred dependencies, installed by `npm ci`
# from a committed lockfile so every package is pinned by its integrity, with
# install scripts off (two dependencies have ones Pi does not need). Root-owned,
# and run by the pinned Node through its `#!/usr/bin/env node`.
PI_VERSION = "1.4.0"
PI_INSTALL_DIR = "/opt/pi"
# `PI_BINARY` in `supervisor-protocol.ts`; a test holds the two equal.
PI_BIN_PATH = f"{PI_INSTALL_DIR}/bin/pi"
PI_LOCK_FILES = ("package.json", "package-lock.json")
REPOSITORY_PI_LOCK_DIR = Path(__file__).resolve().parent / "harnesses" / "pi"
DEPLOYED_PI_LOCK_DIR = Path("/opt/oncue-controller/harnesses/pi")
PI_INSTALL_COMMANDS = (
    (
        f"cd {PI_INSTALL_DIR} && npm ci --ignore-scripts --omit=dev --no-audit --no-fund "
        "--no-update-notifier"
    ),
    f"mkdir -p {PI_INSTALL_DIR}/bin",
    f"ln -s ../node_modules/.bin/pi {PI_BIN_PATH}",
    f"chown -R root:root {PI_INSTALL_DIR}",
    f"chmod -R go-w {PI_INSTALL_DIR}",
    (
        f'[ "$(PI_OFFLINE=1 PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0 HOME=/tmp/pi-version '
        f'{PI_BIN_PATH} --version)" = "{PI_VERSION}" ]'
    ),
    "rm -rf /tmp/pi-version",
)


def pi_lock_dir() -> Path:
    """Pi's lockfile, deployed copy first, resolved like the bundles."""
    if all((DEPLOYED_PI_LOCK_DIR / name).is_file() for name in PI_LOCK_FILES):
        return DEPLOYED_PI_LOCK_DIR
    if all((REPOSITORY_PI_LOCK_DIR / name).is_file() for name in PI_LOCK_FILES):
        return REPOSITORY_PI_LOCK_DIR
    raise error(
        "image_preparation",
        "The sandbox image needs Pi's lockfile (services/sandbox-controller/harnesses/pi).",
        retryable=False,
    )


# Root-owned and 0755, file and directory alike, so the agent user can run
# the binary but cannot modify it.
OPENCODE_INSTALL_DIR = "/opt/opencode"
OPENCODE_BIN_PATH = f"{OPENCODE_INSTALL_DIR}/opencode"

# Node.js, pinned and checksummed like OpenCode, because Debian bookworm's
# `nodejs` is Node 18. The linux-x64 archive is unpacked into /usr/local, first
# on the sandbox PATH. `--no-same-owner` matters: the archive carries the
# release builder's uid, which a root tar keeps by default, leaving the runtime
# the root supervisor executes owned by an unprivileged uid. Only `bin`,
# `include`, `lib`, and `share` are extracted. Version, size, and checksum come
# from nodejs.org's SHASUMS256.txt. Upgrading Node changes what the supervisor
# and bridge run on, so it requires re-running test C.
NODE_VERSION = "24.21.0"
NODE_DIST = f"node-v{NODE_VERSION}-linux-x64"
NODE_URL = f"https://nodejs.org/dist/v{NODE_VERSION}/{NODE_DIST}.tar.gz"
NODE_ARCHIVE_SIZE_BYTES = 58088022
NODE_SHA256 = "6e1db87ef58b8819e5d5402eff1536491b18edd8eb7bee5ef7897876e88dc5ff"
NODE_INSTALL_PREFIX = "/usr/local"
NODE_OWNED_PATHS = (
    f"{NODE_INSTALL_PREFIX}/bin/node",
    f"{NODE_INSTALL_PREFIX}/bin/npm",
    f"{NODE_INSTALL_PREFIX}/bin/npx",
    f"{NODE_INSTALL_PREFIX}/bin/corepack",
    f"{NODE_INSTALL_PREFIX}/include/node",
    f"{NODE_INSTALL_PREFIX}/lib/node_modules",
)
NODE_INSTALL_COMMANDS = (
    f"curl -fsSL -o /tmp/node.tar.gz {NODE_URL}",
    f'[ "$(stat -c%s /tmp/node.tar.gz)" = "{NODE_ARCHIVE_SIZE_BYTES}" ]',
    f"echo '{NODE_SHA256}  /tmp/node.tar.gz' | sha256sum -c -",
    (
        f"tar -xzf /tmp/node.tar.gz -C {NODE_INSTALL_PREFIX} --strip-components=1 --no-same-owner "
        f"{NODE_DIST}/bin {NODE_DIST}/include {NODE_DIST}/lib {NODE_DIST}/share"
    ),
    "rm /tmp/node.tar.gz",
    f'[ "$(node --version)" = "v{NODE_VERSION}" ]',
    # Every path the ownership check relies on must exist, so a release that
    # drops one fails here instead of passing that check vacuously.
    "for p in " + " ".join(NODE_OWNED_PATHS) + '; do [ -e "$p" ] || { echo "missing $p"; exit 1; }; done',
)

# What the root supervisor and every check execute from `/usr/local` must be
# root's and not writable by group or others. Symlinks are skipped (their mode
# is always 777), and `find`'s errors go to the same stream so an unreadable
# path fails the check. `share` is not executed and is left out, because
# Debian ships `/usr/local/share/fonts` group-writable to `staff`.
def ownership_check(*roots: str) -> str:
    """The build step that fails unless everything under `roots` is root's and
    writable by nobody else (symlinks skipped, `find`'s errors counted)."""
    return (
        f'[ -z "$(find {" ".join(roots)} ! -type l '
        '\\( ! -user root -o ! -group root -o -perm /022 \\) -print 2>&1)" ]'
    )


RUNTIME_ROOTS = ("/usr/local/bin", "/usr/local/lib", "/usr/local/include")
RUNTIME_OWNERSHIP_CHECK = ownership_check(*RUNTIME_ROOTS)

# One layer per installed harness, built after the OpenCode, Node, and pnpm
# layer and before the bridge's files. Modal caches a layer by its commands and
# everything before it, so a Codex bump rebuilds only its layer and what
# follows. `test_images.py` pins the order. Each harness layer ends with the
# ownership check widened to its install directory, and the image's last step
# repeats it. A layer's files (Pi's lockfile) land just before its commands.
CODEX_LAYER_COMMANDS = (
    AGENT_CODEX_HOME_COMMAND,
    *CODEX_INSTALL_COMMANDS,
    ownership_check(*RUNTIME_ROOTS, CODEX_INSTALL_DIR),
)
CLAUDE_LAYER_COMMANDS = (
    *CLAUDE_INSTALL_COMMANDS,
    ownership_check(*RUNTIME_ROOTS, CLAUDE_INSTALL_DIR),
)
PI_LAYER_COMMANDS = (
    *PI_INSTALL_COMMANDS,
    ownership_check(*RUNTIME_ROOTS, PI_INSTALL_DIR),
)


def harness_layer_files(harness: str) -> tuple[tuple[str, str], ...]:
    """The local files a harness's layer adds before its commands, as (source, image path)."""
    if harness != "pi":
        return ()
    lock = pi_lock_dir()
    return tuple((str(lock / name), f"{PI_INSTALL_DIR}/{name}") for name in PI_LOCK_FILES)

# The agent's browser (record 02, "The agent's browser"): a third Unix user
# with a home only it can open, so the agent cannot read the browser's profile
# and the browser cannot read the agent's tree except through the pages it is
# sent to. `BROWSER_UID` and `BROWSER_HOME` in `supervisor-protocol.ts`.
BROWSER_UID = 1002
BROWSER_HOME = "/home/oncue-browser"
# The host the supervisor's `start_browser` runs as that user, beside the
# runtime host and held the same way. `BROWSER_HOST_PATH` in
# `supervisor-protocol.ts`; a test holds the two equal.
BROWSER_HOST_PATH = f"{RUNTIME_HOST_DIR}/browser-host.mjs"
# playwright-core, the host's one dependency, installed beside it by `npm ci`
# from a committed lockfile with install scripts off, so it downloads no
# browser of its own. Must equal the bridge's own pin in its package.json.
PLAYWRIGHT_VERSION = "1.65.0"
PLAYWRIGHT_LOCK_FILES = ("package.json", "package-lock.json")
REPOSITORY_PLAYWRIGHT_LOCK_DIR = Path(__file__).resolve().parent / "harnesses" / "playwright"
DEPLOYED_PLAYWRIGHT_LOCK_DIR = Path("/opt/oncue-controller/harnesses/playwright")

# The headless shell that pinned playwright-core drives, from Chrome for
# Testing. Google publishes only the object's MD5 and CRC32C, so the SHA-256
# is OnCue's own, measured from a download whose MD5 and CRC32C matched
# Google's. Were it None the shell would be left out, `imageHasBrowser` would
# find no browser, and no session would be offered the browser tools.
CHROME_HEADLESS_SHELL_VERSION = "158.0.8127.18"
CHROME_HEADLESS_SHELL_URL = (
    "https://storage.googleapis.com/chrome-for-testing-public/"
    f"{CHROME_HEADLESS_SHELL_VERSION}/linux64/chrome-headless-shell-linux64.zip"
)
CHROME_HEADLESS_SHELL_SIZE_BYTES = 131998580
CHROME_HEADLESS_SHELL_SHA256: str | None = (
    "18352d22cb0cdf520cbff2ad8c41391f0e02a72886cb53b0fde4bdfc4bd075d6"
)
BROWSER_INSTALL_DIR = "/opt/oncue-browser"
# `BROWSER_EXECUTABLE` in `supervisor-protocol.ts`; a test holds the two equal.
BROWSER_EXECUTABLE = f"{BROWSER_INSTALL_DIR}/chrome-headless-shell"

# Fonts, so a screenshot shows text rather than boxes, and unzip for the
# shell's archive. The shell's shared libraries come with the distribution's
# Chromium, already in `_APT_PACKAGES`.
BROWSER_APT_PACKAGES = ("fonts-liberation", "fonts-noto-color-emoji", "unzip")


def playwright_lock_dir() -> Path:
    """playwright-core's lockfile, deployed copy first, resolved like Pi's."""
    if all((DEPLOYED_PLAYWRIGHT_LOCK_DIR / name).is_file() for name in PLAYWRIGHT_LOCK_FILES):
        return DEPLOYED_PLAYWRIGHT_LOCK_DIR
    if all((REPOSITORY_PLAYWRIGHT_LOCK_DIR / name).is_file() for name in PLAYWRIGHT_LOCK_FILES):
        return REPOSITORY_PLAYWRIGHT_LOCK_DIR
    raise error(
        "image_preparation",
        "The sandbox image needs playwright-core's lockfile "
        "(services/sandbox-controller/harnesses/playwright).",
        retryable=False,
    )


def browser_shell_commands(sha256: str | None) -> tuple[str, ...]:
    """The headless shell's download, check, and root-owned unpack, or nothing
    while its checksum is unmeasured."""
    if sha256 is None:
        return ()
    return (
        f"curl -fsSL -o /tmp/chrome-headless-shell.zip {CHROME_HEADLESS_SHELL_URL}",
        f'[ "$(stat -c%s /tmp/chrome-headless-shell.zip)" = "{CHROME_HEADLESS_SHELL_SIZE_BYTES}" ]',
        f"echo '{sha256}  /tmp/chrome-headless-shell.zip' | sha256sum -c -",
        "unzip -q /tmp/chrome-headless-shell.zip -d /tmp/chrome-headless-shell",
        f"mv /tmp/chrome-headless-shell/chrome-headless-shell-linux64 {BROWSER_INSTALL_DIR}",
        "rm -rf /tmp/chrome-headless-shell.zip /tmp/chrome-headless-shell",
        f"chown -R root:root {BROWSER_INSTALL_DIR}",
        f"chmod -R go-w {BROWSER_INSTALL_DIR}",
        f'"{BROWSER_EXECUTABLE}" --version | grep -qF "{CHROME_HEADLESS_SHELL_VERSION}"',
    )


def browser_install_dirs(sha256: str | None) -> tuple[str, ...]:
    """The directories the browser layer adds outside `/usr/local`."""
    return () if sha256 is None else (BROWSER_INSTALL_DIR,)


def browser_layer_commands(sha256: str | None) -> tuple[str, ...]:
    """The browser's layer: its user, its fonts, playwright-core, and the shell
    when its checksum is known, ending with the ownership check."""
    return (
        f"useradd --uid {BROWSER_UID} --create-home --shell /usr/sbin/nologin oncue-browser",
        f"install -d -m 0700 -o {BROWSER_UID} -g {BROWSER_UID} {BROWSER_HOME}",
        "apt-get update",
        "apt-get install -y --no-install-recommends " + " ".join(BROWSER_APT_PACKAGES),
        "rm -rf /var/lib/apt/lists/*",
        (
            f"cd {RUNTIME_HOST_DIR} && npm ci --ignore-scripts --omit=dev --no-audit --no-fund "
            "--no-update-notifier"
        ),
        (
            f'[ "$(node -p "require(\'{RUNTIME_HOST_DIR}/node_modules/playwright-core/'
            f'package.json\').version")" = "{PLAYWRIGHT_VERSION}" ]'
        ),
        *browser_shell_commands(sha256),
        ownership_check(*RUNTIME_ROOTS, *browser_install_dirs(sha256)),
    )


def browser_layer_files() -> tuple[tuple[str, str], ...]:
    """The lockfile the browser layer installs from, as (source, image path)."""
    lock = playwright_lock_dir()
    return tuple(
        (str(lock / name), f"{RUNTIME_HOST_DIR}/{name}") for name in PLAYWRIGHT_LOCK_FILES
    )


# Antigravity's CLI (`agy`): Google's Linux x64 tarball from its public
# bucket, the build its installer's manifest named
# (`antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/
# linux_amd64.json`), pinned by size and by the SHA-512 that manifest
# publishes, which matched a download. The manifest names only the newest
# version, so the address carries the build id. The tarball holds one binary,
# `antigravity`, installed root's as `agy`.
ANTIGRAVITY_VERSION = "1.5.23"
ANTIGRAVITY_URL = (
    "https://storage.googleapis.com/antigravity-public/antigravity-cli/"
    f"{ANTIGRAVITY_VERSION}-4790387785728000/linux-x64/cli_linux_x64.tar.gz"
)
ANTIGRAVITY_SIZE_BYTES = 105384468
ANTIGRAVITY_SHA512 = (
    "cc4e39f1b45ea810ffebb0616d0d411202462429078fc95bd70ca944f6d9845c"
    "55b07c2a768107b19460aa8b7cdd83ec6894d050d43eba56dcee36414ca88397"
)
# `binary` in its definition; a test holds the two equal.
ANTIGRAVITY_INSTALL_DIR = "/opt/antigravity"
ANTIGRAVITY_BIN_PATH = f"{ANTIGRAVITY_INSTALL_DIR}/bin/agy"
ANTIGRAVITY_PREPARE_HOME = "/tmp/agy-prepare"
ANTIGRAVITY_LAYER_COMMANDS = (
    f"curl -fsSL -o /tmp/agy.tar.gz {ANTIGRAVITY_URL}",
    f'[ "$(stat -c%s /tmp/agy.tar.gz)" = "{ANTIGRAVITY_SIZE_BYTES}" ]',
    f"echo '{ANTIGRAVITY_SHA512}  /tmp/agy.tar.gz' | sha512sum -c -",
    "mkdir -p /tmp/agy",
    "tar -xzf /tmp/agy.tar.gz -C /tmp/agy antigravity",
    f"install -D -o root -g root -m 0755 /tmp/agy/antigravity {ANTIGRAVITY_BIN_PATH}",
    "rm -rf /tmp/agy /tmp/agy.tar.gz",
    # Its version, run in a throwaway home with its updater off, so the build
    # fails on a binary that does not start or is not the pinned one.
    f"mkdir -p {ANTIGRAVITY_PREPARE_HOME}",
    (
        f"env -i PATH=/usr/bin:/bin HOME={ANTIGRAVITY_PREPARE_HOME} AGY_CLI_DISABLE_AUTO_UPDATE=true "
        f'{ANTIGRAVITY_BIN_PATH} --version | grep -qF "{ANTIGRAVITY_VERSION}"'
    ),
    f"rm -rf {ANTIGRAVITY_PREPARE_HOME}",
    f"chown -R root:root {ANTIGRAVITY_INSTALL_DIR}",
    f"chmod -R go-w {ANTIGRAVITY_INSTALL_DIR}",
    ownership_check(*RUNTIME_ROOTS, ANTIGRAVITY_INSTALL_DIR),
)

# Every harness layer the image can carry, in build order: the open-source
# harnesses first, so naming a proprietary one rebuilds only what follows
# them. `test_images.py` pins the order.
HARNESS_LAYERS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("codex", CODEX_LAYER_COMMANDS),
    ("pi", PI_LAYER_COMMANDS),
    ("claude", CLAUDE_LAYER_COMMANDS),
    ("antigravity", ANTIGRAVITY_LAYER_COMMANDS),
)
HARNESS_INSTALL_DIR_OF: dict[str, str] = {
    "codex": CODEX_INSTALL_DIR,
    "pi": PI_INSTALL_DIR,
    "claude": CLAUDE_INSTALL_DIR,
    "antigravity": ANTIGRAVITY_INSTALL_DIR,
}

# Which harnesses the image installs (record 02, "Harnesses in the image").
# OpenCode, Codex, and Pi are open source and always installed. Claude Code
# and Antigravity are proprietary, so the operator, who answers for their
# terms, installs one only by naming it here: comma-separated ids, or `all`. Read where the image is defined, so `pnpm controller` takes it
# from its shell and `modal deploy` bakes the deploying shell's value into the
# controller's own image (`controller_image`).
SANDBOX_HARNESSES_ENV_KEY = "ONCUE_SANDBOX_HARNESSES"
ALWAYS_INSTALLED_HARNESSES = ("opencode", "codex", "pi")
OPERATOR_NAMED_HARNESSES = ("claude", "antigravity")
# The catalog's order (`HARNESS_IDS` in `packages/protocol`); a test holds the two equal.
ALL_HARNESSES = (*ALWAYS_INSTALLED_HARNESSES, *OPERATOR_NAMED_HARNESSES)


def parse_sandbox_harnesses(value: str | None) -> tuple[str, ...]:
    """Every harness the image installs for a setting's value, in catalog
    order. Unset or blank installs the open-source three; an unknown name is
    refused, so a typo never builds an image without the harness meant."""
    named = {part.strip().lower() for part in (value or "").split(",")} - {""}
    if "all" in named:
        if named != {"all"}:
            raise _configuration(
                f"{SANDBOX_HARNESSES_ENV_KEY} is `all` or a list of harnesses, not both"
            )
        return ALL_HARNESSES
    unknown = sorted(named - set(ALL_HARNESSES))
    if unknown:
        raise _configuration(
            f"{SANDBOX_HARNESSES_ENV_KEY} names an unknown harness: {', '.join(unknown)}. "
            f"Name any of {', '.join(OPERATOR_NAMED_HARNESSES)}, or `all`; "
            f"{', '.join(ALWAYS_INSTALLED_HARNESSES)} are always installed."
        )
    return tuple(
        harness
        for harness in ALL_HARNESSES
        if harness in ALWAYS_INSTALLED_HARNESSES or harness in named
    )


def installed_harnesses() -> tuple[str, ...]:
    """The harnesses this controller's image installs, from its environment."""
    return parse_sandbox_harnesses(os.environ.get(SANDBOX_HARNESSES_ENV_KEY))


def canonical_sandbox_harnesses(installed: tuple[str, ...]) -> str:
    """The setting's value that names exactly `installed`: the operator-named
    harnesses it holds, comma-separated, or empty for the default set."""
    return ",".join(harness for harness in OPERATOR_NAMED_HARNESSES if harness in installed)


def harness_layers(installed: tuple[str, ...]) -> tuple[tuple[str, tuple[str, ...]], ...]:
    """The `HARNESS_LAYERS` rows `installed` names, in build order."""
    return tuple((harness, commands) for harness, commands in HARNESS_LAYERS if harness in installed)


def image_ownership_check(installed: tuple[str, ...]) -> str:
    """The image's last step: the ownership check over `/usr/local` and every
    installed harness's and the browser's directory. A directory not installed
    is left out, since `find` on a missing path fails the check."""
    return ownership_check(
        *RUNTIME_ROOTS,
        *(HARNESS_INSTALL_DIR_OF[harness] for harness, _ in harness_layers(installed)),
        *browser_install_dirs(CHROME_HEADLESS_SHELL_SHA256),
    )


# Verification installs a repository's dependencies from its lockfile before
# any check, and a pnpm lockfile needs pnpm. Pinned to this repository's
# version, installed root-owned through the pinned Node's npm, and checked by
# version. yarn is not installed: a yarn lockfile's install fails and its
# required checks are recorded as skipped.
PNPM_VERSION = "10.24.0"
PNPM_INSTALL_COMMAND = f"npm install --global pnpm@{PNPM_VERSION}"
PNPM_VERIFY_COMMAND = f'[ "$(pnpm --version)" = "{PNPM_VERSION}" ]'

# Test C requires no practical privilege-escalation path, and the base image
# carries setuid and setgid files (su, mount, passwd, chrome-sandbox, and
# others) that nothing in the sandbox needs: remote Git is HTTPS through the
# bridge and Chromium runs headless with --no-sandbox.
#
# They are removed by the entrypoint at container start, not in the image,
# because Modal's image capture does not keep deletions or mode changes to
# files from the apt layer. Explicit directories rather than `/`, so `find`
# never descends into /proc, /sys, or /dev.
STRIP_SETUID_COMMAND = (
    r"find /usr /bin /sbin /lib /lib64 /opt /etc /var /root /home -type f "
    r"\( -perm -4000 -o -perm -2000 \) -delete"
)

# Modal starts a sandbox with `/tmp` at 777 and no sticky bit, so any user
# could remove or rename another's files there. The shared temporary
# directories are set to 1777 at container start, as root, before any other
# process exists; like the setuid strip, a mode change in the image would not
# survive Modal's capture.
SHARED_TMP_DIRS = ("/tmp", "/var/tmp", "/dev/shm")
STICKY_TMP_COMMAND = (
    "for d in " + " ".join(SHARED_TMP_DIRS) + '; do if [ -d "$d" ]; then chmod 1777 "$d"; fi; done'
)

# The entrypoint stays root and hands off to the root supervisor under `tini`
# as a subreaper (`-s`), because Modal's own init is PID 1. The bootstrap
# credential passes through `tini`'s exec to the supervisor, which moves it to
# the bridge-owned file and drops it from its environment before spawning
# anything (record 02). The umask is 022, not 077: the bridge and the agent
# inherit it, and the bridge must read the agent's files to diff and push.
ENTRYPOINT_SCRIPT = f"""#!/bin/sh
set -eu
{STRIP_SETUID_COMMAND}
{STICKY_TMP_COMMAND}
umask 022
exec tini -s -- node {SUPERVISOR_BUNDLE_PATH}
"""

# Answers git's credential prompts with a GitHub App installation token that
# never appears in argv, the environment, or a file: the bridge opens fd 3
# onto a pipe holding the token, and the script never echoes `$1`, which
# could leak the token into a log. Root-owned and 0555 so the bridge (git's
# user, record 07) cannot change it.
ASKPASS_SCRIPT = """#!/bin/sh
set -eu
case "$1" in
  *sername*) printf '%s\\n' 'x-access-token' ;;
  *) IFS= read -r token <&3
     printf '%s\\n' "$token" ;;
esac
"""

# Record 02's sandbox contents. Chromium comes from the distribution so the
# image has one package manager to audit. Node is installed separately above.
# Postgres and Redis are installed so a repository can ask for them in
# `.oncue/project.yaml`; nothing starts either until the supervisor's
# `start_service` does, as its own package user, bound to loopback.
# The one directory a workspace snapshot copies and a restore mounts. A
# constant so no request can name a path; the actor-boundary check fails if it
# reaches the supervisor's state under `/var/lib/oncue`, the bridge's under
# `/opt/oncue`, or any home directory.
SNAPSHOT_DIRECTORY = "/workspace"

# Where a restore mounts a saved tree: beside the work tree, never over it, so
# the bridge's fresh clone stays the tree and only ignored files are copied
# from here. `RESTORE_DIR` in `services/bridge/src/supervisor-protocol.ts`.
RESTORE_DIRECTORY = "/mnt/oncue-restore"

# Modal's bound on `snapshot_directory` defaults to 55 s; 80 MB in 20,000
# files took 14 s when probed, so a large tree gets room.
SNAPSHOT_TIMEOUT_SECONDS = 120

# The longest a caller may ask Modal to keep a snapshot: Modal's own default.
MAX_SNAPSHOT_TTL_SECONDS = 30 * 24 * 60 * 60

# At most this many images per delete request, so one call is bounded.
MAX_SNAPSHOT_DELETES = 20

_APT_PACKAGES = (
    "ca-certificates",
    "chromium",
    "curl",
    "git",
    # For the terminal (record 02, "The terminal"): `ps` and `top`, and a pager.
    "less",
    "postgresql",
    "procps",
    "redis-server",
    "tini",
    "util-linux",
)

_RESOURCE_CLASSES: dict[str, dict[str, Any]] = {
    # `(request, limit)` pairs. Modal bills sandboxes on `max(request,
    # actual)`, so the request is what an idle sandbox costs while the agent
    # waits on the model, and the limit is what a repository's tests may use
    # and pay for while they run. Above the memory limit Modal kills the
    # sandbox; above the CPU limit it throttles.
    "standard": {"cpu": (0.5, 4.0), "memory": (2048, 16384)},
}

# `(timeout, idle_timeout)` in seconds, with no idle timeout on purpose.
# Modal counts a sandbox as active only while an exec runs, stdin is written,
# or a tunnel holds a connection, and OnCue's bridge only dials out, so an
# `idle_timeout` would be an absolute cap from create. The idle stop is the
# session object's alarm (record 11); the 24-hour `timeout` is only a
# backstop. The policy name stays because the Worker sends it and the two
# deploy separately.
_EXPIRATION_POLICIES: dict[str, tuple[int, int | None]] = {
    "idle_20m": (86_400, None),
}


# The bridge bundle lives in one of two places. In a checkout,
# `services/bridge/build.ts` writes it beside this file's parent. In the
# deployed controller's container, which has no checkout, `controller_image`
# copies it to the DEPLOYED path.
DEPLOYED_BRIDGE_BUNDLE = "/opt/oncue-controller/bridge.mjs"

REPOSITORY_BRIDGE_BUNDLE = str(
    Path(__file__).resolve().parent.parent / "bridge" / "dist" / "bridge.mjs"
)

# The root supervisor bundle `tini` execs, resolved the same two ways.
DEPLOYED_SUPERVISOR_BUNDLE = "/opt/oncue-controller/supervisor.mjs"

REPOSITORY_SUPERVISOR_BUNDLE = str(
    Path(__file__).resolve().parent.parent / "bridge" / "dist" / "supervisor.mjs"
)

# The runtime host bundle, looked for beside the supervisor bundle wherever
# that one was found.
DEPLOYED_RUNTIME_HOST_BUNDLE = "/opt/oncue-controller/runtime-host.mjs"

REPOSITORY_RUNTIME_HOST_BUNDLE = str(
    Path(__file__).resolve().parent.parent / "bridge" / "dist" / "runtime-host.mjs"
)

# The browser host bundle, looked for beside the supervisor bundle too.
DEPLOYED_BROWSER_HOST_BUNDLE = "/opt/oncue-controller/browser-host.mjs"

REPOSITORY_BROWSER_HOST_BUNDLE = str(
    Path(__file__).resolve().parent.parent / "bridge" / "dist" / "browser-host.mjs"
)

# OnCue's Pi extension bundle, looked for beside the supervisor bundle too.
DEPLOYED_PI_EXTENSION_BUNDLE = "/opt/oncue-controller/pi-extension.mjs"

REPOSITORY_PI_EXTENSION_BUNDLE = str(
    Path(__file__).resolve().parent.parent / "bridge" / "dist" / "pi-extension.mjs"
)

# The terminal host's source, resolved the same two ways. It is a source file,
# not build output, so the repository copy is always there.
DEPLOYED_TERMINAL_HOST = "/opt/oncue-controller/terminal-host.py"

REPOSITORY_TERMINAL_HOST = str(Path(__file__).resolve().parent / "sandbox" / "terminal_host.py")


def terminal_host_path() -> str:
    """Where the terminal host's source is, deployed copy first."""
    if Path(DEPLOYED_TERMINAL_HOST).is_file():
        return DEPLOYED_TERMINAL_HOST
    return REPOSITORY_TERMINAL_HOST

# Deployed by `app.py`; listed here beside the image that carries them.
CONTROLLER_MODULES = (
    "app",
    "connection",
    "errors",
    "images",
    "models",
    "network",
    "prepare",
    "sandboxes",
)

PINNED_MODAL_VERSION = "1.5.5"


def _missing_bundle_error(which: str) -> Any:
    return error(
        "image_preparation",
        f"The sandbox image needs the {which} bundle; "
        "run `pnpm --filter @oncue/bridge build` before deploying the controller.",
        retryable=False,
    )


def bridge_bundle_path() -> str:
    """Where the bridge bundle is, deployed copy first.

    Neither existing means the bridge build was not run before deploying,
    reported as `image_preparation` with the fix rather than as a
    file-not-found from inside the Modal SDK.
    """
    if Path(DEPLOYED_BRIDGE_BUNDLE).is_file():
        return DEPLOYED_BRIDGE_BUNDLE
    if Path(REPOSITORY_BRIDGE_BUNDLE).is_file():
        return REPOSITORY_BRIDGE_BUNDLE
    raise _missing_bundle_error("bridge")


def supervisor_bundle_path() -> str:
    """Where the supervisor bundle is, resolved like `bridge_bundle_path()`."""
    if Path(DEPLOYED_SUPERVISOR_BUNDLE).is_file():
        return DEPLOYED_SUPERVISOR_BUNDLE
    if Path(REPOSITORY_SUPERVISOR_BUNDLE).is_file():
        return REPOSITORY_SUPERVISOR_BUNDLE
    raise _missing_bundle_error("supervisor")


def controller_image(base: Any = None) -> Any:
    """The image the controller itself runs in, not the one sessions run in.

    `add_local_python_source` carries `.py` files only, so the
    `add_local_file` lines are what ship the bundles; without them every
    create in the deployed controller fails. `base` lets `test_images.py` pass
    a recorder, since a built `modal.Image` keeps its layers private.

    The operator's `ONCUE_SANDBOX_HARNESSES` is read here, in the shell that
    runs `modal deploy`, and set in the controller's environment in its
    canonical form, so an unknown name fails the deploy and the deployed
    controller builds the set that was named.
    """
    harnesses = canonical_sandbox_harnesses(installed_harnesses())
    if base is None:
        base = modal.Image.debian_slim(python_version="3.12")
    return (
        base.pip_install(f"modal=={PINNED_MODAL_VERSION}", "fastapi[standard]>=0.115")
        .env({SANDBOX_HARNESSES_ENV_KEY: harnesses})
        .add_local_file(REPOSITORY_BRIDGE_BUNDLE, DEPLOYED_BRIDGE_BUNDLE, copy=True)
        .add_local_file(REPOSITORY_SUPERVISOR_BUNDLE, DEPLOYED_SUPERVISOR_BUNDLE, copy=True)
        .add_local_file(REPOSITORY_RUNTIME_HOST_BUNDLE, DEPLOYED_RUNTIME_HOST_BUNDLE, copy=True)
        .add_local_file(REPOSITORY_PI_EXTENSION_BUNDLE, DEPLOYED_PI_EXTENSION_BUNDLE, copy=True)
        .add_local_file(REPOSITORY_BROWSER_HOST_BUNDLE, DEPLOYED_BROWSER_HOST_BUNDLE, copy=True)
        .add_local_file(REPOSITORY_TERMINAL_HOST, DEPLOYED_TERMINAL_HOST, copy=True)
        .add_local_file(
            str(REPOSITORY_PLAYWRIGHT_LOCK_DIR / "package.json"),
            str(DEPLOYED_PLAYWRIGHT_LOCK_DIR / "package.json"),
            copy=True,
        )
        .add_local_file(
            str(REPOSITORY_PLAYWRIGHT_LOCK_DIR / "package-lock.json"),
            str(DEPLOYED_PLAYWRIGHT_LOCK_DIR / "package-lock.json"),
            copy=True,
        )
        .add_local_file(
            str(REPOSITORY_PI_LOCK_DIR / "package.json"),
            str(DEPLOYED_PI_LOCK_DIR / "package.json"),
            copy=True,
        )
        .add_local_file(
            str(REPOSITORY_PI_LOCK_DIR / "package-lock.json"),
            str(DEPLOYED_PI_LOCK_DIR / "package-lock.json"),
            copy=True,
        )
        .add_local_python_source(*CONTROLLER_MODULES)
    )


def base_image(
    bridge_bundle: str | None = None,
    supervisor_bundle: str | None = None,
    harnesses: tuple[str, ...] | None = None,
) -> modal.Image:
    """The image every session's main container starts from.

    `harnesses` is what it installs; omitted, the controller's own setting
    (`installed_harnesses`). OpenCode is always in the base layer.

    The bundles are added as files because they are unpublished build output
    that must match the control plane exactly. Omitted paths are resolved by
    `*_bundle_path()`. A missing bundle raises `image_preparation` naming the
    bridge build, checked bridge first so a build missing all of them names
    one thing to fix.
    """
    installed = installed_harnesses() if harnesses is None else harnesses
    if bridge_bundle is None:
        bridge_bundle = bridge_bundle_path()
    if not Path(bridge_bundle).is_file():
        raise _missing_bundle_error("bridge")
    if supervisor_bundle is None:
        supervisor_bundle = supervisor_bundle_path()
    if not Path(supervisor_bundle).is_file():
        raise _missing_bundle_error("supervisor")
    runtime_host_bundle = str(Path(supervisor_bundle).parent / "runtime-host.mjs")
    if not Path(runtime_host_bundle).is_file():
        raise _missing_bundle_error("runtime host")
    pi_extension_bundle = str(Path(supervisor_bundle).parent / "pi-extension.mjs")
    if not Path(pi_extension_bundle).is_file():
        raise _missing_bundle_error("Pi extension")
    browser_host_bundle = str(Path(supervisor_bundle).parent / "browser-host.mjs")
    if not Path(browser_host_bundle).is_file():
        raise _missing_bundle_error("browser host")
    # The OpenCode, Node, and pnpm layer. No harness but OpenCode is installed here.
    image = (
        modal.Image.debian_slim(python_version="3.12")
        .apt_install(*_APT_PACKAGES)
        .run_commands(
            f"useradd --uid {BRIDGE_UID} --create-home --shell /usr/sbin/nologin oncue-bridge",
            f"useradd --uid {AGENT_UID} --create-home --shell /bin/sh oncue-agent",
            AGENT_TMP_DIR_COMMAND,
            f"mkdir -p {BRIDGE_HOME} {AGENT_WORKDIR} {OPENCODE_INSTALL_DIR}",
            # Chowned to the bridge user at build because the bridge clones the
            # repository into it; the supervisor chowns it to the agent user at
            # runtime, right before starting the agent.
            f"chown {BRIDGE_UID}:{BRIDGE_UID} {AGENT_WORKDIR}",
            # `sha256sum -c` fails the build on a mismatch. The size check
            # before it turns a truncated or redirected download into a clear
            # early failure.
            f"curl -fsSL -o /tmp/opencode.tar.gz {OPENCODE_URL}",
            f'[ "$(stat -c%s /tmp/opencode.tar.gz)" = "{OPENCODE_ARCHIVE_SIZE_BYTES}" ]',
            f"echo '{OPENCODE_SHA256}  /tmp/opencode.tar.gz' | sha256sum -c -",
            f"tar -xzf /tmp/opencode.tar.gz -C {OPENCODE_INSTALL_DIR} opencode",
            "rm /tmp/opencode.tar.gz",
            f"chown root:root {OPENCODE_INSTALL_DIR} {OPENCODE_BIN_PATH}",
            f"chmod 0755 {OPENCODE_INSTALL_DIR} {OPENCODE_BIN_PATH}",
            *NODE_INSTALL_COMMANDS,
            PNPM_INSTALL_COMMAND,
            PNPM_VERIFY_COMMAND,
            RUNTIME_OWNERSHIP_CHECK,
        )
    )
    # One layer per installed harness, each its own cache entry (`HARNESS_LAYERS`).
    for harness, commands in harness_layers(installed):
        for source, remote in harness_layer_files(harness):
            image = image.add_local_file(source, remote, copy=True)
        image = image.run_commands(*commands)
    # The browser's layer, after the harnesses' and with its own cache entry.
    for source, remote in browser_layer_files():
        image = image.add_local_file(source, remote, copy=True)
    image = image.run_commands(*browser_layer_commands(CHROME_HEADLESS_SHELL_SHA256))
    return (
        image.add_local_file(bridge_bundle, BRIDGE_BUNDLE_PATH, copy=True)
        .add_local_file(supervisor_bundle, SUPERVISOR_BUNDLE_PATH, copy=True)
        .add_local_file(runtime_host_bundle, RUNTIME_HOST_PATH, copy=True)
        .add_local_file(pi_extension_bundle, PI_EXTENSION_PATH, copy=True)
        .add_local_file(browser_host_bundle, BROWSER_HOST_PATH, copy=True)
        .add_local_file(terminal_host_path(), TERMINAL_HOST_PATH, copy=True)
        .add_local_file(_entrypoint_file(), ENTRYPOINT_PATH, copy=True)
        .add_local_file(_askpass_file(), ASKPASS_PATH, copy=True)
        # Ownership is set after every file lands, because `add_local_file`
        # recreates the directory root-owned and world-listable. The bridge
        # home stays 0700 and bridge-owned (root bypasses DAC checks to read
        # `supervisor.mjs` inside it). `supervisor.mjs` and `askpass` are then
        # reclaimed for root, so neither the bridge nor the agent can modify
        # them.
        .run_commands(
            f"chown -R {BRIDGE_UID}:{BRIDGE_UID} {BRIDGE_HOME}",
            f"chmod 0700 {BRIDGE_HOME}",
            f"chmod 0500 {ENTRYPOINT_PATH}",
            f"chmod 0400 {BRIDGE_BUNDLE_PATH}",
            f"chown root:root {SUPERVISOR_BUNDLE_PATH} {ASKPASS_PATH}",
            f"chmod 0400 {SUPERVISOR_BUNDLE_PATH}",
            f"chmod 0555 {ASKPASS_PATH}",
            # The runtime host: root's file in root's directory, readable by
            # the agent user who runs it and writable by nobody else.
            # The terminal and browser hosts are held the same way.
            f"chown root:root {RUNTIME_HOST_DIR} {RUNTIME_HOST_PATH} {PI_EXTENSION_PATH}"
            f" {TERMINAL_HOST_PATH} {BROWSER_HOST_PATH}",
            f"chmod 0755 {RUNTIME_HOST_DIR}",
            f"chmod 0444 {RUNTIME_HOST_PATH} {PI_EXTENSION_PATH} {TERMINAL_HOST_PATH}"
            f" {BROWSER_HOST_PATH}",
            TERMINAL_HOST_CHECK,
            image_ownership_check(installed),
        )
    )


def _script_file(stem: str, content: str) -> str:
    """`content` as a local file for `add_local_file`, safe under concurrency.

    The path is named by the content's digest and written through a unique
    temporary file and an atomic rename, so two requests building the image at
    once never read a half-written script, and a path never holds anything but
    its own content. Modal caches a file by content, so an unchanged script
    never rebuilds.
    """
    digest = hashlib.sha256(content.encode()).hexdigest()[:16]
    directory = Path(tempfile.gettempdir())
    path = directory / f"{stem}-{digest}.sh"
    if path.is_file() and path.read_text() == content:
        return str(path)
    descriptor, staging = tempfile.mkstemp(prefix=f"{stem}-", suffix=".tmp", dir=directory)
    with os.fdopen(descriptor, "w") as handle:
        handle.write(content)
    os.replace(staging, path)
    return str(path)


def _entrypoint_file() -> str:
    """The entrypoint as a local file. Each `run_commands` entry becomes one
    Dockerfile `RUN` line, which cannot hold a multi-line script."""
    return _script_file("oncue-sandbox-entrypoint", ENTRYPOINT_SCRIPT)


def _askpass_file() -> str:
    """The askpass script as a local file, for the same reason as the entrypoint."""
    return _script_file("oncue-sandbox-askpass", ASKPASS_SCRIPT)


# Keyed by each input's path, size, and modification time, so a rebuilt
# bundle changes the version without restarting the controller, and an
# unchanged one is not read again on every request.
_VERSION_CACHE: dict[tuple[str, tuple[tuple[str, int, int], ...]], str] = {}


def image_version() -> str:
    """A digest of everything the sandbox image is built from.

    It covers this module, whose constants and commands are the image's recipe,
    the bundles, and the harnesses the operator's setting installs, so two
    sets never share a version. It names an image without building it, so the
    controller can tell whether a workspace's prepared image is the current
    one. A comment-only change here also changes it, which costs one needless
    preparation and nothing else.
    """
    harnesses = ",".join(installed_harnesses())
    inputs = (
        str(Path(__file__).resolve()),
        bridge_bundle_path(),
        supervisor_bundle_path(),
        str(Path(supervisor_bundle_path()).parent / "runtime-host.mjs"),
        str(Path(supervisor_bundle_path()).parent / "browser-host.mjs"),
        terminal_host_path(),
    )
    keys: list[tuple[str, int, int]] = []
    for name in inputs:
        stat = Path(name).stat()
        keys.append((name, stat.st_size, stat.st_mtime_ns))
    cache_key = (harnesses, tuple(keys))
    cached = _VERSION_CACHE.get(cache_key)
    if cached is not None:
        return cached
    digest = hashlib.sha256()
    for name in inputs:
        digest.update(Path(name).read_bytes())
        digest.update(b"\0")
    digest.update(f"harnesses={harnesses}".encode())
    version = digest.hexdigest()[:20]
    _VERSION_CACHE.clear()
    _VERSION_CACHE[cache_key] = version
    return version


def sandbox_options(
    spec: CreateSpec,
    *,
    image: Any,
    app: Any,
    name: str,
    tags: dict[str, str],
    secrets: list[Any],
) -> dict[str, Any]:
    """Every keyword `Sandbox.create` is called with, as a plain dictionary,
    so a test can assert on it without building an image or reaching Modal."""
    resources = _RESOURCE_CLASSES.get(spec.resourceClass)
    if resources is None:
        raise _configuration(f"unknown resource class: {spec.resourceClass}")
    expiration = _EXPIRATION_POLICIES.get(spec.expirationPolicy)
    if expiration is None:
        raise _configuration(f"unknown expiration policy: {spec.expirationPolicy}")
    timeout, idle_timeout = expiration
    # Imported here because `network` reads this module's constants.
    from network import network_options

    options: dict[str, Any] = {
        "app": app,
        "image": image,
        "name": name,
        "tags": tags,
        "secrets": secrets,
        "env": bridge_environment(spec),
        "workdir": AGENT_WORKDIR,
        "timeout": timeout,
        "idle_timeout": idle_timeout,
        **resources,
        **network_options(spec.networkPolicy),
    }
    if spec.regionPreference is not None:
        options["region"] = spec.regionPreference
    if spec.preview:
        # One raw TLS tunnel, to the relay root splices; nothing else listens publicly.
        options["encrypted_ports"] = [PREVIEW_PORT]
    return options


# Where the bridge dials: the OnCue Worker's public origin for this
# controller's environment. It is a deployment setting, so it lives in the
# same Modal Secret as the controller token.
CONTROL_PLANE_ORIGIN_ENV_KEY = "ONCUE_CONTROL_PLANE_ORIGIN"


def bridge_environment(spec: CreateSpec) -> dict[str, str]:
    """What `services/bridge/src/main.ts` reads at start, and nothing else.

    The bootstrap credential is not here: it arrives as a Secret and the
    entrypoint moves it into a file only the bridge user can read.
    """
    origin = os.environ.get(CONTROL_PLANE_ORIGIN_ENV_KEY, "").strip()
    if not origin.startswith("https://"):
        raise _configuration(
            f"{CONTROL_PLANE_ORIGIN_ENV_KEY} must be the control plane's https origin"
        )
    environment = {
        "ONCUE_SESSION_ID": spec.sessionId,
        "ONCUE_SANDBOX_GENERATION": str(spec.generation),
        "ONCUE_CONTROL_PLANE_ORIGIN": origin,
        "ONCUE_BOOTSTRAP_FILE": BOOTSTRAP_FILE_PATH,
    }
    if spec.preview:
        # Read by the supervisor, which leaves it out of the bridge's environment.
        environment[PREVIEW_PORT_ENV_KEY] = str(PREVIEW_PORT)
    return environment


def entrypoint_command() -> list[str]:
    """The argv `Sandbox.create` is given positionally.

    The bridge's outbound WebSocket does not count as activity for Modal's
    idle timer, so record 11's keep-alive rules run in the control plane.
    """
    return ["/bin/sh", ENTRYPOINT_PATH]


def _configuration(message: str) -> Exception:
    return error("configuration", message, retryable=False)
