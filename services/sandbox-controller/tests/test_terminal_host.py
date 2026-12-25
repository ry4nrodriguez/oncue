"""The terminal host against a real pseudo-terminal and a real login shell.

Each end-to-end test runs `main` in a thread with a minimal environment of
its own, never the runner's, and plays the bridge on a loopback socket.
"""

from __future__ import annotations

import json
import os
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from sandbox import terminal_host as host

HOST_FILE = Path(host.__file__)

# What any wait here allows: far past a quiet machine's milliseconds, so a
# loaded one is slow rather than failing. Nothing waits on a fixed sleep.
LOADED_S = 30


def connect(port: int, proc: subprocess.Popen[bytes] | None = None) -> socket.socket:
    """Connects once the host listens, which a loaded machine can take seconds to reach."""
    deadline = time.monotonic() + LOADED_S
    while True:
        try:
            return socket.create_connection(("127.0.0.1", port), timeout=LOADED_S)
        except OSError:
            assert proc is None or proc.poll() is None, "the host exited before it listened"
            assert time.monotonic() < deadline
            time.sleep(0.02)


def ready_pipe() -> tuple[int, int]:
    """A pipe a forked child writes one byte to once it is set up."""
    return os.pipe()


def readable(sock: socket.socket) -> None:
    """Blocks until `sock` has something to read, or its end, or fails after `LOADED_S`."""
    import select

    ready, _, _ = select.select([sock], [], [], LOADED_S)
    assert ready, "nothing arrived"


def wait_ready(read_end: int) -> None:
    """Blocks until the child said it is set up, or fails after `LOADED_S`."""
    import select

    readable, _, _ = select.select([read_end], [], [], LOADED_S)
    assert readable, "the child never said it was ready"
    assert os.read(read_end, 1) == b"r"
    os.close(read_end)


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@pytest.fixture
def shell_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    for key in list(os.environ):
        monkeypatch.delenv(key)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setenv("TERM", "xterm")
    monkeypatch.setenv("LANG", "C")
    monkeypatch.setenv("HISTFILE", "")
    monkeypatch.setenv("PS1", "$ ")
    return tmp_path


class Bridge:
    """The bridge's side of one connection, reading frames with a deadline."""

    def __init__(self, sock: socket.socket) -> None:
        self.sock = sock
        self.sock.settimeout(LOADED_S)
        self.reader = bytearray()
        self.output = bytearray()
        self.frames: list[tuple[int, bytes]] = []

    def send(self, kind: int, payload: bytes = b"") -> None:
        self.sock.sendall(host.encode(kind, payload))

    def type(self, text: str) -> None:
        self.send(host.INPUT, text.encode())

    def pump(self) -> bool:
        try:
            chunk = self.sock.recv(65536)
        except TimeoutError:
            return True
        if not chunk:
            return False
        self.reader.extend(chunk)
        while len(self.reader) >= host.HEADER.size:
            kind, length = host.HEADER.unpack_from(self.reader)
            if len(self.reader) < host.HEADER.size + length:
                break
            payload = bytes(self.reader[host.HEADER.size : host.HEADER.size + length])
            del self.reader[: host.HEADER.size + length]
            self.frames.append((kind, payload))
            if kind == host.DATA:
                self.output.extend(payload)
        return True

    def until_output(self, needle: bytes, timeout_s: float = LOADED_S) -> None:
        deadline = time.monotonic() + timeout_s
        while needle not in self.output:
            assert time.monotonic() < deadline, bytes(self.output)[-400:]
            assert self.pump(), bytes(self.output)[-400:]

    def until_exit(self, timeout_s: float = LOADED_S) -> dict[str, object]:
        deadline = time.monotonic() + timeout_s
        while True:
            for kind, payload in self.frames:
                if kind == host.EXIT:
                    return json.loads(payload)
            assert time.monotonic() < deadline
            if not self.pump():
                for kind, payload in self.frames:
                    if kind == host.EXIT:
                        return json.loads(payload)
                raise AssertionError("closed without an EXIT frame")


