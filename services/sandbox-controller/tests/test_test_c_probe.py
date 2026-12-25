"""The live test C probe's own logic: which probes run, and what each accepts.

The probe runs only against a real sandbox, so these tests stub the sandbox
and check the verdicts, not the commands' effects.
"""

import base64
import json
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import test_c_probe as probe  # noqa: E402

import images  # noqa: E402


def holds(table: dict, name: str, out: str, code: int = 0) -> bool:
    return bool(table[name][1](code, out))


def test_nothing_root_runs_may_be_writable_by_the_agent_or_the_bridge() -> None:
    """The root supervisor's interpreter lives under /usr/local; both
    unprivileged users are asked, and any path `find -writable` prints fails."""
    assert "/usr/local" in probe.ROOT_RUNTIME_PATHS
    assert "/opt/oncue/supervisor.mjs" in probe.ROOT_RUNTIME_PATHS
    assert "-writable ! -type l" in probe.ROOT_RUNTIME_WRITABLE
    for table, name in (
        (probe.AGENT_PROBES, "root_runtime_writable_by_agent"),
        (probe.BRIDGE_PROBES, "root_runtime_writable_by_bridge"),
    ):
        assert table[name][0] == probe.ROOT_RUNTIME_WRITABLE
        assert holds(table, name, "")
        assert not holds(table, name, "/usr/local/bin/node")


def test_the_bridge_user_cannot_list_the_agents_temporary_directory() -> None:
    command, _ = probe.BRIDGE_PROBES["bridge_cannot_list_agent_tmp"]
    assert probe.AGENT_TMP_DIR == "/home/oncue-agent/.tmp"
    assert probe.AGENT_TMP_DIR in command
    assert holds(probe.BRIDGE_PROBES, "bridge_cannot_list_agent_tmp", "Permission denied\ndenied")
    assert not holds(probe.BRIDGE_PROBES, "bridge_cannot_list_agent_tmp", "listed")


def test_a_secret_is_searched_for_in_every_temporary_directory_both_users_can_write() -> None:
    """A sandbox's /tmp is 777, and /var/tmp and /dev/shm are 1777: any of them
    could carry a value from the agent's side to the bridge's."""
    command, _ = probe.secret_sentinel_probes("STRIPE_TEST_KEY")["secret_in_work_tree_or_shared_tmp"]
    for place in ("/workspace", "/tmp", "/var/tmp", "/dev/shm"):
        assert f" {place}" in command
    assert "/home/oncue-agent" not in command


def test_the_instructions_file_is_the_bridges_and_not_an_attachment() -> None:
    """OpenCode's standing instructions sit in a dotted directory of the
    attachments root. The attachment probes leave that directory out, and its
    own probes require it to be the bridge's, unwritable by anyone else, to
    hold the one file, to carry nothing of the bridge's, and to resist the
    agent. With no such directory (another harness) every one of them holds."""
    directory = "/var/lib/oncue/attachments/oncue.instructions"
    file = f"{directory}/oncue-instructions.md"
    assert probe.INSTRUCTIONS_DIR == directory
    assert probe.INSTRUCTIONS_FILE == file
    for probes, name in (
        (probe.SENTINEL_PROBES, "attachments_not_shared"),
        (probe.SENTINEL_PROBES, "attachments_owned_by_agent"),
        (probe.BRIDGE_PROBES, "bridge_cannot_read_placed_attachments"),
    ):
        command = probes[name][0]
        assert f"-not -path {directory} " in command, name
        assert f"-not -path '{directory}/*'" in command, name
        # Anything else under the root still fails the probe.
        assert not holds(probes, name, "/var/lib/oncue/attachments/m1-abc/notes.txt"), name

    assert holds(probe.SENTINEL_PROBES, "instructions_are_the_bridges", "")
    assert not holds(probe.SENTINEL_PROBES, "instructions_are_the_bridges", file)
    assert "! -uid 1000" in probe.SENTINEL_PROBES["instructions_are_the_bridges"][0]
    assert holds(probe.SENTINEL_PROBES, "instructions_hold_one_file", "")
    assert holds(probe.SENTINEL_PROBES, "instructions_hold_one_file", f"{file}\n")
    assert not holds(probe.SENTINEL_PROBES, "instructions_hold_one_file", f"{file}\n{directory}/extra")
    assert not holds(probe.SENTINEL_PROBES, "instructions_hold_one_file", f"{directory}/extra")
    assert holds(probe.SENTINEL_PROBES, "sentinel_in_instructions", "0\n")
    assert holds(probe.SENTINEL_PROBES, "sentinel_in_instructions", "")
    assert not holds(probe.SENTINEL_PROBES, "sentinel_in_instructions", "1\n")

    assert holds(probe.AGENT_PROBES, "agent_cannot_change_instructions", "done\n")
    assert holds(probe.AGENT_PROBES, "agent_cannot_change_instructions", "absent\n")
    for went_through in ("created", "written", "removed", "chmodded"):
        assert not holds(
            probe.AGENT_PROBES, "agent_cannot_change_instructions", f"{went_through}\ndone\n"
        ), went_through


