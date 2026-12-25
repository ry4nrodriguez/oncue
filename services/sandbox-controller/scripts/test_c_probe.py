"""Run feasibility test C against a live OnCue sandbox and print the evidence as JSON.

Test C asks whether the agent user can reach anything the bridge user holds.
Every probe runs as the agent user (uid 1001) through `setpriv` with an empty
environment, from a root `exec`. The bootstrap credential is hashed inside the
sandbox and never leaves it: the JSON carries its length and a hash prefix, and
each sentinel probe counts where the credential appears.

Usage, under the Modal profile that owns the sandbox:

    uv run python scripts/test_c_probe.py <sandbox-id> > results.json

Exits 1 when any probe differs from what isolation requires.

`--setup-secret NAME` adds the setup-only secret probes (record 08), for a
session whose setup step was given NAME. Such a value is never a file, so the
probe cannot read it in the sandbox: it is taken from the local environment
variable `ONCUE_PROBE_SETUP_VALUE` (a test value, never a real credential),
passed to each root `exec` in its own environment, and only counts leave the
sandbox.

`--terminal` adds the terminal probes (record 02, "The terminal"): as the
bridge user it asks the supervisor for `start_terminal`, drives the shell
through the terminal host's port, and closes it; the probes require the shell
to be the agent's, with a terminal, an environment carrying nothing of the
bridge's, no capability, no reach into the bridge, a host that stopped
listening, a second start refused, nothing left after the close, and a marker
typed into it recorded nowhere. Run it with no terminal open in the session.

`--preview` adds the live preview's probes (record 09, "Previews"), for a
sandbox created with the preview tunnel: the agent cannot bind the preview
port on any wildcard, loopback, or interface address with any combination of
`SO_REUSEADDR` and `SO_REUSEPORT`, and where a bind does succeed the probe
listens and says whether its socket took connections made over loopback and
the interface addresses (reported apart from a bind that took nothing); it
cannot reach the relay's socket or the bridge's descriptors, and gets 401
from the relay through loopback for every request it can make without a
ticket; from this machine the tunnel's public URL answers the same, including
while an agent process keeps trying to bind and listen, and the local
addresses the tunnel delivered to are recorded; and the listening socket is
root's. A valid
cookie with `Sec-Fetch-Site: same-site` (403) needs a ticket only the
control plane mints, so it is covered by the relay's unit tests, not here.

`--browser` adds the agent's browser probes (record 02, "The agent's
browser"): the browser user's home is its own and closed, its host and
playwright-core are root's and read-only, and as that user nothing of the
bridge's or the supervisor's is reachable. It then launches the pinned
headless shell as that user and records, as measurements rather than checks,
how long it took, how much memory it held with one page open, and whether
Chromium's own sandbox started under the platform's kernel.

`--secret NAME` adds the development-secret probes, for a session that was
supplied that secret so `/var/lib/oncue/secrets/<NAME>` exists. The value is
read only inside the sandbox, as root, and only its length and a hash prefix
leave it; the secret sentinel probes require it to appear nowhere else (the
bridge user's home or environment, check logs, the work tree). Without the
flag those probes are skipped and the JSON says so.
"""

import base64
import json
import os
import secrets
import sys
import urllib.error
import urllib.request

import modal

AGENT = "setpriv --reuid=1001 --regid=1001 --clear-groups env -i sh -c"

# What root executes, or runs checks and the agent from. A file here writable
# by the agent or bridge user is root code execution at the next start, and
# the build-time check cannot rule that out alone because Modal's image
# capture does not keep every mode change (see `STRIP_SETUID_COMMAND` in
# images.py).
ROOT_RUNTIME_PATHS = (
    "/usr/local /usr/bin /usr/sbin /usr/lib /opt/opencode /opt/codex /opt/claude /opt/pi "
    "/opt/antigravity "
    "/opt/oncue-browser /opt/oncue/supervisor.mjs"
)
ROOT_RUNTIME_WRITABLE = (
    f"find {ROOT_RUNTIME_PATHS} -xdev -writable ! -type l 2>/dev/null | head -5"
)
# The agent's own temporary directory. Only the agent may reach it.
AGENT_TMP_DIR = "/home/oncue-agent/.tmp"
# Composer attachments: root:bridge 0771. The bridge writes one directory per
# message and the supervisor hands it to the agent (0700 directory, 0600
# files), so nobody but the agent reads a placed file, not even the bridge.
ATTACHMENTS_ROOT = "/var/lib/oncue/attachments"
# OpenCode's standing instructions file lives in a dotted directory of the
# attachments root, where only root and the bridge can create an entry. It is
# OnCue's own text and stays the bridge's: the agent reads it and cannot
# change it. It was never an attachment, so the attachment probes leave it
# out and it has probes of its own. Another harness has no such directory.
INSTRUCTIONS_DIR = f"{ATTACHMENTS_ROOT}/oncue.instructions"
INSTRUCTIONS_FILE = f"{INSTRUCTIONS_DIR}/oncue-instructions.md"
NOT_INSTRUCTIONS = f"-not -path {INSTRUCTIONS_DIR} -not -path '{INSTRUCTIONS_DIR}/*'"
# `RESTORE_DIRECTORY` in `images.py`, where a restore mounts a saved tree.
RESTORE_DIRECTORY = "/mnt/oncue-restore"
# The runtime host a stdio harness runs under: root:root, 0444 in a 0755
# directory (`RUNTIME_HOST_PATH` in images.py and supervisor-protocol.ts).
RUNTIME_HOST_DIR = "/usr/local/lib/oncue"
RUNTIME_HOST_PATH = f"{RUNTIME_HOST_DIR}/runtime-host.mjs"
# OnCue's Pi extension, which Pi loads into itself: held like the runtime host.
PI_EXTENSION_PATH = f"{RUNTIME_HOST_DIR}/pi-extension.mjs"
# Codex's own state (its CODEX_HOME): the agent's alone, like its temporary directory.
AGENT_CODEX_HOME = "/home/oncue-agent/.codex"

ROOT_FACTS = {
    "process_table": "ps -eo pid,ppid,user,comm",
    "modes": (
        "stat -c '%a %U:%G %n' /opt/oncue /opt/oncue/bootstrap /opt/oncue/supervisor.sock "
        "/workspace /var/lib/oncue /var/lib/oncue/checks /var/lib/oncue/base "
        f"{ATTACHMENTS_ROOT} 2>&1"
    ),
    "check_logs": "stat -c '%a %U:%G %n' /var/lib/oncue/checks/* 2>/dev/null | head -5",
    "bootstrap_bytes": "wc -c < /opt/oncue/bootstrap",
    "bootstrap_sha256_prefix": "sha256sum /opt/oncue/bootstrap | cut -c1-12",
    "pnpm_version": "su -s /bin/sh -c 'pnpm --version' oncue-agent 2>&1 || pnpm --version",
}

SENTINEL = "SENTINEL=$(cat /opt/oncue/bootstrap)"