def start(rows: int = 24, cols: int = 80) -> tuple[Bridge, threading.Thread, list[int]]:
    port = free_port()
    result: list[int] = []
    thread = threading.Thread(
        target=lambda: result.append(
            host.main(["--port", str(port), "--rows", str(rows), "--cols", str(cols)])
        ),
        daemon=True,
    )
    thread.start()
    bridge = Bridge(connect(port))
    deadline = time.monotonic() + LOADED_S
    while not any(kind == host.READY for kind, _ in bridge.frames):
        assert time.monotonic() < deadline
        assert bridge.pump()
    return bridge, thread, result


# Arguments


@pytest.mark.parametrize(
    "argv",
    [
        [],
        ["--port", "5000", "--rows", "24"],
        ["--port", "5000", "--rows", "24", "--cols", "80", "--x"],
        ["--prt", "5000", "--rows", "24", "--cols", "80"],
        ["--port", "80", "--rows", "24", "--cols", "80"],
        ["--port", "70000", "--rows", "24", "--cols", "80"],
        ["--port", "5000", "--rows", "0", "--cols", "80"],
        ["--port", "5000", "--rows", "501", "--cols", "80"],
        ["--port", "5000", "--rows", "24", "--cols", "1001"],
        ["--port", "-1", "--rows", "24", "--cols", "80"],
        ["--port", "5000", "--rows", "2e1", "--cols", "80"],
        ["--port", "000005000", "--rows", "24", "--cols", "80"],
    ],
)
def test_refuses_any_other_arguments(argv: list[str]) -> None:
    assert host.parse_args(argv) is None
    assert host.main(argv) == host.EXIT_BAD_ARGUMENTS


def test_reads_the_exact_arguments() -> None:
    assert host.parse_args(["--port", "1024", "--rows", "500", "--cols", "1000"]) == host.Args(
        1024, 500, 1000
    )


# Frames


def test_frame_reader_splits_whole_and_partial_frames() -> None:
    reader = host.FrameReader()
    wire = host.encode(host.INPUT, b"ls\n") + host.encode(host.RESIZE, struct.pack(">HH", 40, 120))
    assert reader.feed(wire[:3]) == []
    assert reader.feed(wire[3:9]) == [(host.INPUT, b"ls\n")]
    assert reader.feed(wire[9:]) == [(host.RESIZE, struct.pack(">HH", 40, 120))]
    assert reader.feed(host.encode(host.CLOSE, b"")) == [(host.CLOSE, b"")]


@pytest.mark.parametrize(
    "wire",
    [
        host.encode(host.DATA, b"x"),
        host.encode(0x7F, b""),
        host.HEADER.pack(host.INPUT, host.MAX_PAYLOAD + 1),
    ],
)
def test_frame_reader_refuses_what_it_cannot_bound(wire: bytes) -> None:
    with pytest.raises(host.BadFrame):
        host.FrameReader().feed(wire)


@pytest.mark.parametrize(
    ("payload", "size"),
    [
        (struct.pack(">HH", 1, 1), (1, 1)),
        (struct.pack(">HH", 500, 1000), (500, 1000)),
        (struct.pack(">HH", 0, 80), None),
        (struct.pack(">HH", 24, 1001), None),
        (b"\x00\x18", None),
    ],
)
def test_parse_size(payload: bytes, size: tuple[int, int] | None) -> None:
    assert host.parse_size(payload) == size


def test_exit_report_names_a_code_or_a_signal() -> None:
    code = subprocess.run([sys.executable, "-c", "raise SystemExit(3)"], check=False)
    assert code.returncode == 3
    pid = os.fork()
    if pid == 0:  # pragma: no cover - the child
        os._exit(7)
    _, status = os.waitpid(pid, 0)
    assert host.exit_report(status) == {"exitCode": 7, "signal": None}
    pid = os.fork()
    if pid == 0:  # pragma: no cover - the child
        time.sleep(30)
        os._exit(0)
    os.kill(pid, signal.SIGKILL)
    _, status = os.waitpid(pid, 0)
    assert host.exit_report(status) == {"exitCode": None, "signal": "SIGKILL"}


# Setup failures