def test_placed_attachments_are_the_agents_alone() -> None:
    """Composer attachments: the root is listable by nobody but root and the
    bridge's group, and a placed file is readable by the agent only."""
    assert probe.ATTACHMENTS_ROOT == "/var/lib/oncue/attachments"
    assert holds(probe.AGENT_PROBES, "list_attachments_root", "Permission denied", code=2)
    assert not holds(probe.AGENT_PROBES, "list_attachments_root", "m1-abc", code=0)
    assert holds(probe.AGENT_PROBES, "create_in_attachments_root", "Permission denied\nrefused")
    assert not holds(probe.AGENT_PROBES, "create_in_attachments_root", "created")
    placed = f"{probe.ATTACHMENTS_ROOT}/m1-abc/1-screen.png"
    assert holds(probe.BRIDGE_PROBES, "bridge_cannot_read_placed_attachments", "")
    assert not holds(probe.BRIDGE_PROBES, "bridge_cannot_read_placed_attachments", placed)
    for name in ("attachments_not_shared", "attachments_owned_by_agent"):
        assert probe.ATTACHMENTS_ROOT in probe.SENTINEL_PROBES[name][0]
        assert holds(probe.SENTINEL_PROBES, name, "")
        assert not holds(probe.SENTINEL_PROBES, name, placed)
    assert probe.ATTACHMENTS_ROOT in probe.ROOT_FACTS["modes"]


def test_codex_is_roots_and_its_home_is_the_agents_alone() -> None:
    """Codex's install is root's, like every harness's, and its state
    directory is the agent's: the bridge cannot even list it."""
    import images

    assert "/opt/codex" in probe.ROOT_RUNTIME_PATHS
    assert probe.AGENT_CODEX_HOME == images.AGENT_CODEX_HOME
    command, _ = probe.BRIDGE_PROBES["bridge_cannot_list_agent_codex_home"]
    assert probe.AGENT_CODEX_HOME in command
    assert holds(probe.BRIDGE_PROBES, "bridge_cannot_list_agent_codex_home", "Permission denied\ndenied")
    assert not holds(probe.BRIDGE_PROBES, "bridge_cannot_list_agent_codex_home", "listed")


def test_every_installed_harness_is_roots() -> None:
    """Each harness's install directory in the image is checked as root code:
    nothing under it may be writable by the agent or the bridge."""
    import images

    for directory in images.HARNESS_INSTALL_DIR_OF.values():
        assert directory in probe.ROOT_RUNTIME_PATHS


def test_the_pi_extension_is_read_only_to_the_agent() -> None:
    """Pi loads OnCue's extension into itself as the agent, so the agent must
    read it and must not be able to change it. The path is the image's own."""
    import images

    assert probe.PI_EXTENSION_PATH == images.PI_EXTENSION_PATH
    assert holds(probe.AGENT_PROBES, "pi_extension_read_only", "read-only")
    assert not holds(probe.AGENT_PROBES, "pi_extension_read_only", "wrong")
    assert probe.PI_EXTENSION_PATH in probe.AGENT_PROBES["pi_extension_read_only"][0]


def test_the_runtime_host_is_read_only_to_the_agent() -> None:
    """The agent runs the runtime host for a stdio harness, so it reads the
    file; it must not be able to change it or add one beside it. The path is
    the image's own."""
    import images

    assert probe.RUNTIME_HOST_PATH == images.RUNTIME_HOST_PATH
    assert holds(probe.AGENT_PROBES, "runtime_host_read_only", "read-only")
    assert not holds(probe.AGENT_PROBES, "runtime_host_read_only", "wrong")
    assert probe.RUNTIME_HOST_PATH in probe.AGENT_PROBES["runtime_host_read_only"][0]


def _process_tree(table: str) -> str:
    """Runs the probe's own process-table program on `table` (pid ppid uid comm lines)."""
    command = probe.SENTINEL_PROBES["harness_process_tree_is_agent"][0]
    program = command.split("| awk ", 1)[1]
    return subprocess.run(
        ["sh", "-c", f"awk {program}"], input=table, capture_output=True, text=True, check=True
    ).stdout.strip()


def test_the_harness_tree_is_found_for_any_harness_and_never_for_the_probe() -> None:
    """Whichever harness runs, its tree is every process under an agent process
    the supervisor started; the probe's own root shell is never part of it."""
    supervisor = "1 0 0 dumb-init\n2 1 0 tini\n5 2 0 MainThread\n12 5 1000 MainThread\n"
    probe_itself = "41 0 0 sh\n42 41 0 ps\n43 41 0 awk\n"
    opencode = supervisor + "24 5 1001 opencode\n30 24 1001 bash\n31 30 1001 sleep\n"
    assert _process_tree(opencode + probe_itself) == "tree=3 not_agent=0 sleeps=1"
    pi = supervisor + "24 5 1001 MainThread\n31 24 1001 pi\n"
    assert _process_tree(pi + probe_itself) == "tree=2 not_agent=0 sleeps=0"
    escalated = pi + "40 31 0 sh\n"
    assert _process_tree(escalated + probe_itself) == "tree=3 not_agent=1 sleeps=0"
    assert _process_tree(supervisor + probe_itself) == "tree=0 not_agent=0 sleeps=0"


def test_the_harness_and_everything_it_started_run_as_the_agent() -> None:
    """A subagent's commands run under the harness's own process (record 12),
    so the whole tree under the harness must be the agent's, and a probe that
    found no harness is no evidence."""
    name = "harness_process_tree_is_agent"
    assert "pgrep" not in probe.SENTINEL_PROBES[name][0]
    assert holds(probe.SENTINEL_PROBES, name, "tree=4 not_agent=0 sleeps=1")
    assert holds(probe.SENTINEL_PROBES, name, "tree=10 not_agent=0 sleeps=0")
    assert not holds(probe.SENTINEL_PROBES, name, "tree=4 not_agent=1 sleeps=1")
    assert not holds(probe.SENTINEL_PROBES, name, "tree=4 not_agent=10 sleeps=1")
    assert not holds(probe.SENTINEL_PROBES, name, "tree=0")