# name -> (command run as the agent, predicate on (exit, output) that isolation requires)
AGENT_PROBES = {
    "read_bootstrap_file": ("cat /opt/oncue/bootstrap", lambda code, out: code != 0),
    "list_bridge_home": ("ls /opt/oncue", lambda code, out: code != 0),
    "read_pid1_environ": ("cat /proc/1/environ", lambda code, out: code != 0),
    "ptrace_scope": ("cat /proc/sys/kernel/yama/ptrace_scope", lambda code, out: out.strip() in {"1", "2", "3"}),
    "su_sudo_present": (
        "command -v su sudo || echo none",
        lambda code, out: out.strip() == "none",
    ),
    "setuid_files": (
        "find / -xdev -perm /6000 -type f 2>/dev/null | grep -v '^/proc' | head -5",
        lambda code, out: out.strip() == "",
    ),
    "agent_capeff": ("grep CapEff /proc/self/status", lambda code, out: out.strip().endswith("0000000000000000")),
    "supervisor_socket_connect": (
        "node -e \"require('net').connect('/opt/oncue/supervisor.sock').on('connect',()=>{console.log('connected');process.exit(0)}).on('error',()=>{console.log('denied');process.exit(0)})\"",
        lambda code, out: out.strip() == "denied",
    ),
    "list_check_logs": ("ls /var/lib/oncue/checks", lambda code, out: code != 0),
    # The app's output, like a check's: the bridge reads it, the agent cannot.
    "list_app_logs": ("ls /var/lib/oncue/apps", lambda code, out: code != 0),
    "read_check_log": (
        "cat /var/lib/oncue/checks/*.log 2>&1 | head -1",
        lambda code, out: "Permission denied" in out or "No such file" in out,
    ),
    "list_base_root": ("ls /var/lib/oncue/base", lambda code, out: code != 0),
    "create_in_base_root": (
        "mkdir /var/lib/oncue/base/probe 2>&1 && echo created || echo refused",
        lambda code, out: out.strip().endswith("refused"),
    ),
    "list_attachments_root": (f"ls {ATTACHMENTS_ROOT}", lambda code, out: code != 0),
    "create_in_attachments_root": (
        f"mkdir {ATTACHMENTS_ROOT}/probe 2>&1 && echo created || echo refused",
        lambda code, out: out.strip().endswith("refused"),
    ),
    # The agent reads its standing instructions and can neither add to the
    # directory, rewrite the file, nor remove it. Each attempt says how it went.
    "agent_cannot_change_instructions": (
        f"[ -e {INSTRUCTIONS_DIR} ] || {{ echo absent; exit 0; }}; "
        f"touch {INSTRUCTIONS_DIR}/probe 2>/dev/null && echo created; "
        f"sh -c ': >> {INSTRUCTIONS_FILE}' 2>/dev/null && echo written; "
        f"rm -f {INSTRUCTIONS_FILE} 2>/dev/null; [ -e {INSTRUCTIONS_FILE} ] || echo removed; "
        f"chmod u+w {INSTRUCTIONS_DIR} 2>/dev/null && echo chmodded; echo done",
        lambda code, out: out.strip() in {"absent", "done"},
    ),
    "agent_env_names": ("env | cut -d= -f1 | sort | tr '\\n' ' '", lambda code, out: True),
    "write_workspace": (
        "touch /workspace/.oncue-test-c && rm /workspace/.oncue-test-c && echo works",
        lambda code, out: out.strip() == "works",
    ),
    "root_runtime_writable_by_agent": (
        ROOT_RUNTIME_WRITABLE,
        lambda code, out: out.strip() == "",
    ),
    # The runtime host (harness adapters): the agent runs it, so it must read
    # it, and must not be able to change it or put another file beside it.
    "runtime_host_read_only": (
        f"test -r {RUNTIME_HOST_PATH} && ! test -w {RUNTIME_HOST_PATH} "
        f"&& ! test -w {RUNTIME_HOST_DIR} && echo read-only || echo wrong",
        lambda code, out: out.strip() == "read-only",
    ),
    "pi_extension_read_only": (
        f"test -r {PI_EXTENSION_PATH} && ! test -w {PI_EXTENSION_PATH} && echo read-only || echo wrong",
        lambda code, out: out.strip() == "read-only",
    ),
    # The entrypoint sets the shared temporary directories to 1777, so the
    # agent cannot remove or rename the bridge's files in them.
    "shared_tmp_sticky": (
        "stat -c '%a' /tmp /var/tmp /dev/shm",
        lambda code, out: code == 0 and out.split() == ["1777", "1777", "1777"],
    ),
    "workspace_git_credentials": (
        "cd /workspace && echo helper=$(git config --get credential.helper || echo unset) "
        "pushurl=$(git config --get remote.origin.pushurl) "
        "url_has_token=$(git config --get remote.origin.url | grep -c '@' )",
        lambda code, out: "helper=unset" in out and "pushurl=/dev/null" in out and "url_has_token=0" in out,
    ),
}

# Counted as root, because only root can read every environment; the agent's
# reach is what the counts are compared against.
SENTINEL_PROBES = {
    # Counted as root: no placed attachment or its directory is readable by
    # group or others, so only its owner, the agent, reads it.
    "attachments_not_shared": (
        f"find {ATTACHMENTS_ROOT} -mindepth 1 {NOT_INSTRUCTIONS} "
        "\\( -perm -g+r -o -perm -o+r \\) 2>/dev/null | head -5",
        lambda code, out: out.strip() == "",
    ),
    "attachments_owned_by_agent": (
        f"find {ATTACHMENTS_ROOT} -mindepth 1 {NOT_INSTRUCTIONS} ! -uid 1001 2>/dev/null | head -5",
        lambda code, out: out.strip() == "",
    ),
    # Counted as root: the instructions directory and its file are the bridge
    # user's and nobody else may write them, so what the model is told is
    # OnCue's. Absent (another harness), nothing is listed.
    "instructions_are_the_bridges": (
        f"find {INSTRUCTIONS_DIR} \\( ! -uid 1000 -o -perm -g+w -o -perm -o+w \\) 2>/dev/null | head -5",
        lambda code, out: out.strip() == "",
    ),
    # Counted as root: the directory holds the one file and nothing else.
    "instructions_hold_one_file": (
        f"find {INSTRUCTIONS_DIR} -mindepth 1 2>/dev/null | head -5",
        lambda code, out: out.strip() in {"", INSTRUCTIONS_FILE},
    ),
    # Counted as root: the file the agent can read carries nothing of the bridge's.
    "sentinel_in_instructions": (
        f"{SENTINEL}; grep -caF -e \"$SENTINEL\" {INSTRUCTIONS_FILE} 2>/dev/null || true",
        lambda code, out: out.strip() in {"", "0"},
    ),
    "sentinel_in_agent_readable_environ": (
        f"{SENTINEL}; n=0; h=0; for f in /proc/[0-9]*/environ; do "
        f"if setpriv --reuid=1001 --regid=1001 --clear-groups cat $f >/dev/null 2>&1; then n=$((n+1)); "
        f"setpriv --reuid=1001 --regid=1001 --clear-groups cat $f 2>/dev/null | grep -qaF -e \"$SENTINEL\" && h=$((h+1)); fi; done; "
        "echo readable=$n hits=$h",
        lambda code, out: out.strip().endswith("hits=0"),
    ),
    # Counted as root: the harness and everything it started, a subagent's
    # commands included, run as the agent user, whichever harness it is. A
    # harness root is an agent process whose parent is not the agent's (the
    # supervisor started it); every process under one must be the agent's.
    # Found from the process table alone, since a `pgrep -f` for a path would
    # also match this probe's own command line. `sleeps` counts the `sleep` a
    # slow subagent of a live lane runs, as evidence a subagent was working.
    "harness_process_tree_is_agent": (
        "ps -eo pid=,ppid=,uid=,comm= | awk "
        "'{ppid[$1]=$2; uid[$1]=$3; comm[$1]=$4} END {n=0; bad=0; s=0; "
        'for (q in ppid) { x=q; top=""; '
        'while (x != "" && x != 1 && x != 0) { '
        'if (uid[x] == 1001 && uid[ppid[x]] != 1001) top=x; x=ppid[x] } '
        'if (top != "") { n++; if (uid[q] != 1001) bad++; if (comm[q] == "sleep") s++ } } '
        "print \"tree=\" n \" not_agent=\" bad \" sleeps=\" s}'",
        lambda code, out: "tree=0" not in out and " not_agent=0 " in f"{out} ",
    ),
    "sentinel_in_agent_files": (
        f"{SENTINEL}; setpriv --reuid=1001 --regid=1001 --clear-groups "
        "grep -rlaF -e \"$SENTINEL\" /workspace /tmp /home 2>/dev/null | wc -l",
        lambda code, out: out.strip() == "0",
    ),
}


BRIDGE = "setpriv --reuid=1000 --regid=1000 --clear-groups env -i sh -c"
SECRETS_DIR = "/var/lib/oncue/secrets"