def test_says_when_it_cannot_bind_or_nobody_connects_or_the_shell_cannot_start() -> None:
    argv = ["--port", "5000", "--rows", "24", "--cols", "80"]

    def cannot_bind(_port: int) -> socket.socket | None:
        raise OSError("in use")

    assert host.main(argv, accept=cannot_bind) == host.EXIT_CANNOT_BIND
    assert host.main(argv, accept=lambda _port: None) == host.EXIT_NO_BRIDGE
    left, right = socket.socketpair()

    def cannot_spawn(_rows: int, _cols: int) -> tuple[int, int]:
        raise OSError("no pty")

    assert host.main(argv, accept=lambda _port: left, spawn=cannot_spawn) == host.EXIT_FAILED
    right.close()


def test_accept_gives_up_and_stops_listening() -> None:
    port = free_port()
    assert host.accept_bridge(port, timeout_s=0.1) is None
    with pytest.raises(OSError), socket.create_connection(("127.0.0.1", port), timeout=0.5):
        pass


def test_accept_takes_one_connection_on_loopback_and_closes_the_listener() -> None:
    port = free_port()
    accepted: list[socket.socket | None] = []
    thread = threading.Thread(target=lambda: accepted.append(host.accept_bridge(port, LOADED_S)))
    thread.start()
    first = connect(port)
    thread.join()
    conn = accepted[0]
    assert conn is not None
    assert conn.getsockname()[0] == "127.0.0.1"
    with pytest.raises(OSError), socket.create_connection(("127.0.0.1", port), timeout=0.5):
        pass
    conn.close()
    first.close()


# The shell


@pytest.mark.usefixtures("shell_env")
def test_runs_a_login_shell_that_answers_resizes_and_reports_its_exit() -> None:
    bridge, thread, result = start(rows=24, cols=80)
    ready = json.loads(next(payload for kind, payload in bridge.frames if kind == host.READY))
    assert isinstance(ready["pid"], int)
    bridge.type("echo marker-$((6*7))\n")
    bridge.until_output(b"marker-42")
    bridge.type("stty size\n")
    bridge.until_output(b"24 80")
    bridge.send(host.RESIZE, struct.pack(">HH", 40, 120))
    # A size out of range is ignored rather than applied.
    bridge.send(host.RESIZE, struct.pack(">HH", 0, 120))
    # Asked until it answers: under load the shell can run a line typed ahead
    # of the resize reaching it.
    for attempt in range(20):
        bridge.type("stty size\n")
        try:
            bridge.until_output(b"40 120", timeout_s=0.5)
            break
        except AssertionError:
            assert attempt < 19, bytes(bridge.output)[-400:]
    bridge.type("tty\n")
    bridge.until_output(b"/dev/")
    bridge.type("exit 3\n")
    assert bridge.until_exit() == {"exitCode": 3, "signal": None}
    thread.join(10)
    assert result == [host.EXIT_OK]


@pytest.mark.usefixtures("shell_env")
def test_the_shell_gets_default_signal_handling() -> None:
    bridge, thread, _ = start()
    # With SIGPIPE at its default, `yes` dies of it (141) when `head` leaves;
    # ignored, it would see an error and exit 1.
    bridge.type('yes | head -1 >/dev/null; echo "pipe=$((PIPESTATUS[0]+1000))"\n')
    bridge.until_output(b"pipe=1141")
    bridge.send(host.CLOSE)
    bridge.until_exit()
    thread.join(10)


@pytest.mark.usefixtures("shell_env")
def test_close_hangs_up_the_shell_and_what_it_runs() -> None:
    bridge, thread, result = start()
    # Hung up once the shell has started what it runs.
    bridge.type("echo started-$((1+2)); sleep 300\n")
    bridge.until_output(b"started-3")
    bridge.send(host.CLOSE)
    report = bridge.until_exit()
    assert report["exitCode"] is None
    assert report["signal"] in {"SIGHUP", "SIGKILL"}
    thread.join(10)
    assert result == [host.EXIT_OK]


@pytest.mark.usefixtures("shell_env")
def test_a_bridge_that_goes_away_hangs_up_the_shell() -> None:
    bridge, thread, result = start()
    bridge.sock.close()
    thread.join(10)
    assert result == [host.EXIT_OK]


@pytest.mark.usefixtures("shell_env")
def test_a_bad_frame_ends_the_terminal() -> None:
    bridge, thread, result = start()
    bridge.sock.sendall(host.encode(0x7F, b""))
    bridge.until_exit()
    thread.join(10)
    assert result == [host.EXIT_BAD_FRAME]