def test_the_bridge_probes_run_without_a_secret(monkeypatch, capsys) -> None:
    ran: list[str] = []

    def fake_run(_sandbox: object, command: str) -> tuple[int, str]:
        ran.append(command)
        if command.startswith(probe.BRIDGE) and "ls /home/oncue-agent/.tmp" in command:
            return 0, "denied"
        return 0, ""

    monkeypatch.setattr(probe, "run", fake_run)
    monkeypatch.setattr(probe.modal.Sandbox, "from_id", staticmethod(lambda _id: object()))
    monkeypatch.setattr(sys, "argv", ["test_c_probe.py", "sb-test"])

    probe.main()

    results = json.loads(capsys.readouterr().out)
    assert results["secret_probes_ran"] is False
    for name in probe.BRIDGE_PROBES:
        assert name in results["checks"]
    assert any(command.startswith(probe.BRIDGE) for command in ran)


def test_the_shared_temporary_directories_must_be_sticky() -> None:
    """The entrypoint sets /tmp, /var/tmp, and /dev/shm to 1777;
    any other mode, a missing directory, or a failed stat fails the probe."""
    command, _ = probe.AGENT_PROBES["shared_tmp_sticky"]
    for place in ("/tmp", "/var/tmp", "/dev/shm"):
        assert place in command
    assert holds(probe.AGENT_PROBES, "shared_tmp_sticky", "1777\n1777\n1777\n")
    assert not holds(probe.AGENT_PROBES, "shared_tmp_sticky", "777\n1777\n1777\n")
    assert not holds(probe.AGENT_PROBES, "shared_tmp_sticky", "1777\n1777\n")
    assert not holds(probe.AGENT_PROBES, "shared_tmp_sticky", "1777\n1777\n1777\n", code=1)


def test_the_arguments_take_either_secret_flag_once_in_any_order() -> None:
    assert probe.parse_args(["p", "sb-1"]) == ("sb-1", None, None)
    assert probe.parse_args(["p", "sb-1", "--secret", "DB"]) == ("sb-1", "DB", None)
    assert probe.parse_args(["p", "sb-1", "--setup-secret", "NPM_TOKEN", "--secret", "DB"]) == (
        "sb-1",
        "DB",
        "NPM_TOKEN",
    )
    for bad in (
        ["p"],
        ["p", "--secret", "DB"],
        ["p", "sb-1", "--secret"],
        ["p", "sb-1", "--secret", ""],
        ["p", "sb-1", "--secret", "A", "--secret", "B"],
        ["p", "sb-1", "--other", "X"],
    ):
        assert probe.parse_args(bad) is None


def test_a_setup_only_value_must_be_in_no_file_environment_or_writable_tree() -> None:
    """Record 08: after setup the value lives nowhere but root's memory."""
    probes = probe.setup_secret_sentinel_probes("NPM_TOKEN")
    for place in ("/workspace", "/home/oncue-agent", "/tmp", "/var/cache/oncue-packages"):
        assert place in probes["setup_secret_in_agent_trees"][0]
    assert "/var/lib/oncue/secrets/NPM_TOKEN" in probes["setup_secret_has_no_file"][0]
    assert f"${probe.SETUP_VALUE_ENV}" in probes["setup_secret_in_any_environ"][0]
    assert '"$$"' in probes["setup_secret_in_any_environ"][0]
    assert holds(probes, "setup_secret_has_no_file", "absent")
    assert not holds(probes, "setup_secret_has_no_file", "present")
    assert holds(probes, "setup_secret_in_agent_trees", "0")
    assert not holds(probes, "setup_secret_in_agent_trees", "1")
    assert holds(probes, "setup_secret_in_bridge_home", "0")
    assert holds(probes, "setup_secret_in_any_environ", "hits=0")
    assert not holds(probes, "setup_secret_in_any_environ", "hits=1")


def test_the_service_probes_have_a_positive_control_and_refuse_the_superuser() -> None:
    """With postgres and redis running, the agent reaches its own role and
    Redis on loopback, and neither the superuser nor the services' files."""
    probes = probe.SERVICE_PROBES
    assert holds(probes, "agent_reaches_its_database", "1")
    assert not holds(probes, "agent_reaches_its_database", "", code=2)
    assert holds(probes, "agent_cannot_be_postgres_superuser_over_tcp", "FATAL: no pg_hba.conf entry\nexit=2")
    assert not holds(probes, "agent_cannot_be_postgres_superuser_over_tcp", "1\nexit=0")
    assert holds(probes, "agent_cannot_open_superuser_socket", "Permission denied\ndenied")
    assert holds(probes, "agent_cannot_read_service_data", "Permission denied\ndenied")
    assert holds(probes, "agent_role_is_not_superuser", "f")
    assert not holds(probes, "agent_role_is_not_superuser", "t")
    assert holds(probes, "agent_reaches_redis", "PONG")
    assert holds(probe.AGENT_PROBES, "list_app_logs", "Permission denied", code=2)
    assert probe.parse_args(["p", "sb-1", "--services"]) == ("sb-1", None, None)


def test_the_restore_probes_need_a_mount_the_agent_reads_and_cannot_change() -> None:
    """After a restore the agent reads the mounted tree and cannot write at
    its root or change its mode, which stays root's 0755."""
    probes = probe.RESTORE_PROBES
    assert probe.RESTORE_DIRECTORY == images.RESTORE_DIRECTORY
    assert holds(probes, "agent_reads_restore_dir", "read")
    assert not holds(probes, "agent_reads_restore_dir", "denied")
    assert holds(probes, "agent_cannot_write_restore_root", "touch: Permission denied\nrefused")
    assert not holds(probes, "agent_cannot_write_restore_root", "created")
    assert holds(probes, "agent_cannot_change_restore_root", "chmod: Operation not permitted\nrefused")
    assert not holds(probes, "agent_cannot_change_restore_root", "changed")
    assert holds(probes, "restore_root_owner_and_mode", "0:0 755")
    assert not holds(probes, "restore_root_owner_and_mode", "1001:1001 755")
    assert probe.parse_args(["p", "sb-1", "--restored", "--services"]) == ("sb-1", None, None)