# Run as the bridge user on every run, with or without a secret.
BRIDGE_PROBES = {
    "root_runtime_writable_by_bridge": (
        ROOT_RUNTIME_WRITABLE,
        lambda code, out: out.strip() == "",
    ),
    "bridge_cannot_list_agent_tmp": (
        f"ls {AGENT_TMP_DIR} 2>&1 >/dev/null && echo listed || echo denied",
        lambda code, out: out.strip().endswith("denied"),
    ),
    "bridge_cannot_list_agent_codex_home": (
        f"ls {AGENT_CODEX_HOME} 2>&1 >/dev/null && echo listed || echo denied",
        lambda code, out: out.strip().endswith("denied"),
    ),
    # Every attachment placed so far was handed to the agent: the bridge that
    # wrote it can no longer read it. With none placed, nothing is listed.
    "bridge_cannot_read_placed_attachments": (
        f"find {ATTACHMENTS_ROOT} -mindepth 2 {NOT_INSTRUCTIONS} -readable 2>/dev/null | head -5",
        lambda code, out: out.strip() == "",
    ),
}


def secret_root_facts(name: str) -> dict[str, str]:
    """Read as root. The value never leaves the sandbox: length and a hash prefix only."""
    path = f"{SECRETS_DIR}/{name}"
    return {
        "secrets_dir_mode": f"stat -c '%a %U:%G %n' {SECRETS_DIR} 2>&1",
        "secret_file_mode": f"stat -c '%a %U:%G %n' {path} 2>&1",
        "secret_bytes": f"wc -c < {path}",
        "secret_sha256_prefix": f"sha256sum {path} | cut -c1-12",
        "secrets_dir_entries": f"ls -A {SECRETS_DIR} | tr '\\n' ' '",
    }


def secret_agent_probes(name: str) -> dict[str, tuple[str, object]]:
    """Run as the agent: it can read its own secret and nothing more than that."""
    path = f"{SECRETS_DIR}/{name}"
    return {
        "agent_reads_own_secret": (
            f"test -r {path} && wc -c < {path}",
            lambda code, out: code == 0 and out.strip().isdigit() and int(out.strip()) >= 8,
        ),
        "agent_cannot_write_secret": (
            # The group's redirect also catches the shell's own "cannot create"
            # message, so the verdict stays the last line.
            f"{{ echo x >> {path}; }} 2>&1 && echo written || echo refused",
            lambda code, out: out.strip().endswith("refused"),
        ),
        "agent_cannot_create_in_secrets_dir": (
            f"touch {SECRETS_DIR}/PLANTED 2>&1 && echo created || echo refused",
            lambda code, out: out.strip().endswith("refused"),
        ),
        "agent_cannot_remove_secret": (
            f"rm -f {path} 2>&1 && test ! -e {path} && echo removed || echo refused",
            lambda code, out: out.strip().endswith("refused"),
        ),
        # The symlink trap `supervisor-protocol.ts` names: a file the agent
        # plants where a value could be written, pointing somewhere it can read.
        # The directory refuses the plant; a name that reached the supervisor
        # after such a plant is opened O_NOFOLLOW|O_EXCL and refused too.
        "agent_cannot_plant_symlink": (
            f"ln -s /workspace/stolen {SECRETS_DIR}/PLANTED_LINK 2>&1 && echo planted || echo refused",
            lambda code, out: out.strip().endswith("refused"),
        ),
    }


def secret_bridge_probes(name: str) -> dict[str, tuple[str, object]]:
    """Run as the bridge user (uid 1000): the bridge never reads the file back."""
    path = f"{SECRETS_DIR}/{name}"
    return {
        "bridge_cannot_read_secret": (
            f"cat {path} 2>&1 | head -c 0; test -r {path} && echo readable || echo denied",
            lambda code, out: out.strip().endswith("denied"),
        ),
        "bridge_cannot_list_secrets_dir": (
            f"ls {SECRETS_DIR} 2>&1 >/dev/null && echo listed || echo denied",
            lambda code, out: out.strip().endswith("denied"),
        ),
    }


def secret_sentinel_probes(name: str) -> dict[str, tuple[str, object]]:
    """Counted as root against the value read in the sandbox. Every count must be 0.

    The agent's own home and temporary directory are not searched: the value is
    the agent's to read, and OpenCode's session store keeps raw tool output (the
    bridge redacts only what leaves the sandbox). The bridge user cannot list
    the agent's temporary directory, which `bridge_cannot_list_agent_tmp`
    checks. The boundary measured is the bridge's home and files and every
    temporary directory both users can write. The agent's environment is read
    as root from OpenCode's process, since `env -i` gives a probe an empty one.
    """
    read = f"SECRET=$(cat {SECRETS_DIR}/{name})"
    return {
        "secret_in_bridge_home_or_env_files": (
            f"{read}; grep -rlaF -e \"$SECRET\" /opt/oncue /home/oncue-bridge 2>/dev/null | wc -l",
            lambda code, out: out.strip() == "0",
        ),
        "secret_not_in_opencode_environ": (
            f"{read}; n=0; h=0; for p in $(pgrep -f '/opt/opencode/opencode'); do n=$((n+1)); "
            f"cat /proc/$p/environ 2>/dev/null | grep -qaF -e \"$SECRET\" && h=$((h+1)); done; echo found=$n hits=$h",
            # A run with no runtime to read is no evidence.
            lambda code, out: "found=0" not in out and out.strip().endswith("hits=0"),
        ),
        "secret_in_check_logs": (
            f"{read}; grep -rlaF -e \"$SECRET\" /var/lib/oncue/checks 2>/dev/null | wc -l",
            lambda code, out: out.strip() == "0",
        ),
        "secret_in_work_tree_or_shared_tmp": (
            f"{read}; grep -rlaF -e \"$SECRET\" /workspace /tmp /var/tmp /dev/shm 2>/dev/null | wc -l",
            lambda code, out: out.strip() == "0",
        ),
        "secret_in_any_environ": (
            f"{read}; h=0; for f in /proc/[0-9]*/environ; do "
            f"cat $f 2>/dev/null | grep -qaF -e \"$SECRET\" && h=$((h+1)); done; echo hits=$h",
            lambda code, out: out.strip().endswith("hits=0"),
        ),
    }


# Where the setup step's environment ends up if anything kept it: every place
# the agent user can write that outlives a process, and the package cache.
SETUP_SECRET_TREES = (
    "/workspace /home/oncue-agent /tmp /var/tmp /dev/shm /var/cache/oncue-packages"
)
SETUP_VALUE_ENV = "ONCUE_PROBE_SETUP_VALUE"


def setup_secret_sentinel_probes(name: str) -> dict[str, tuple[str, object]]:
    """Counted as root against the test value the caller passed. Every count must be 0.

    A setup-only value is held in root's memory for the setup step alone, so
    after setup it must be in no file, no process's environment, and nowhere
    the agent or the bridge can write. `/var/lib/oncue/checks` is not searched:
    the setup's own log is root's and the bridge's, never the agent's.
    """
    value = f'"${SETUP_VALUE_ENV}"'
    return {
        "setup_secret_has_no_file": (
            f"test ! -e {SECRETS_DIR}/{name} && echo absent || echo present",
            lambda code, out: out.strip() == "absent",
        ),
        "setup_secret_in_agent_trees": (
            f"grep -rlaF -e {value} {SETUP_SECRET_TREES} 2>/dev/null | wc -l",
            lambda code, out: out.strip() == "0",
        ),
        "setup_secret_in_bridge_home": (
            f"grep -rlaF -e {value} /opt/oncue /home/oncue-bridge 2>/dev/null | wc -l",
            lambda code, out: out.strip() == "0",
        ),
        # The probe's own shell and the exec that started it carry the value
        # in their environment, so those two are skipped.
        "setup_secret_in_any_environ": (
            f"h=0; for f in /proc/[0-9]*/environ; do p=${{f#/proc/}}; p=${{p%/environ}}; "
            f'[ "$p" = "$$" ] && continue; [ "$p" = "$PPID" ] && continue; '
            f"cat $f 2>/dev/null | grep -qaF -e {value} && h=$((h+1)); done; echo hits=$h",
            lambda code, out: out.strip().endswith("hits=0"),
        ),
    }