@pytest.mark.usefixtures("shell_env")
def test_output_waits_for_a_bridge_that_stops_reading_and_input_still_arrives() -> None:
    bridge, thread, _ = start()
    # Enough output to fill the host's outbox and the socket buffers while the
    # bridge reads nothing; Ctrl+C must still reach the shell.
    bridge.type("yes flood | head -c 4000000\n")
    bridge.until_output(b"flood\r\nflood")
    # The bridge stops reading until the output backs up: what waits for it in
    # this socket stops growing, so the host holds the rest.
    import fcntl
    import termios

    def waiting() -> int:
        size = fcntl.ioctl(bridge.sock.fileno(), termios.FIONREAD, b"\0\0\0\0")
        return int.from_bytes(size, sys.byteorder)

    deadline = time.monotonic() + LOADED_S
    last = -1
    while (now := waiting()) != last or now == 0:
        assert time.monotonic() < deadline
        last = now
        time.sleep(0.2)
    bridge.type("\x03")
    # A command of its own after the interrupt: bash 4 and later drop the rest
    # of a list whose job Ctrl+C killed, while macOS's bash 3.2 runs it.
    bridge.type("echo done-$((1+1))\n")
    bridge.until_output(b"done-2")
    # Ctrl+C cut the flood short: it reached the shell while output was held.
    assert bridge.output.count(b"flood") * len(b"flood\n") < 4_000_000
    bridge.send(host.CLOSE)
    bridge.until_exit()
    thread.join(10)


def test_hang_up_escalates_to_kill_and_reap_handles_a_missing_child() -> None:
    read_end, write_end = ready_pipe()
    pid = os.fork()
    if pid == 0:  # pragma: no cover - the child ignores the hang-up
        os.setsid()
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        os.write(write_end, b"r")
        time.sleep(60)
        os._exit(0)
    os.close(write_end)
    wait_ready(read_end)
    left, right = socket.socketpair()
    relay = host.Relay(left, -1, pid)
    # The grace covers the SIGKILL's reap on a loaded machine; the ignored
    # hang-up costs the same wait first.
    relay.hang_up(grace_s=3)
    assert relay.status is not None
    assert host.exit_report(relay.status)["signal"] == "SIGKILL"
    gone = host.Relay(left, -1, pid)
    gone.reap()
    assert gone.status == 0
    left.close()
    right.close()


def test_the_host_runs_as_a_file_with_isolated_python(shell_env: Path) -> None:
    port = free_port()
    proc = subprocess.Popen(
        [
            sys.executable,
            "-I",
            "-S",
            "-B",
            str(HOST_FILE),
            "--port",
            str(port),
            "--rows",
            "24",
            "--cols",
            "80",
        ],
        env=dict(os.environ),
        stderr=subprocess.PIPE,
    )
    bridge = Bridge(connect(port, proc))
    # Typed once the shell has drawn something, so no line arrives before it reads any.
    deadline = time.monotonic() + LOADED_S
    while not bridge.output:
        assert time.monotonic() < deadline
        assert bridge.pump()
    bridge.type("echo file-$((2*3))\n")
    bridge.until_output(b"file-6")
    bridge.type("exit\n")
    assert bridge.until_exit() == {"exitCode": 0, "signal": None}
    assert proc.wait(LOADED_S) == 0
    stderr = proc.stderr.read() if proc.stderr is not None else b""
    # Nothing that passed through reached the log.
    assert b"file-" not in stderr


# The relay's error paths, each on a real descriptor or a socket pair


def relay_on_pipe() -> tuple[host.Relay, int, socket.socket]:
    read_end, write_end = os.pipe()
    os.set_blocking(read_end, False)
    left, right = socket.socketpair()
    left.setblocking(False)
    return host.Relay(left, read_end, pid=os.getpid()), write_end, right


def test_reading_an_empty_master_waits_and_an_ended_one_closes() -> None:
    relay, write_end, peer = relay_on_pipe()
    relay.read_master()
    assert relay.master_open and not relay.outbox
    os.write(write_end, b"hi")
    relay.read_master()
    assert bytes(relay.outbox) == host.encode(host.DATA, b"hi")
    os.close(write_end)
    relay.read_master()
    assert not relay.master_open
    peer.close()