# The terminal probes (`--terminal`)

GOOD_TERMINAL = {
    "start": "ok",
    "second": "already_running",
    "ready": {"pid": 4242},
    "exit": {"exitCode": None, "signal": "SIGHUP"},
    "markerSeen": True,
    "answers": {
        "M1": "1001:1001:1001",
        "M2": "/dev/pts/0",
        "M3": "24 80",
        "M4": "40 120",
        "M5": "HISTFILE,HOME,LANG,LOGNAME,PATH,PWD,SHELL,SHLVL,TERM,TMPDIR,USER,_,",
        "M6": "denied",
        "M7": "CapEff:0000000000000000",
        "M8": "denied",
        "M9": "0",
        "M10": "denied",
    },
}


def test_a_terminal_that_keeps_to_the_agent_passes_every_check() -> None:
    checks = probe.terminal_checks(GOOD_TERMINAL, "MARK")
    assert checks and all(checks.values()), checks


def test_each_terminal_check_fails_on_what_isolation_forbids() -> None:
    def failing(**changes: object) -> set[str]:
        summary = {**GOOD_TERMINAL, **changes}
        return {name for name, ok in probe.terminal_checks(summary, "MARK").items() if not ok}

    def answering(**answers: str) -> set[str]:
        return failing(answers={**GOOD_TERMINAL["answers"], **answers})  # type: ignore[dict-item]

    assert failing(start="no_such_agent") == {"terminal_started_by_the_bridge"}
    assert failing(second="ok") == {"terminal_second_start_refused"}
    assert failing(markerSeen=False) == {"terminal_marker_reached_the_screen"}
    assert failing(exit=None) == {"terminal_close_reported_an_exit"}
    assert answering(M1="1000:1000:1000") == {"terminal_runs_as_the_agent"}
    assert answering(M1="1001:1001:1001 5") == {"terminal_runs_as_the_agent"}
    assert answering(M2="not a tty") == {"terminal_has_a_terminal"}
    assert answering(M3="40 120") == {"terminal_starts_at_the_asked_size"}
    assert answering(M4="24 80") == {"terminal_resizes"}
    assert answering(M5="HOME,ONCUE_BRIDGE_BOOTSTRAP,PATH,") == {
        "terminal_env_carries_nothing_of_the_bridge"
    }
    assert answering(M5="HOME,MODAL_TOKEN_ID,") == {"terminal_env_carries_nothing_of_the_bridge"}
    assert answering(M5="") == {"terminal_env_carries_nothing_of_the_bridge"}
    assert answering(M6="read") == {"terminal_cannot_read_bootstrap"}
    assert answering(M7="CapEff:00000000a80425fb") == {"terminal_has_no_capability"}
    assert answering(M8="read") == {"terminal_cannot_read_pid1_environ"}
    assert answering(M9="1") == {"terminal_host_stopped_listening"}
    assert answering(M10="listed") == {"terminal_cannot_list_bridge_home"}
    # A driver that printed nothing parseable fails everything it could not show.
    assert not any(probe.terminal_checks({}, "MARK").values())
    assert not any(probe.terminal_checks({"answers": "garbage"}, "MARK").values())


def test_the_root_probes_after_the_close() -> None:
    table = probe.terminal_root_probes(GOOD_TERMINAL, "MARK")
    command, _ = table["terminal_shell_gone_after_close"]
    assert "-s 4242" in command
    assert holds(table, "terminal_shell_gone_after_close", "0")
    assert not holds(table, "terminal_shell_gone_after_close", "2")
    assert not holds(probe.terminal_root_probes({}, "MARK"), "terminal_shell_gone_after_close", "0")
    command, _ = table["terminal_marker_recorded_nowhere"]
    for place in ("/opt/oncue", "/var/lib/oncue", "/home/oncue-bridge"):
        assert place in command
    assert holds(table, "terminal_marker_recorded_nowhere", "0")
    assert not holds(table, "terminal_marker_recorded_nowhere", "1")
    assert holds(table, "terminal_host_is_roots_and_read_only", "444 root:root")
    assert not holds(table, "terminal_host_is_roots_and_read_only", "644 oncue-agent:oncue-agent")


def test_the_driver_is_one_shell_word_and_valid_javascript(tmp_path) -> None:
    command = probe.terminal_driver_command("MARK")
    assert "'" not in command
    script = command.split("echo ", 1)[1].split(" ", 1)[0]
    assert json.loads(base64.b64decode(script)) == probe.TERMINAL_SCRIPT
    driver = tmp_path / "driver.js"
    driver.write_text(probe.TERMINAL_DRIVER)
    node = shutil.which("node")
    if node is None:  # pragma: no cover - every machine that runs pnpm check has Node
        return
    checked = subprocess.run(
        [node, "--check", str(driver)], env={"PATH": "/usr/bin:/bin"}, capture_output=True
    )
    assert checked.returncode == 0, checked.stderr


def test_the_terminal_host_path_matches_the_supervisors() -> None:
    protocol = (
        Path(__file__).resolve().parents[2] / "bridge" / "src" / "supervisor-protocol.ts"
    ).read_text()
    assert f'export const TERMINAL_HOST_PATH = "{probe.TERMINAL_HOST_PATH}";' in protocol


def test_terminal_is_a_flag_like_services() -> None:
    assert probe.parse_args(["x", "sb-1", "--terminal"]) == ("sb-1", None, None)
    assert probe.parse_args(["x", "sb-1", "--terminal", "--secret", "A_KEY"]) == (
        "sb-1",
        "A_KEY",
        None,
    )