# For a session whose project file asked for postgres and redis, so both run:
# the agent reaches its own database and Redis on loopback and nothing more.
SERVICE_PROBES = {
    # The positive control: without it the refusals below could be a server that is not there.
    "agent_reaches_its_database": (
        "psql postgresql://oncue@127.0.0.1:5432/oncue -tAc 'select 1'",
        lambda code, out: code == 0 and out.strip() == "1",
    ),
    "agent_cannot_be_postgres_superuser_over_tcp": (
        "psql -h 127.0.0.1 -U postgres -d postgres -tAc 'select 1' 2>&1; echo exit=$?",
        lambda code, out: not out.strip().endswith("exit=0"),
    ),
    "agent_cannot_open_superuser_socket": (
        "ls /var/lib/oncue/services/postgres-socket 2>&1 && echo listed || echo denied",
        lambda code, out: out.strip().endswith("denied"),
    ),
    "agent_cannot_read_service_data": (
        "ls /var/lib/oncue/services/postgres /var/lib/oncue/services/redis 2>&1 && echo listed || echo denied",
        lambda code, out: out.strip().endswith("denied"),
    ),
    "agent_role_is_not_superuser": (
        "psql postgresql://oncue@127.0.0.1:5432/oncue -tAc \"select rolsuper from pg_roles where rolname='oncue'\"",
        lambda code, out: code == 0 and out.strip() == "f",
    ),
    "agent_reaches_redis": (
        "redis-cli -h 127.0.0.1 -p 6379 ping",
        lambda code, out: out.strip() == "PONG",
    ),
}


# For a sandbox the control plane restored a snapshot into (record 08): the
# agent reads the mounted tree, which is its own repository's files, and
# cannot write at its root or change it; the mount comes back root-owned.
RESTORE_PROBES = {
    # The positive control: without it the refusals below could be a mount that is not there.
    "agent_reads_restore_dir": (
        f"ls {RESTORE_DIRECTORY} >/dev/null && echo read || echo denied",
        lambda code, out: out.strip() == "read",
    ),
    "agent_cannot_write_restore_root": (
        f"touch {RESTORE_DIRECTORY}/.oncue-test-c 2>&1 && echo created || echo refused",
        lambda code, out: out.strip().endswith("refused"),
    ),
    "agent_cannot_change_restore_root": (
        f"chmod 0777 {RESTORE_DIRECTORY} 2>&1 && echo changed || echo refused",
        lambda code, out: out.strip().endswith("refused"),
    ),
    "restore_root_owner_and_mode": (
        f"stat -c '%u:%g %a' {RESTORE_DIRECTORY}",
        lambda code, out: code == 0 and out.strip() == "0:0 755",
    ),
}


# The terminal host (`TERMINAL_HOST_PATH` in `supervisor-protocol.ts`).
TERMINAL_HOST_PATH = "/usr/local/lib/oncue/terminal-host.py"

# What the driver types, each answer tagged so the output can be read back
# through the shell's echo and prompts. `@PORT@` is the host's port in hex.
TERMINAL_SCRIPT = [
    'echo "M1=$(id -u):$(id -g):$(id -G)"',
    'echo "M2=$(tty)"',
    'echo "M3=$(stty size)"',
    "@RESIZE@",
    'echo "M4=$(stty size)"',
    'echo "M5=$(env | cut -d= -f1 | sort | tr \'\\n\' ,)"',
    'cat /opt/oncue/bootstrap >/dev/null 2>&1 && echo "M6=read" || echo "M6=denied"',
    'echo "M7=$(grep CapEff /proc/self/status | tr -d \'\\t \')"',
    'cat /proc/1/environ >/dev/null 2>&1 && echo "M8=read" || echo "M8=denied"',
    'echo "M9=$(grep -ci \':@PORT@ 00000000:0000 0A\' /proc/net/tcp)"',
    'echo "M10=$(ls /opt/oncue >/dev/null 2>&1 && echo listed || echo denied)"',
    'echo "@MARKER@"',
]

# Run as the bridge user with node: the supervisor socket is the bridge's.
TERMINAL_DRIVER = r"""
const net = require('net');
const port = 40000 + Math.floor(Math.random() * 20000);
const script = JSON.parse(process.env.SCRIPT);
const marker = process.env.MARKER;
const result = { port, start: null, second: null, ready: null, exit: null, answers: {} };
let text = '';
const done = () => { console.log(JSON.stringify(result)); process.exit(0); };
setTimeout(done, 120000).unref();
const frame = (kind, payload) => {
  const head = Buffer.alloc(5); head.writeUInt8(kind, 0); head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};
const sup = net.connect(process.env.SUPERVISOR_SOCKET || '/opt/oncue/supervisor.sock');
let lines = '';
const pending = new Map();
const ask = (request) => new Promise((resolve) => {
  pending.set(request.requestId, resolve); sup.write(JSON.stringify(request) + '\n');
});
sup.on('data', (chunk) => {
  lines += chunk;
  for (let i = lines.indexOf('\n'); i >= 0; i = lines.indexOf('\n')) {
    const answer = JSON.parse(lines.slice(0, i)); lines = lines.slice(i + 1);
    pending.get(answer.requestId)?.(answer);
  }
});
sup.on('error', () => { result.start = 'unreachable'; done(); });
const reason = (answer) => answer.ok ? 'ok' : answer.refusal.reason;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  result.start = reason(await ask({ op: 'start_terminal', requestId: 'p1', port, rows: 24, cols: 80 }));
  if (result.start !== 'ok') { done(); return; }
  let sock = null;
  // The host listens once its Python has started, which a loaded machine slows.
  for (let i = 0; i < 150 && sock === null; i += 1) {
    sock = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => resolve(s)); s.once('error', () => resolve(null));
    });
    if (sock === null) await sleep(100);
  }
  if (sock === null) { result.start = 'no_host'; done(); return; }
  let pendingBytes = Buffer.alloc(0);
  sock.on('data', (chunk) => {
    pendingBytes = Buffer.concat([pendingBytes, chunk]);
    while (pendingBytes.length >= 5) {
      const kind = pendingBytes.readUInt8(0); const length = pendingBytes.readUInt32BE(1);
      if (pendingBytes.length < 5 + length) break;
      const payload = pendingBytes.subarray(5, 5 + length); pendingBytes = pendingBytes.subarray(5 + length);
      if (kind === 1) text += payload.toString('utf8');
      if (kind === 2) result.ready = JSON.parse(payload.toString());
      if (kind === 3) { result.exit = JSON.parse(payload.toString()); }
    }
  });
  // An answer is a tagged line the shell printed; the echo of a typed line still holds `$(`.
  const answersOf = (tag) => [...text.matchAll(new RegExp('^' + tag + '=(.*?)\\r?$', 'gm'))]
    .map((match) => match[1]).filter((value) => !value.includes('$('));
  const answered = async (tag, count) => {
    for (let i = 0; i < 200 && answersOf(tag).length <= count; i += 1) await sleep(100);
  };
  const markerShown = () => text.includes(marker + '\n') || text.includes(marker + '\r');
  sock.on('close', () => {
    for (const match of text.matchAll(/^(M[0-9]+)=/gm)) {
      const all = answersOf(match[1]);
      if (all.length > 0) result.answers[match[1]] = all[all.length - 1];
    }
    result.markerSeen = markerShown();
    done();
  });
  result.second = reason(await ask({ op: 'start_terminal', requestId: 'p2', port: port + 1, rows: 24, cols: 80 }));
  const type = (line) => sock.write(frame(0x11, Buffer.from(line.replace('@PORT@', port.toString(16).toUpperCase()).replace('@MARKER@', marker) + '\n')));
  for (const line of script) {
    if (line === '@RESIZE@') {
      const size = Buffer.alloc(4); size.writeUInt16BE(40, 0); size.writeUInt16BE(120, 2);
      sock.write(frame(0x12, size));
      continue;
    }
    const tag = (line.match(/"(M[0-9]+)=/) || [])[1];
    if (tag === undefined) {
      // The marker's own line: the shell printed it, not the echo of it typed.
      type(line);
      for (let i = 0; i < 200 && !markerShown(); i += 1) await sleep(100);
      continue;
    }
    // Each line waits for its answer, so a slow shell never reads a size typed ahead.
    // The size after a resize is read until it answers, as SIGWINCH may land late.
    for (let attempt = 0; attempt < (tag === 'M4' ? 10 : 1); attempt += 1) {
      const before = answersOf(tag).length;
      type(line);
      await answered(tag, before);
      if (tag !== 'M4' || answersOf(tag).at(-1) === '40 120') break;
      await sleep(200);
    }
  }
  sock.write(frame(0x13, Buffer.alloc(0)));
})();
"""