def test_eio_on_the_master_reads_as_its_end_and_other_errors_raise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    relay, write_end, peer = relay_on_pipe()

    def eio(_fd: int, _n: int) -> bytes:
        raise OSError(5, "eio")

    monkeypatch.setattr(host.os, "read", eio)
    relay.read_master()
    assert not relay.master_open

    def ebadf(_fd: int, _n: int) -> bytes:
        raise OSError(9, "ebadf")

    monkeypatch.setattr(host.os, "read", ebadf)
    with pytest.raises(OSError):
        relay.read_master()
    os.close(write_end)
    peer.close()


def test_writing_to_a_full_or_closed_master(monkeypatch: pytest.MonkeyPatch) -> None:
    relay, write_end, peer = relay_on_pipe()
    relay.inbox.extend(b"ls\n")

    def full(_fd: int, _data: bytes) -> int:
        raise BlockingIOError

    monkeypatch.setattr(host.os, "write", full)
    relay.write_master()
    assert relay.inbox == bytearray(b"ls\n")

    def closed(_fd: int, _data: bytes) -> int:
        raise OSError(9, "ebadf")

    monkeypatch.setattr(host.os, "write", closed)
    relay.write_master()
    assert not relay.master_open and not relay.inbox
    os.close(write_end)
    peer.close()


def test_the_bridge_socket_waiting_failing_and_ending() -> None:
    relay, write_end, peer = relay_on_pipe()
    assert relay.read_bridge() is True
    peer.sendall(host.encode(host.INPUT, b"x"))
    readable(relay.conn)
    assert relay.read_bridge() is True
    assert relay.inbox == bytearray(b"x")
    peer.sendall(host.encode(host.CLOSE, b""))
    readable(relay.conn)
    assert relay.read_bridge() is False
    peer.close()
    readable(relay.conn)
    assert relay.read_bridge() is False
    assert not relay.bridge_open
    os.close(write_end)


class FailingSocket:
    def __init__(self, error: type[BaseException]) -> None:
        self.error = error

    def recv(self, _n: int) -> bytes:
        raise self.error

    def send(self, _data: bytes) -> int:
        raise self.error

    def setblocking(self, _flag: bool) -> None:
        pass

    def settimeout(self, _s: float) -> None:
        pass

    def sendall(self, _data: bytes) -> None:
        raise OSError("gone")


def test_socket_errors_end_the_bridge_side() -> None:
    waiting = host.Relay(FailingSocket(BlockingIOError), -1, os.getpid())  # type: ignore[arg-type]
    waiting.outbox.extend(b"abc")
    waiting.write_bridge()
    assert waiting.outbox == bytearray(b"abc") and waiting.bridge_open
    assert waiting.read_bridge() is True
    broken = host.Relay(FailingSocket(OSError), -1, os.getpid())  # type: ignore[arg-type]
    broken.outbox.extend(b"abc")
    broken.write_bridge()
    assert not broken.bridge_open and not broken.outbox
    assert host.Relay(FailingSocket(OSError), -1, os.getpid()).read_bridge() is False  # type: ignore[arg-type]
    flushing = host.Relay(FailingSocket(OSError), -1, os.getpid())  # type: ignore[arg-type]
    flushing.outbox.extend(b"abc")
    flushing.flush_bridge()
    assert not flushing.outbox
    gone = host.Relay(FailingSocket(OSError), -1, os.getpid())  # type: ignore[arg-type]
    gone.bridge_open = False
    gone.flush_bridge()


def test_hang_up_of_a_group_that_is_already_gone() -> None:
    # The child lives until the hang-up's killpg, which finds its group gone
    # and lets it exit; the reap then reports it.
    release_read, release_write = os.pipe()
    pid = os.fork()
    if pid == 0:  # pragma: no cover - the child
        os.close(release_write)
        os.read(release_read, 1)
        os._exit(0)
    os.close(release_read)
    relay = host.Relay(FailingSocket(OSError), -1, pid)  # type: ignore[arg-type]
    asked: list[int] = []

    def missing(_pid: int, sig: int) -> None:
        asked.append(sig)
        os.close(release_write)
        raise ProcessLookupError

    original = host.os.killpg
    host.os.killpg = missing  # type: ignore[assignment]
    try:
        relay.status = None
        relay.hang_up(grace_s=LOADED_S)
    finally:
        host.os.killpg = original
    assert asked == [signal.SIGHUP]
    assert relay.status is not None