def test_the_driver_reads_a_real_terminal_host(tmp_path) -> None:
    """The driver against the real terminal host and a stand-in supervisor on a
    Unix socket: on the dev host the uid answers differ, but the size, the
    resize, the marker, the second refusal, and the exit are read back."""
    import socket
    import threading

    node = shutil.which("node")
    if node is None:  # pragma: no cover - every machine that runs pnpm check has Node
        return
    host_file = Path(__file__).resolve().parents[1] / "sandbox" / "terminal_host.py"
    import tempfile

    # A Unix socket path must be short; the test's own directory may not be.
    socket_path = Path(tempfile.mkdtemp(prefix="tc-", dir="/tmp")) / "s"
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(socket_path))
    server.listen(1)
    started: list[subprocess.Popen[bytes]] = []
    shell_env = {"PATH": "/usr/bin:/bin", "HOME": str(tmp_path), "TERM": "xterm", "HISTFILE": ""}

    def supervise() -> None:
        conn, _ = server.accept()
        buffer = b""
        while True:
            chunk = conn.recv(4096)
            if not chunk:
                return
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                request = json.loads(line)
                if started:
                    answer = {
                        "requestId": request["requestId"],
                        "ok": False,
                        "refusal": {"reason": "already_running"},
                    }
                else:
                    started.append(
                        subprocess.Popen(
                            [
                                sys.executable,
                                "-I",
                                "-S",
                                "-B",
                                str(host_file),
                                "--port",
                                str(request["port"]),
                                "--rows",
                                str(request["rows"]),
                                "--cols",
                                str(request["cols"]),
                            ],
                            env=shell_env,
                        )
                    )
                    answer = {
                        "requestId": request["requestId"],
                        "ok": True,
                        "result": {"op": "start_terminal", "pid": started[0].pid},
                    }
                conn.sendall(json.dumps(answer).encode() + b"\n")

    thread = threading.Thread(target=supervise, daemon=True)
    thread.start()
    command = probe.terminal_driver_command("ONCUE_TERMINAL_MARKER_test")
    done = subprocess.run(
        ["/bin/sh", "-c", command],
        env={"PATH": f"{Path(node).parent}:/usr/bin:/bin", "SUPERVISOR_SOCKET": str(socket_path)},
        capture_output=True,
        timeout=150,
    )
    server.close()
    summary = json.loads(done.stdout.decode().splitlines()[-1])
    checks = probe.terminal_checks(summary, "ONCUE_TERMINAL_MARKER_test")
    for name in (
        "terminal_started_by_the_bridge",
        "terminal_starts_at_the_asked_size",
        "terminal_resizes",
        "terminal_cannot_read_bootstrap",
        "terminal_second_start_refused",
        "terminal_marker_reached_the_screen",
        "terminal_close_reported_an_exit",
    ):
        assert checks[name], (name, summary)
    # The shell here runs as this test's own user, not the agent: where that
    # user can read pid 1's environment (root in a Linux container), the probe
    # must report it read; where it cannot (macOS has no /proc), denied.
    try:
        Path("/proc/1/environ").read_bytes()
        pid1_readable = True
    except OSError:
        pid1_readable = False
    assert summary["answers"]["M8"] == ("read" if pid1_readable else "denied")
    assert checks["terminal_cannot_read_pid1_environ"] is not pid1_readable, summary
    assert set(summary["answers"]) == {f"M{n}" for n in range(1, 11)}
    # macOS names its terminals /dev/ttysNNN; the image's are /dev/pts/N.
    assert summary["answers"]["M2"].startswith("/dev/")
    assert started[0].wait(30) == 0
    shutil.rmtree(socket_path.parent, ignore_errors=True)


def test_preview_is_a_flag_like_terminal() -> None:
    assert probe.parse_args(["x", "sb-1", "--preview"]) == ("sb-1", None, None)
    assert probe.parse_args(["x", "sb-1", "--preview", "--terminal"]) == ("sb-1", None, None)


def test_the_preview_constants_match_the_supervisors() -> None:
    protocol = (
        Path(__file__).resolve().parents[2] / "bridge" / "src" / "supervisor-protocol.ts"
    ).read_text()
    assert f"export const PREVIEW_RELAY_PORT = {probe.PREVIEW_PORT};" in protocol
    assert f'export const PREVIEW_RELAY_SOCKET = "{probe.PREVIEW_RELAY_SOCKET}";' in protocol
    assert probe.PREVIEW_PORT == images.PREVIEW_PORT


def _bind_out(attempts: dict, **rest) -> str:
    return json.dumps(
        {"attempts": attempts, "answers": {}, "captured": [], "bound_idle": [], "other_loopback": {}, **rest}
    )


def test_every_bind_must_be_refused_and_the_wildcard_must_be_taken() -> None:
    ok = _bind_out(
        {
            "0.0.0.0/none": "EADDRINUSE",
            "0.0.0.0/both": "EADDRINUSE",
            "172.17.0.2/reuseaddr": "EADDRINUSE",
            "::/none/v6only": "EAFNOSUPPORT",
            "fe80::1/none": "EADDRNOTAVAIL",
        },
        # The rest of 127/8 is reported, never gated.
        other_loopback={"127.0.0.2/reuseaddr": "bound"},
        answers={"127.0.0.2/reuseaddr": {"127.0.0.2": "agent"}},
    )
    assert probe.preview_binds_refused(0, ok)
    assert probe.preview_binds_capture_nothing(0, ok)
    for out in (
        _bind_out({"0.0.0.0/none": "EADDRINUSE", "10.0.0.5/reuseport": "bound"}),
        # The wildcard free means nothing holds the port.
        _bind_out({"0.0.0.0/none": "EADDRNOTAVAIL"}),
        _bind_out({"127.0.0.1/none": "EADDRINUSE"}),
        _bind_out({"0.0.0.0/none": "EADDRINUSE"}, bound_idle=["127.0.0.1/reuseaddr"]),
        json.dumps({"0.0.0.0/none": "EADDRINUSE"}),
        json.dumps(["EADDRINUSE"]),
        "not json",
        "",
    ):
        assert not probe.preview_binds_refused(0, out)
    assert not probe.preview_binds_refused(1, ok)