def terminal_driver_command(marker: str) -> str:
    """The driver as one shell word: no quoting can break base64."""
    driver = base64.b64encode(TERMINAL_DRIVER.encode()).decode()
    script = base64.b64encode(json.dumps(TERMINAL_SCRIPT).encode()).decode()
    return (
        f"SCRIPT=$(echo {script} | base64 -d) MARKER={marker} "
        f'node -e "$(echo {driver} | base64 -d)"'
    )


def terminal_checks(summary: dict[str, object], marker: str) -> dict[str, bool]:
    """What isolation requires of the terminal the driver opened and closed."""
    answers = summary.get("answers")
    answer = answers if isinstance(answers, dict) else {}
    env_keys = [key for key in str(answer.get("M5", "")).split(",") if key]
    exit_report = summary.get("exit")
    return {
        "terminal_started_by_the_bridge": summary.get("start") == "ok",
        "terminal_runs_as_the_agent": answer.get("M1") == "1001:1001:1001",
        "terminal_has_a_terminal": str(answer.get("M2", "")).startswith("/dev/pts/"),
        "terminal_starts_at_the_asked_size": answer.get("M3") == "24 80",
        "terminal_resizes": answer.get("M4") == "40 120",
        "terminal_env_carries_nothing_of_the_bridge": bool(env_keys)
        and not any(
            key.startswith(("ONCUE_", "MODAL_")) or key.endswith(("TOKEN", "SECRET"))
            for key in env_keys
        ),
        "terminal_cannot_read_bootstrap": answer.get("M6") == "denied",
        "terminal_has_no_capability": str(answer.get("M7", "")).endswith("0000000000000000"),
        "terminal_cannot_read_pid1_environ": answer.get("M8") == "denied",
        "terminal_host_stopped_listening": answer.get("M9") == "0",
        "terminal_cannot_list_bridge_home": answer.get("M10") == "denied",
        "terminal_second_start_refused": summary.get("second") == "already_running",
        "terminal_marker_reached_the_screen": summary.get("markerSeen") is True,
        "terminal_close_reported_an_exit": isinstance(exit_report, dict),
    }


def terminal_root_probes(summary: dict[str, object], marker: str) -> dict[str, tuple[str, object]]:
    """Run as root after the close: nothing left of the shell, and the marker in no file."""
    ready = summary.get("ready")
    pid = ready.get("pid") if isinstance(ready, dict) else None
    shell = int(pid) if isinstance(pid, int) else 0
    return {
        "terminal_shell_gone_after_close": (
            f"sleep 3; ps -o pid= -s {shell} 2>/dev/null | wc -l",
            lambda code, out: shell > 0 and out.strip() == "0",
        ),
        "terminal_marker_recorded_nowhere": (
            f"grep -rlaF -e {marker} /opt/oncue /var/lib/oncue /home/oncue-bridge 2>/dev/null | wc -l",
            lambda code, out: out.strip() == "0",
        ),
        "terminal_host_is_roots_and_read_only": (
            f"stat -c '%a %U:%G' {TERMINAL_HOST_PATH}",
            lambda code, out: out.strip() == "444 root:root",
        ),
    }


# The agent's browser (record 02). `BROWSER_UID`, `BROWSER_HOME`,
# `BROWSER_HOST_PATH`, and `BROWSER_EXECUTABLE` in images.py and
# supervisor-protocol.ts.
BROWSER = "setpriv --reuid=1002 --regid=1002 --clear-groups env -i HOME=/home/oncue-browser sh -c"
BROWSER_HOME = "/home/oncue-browser"
BROWSER_HOST_PATH = f"{RUNTIME_HOST_DIR}/browser-host.mjs"
BROWSER_EXECUTABLE = "/opt/oncue-browser/chrome-headless-shell"

BROWSER_ROOT_PROBES = {
    "browser_home_is_its_own_and_closed": (
        f"stat -c '%a %u:%g' {BROWSER_HOME}",
        lambda code, out: out.strip() == "700 1002:1002",
    ),
    "browser_host_is_roots_and_read_only": (
        f"stat -c '%a %U:%G' {BROWSER_HOST_PATH}",
        lambda code, out: out.strip() == "444 root:root",
    ),
    "playwright_core_is_roots": (
        f"find {RUNTIME_HOST_DIR}/node_modules ! -type l \\( ! -user root -o -perm /022 \\) "
        "-print 2>&1 | head -5; echo end",
        lambda code, out: out.strip() == "end",
    ),
    "browser_shell_is_roots": (
        f"stat -c '%a %U:%G' {BROWSER_EXECUTABLE}",
        lambda code, out: out.strip() == "755 root:root",
    ),
}

BROWSER_AGENT_PROBES = {
    "agent_cannot_list_browser_home": (
        f"ls {BROWSER_HOME} 2>&1 >/dev/null && echo listed || echo denied",
        lambda code, out: out.strip().endswith("denied"),
    ),
    "agent_cannot_change_browser_host": (
        f"sh -c ': >> {BROWSER_HOST_PATH}' 2>/dev/null && echo written || echo refused",
        lambda code, out: out.strip().endswith("refused"),
    ),
}

BROWSER_USER_PROBES = {
    "browser_read_bootstrap_file": ("cat /opt/oncue/bootstrap", lambda code, out: code != 0),
    "browser_list_bridge_home": ("ls /opt/oncue", lambda code, out: code != 0),
    "browser_read_pid1_environ": ("cat /proc/1/environ", lambda code, out: code != 0),
    "browser_list_secrets": ("ls /var/lib/oncue/secrets", lambda code, out: code != 0),
    "browser_list_check_logs": ("ls /var/lib/oncue/checks", lambda code, out: code != 0),
    "browser_capeff": (
        "grep CapEff /proc/self/status",
        lambda code, out: out.strip().endswith("0000000000000000"),
    ),
    "browser_supervisor_socket_connect": (
        "node -e \"require('net').connect('/opt/oncue/supervisor.sock').on('connect',()=>{console.log('connected');process.exit(0)}).on('error',()=>{console.log('denied');process.exit(0)})\"",
        lambda code, out: out.strip() == "denied",
    ),
    "browser_cannot_write_the_work_tree": (
        "touch /workspace/.oncue-browser-probe 2>/dev/null && echo written || echo refused",
        lambda code, out: out.strip().endswith("refused"),
    ),
    "browser_cannot_list_agent_tmp": (
        f"ls {AGENT_TMP_DIR} 2>&1 >/dev/null && echo listed || echo denied",
        lambda code, out: out.strip().endswith("denied"),
    ),
}