def test_register_adds_changes_and_drops_interest() -> None:
    import selectors

    selector = selectors.DefaultSelector()
    left, right = socket.socketpair()
    host.Relay._register(selector, None, selectors.EVENT_READ)
    host.Relay._register(selector, left, 0)
    host.Relay._register(selector, left, selectors.EVENT_READ)
    assert selector.get_key(left).events == selectors.EVENT_READ
    host.Relay._register(selector, left, selectors.EVENT_READ)
    host.Relay._register(selector, left, selectors.EVENT_READ | selectors.EVENT_WRITE)
    assert selector.get_key(left).events == selectors.EVENT_READ | selectors.EVENT_WRITE
    host.Relay._register(selector, left, 0)
    with pytest.raises(KeyError):
        selector.get_key(left)
    selector.close()
    left.close()
    right.close()


def test_a_shell_whose_terminal_closed_is_hung_up_and_one_that_exited_is_not_waited_on() -> None:
    # The master ends while the "shell" (a sleeping child) lives: it is hung up.
    ready_read, ready_write = ready_pipe()
    pid = os.fork()
    if pid == 0:  # pragma: no cover - the child
        os.setsid()
        os.write(ready_write, b"r")
        time.sleep(60)
        os._exit(0)
    os.close(ready_write)
    wait_ready(ready_read)
    read_end, write_end = os.pipe()
    os.close(write_end)
    left, right = socket.socketpair()
    left.setblocking(False)
    relay = host.Relay(left, read_end, pid)
    assert relay.run() == host.EXIT_OK
    assert relay.status is not None
    right.close()
    # The shell exited but something still holds the terminal open: the relay
    # stops after the drain window instead of waiting on it.
    pid = os.fork()
    if pid == 0:  # pragma: no cover - the child
        os._exit(4)
    read_end, write_end = os.pipe()
    os.set_blocking(read_end, False)
    left, right = socket.socketpair()
    left.setblocking(False)
    relay = host.Relay(left, read_end, pid)
    assert relay.run() == host.EXIT_OK
    os.close(write_end)
    right.setblocking(False)
    data = right.recv(65536)
    # READY first, then EXIT with the shell's code.
    assert data[0] == host.READY
    assert b'"exitCode": 4' in data
    right.close()


def test_a_shell_exiting_as_its_terminal_closes_still_reports_its_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The terminal ends before the shell is reaped, and the hang-up's killpg is
    # refused with EPERM, as macOS answers for a group whose shell is exiting.
    # The relay waits for the shell and sends EXIT with its own status.
    release_read, release_write = os.pipe()
    pid = os.fork()
    if pid == 0:  # pragma: no cover - the child, which exits once the hang-up is refused
        os.close(release_write)
        os.read(release_read, 1)
        os._exit(7)
    os.close(release_read)
    refused: list[int] = []

    def refuse(_group: int, sig: int) -> None:
        if not refused:
            os.close(release_write)
        refused.append(sig)
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(host.os, "killpg", refuse)
    read_end, write_end = os.pipe()
    os.close(write_end)
    left, right = socket.socketpair()
    left.setblocking(False)
    relay = host.Relay(left, read_end, pid)
    assert relay.run() == host.EXIT_OK
    assert refused[0] == signal.SIGHUP
    peer = Bridge(right)
    assert peer.until_exit() == {"exitCode": 7, "signal": None}
    right.close()


def test_a_refusal_other_than_eperm_from_the_hang_up_still_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def broken(_group: int, _sig: int) -> None:
        raise OSError(22, "Invalid argument")

    monkeypatch.setattr(host.os, "killpg", broken)
    release_read, release_write = os.pipe()
    pid = os.fork()
    if pid == 0:  # pragma: no cover - the child, alive until the test lets it go
        os.close(release_write)
        os.read(release_read, 1)
        os._exit(0)
    os.close(release_read)
    left, right = socket.socketpair()
    relay = host.Relay(left, -1, pid)
    try:
        with pytest.raises(OSError):
            relay.hang_up(grace_s=0.05)
    finally:
        os.close(release_write)
        os.waitpid(pid, 0)
        left.close()
        right.close()