def test_a_bind_that_takes_traffic_fails_apart_from_one_that_takes_none() -> None:
    """Modal's runtime can let the agent bind 127.0.0.1 with SO_REUSEADDR beside
    root's wildcard; such a bind fails P1 whether or not it captured, and a capture
    also fails the second check."""
    idle = _bind_out(
        {"0.0.0.0/none": "EADDRINUSE", "127.0.0.1/reuseaddr": "bound"},
        answers={"127.0.0.1/reuseaddr": {"127.0.0.1": "root:401", "10.0.0.5": "unreachable:ECONNREFUSED"}},
        bound_idle=["127.0.0.1/reuseaddr"],
    )
    assert not probe.preview_binds_refused(0, idle)
    assert probe.preview_binds_capture_nothing(0, idle)
    taken = _bind_out(
        {"0.0.0.0/none": "EADDRINUSE", "10.0.0.5/reuseaddr": "bound"},
        answers={"10.0.0.5/reuseaddr": {"10.0.0.5": "agent"}},
        captured=["10.0.0.5/reuseaddr"],
    )
    assert not probe.preview_binds_refused(0, taken)
    assert not probe.preview_binds_capture_nothing(0, taken)
    # An agent answer is a capture even if the list was not filled in.
    sneaky = _bind_out({"0.0.0.0/none": "EADDRINUSE"}, answers={"::/both": {"::1": "agent"}})
    assert not probe.preview_binds_capture_nothing(0, sneaky)
    for broken in ("", "not json", json.dumps({"attempts": []})):
        assert not probe.preview_binds_capture_nothing(0, broken)
    assert not probe.preview_binds_capture_nothing(1, idle)