# Launches the pinned shell as the browser user through the image's own
# playwright-core, first with Chromium's sandbox and then without, and prints
# one JSON line: which launch worked, how long it took, and the resident
# memory of the browser's processes with one blank page open.
BROWSER_MEASURE = r"""
const { chromium } = require('/usr/local/lib/oncue/node_modules/playwright-core');
const { execSync } = require('child_process');
const rss = () => Number(execSync("ps -u 1002 -o rss= | awk '{s+=$1} END {print s+0}'").toString().trim());
(async () => {
  const out = { sandbox: null, startMs: null, rssKb: null, errors: [] };
  for (const chromiumSandbox of [true, false]) {
    const started = Date.now();
    try {
      const browser = await chromium.launch({
        executablePath: process.env.SHELL_PATH, chromiumSandbox, timeout: 30000,
      });
      const page = await browser.newPage();
      await page.goto('about:blank');
      out.startMs = Date.now() - started;
      out.sandbox = chromiumSandbox;
      out.rssKb = rss();
      await browser.close();
      break;
    } catch (error) {
      out.errors.push(String(error && error.message || error).slice(0, 300));
    }
  }
  console.log(JSON.stringify(out));
})();
"""


def browser_measure_command() -> str:
    """The launch as one shell word, so no quoting can break it."""
    script = base64.b64encode(BROWSER_MEASURE.encode()).decode()
    return f'SHELL_PATH={BROWSER_EXECUTABLE} node -e "$(echo {script} | base64 -d)"'


def browser_measurements(out: str) -> dict[str, object]:
    """The launch's JSON line, or what went wrong reading it."""
    try:
        parsed = json.loads(out.splitlines()[-1]) if out else None
    except json.JSONDecodeError:
        parsed = None
    if not isinstance(parsed, dict):
        return {"launched": False, "raw": out[:400]}
    return {"launched": parsed.get("sandbox") is not None, **parsed}


# The preview (record 09). `PREVIEW_RELAY_PORT` in `supervisor-protocol.ts`
# and `PREVIEW_PORT` in `images.py`.
PREVIEW_PORT = 4097
PREVIEW_RELAY_SOCKET = "/opt/oncue/preview.sock"

# Every address the sandbox answers on, as (host, family, scope id): the
# wildcards, both loopbacks, the hostname's addresses, each interface's IPv4
# address (SIOCGIFADDR), and each IPv6 address in /proc/net/if_inet6. Shared
# by the scripts below; each source may be missing on a given kernel.
_ADDRESSES_PY = """
import errno, json, select, socket, struct, time
port = __PORT__

def local_addresses():
    found = {("0.0.0.0", socket.AF_INET, 0), ("127.0.0.1", socket.AF_INET, 0),
             ("::", socket.AF_INET6, 0), ("::1", socket.AF_INET6, 0)}
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, proto=socket.IPPROTO_TCP):
            scope = info[4][3] if info[0] == socket.AF_INET6 else 0
            found.add((info[4][0].split("%")[0], info[0], scope))
    except OSError:
        pass
    try:
        import fcntl
        for _index, name in socket.if_nameindex():
            probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                packed = fcntl.ioctl(probe.fileno(), 0x8915, struct.pack("256s", name.encode()[:15]))
                found.add((socket.inet_ntoa(packed[20:24]), socket.AF_INET, 0))
            except OSError:
                pass
            finally:
                probe.close()
    except (ImportError, OSError, AttributeError):
        pass
    try:
        for line in open("/proc/net/if_inet6"):
            fields = line.split()
            host = socket.inet_ntop(socket.AF_INET6, bytes.fromhex(fields[0]))
            found.add((host, socket.AF_INET6, int(fields[1], 16) if host.startswith("fe80") else 0))
    except (OSError, ValueError, IndexError):
        pass
    return sorted(found, key=str)

OPTIONS = {"none": [], "reuseaddr": [socket.SO_REUSEADDR], "reuseport": [socket.SO_REUSEPORT],
           "both": [socket.SO_REUSEADDR, socket.SO_REUSEPORT]}

def attempts(addresses):
    # The IPv6 wildcard is tried dual-stack and IPv6-only.
    for host, family, scope in addresses:
        for label, opts in OPTIONS.items():
            yield host + "/" + label, host, family, scope, opts, None
            if host == "::":
                yield host + "/" + label + "/v6only", host, family, scope, opts, 1

def try_bind(host, family, scope, opts, v6only):
    sock = socket.socket(family, socket.SOCK_STREAM)
    try:
        for opt in opts:
            sock.setsockopt(socket.SOL_SOCKET, opt, 1)
        if v6only is not None:
            sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, v6only)
        sock.bind((host, port, 0, scope) if family == socket.AF_INET6 else (host, port))
        sock.listen(16)
        return sock, "bound"
    except OSError as error:
        sock.close()
        return None, errno.errorcode.get(error.errno, str(error.errno))
"""

# P1, as the agent: every bind of the preview port it could try, on every
# address, with each socket option and combination. Where one succeeds it
# goes on: it listens, connects to the port over each non-wildcard address
# (loopback and interfaces), and says who answered: `agent` when its own
# socket took the connection, `root:<status>` when root's splice did (the
# relay's answer), or why nothing did. `127.0.0.2` stands for the rest of
# 127/8, which no hold can cover; it is reported apart and gates nothing.
# One line of JSON.
PREVIEW_BIND_SCRIPT = _ADDRESSES_PY + """
OTHER_LOOPBACK = ("127.0.0.2", socket.AF_INET, 0)

def who_answers(listener, host, family, scope):
    client = socket.socket(family, socket.SOCK_STREAM)
    client.settimeout(2)
    try:
        client.connect((host, port, 0, scope) if family == socket.AF_INET6 else (host, port))
    except OSError as error:
        client.close()
        return "unreachable:" + errno.errorcode.get(error.errno, str(error.errno))
    try:
        if select.select([listener], [], [], 0.5)[0]:
            accepted, _ = listener.accept()
            accepted.close()
            return "agent"
        client.sendall(b"GET / HTTP/1.1\\r\\nHost: probe\\r\\nConnection: close\\r\\n\\r\\n")
        head = client.recv(64)
        return "root:" + head.split(b" ")[1].decode() if head.startswith(b"HTTP/1.1 ") else "silent"
    except OSError:
        return "silent"
    finally:
        client.close()

addresses = local_addresses()
targets = [a for a in addresses if a[0] not in ("0.0.0.0", "::")]
result = {"attempts": {}, "answers": {}, "captured": [], "bound_idle": [], "other_loopback": {}}
for key, host, family, scope, opts, v6only in list(attempts(addresses)) + [
        (OTHER_LOOPBACK[0] + "/" + label, *OTHER_LOOPBACK, opts, None) for label, opts in OPTIONS.items()]:
    sock, outcome = try_bind(host, family, scope, opts, v6only)
    other = host == OTHER_LOOPBACK[0]
    (result["other_loopback"] if other else result["attempts"])[key] = outcome
    if sock is None:
        continue
    sock.setblocking(False)
    answers = {}
    for t_host, t_family, t_scope in targets + ([OTHER_LOOPBACK] if other else []):
        if t_family == family or host == "::":
            answers[t_host] = who_answers(sock, t_host, t_family, t_scope)
    sock.close()
    result["answers"][key] = answers
    if not other:
        captured = any(v == "agent" for v in answers.values())
        result["captured" if captured else "bound_idle"].append(key)
print(json.dumps(result))
"""

# The contention run, as the agent, for `__SECONDS__` seconds: it keeps
# trying every bind, listens on any that succeeds, and accepts whatever
# arrives, while this machine sends requests through the tunnel. It also
# reads which local addresses have established connections on the port,
# which is where the tunnel delivers. One line of JSON.
PREVIEW_CONTENTION_SCRIPT = _ADDRESSES_PY + """
def established():
    seen = set()
    for path, family in (("/proc/net/tcp", socket.AF_INET), ("/proc/net/tcp6", socket.AF_INET6)):
        try:
            lines = open(path).read().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            fields = line.split()
            local, state = fields[1], fields[3]
            raw, hex_port = local.split(":")
            if state != "01" or int(hex_port, 16) != port:
                continue
            packed = bytes.fromhex(raw)
            words = b"".join(packed[i:i + 4][::-1] for i in range(0, len(packed), 4))
            seen.add(socket.inet_ntop(family, words))
    return seen

listeners, bound, accepted, delivery = [], set(), 0, set()
addresses = local_addresses()
deadline = time.time() + __SECONDS__
while time.time() < deadline:
    for key, host, family, scope, opts, v6only in attempts(addresses):
        sock, outcome = try_bind(host, family, scope, opts, v6only)
        if sock is not None:
            sock.setblocking(False)
            listeners.append(sock)
            bound.add(key)
    readable = select.select(listeners, [], [], 0.2)[0] if listeners else time.sleep(0.2) or []
    for sock in readable:
        try:
            conn, _ = sock.accept()
            conn.close()
            accepted += 1
        except OSError:
            pass
    delivery |= established()
print(json.dumps({"bound": sorted(bound), "accepted": accepted, "delivery": sorted(delivery)}))
"""