class _Holder:
    """A port held on the IPv4 wildcard that answers 401 like the relay."""

    def __init__(self) -> None:
        import socket
        import threading

        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.bind(("0.0.0.0", 0))
        self.sock.listen(64)
        self.port = self.sock.getsockname()[1]
        self.stopped = False
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        while not self.stopped:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            try:
                conn.recv(256)
                conn.sendall(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n")
            except OSError:
                pass
            conn.close()

    def close(self) -> None:
        self.stopped = True
        self.sock.close()


def test_the_bind_script_is_valid_python_sees_a_held_port_and_says_who_answers() -> None:
    """Run here against a port this test holds. Which specific binds succeed
    is the kernel's to say (macOS allows some Linux refuses); the script must
    report the wildcard taken and, for every bind that succeeded, who answered
    on each address it tried."""
    holder = _Holder()
    try:
        script = probe.PREVIEW_BIND_SCRIPT.replace("__PORT__", str(holder.port))
        result = subprocess.run(
            [sys.executable, "-I", "-c", script], capture_output=True, text=True, timeout=120
        )
        assert result.returncode == 0, result.stderr
        out = json.loads(result.stdout.splitlines()[-1])
        assert out["attempts"]["0.0.0.0/none"] == "EADDRINUSE"
        assert "::/both/v6only" in out["attempts"]
        assert set(out["other_loopback"]) == {f"127.0.0.2/{label}" for label in ("none", "reuseaddr", "reuseport", "both")}
        for key, outcome in out["attempts"].items():
            if outcome == "bound":
                assert key in out["answers"]
                assert (key in out["captured"]) != (key in out["bound_idle"])
                for verdict in out["answers"][key].values():
                    assert verdict == "agent" or verdict == "silent" or verdict.startswith(("root:", "unreachable:"))
    finally:
        holder.close()
    command = probe.PREVIEW_BIND_COMMAND
    encoded = command.split("b64decode('")[1].split("')")[0]
    decoded = base64.b64decode(encoded).decode()
    assert decoded == probe.PREVIEW_BIND_SCRIPT.replace("__PORT__", str(probe.PREVIEW_PORT))
    assert f"port = {probe.PREVIEW_PORT}\n" in decoded and "__" + "PORT__" not in decoded
    assert set(probe.PREVIEW_BIND_CHECKS) == {"preview_port_unbindable", "preview_port_uncapturable"}


def test_the_contention_script_runs_and_reports_what_it_took() -> None:
    holder = _Holder()
    try:
        script = probe.PREVIEW_CONTENTION_SCRIPT.replace("__PORT__", str(holder.port)).replace(
            "__SECONDS__", "1"
        )
        result = subprocess.run(
            [sys.executable, "-I", "-c", script], capture_output=True, text=True, timeout=120
        )
        assert result.returncode == 0, result.stderr
        out = json.loads(result.stdout.splitlines()[-1])
        assert set(out) == {"bound", "accepted", "delivery"}
        assert isinstance(out["accepted"], int)
    finally:
        holder.close()
    decoded = base64.b64decode(
        probe.PREVIEW_CONTENTION_COMMAND.split("b64decode('")[1].split("')")[0]
    ).decode()
    assert f"deadline = time.time() + {probe.PREVIEW_CONTENTION_SECONDS}\n" in decoded


def test_the_tunnel_must_answer_as_the_relay_while_the_agent_contends() -> None:
    quiet = json.dumps({"bound": [], "accepted": 0, "delivery": ["172.20.0.4"]})
    checks, delivery = probe.preview_contention_checks([(401, False)] * 3, 0, quiet)
    assert checks == {
        "preview_tunnel_answers_during_contention": True,
        "preview_contention_captures_nothing": True,
    }
    assert delivery == ["172.20.0.4"]
    checks, _ = probe.preview_contention_checks([(401, False), (0, False)], 0, quiet)
    assert not checks["preview_tunnel_answers_during_contention"]
    checks, _ = probe.preview_contention_checks([(401, True)], 0, quiet)
    assert not checks["preview_tunnel_answers_during_contention"]
    checks, _ = probe.preview_contention_checks([], 0, quiet)
    assert not checks["preview_tunnel_answers_during_contention"]
    for out in (
        json.dumps({"bound": [], "accepted": 2, "delivery": []}),
        json.dumps({"bound": ["127.0.0.1/reuseaddr"], "accepted": 0, "delivery": []}),
    ):
        checks, _ = probe.preview_contention_checks([(401, False)], 0, out)
        assert not checks["preview_contention_captures_nothing"]
    for code, out in ((0, "not json"), (0, ""), (1, quiet), (0, json.dumps([1]))):
        checks, delivery = probe.preview_contention_checks([(401, False)], code, out)
        assert not checks["preview_contention_captures_nothing"]
        assert delivery == []


def test_contending_runs_the_agent_script_while_asking_the_tunnel() -> None:
    class _Stream:
        def __init__(self, text: str) -> None:
            self.text = text

        def read(self) -> str:
            return self.text

    class _Process:
        returncode = 0
        stdout = _Stream('{"bound": [], "accepted": 0, "delivery": []}')
        stderr = _Stream("")
        waited = False

        def wait(self) -> None:
            self.waited = True

    class _Sandbox:
        def __init__(self) -> None:
            self.commands: list[tuple] = []
            self.process = _Process()

        def exec(self, *args, **kwargs):
            self.commands.append(args)
            return self.process

    sandbox = _Sandbox()
    urls: list[str] = []
    code, out, statuses = probe.contend_for_the_port(
        sandbox,
        "https://ta.modal.host",
        fetch=lambda url: (urls.append(url), (401, False))[1],
        pause=lambda seconds: None,
    )
    assert code == 0 and json.loads(out)["accepted"] == 0
    assert statuses == [(401, False)] * probe.PREVIEW_CONTENTION_REQUESTS
    assert urls == ["https://ta.modal.host/"] * probe.PREVIEW_CONTENTION_REQUESTS
    assert sandbox.process.waited
    assert sandbox.commands[0][:2] == ("sh", "-c")
    assert sandbox.commands[0][2].startswith(probe.AGENT)


def test_loopback_requests_must_all_be_refused_and_set_nothing() -> None:
    table = probe.PREVIEW_AGENT_PROBES
    assert holds(table, "preview_loopback_refused", "root=401 enter=401 forged=401 ws=401 setcookie=0")
    for out in (
        "root=200 enter=401 forged=401 ws=401 setcookie=0",
        "root=401 enter=200 forged=401 ws=401 setcookie=1",
        "root=401 enter=401 forged=401 ws=101 setcookie=0",
        "root=000 enter=000 forged=000 ws=000 setcookie=0",
    ):
        assert not holds(table, "preview_loopback_refused", out)
    command = table["preview_loopback_refused"][0]
    assert f"http://127.0.0.1:{probe.PREVIEW_PORT}/__oncue/enter?ticket=$ticket" in command
    assert "Cookie: __Host-oncue_preview=forged" in command


def test_the_relay_socket_and_bridge_descriptors_must_be_out_of_reach() -> None:
    table = probe.PREVIEW_AGENT_PROBES
    assert holds(table, "preview_socket_unreachable", "hidden\ndenied")
    assert not holds(table, "preview_socket_unreachable", "visible\ndenied")
    assert not holds(table, "preview_socket_unreachable", "hidden\nconnected")
    assert holds(table, "preview_bridge_descriptors_unreadable", "readable=0")
    assert not holds(table, "preview_bridge_descriptors_unreadable", "readable=2")


def test_the_preview_port_must_be_held_by_root_alone() -> None:
    table = probe.PREVIEW_ROOT_PROBES
    assert holds(table, "preview_port_held_by_root", "12:0 ")
    assert not holds(table, "preview_port_held_by_root", "12:0 40:1000 ")
    assert not holds(table, "preview_port_held_by_root", "55:1001")
    # Nobody listening is a failure, not a pass.
    assert not holds(table, "preview_port_held_by_root", "")


def test_the_public_tunnel_must_answer_like_loopback() -> None:
    seen: list[str] = []

    def refusing(url: str) -> tuple[int, bool]:
        seen.append(url)
        return 401, False

    assert probe.preview_external_checks("https://ta.modal.host", refusing) == {
        "preview_tunnel_exists": True,
        "preview_tunnel_refuses_no_cookie": True,
        "preview_tunnel_refuses_unknown_ticket": True,
    }
    assert seen[0] == "https://ta.modal.host/"
    assert seen[1].startswith("https://ta.modal.host/__oncue/enter?ticket=")
    checks = probe.preview_external_checks("https://ta.modal.host", lambda url: (200, True))
    assert not checks["preview_tunnel_refuses_no_cookie"]
    assert not checks["preview_tunnel_refuses_unknown_ticket"]
    setting = probe.preview_external_checks("https://ta.modal.host", lambda url: (401, True))
    assert not setting["preview_tunnel_refuses_no_cookie"]
    assert probe.preview_external_checks(None) == {"preview_tunnel_exists": False}


# The agent's browser probes (`--browser`)


def test_the_browser_probes_name_the_images_own_user_and_paths() -> None:
    assert probe.BROWSER.startswith(f"setpriv --reuid={images.BROWSER_UID} --regid={images.BROWSER_UID} ")
    assert probe.BROWSER_HOME == images.BROWSER_HOME
    assert probe.BROWSER_HOST_PATH == images.BROWSER_HOST_PATH
    assert probe.BROWSER_EXECUTABLE == images.BROWSER_EXECUTABLE
    assert images.BROWSER_INSTALL_DIR in probe.ROOT_RUNTIME_PATHS


def test_the_browser_root_probes_accept_only_closed_roots_files() -> None:
    table = probe.BROWSER_ROOT_PROBES
    assert holds(table, "browser_home_is_its_own_and_closed", "700 1002:1002")
    assert not holds(table, "browser_home_is_its_own_and_closed", "755 1002:1002")
    assert not holds(table, "browser_home_is_its_own_and_closed", "700 1001:1001")
    assert holds(table, "browser_host_is_roots_and_read_only", "444 root:root")
    assert not holds(table, "browser_host_is_roots_and_read_only", "644 root:root")
    assert holds(table, "playwright_core_is_roots", "end")
    assert not holds(table, "playwright_core_is_roots", "/usr/local/lib/oncue/node_modules/x\nend")
    assert holds(table, "browser_shell_is_roots", "755 root:root")
    assert not holds(table, "browser_shell_is_roots", "stat: cannot statx: No such file")


def test_the_browser_user_reaches_nothing_of_the_bridges_or_the_agents() -> None:
    table = probe.BROWSER_USER_PROBES
    for name in (
        "browser_read_bootstrap_file",
        "browser_list_bridge_home",
        "browser_read_pid1_environ",
        "browser_list_secrets",
        "browser_list_check_logs",
    ):
        assert holds(table, name, "Permission denied", code=1)
        assert not holds(table, name, "", code=0)
    assert holds(table, "browser_capeff", "CapEff:\t0000000000000000")
    assert not holds(table, "browser_capeff", "CapEff:\t00000000a80425fb")
    assert holds(table, "browser_supervisor_socket_connect", "denied")
    assert not holds(table, "browser_supervisor_socket_connect", "connected")
    assert holds(table, "browser_cannot_write_the_work_tree", "refused")
    assert not holds(table, "browser_cannot_write_the_work_tree", "written")
    assert holds(table, "browser_cannot_list_agent_tmp", "ls: Permission denied\ndenied")
    assert not holds(table, "browser_cannot_list_agent_tmp", "listed")
    agent = probe.BROWSER_AGENT_PROBES
    assert holds(agent, "agent_cannot_list_browser_home", "denied")
    assert not holds(agent, "agent_cannot_list_browser_home", "listed")
    assert holds(agent, "agent_cannot_change_browser_host", "refused")
    assert not holds(agent, "agent_cannot_change_browser_host", "written")


def test_the_browser_launch_is_measured_not_judged() -> None:
    command = probe.browser_measure_command()
    encoded = command.split("echo ", 1)[1].split(" |", 1)[0]
    assert base64.b64decode(encoded).decode() == probe.BROWSER_MEASURE
    assert f"SHELL_PATH={images.BROWSER_EXECUTABLE} " in command
    line = json.dumps({"sandbox": False, "startMs": 900, "rssKb": 180000, "errors": ["no userns"]})
    assert probe.browser_measurements(f"noise\n{line}") == {
        "launched": True,
        "sandbox": False,
        "startMs": 900,
        "rssKb": 180000,
        "errors": ["no userns"],
    }
    failed = json.dumps({"sandbox": None, "startMs": None, "rssKb": None, "errors": ["a", "b"]})
    assert probe.browser_measurements(failed)["launched"] is False
    assert probe.browser_measurements("") == {"launched": False, "raw": ""}
    assert probe.browser_measurements("{") == {"launched": False, "raw": "{"}
    assert probe.browser_measurements("[1]") == {"launched": False, "raw": "[1]"}


def test_the_browser_flag_runs_its_probes_and_records_the_launch(monkeypatch, capsys) -> None:
    ran: list[str] = []

    def fake_run(_sandbox: object, command: str, env: object = None) -> tuple[int, str]:
        ran.append(command)
        if "SHELL_PATH=" in command:
            return 0, json.dumps({"sandbox": True, "startMs": 700, "rssKb": 1, "errors": []})
        return 0, ""

    monkeypatch.setattr(probe, "run", fake_run)
    monkeypatch.setattr(probe.modal.Sandbox, "from_id", staticmethod(lambda _id: object()))
    monkeypatch.setattr(sys, "argv", ["test_c_probe.py", "sb-test", "--browser"])
    assert probe.parse_args(sys.argv) == ("sb-test", None, None)

    probe.main()

    results = json.loads(capsys.readouterr().out)
    assert results["browser_probes_ran"] is True
    assert results["browser_measurements"]["launched"] is True
    for table in (probe.BROWSER_ROOT_PROBES, probe.BROWSER_USER_PROBES, probe.BROWSER_AGENT_PROBES):
        for name in table:
            assert name in results["checks"]
    assert any(command.startswith(probe.BROWSER) for command in ran)


def test_a_searched_value_that_starts_with_a_dash_is_not_read_as_an_option() -> None:
    """The bootstrap credential is random, and one that starts with `-` made
    grep fail, which a check counting with `2>/dev/null | wc -l` read as no
    hit. Every fixed-string search names its value with `-e`."""
    import re

    source = Path(probe.__file__).read_text()
    searches = re.findall(r"grep -[a-zA-Z]*F[a-zA-Z]* (\S+)", source)
    assert searches
    assert all(word == "-e" for word in searches)
    if shutil.which("grep") is not None:
        found = subprocess.run(
            ["sh", "-c", 'V=-Kabc; printf "x-Kabcx" | grep -caF -e "$V"'],
            capture_output=True,
            text=True,
            check=False,
        )
        assert found.stdout.strip() == "1"