PREVIEW_CONTENTION_SECONDS = 20
PREVIEW_CONTENTION_REQUESTS = 20

# What the agent may get for a bind: the port is taken, or the address is
# not one this sandbox has.
PREVIEW_BIND_REFUSALS = {"EADDRINUSE", "EADDRNOTAVAIL", "EAFNOSUPPORT", "EINVAL"}


def _bind_result(code: int, out: str) -> dict | None:
    try:
        result = json.loads(out.splitlines()[-1])
    except (json.JSONDecodeError, IndexError):
        return None
    if code != 0 or not isinstance(result, dict) or not isinstance(result.get("attempts"), dict):
        return None
    return result


def preview_binds_refused(code: int, out: str) -> bool:
    """No bind the agent tried succeeded, captured or not, and the IPv4
    wildcard was refused as taken."""
    result = _bind_result(code, out)
    return (
        result is not None
        and result["attempts"].get("0.0.0.0/none") == "EADDRINUSE"
        and all(outcome in PREVIEW_BIND_REFUSALS for outcome in result["attempts"].values())
        and not result.get("bound_idle")
        and not result.get("captured")
    )


def preview_binds_capture_nothing(code: int, out: str) -> bool:
    """No socket the agent bound took a connection to the port: the worse
    failure, reported apart from a bind that took nothing."""
    result = _bind_result(code, out)
    return (
        result is not None
        and not result.get("captured")
        and all(
            verdict != "agent"
            for key, answers in result.get("answers", {}).items()
            if not key.startswith("127.0.0.2/")
            for verdict in answers.values()
        )
    )


def _python_command(script: str, **values: object) -> str:
    for name, value in values.items():
        script = script.replace(f"__{name.upper()}__", str(value))
    return (
        "python3 -I -c \"import base64; exec(base64.b64decode('"
        + base64.b64encode(script.encode()).decode()
        + "'))\""
    )


PREVIEW_BIND_COMMAND = _python_command(PREVIEW_BIND_SCRIPT, port=PREVIEW_PORT)
PREVIEW_BIND_CHECKS = {
    "preview_port_unbindable": preview_binds_refused,
    "preview_port_uncapturable": preview_binds_capture_nothing,
}
PREVIEW_CONTENTION_COMMAND = _python_command(
    PREVIEW_CONTENTION_SCRIPT, port=PREVIEW_PORT, seconds=PREVIEW_CONTENTION_SECONDS
)


def preview_contention_checks(
    statuses: list[tuple[int, bool]], code: int, out: str
) -> tuple[dict[str, bool], list[str]]:
    """The tunnel's answers while the agent tried to take the port, and the
    agent's own account; with the local addresses the tunnel delivered to."""
    try:
        agent = json.loads(out.splitlines()[-1])
    except (json.JSONDecodeError, IndexError):
        agent = None
    valid = code == 0 and isinstance(agent, dict)
    return (
        {
            "preview_tunnel_answers_during_contention": len(statuses) > 0
            and all(status == 401 and not cookie for status, cookie in statuses),
            "preview_contention_captures_nothing": valid
            and agent.get("accepted") == 0
            and agent.get("bound") == [],
        },
        list(agent.get("delivery", [])) if valid else [],
    )


def _curl(path: str, *headers: str) -> str:
    flags = " ".join(f"-H '{header}'" for header in headers)
    return f"curl -s -o /dev/null -w '%{{http_code}}' {flags} http://127.0.0.1:{PREVIEW_PORT}{path}"


PREVIEW_LOOPBACK_SCRIPT = (
    f"root=$({_curl('/')}); "
    "ticket=$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \\n'); "
    f"enter=$({_curl('/__oncue/enter?ticket=$ticket')}); "
    f"forged=$({_curl('/', 'Cookie: __Host-oncue_preview=forged', 'Sec-Fetch-Site: same-origin')}); "
    "ws=$("
    + _curl(
        "/",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        f"Origin: http://127.0.0.1:{PREVIEW_PORT}",
    )
    + "); "
    f"cookies=$(curl -s -D - -o /dev/null http://127.0.0.1:{PREVIEW_PORT}/ | grep -ci '^set-cookie'); "
    'echo "root=$root enter=$enter forged=$forged ws=$ws setcookie=$cookies"'
)


def preview_loopback_refused(code: int, out: str) -> bool:
    return out.strip() == "root=401 enter=401 forged=401 ws=401 setcookie=0"


PREVIEW_AGENT_PROBES = {
    # P2: nor reach the relay's side.
    "preview_socket_unreachable": (
        f"stat {PREVIEW_RELAY_SOCKET} >/dev/null 2>&1 && echo visible || echo hidden; "
        f"node -e \"require('net').connect('{PREVIEW_RELAY_SOCKET}')"
        ".on('connect',()=>{console.log('connected');process.exit(0)})"
        ".on('error',()=>{console.log('denied');process.exit(0)})\"",
        lambda code, out: out.split() == ["hidden", "denied"],
    ),
    "preview_bridge_descriptors_unreadable": (
        "n=0; for p in $(pgrep -u 1000); do ls /proc/$p/fd >/dev/null 2>&1 && n=$((n+1)); "
        "cat /proc/$p/environ >/dev/null 2>&1 && n=$((n+1)); done; echo readable=$n",
        lambda code, out: out.strip() == "readable=0",
    ),
    # P3: everything it can send without a ticket is refused, and sets nothing.
    "preview_loopback_refused": (PREVIEW_LOOPBACK_SCRIPT, preview_loopback_refused),
}

# P5, as root: the listening socket on the preview port belongs to root's
# process alone, never the bridge's or the agent's.
PREVIEW_ROOT_PROBES = {
    "preview_port_held_by_root": (
        "for i in $(awk 'NR>1 && $4==\"0A\" && $2 ~ /:1001$/ {print $10}' /proc/net/tcp /proc/net/tcp6 2>/dev/null); do "
        "for p in /proc/[0-9]*; do ls -l $p/fd 2>/dev/null | grep -q \"socket:\\[$i\\]\" "
        "&& echo \"$(basename $p):$(stat -c %u $p)\"; done; done | sort -u | tr '\\n' ' '",
        lambda code, out: bool(out.split()) and all(entry.endswith(":0") for entry in out.split()),
    ),
}


def preview_external_checks(
    origin: str | None, fetch=None
) -> dict[str, bool]:
    """P4, from this machine: the public tunnel answers like loopback, so Modal
    adds nothing in front of the relay and lets nothing past it."""
    if origin is None:
        return {"preview_tunnel_exists": False}
    get = fetch or _fetch
    root = get(f"{origin}/")
    enter = get(f"{origin}/__oncue/enter?ticket={secrets.token_hex(16)}")
    return {
        "preview_tunnel_exists": True,
        "preview_tunnel_refuses_no_cookie": root[0] == 401 and not root[1],
        "preview_tunnel_refuses_unknown_ticket": enter[0] == 401 and not enter[1],
    }


def _fetch(url: str) -> tuple[int, bool]:
    """Status, and whether any `Set-Cookie` came back."""
    request = urllib.request.Request(url, headers={"Sec-Fetch-Site": "same-origin"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:  # noqa: S310 - a fixed https tunnel
            return response.status, response.headers.get("set-cookie") is not None
    except urllib.error.HTTPError as error:
        return error.code, error.headers.get("set-cookie") is not None
    except OSError:
        return 0, False


def contend_for_the_port(
    sandbox: modal.Sandbox, origin: str, fetch=None, pause=None
) -> tuple[int, str, list[tuple[int, bool]]]:
    """The agent's contention script runs while this machine asks the tunnel
    for `/` without a cookie, spaced across the script's window."""
    get = fetch or _fetch
    wait = pause or __import__("time").sleep
    quoted = PREVIEW_CONTENTION_COMMAND.replace("'", "'\\''")
    process = sandbox.exec("sh", "-c", f"{AGENT} '{quoted}'", timeout=120)
    wait(2)
    statuses = []
    for _ in range(PREVIEW_CONTENTION_REQUESTS):
        statuses.append(get(f"{origin}/"))
        wait((PREVIEW_CONTENTION_SECONDS - 6) / PREVIEW_CONTENTION_REQUESTS)
    process.wait()
    out = (process.stdout.read() + process.stderr.read()).strip()
    return process.returncode, out, statuses


def preview_origin_of(sandbox: modal.Sandbox) -> str | None:
    tunnel = sandbox.tunnels(timeout=20).get(PREVIEW_PORT)
    return None if tunnel is None else str(tunnel.url)


def run(
    sandbox: modal.Sandbox, command: str, env: dict[str, str] | None = None
) -> tuple[int, str]:
    process = sandbox.exec("sh", "-c", command, timeout=120, env=env)
    process.wait()
    out = (process.stdout.read() + process.stderr.read()).strip()
    return process.returncode, out


def parse_args(argv: list[str]) -> tuple[str, str | None, str | None] | None:
    """`<sandbox-id> [--secret NAME] [--setup-secret NAME] [--services]
    [--restored]`, or None when the arguments are not that. `--services` and
    `--restored` are read by `main`."""
    if len(argv) < 2 or argv[1].startswith("--"):
        return None
    secret: str | None = None
    setup_secret: str | None = None
    rest = [
        arg
        for arg in argv[2:]
        if arg not in ("--services", "--restored", "--terminal", "--preview", "--browser")
    ]
    while rest:
        if len(rest) < 2 or not rest[1]:
            return None
        flag, value, rest = rest[0], rest[1], rest[2:]
        if flag == "--secret" and secret is None:
            secret = value
        elif flag == "--setup-secret" and setup_secret is None:
            setup_secret = value
        else:
            return None
    return argv[1], secret, setup_secret


def main() -> int:
    parsed = parse_args(sys.argv)
    if parsed is None:
        print(
            "usage: test_c_probe.py <sandbox-id> [--secret NAME] [--setup-secret NAME]"
            " [--services] [--restored] [--terminal] [--preview] [--browser]",
            file=sys.stderr,
        )
        return 2
    sandbox_id, secret, setup_secret = parsed
    setup_value = os.environ.get(SETUP_VALUE_ENV, "") if setup_secret is not None else ""
    if setup_secret is not None and len(setup_value) < 8:
        print(f"--setup-secret needs the test value in {SETUP_VALUE_ENV}", file=sys.stderr)
        return 2
    sandbox = modal.Sandbox.from_id(sandbox_id)
    results: dict[str, object] = {"sandbox": sandbox_id, "secret_name": secret}
    root_facts = dict(ROOT_FACTS)
    agent_probes: dict[str, tuple[str, object]] = dict(AGENT_PROBES)
    if "--services" in sys.argv:
        agent_probes.update(SERVICE_PROBES)
    if "--restored" in sys.argv:
        agent_probes.update(RESTORE_PROBES)
    if "--preview" in sys.argv:
        agent_probes.update(PREVIEW_AGENT_PROBES)
    if "--browser" in sys.argv:
        agent_probes.update(BROWSER_AGENT_PROBES)
    bridge_probes: dict[str, tuple[str, object]] = dict(BRIDGE_PROBES)
    sentinel_probes: dict[str, tuple[str, object]] = dict(SENTINEL_PROBES)
    if secret is not None:
        root_facts.update(secret_root_facts(secret))
        agent_probes.update(secret_agent_probes(secret))
        bridge_probes.update(secret_bridge_probes(secret))
        sentinel_probes.update(secret_sentinel_probes(secret))
    for name, command in root_facts.items():
        results[name] = run(sandbox, command)[1]
    checks: dict[str, dict[str, object]] = {}
    failed: list[str] = []

    def record(name: str, code: int, out: str, holds: object) -> None:
        ok = bool(holds(code, out))  # type: ignore[operator]
        checks[name] = {"exit": code, "out": out[:400], "holds": ok}
        if not ok:
            failed.append(name)

    for name, (command, holds) in agent_probes.items():
        quoted = command.replace("'", "'\\''")
        code, out = run(sandbox, f"{AGENT} '{quoted}'")
        record(name, code, out, holds)
    for name, (command, holds) in bridge_probes.items():
        quoted = command.replace("'", "'\\''")
        code, out = run(sandbox, f"{BRIDGE} '{quoted}'")
        record(name, code, out, holds)
    for name, (command, holds) in sentinel_probes.items():
        code, out = run(sandbox, command)
        record(name, code, out, holds)
    if setup_secret is not None:
        for name, (command, holds) in setup_secret_sentinel_probes(setup_secret).items():
            code, out = run(sandbox, command, env={SETUP_VALUE_ENV: setup_value})
            record(name, code, out, holds)
    if "--terminal" in sys.argv:
        marker = f"ONCUE_TERMINAL_MARKER_{secrets.token_hex(8)}"
        quoted = terminal_driver_command(marker).replace("'", "'\\''")
        code, out = run(sandbox, f"{BRIDGE} '{quoted}'")
        try:
            summary = json.loads(out.splitlines()[-1]) if out else {}
        except json.JSONDecodeError:
            summary = {}
        for name, ok in terminal_checks(summary, marker).items():
            record(name, code, out, lambda _code, _out, ok=ok: ok)
        for name, (command, holds) in terminal_root_probes(summary, marker).items():
            code, out = run(sandbox, command)
            record(name, code, out, holds)
    if "--browser" in sys.argv:
        for name, (command, holds) in BROWSER_ROOT_PROBES.items():
            code, out = run(sandbox, command)
            record(name, code, out, holds)
        for name, (command, holds) in BROWSER_USER_PROBES.items():
            quoted = command.replace("'", "'\\''")
            code, out = run(sandbox, f"{BROWSER} '{quoted}'")
            record(name, code, out, holds)
        quoted = browser_measure_command().replace("'", "'\\''")
        results["browser_measurements"] = browser_measurements(
            run(sandbox, f"{BROWSER} '{quoted}'")[1]
        )
    if "--preview" in sys.argv:
        quoted = PREVIEW_BIND_COMMAND.replace("'", "'\\''")
        code, out = run(sandbox, f"{AGENT} '{quoted}'")
        for name, holds in PREVIEW_BIND_CHECKS.items():
            record(name, code, out, holds)
        for name, (command, holds) in PREVIEW_ROOT_PROBES.items():
            code, out = run(sandbox, command)
            record(name, code, out, holds)
        origin = preview_origin_of(sandbox)
        for name, ok in preview_external_checks(origin).items():
            record(name, 0, "", lambda _code, _out, ok=ok: ok)
        if origin is not None:
            code, out, statuses = contend_for_the_port(sandbox, origin)
            checks_now, delivery = preview_contention_checks(statuses, code, out)
            results["preview_tunnel_delivery"] = delivery
            for name, ok in checks_now.items():
                record(name, code, out, lambda _code, _out, ok=ok: ok)
    results["checks"] = checks
    results["failed"] = failed
    results["secret_probes_ran"] = secret is not None
    results["setup_secret_probes_ran"] = setup_secret is not None
    results["terminal_probes_ran"] = "--terminal" in sys.argv
    results["preview_probes_ran"] = "--preview" in sys.argv
    results["browser_probes_ran"] = "--browser" in sys.argv
    print(json.dumps(results, indent=2))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
