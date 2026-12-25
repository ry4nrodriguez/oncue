"""The terminal host: one login shell on a pseudo-terminal, served to the bridge.

The root supervisor starts this file as the agent user (uid 1001) with a fixed
argv and environment (`start_terminal`, record 02, "The terminal"). It binds
one loopback port, takes exactly one connection, starts `bash --login` on a new
pseudo-terminal, and relays bytes both ways until the shell ends or the bridge
hangs up. It holds no credential, so it sits on the agent's side of the
Unix-user boundary, as the runtime host does.

Only the standard library, because the image's Python carries nothing else and
Node has no pseudo-terminal API. It never prints what passes through it: every
line it writes to stderr is one of the fixed `log` calls below, because stderr
is the container's log.

Frames on the socket are `[kind u8][length u32 big-endian][payload]`:

- to the bridge: DATA (shell output), READY (`{"pid": n}`), EXIT
  (`{"exitCode": n|null, "signal": name|null}`);
- from the bridge: INPUT (bytes for the shell), RESIZE (`rows u16, cols u16`),
  CLOSE (hang up).
"""

from __future__ import annotations

import errno
import fcntl
import json
import os
import pty
import selectors
import signal
import socket
import struct
import sys
import termios
import time
from collections.abc import Callable
from dataclasses import dataclass, field

DATA = 0x01
READY = 0x02
EXIT = 0x03
INPUT = 0x11
RESIZE = 0x12
CLOSE = 0x13

FROM_BRIDGE = frozenset({INPUT, RESIZE, CLOSE})
HEADER = struct.Struct(">BI")
SIZE = struct.Struct(">HH")
# Longer than any frame the bridge sends (4 KiB of input), short enough that a
# peer announcing a huge frame costs bounded memory.
MAX_PAYLOAD = 64 * 1024
READ_CHUNK = 16 * 1024
# Output waiting for the bridge past this stops reading the pty, so the shell
# blocks on its write: the bridge's flow control reaches the shell this way.
OUTBOX_LIMIT = 64 * 1024
# Input waiting for the shell past this stops reading the socket.
INBOX_LIMIT = 64 * 1024
ACCEPT_TIMEOUT_S = 10.0
HANGUP_GRACE_S = 2.0
POLL_S = 0.2
# After the shell exits, how long output still draining is waited for. A
# background job can hold the terminal open past the shell; it is left to end
# on its own, as any process the agent leaves running is.
DRAIN_AFTER_EXIT_S = 0.5
MAX_ROWS = 500
MAX_COLS = 1000
SHELL = "/bin/bash"

# Exit codes, so the supervisor's log says why without saying what.
EXIT_OK = 0
EXIT_FAILED = 1
EXIT_BAD_ARGUMENTS = 2
EXIT_NO_BRIDGE = 3
EXIT_CANNOT_BIND = 4
EXIT_BAD_FRAME = 5


def log(line: str) -> None:
    sys.stderr.write(f"terminal host: {line}\n")
    sys.stderr.flush()


@dataclass(frozen=True)
class Args:
    port: int
    rows: int
    cols: int


def _bounded(text: str, low: int, high: int) -> int | None:
    if not text.isdigit() or len(text) > 5:
        return None
    value = int(text)
    return value if low <= value <= high else None


def parse_args(argv: list[str]) -> Args | None:
    """`--port N --rows R --cols C`, exactly; anything else is None."""
    if len(argv) != 6 or argv[0] != "--port" or argv[2] != "--rows" or argv[4] != "--cols":
        return None
    port = _bounded(argv[1], 1024, 65535)
    rows = _bounded(argv[3], 1, MAX_ROWS)
    cols = _bounded(argv[5], 1, MAX_COLS)
    if port is None or rows is None or cols is None:
        return None
    return Args(port, rows, cols)


def encode(kind: int, payload: bytes) -> bytes:
    return HEADER.pack(kind, len(payload)) + payload


class BadFrame(Exception):
    """The bridge sent a frame this host does not take."""


@dataclass
class FrameReader:
    """Splits the bridge's byte stream into frames, refusing what it cannot bound."""

    pending: bytearray = field(default_factory=bytearray)

    def feed(self, chunk: bytes) -> list[tuple[int, bytes]]:
        self.pending.extend(chunk)
        frames: list[tuple[int, bytes]] = []
        while len(self.pending) >= HEADER.size:
            kind, length = HEADER.unpack_from(self.pending)
            if kind not in FROM_BRIDGE or length > MAX_PAYLOAD:
                raise BadFrame
            if len(self.pending) < HEADER.size + length:
                break
            payload = bytes(self.pending[HEADER.size : HEADER.size + length])
            del self.pending[: HEADER.size + length]
            frames.append((kind, payload))
        return frames


def parse_size(payload: bytes) -> tuple[int, int] | None:
    if len(payload) != SIZE.size:
        return None
    rows, cols = SIZE.unpack(payload)
    if not (1 <= rows <= MAX_ROWS and 1 <= cols <= MAX_COLS):
        return None
    return rows, cols


def set_size(fd: int, rows: int, cols: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def exit_report(status: int) -> dict[str, object]:
    if os.WIFSIGNALED(status):
        number = os.WTERMSIG(status)
        try:
            name: str | None = signal.Signals(number).name
        except ValueError:
            name = None
        return {"exitCode": None, "signal": name}
    return {"exitCode": os.WEXITSTATUS(status), "signal": None}


def start_shell(rows: int, cols: int) -> tuple[int, int]:
    """Forks the login shell on a new pseudo-terminal; returns its pid and the master fd."""
    pid, master = pty.fork()
    if pid == 0:  # pragma: no cover - the child, which only execs
        try:
            # Python ignores SIGPIPE and SIGXFSZ, and an ignored signal survives
            # exec: without this `yes | head` would not end the way it does
            # everywhere else.
            signal.signal(signal.SIGPIPE, signal.SIG_DFL)
            signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
            os.execve(SHELL, [SHELL, "--login"], dict(os.environ))
        finally:
            os._exit(127)
    set_size(master, rows, cols)
    os.set_blocking(master, False)
    return pid, master


@dataclass
class Relay:
    """Moves bytes between the bridge's socket and the shell's master fd."""

    conn: socket.socket
    master: int
    pid: int
    now: Callable[[], float] = time.monotonic
    outbox: bytearray = field(default_factory=bytearray)
    inbox: bytearray = field(default_factory=bytearray)
    reader: FrameReader = field(default_factory=FrameReader)
    master_open: bool = True
    bridge_open: bool = True
    status: int | None = None
    exited_at: float | None = None

    def send(self, kind: int, payload: bytes) -> None:
        self.outbox.extend(encode(kind, payload))

    def take_frames(self, chunk: bytes) -> bool:
        """Applies the bridge's frames; False when it asked to hang up."""
        for kind, payload in self.reader.feed(chunk):
            if kind == INPUT:
                self.inbox.extend(payload)
            elif kind == RESIZE:
                size = parse_size(payload)
                if size is not None and self.master_open:
                    set_size(self.master, *size)
            else:
                return False
        return True

    def read_master(self) -> None:
        try:
            chunk = os.read(self.master, READ_CHUNK)
        except BlockingIOError:
            return
        except OSError as error:
            # Linux answers EIO once every holder of the other side has closed it.
            if error.errno != errno.EIO:
                raise
            chunk = b""
        if not chunk:
            self.master_open = False
            return
        self.send(DATA, chunk)

    def write_master(self) -> None:
        try:
            written = os.write(self.master, bytes(self.inbox[:READ_CHUNK]))
        except BlockingIOError:
            return
        except OSError:
            self.master_open = False
            self.inbox.clear()
            return
        del self.inbox[:written]

    def read_bridge(self) -> bool:
        """False when the bridge hung up, by closing or by CLOSE."""
        try:
            chunk = self.conn.recv(READ_CHUNK)
        except BlockingIOError:
            return True
        except OSError:
            chunk = b""
        if not chunk:
            self.bridge_open = False
            return False
        return self.take_frames(chunk)

    def write_bridge(self) -> None:
        try:
            sent = self.conn.send(bytes(self.outbox[:MAX_PAYLOAD]))
        except BlockingIOError:
            return
        except OSError:
            self.bridge_open = False
            self.outbox.clear()
            return
        del self.outbox[:sent]

    def reap(self) -> None:
        if self.status is not None:
            return
        try:
            done, status = os.waitpid(self.pid, os.WNOHANG)
        except ChildProcessError:
            self.status = 0
            self.exited_at = self.now()
            return
        if done == self.pid:
            self.status = status
            self.exited_at = self.now()

    def hang_up(self, grace_s: float = HANGUP_GRACE_S) -> None:
        """SIGHUP to the shell's process group, then SIGKILL after the grace."""
        for sig, wait_s in ((signal.SIGHUP, grace_s), (signal.SIGKILL, grace_s)):
            self.reap()
            if self.status is not None:
                return
            try:
                os.killpg(self.pid, sig)
            except (ProcessLookupError, PermissionError):
                # The group is already going: macOS answers EPERM for a group
                # whose shell has exited but is not yet reaped. Reaping below
                # still reports the shell's own status.
                pass
            deadline = self.now() + wait_s
            while self.now() < deadline:
                self.reap()
                if self.status is not None:
                    return
                time.sleep(0.02)
        self.reap()

    def flush_bridge(self, deadline_s: float = 1.0) -> None:
        """Sends what is left, blocking for at most `deadline_s`."""
        if not self.bridge_open:
            return
        self.conn.setblocking(True)
        self.conn.settimeout(deadline_s)
        try:
            self.conn.sendall(bytes(self.outbox))
        except OSError:
            pass
        self.outbox.clear()

    def run(self) -> int:
        selector = selectors.DefaultSelector()
        try:
            return self._loop(selector)
        finally:
            selector.close()

    def _loop(self, selector: selectors.BaseSelector) -> int:
        self.send(READY, json.dumps({"pid": self.pid}).encode())
        code = EXIT_OK
        while True:
            self.reap()
            if self.status is not None and not self.master_open:
                break
            events = 0
            if self.master_open and len(self.outbox) < OUTBOX_LIMIT:
                events |= 1
            if self.master_open and self.inbox:
                events |= 2
            want_master = (selectors.EVENT_READ if events & 1 else 0) | (
                selectors.EVENT_WRITE if events & 2 else 0
            )
            want_bridge = (selectors.EVENT_READ if len(self.inbox) < INBOX_LIMIT else 0) | (
                selectors.EVENT_WRITE if self.outbox else 0
            )
            self._register(selector, self.master if self.master_open else None, want_master)
            self._register(selector, self.conn, want_bridge)
            for key, mask in selector.select(POLL_S):
                if key.fileobj == self.conn:
                    if mask & selectors.EVENT_READ:
                        try:
                            if not self.read_bridge():
                                self.hang_up()
                                return self._finish(EXIT_OK)
                        except BadFrame:
                            log("bad frame from the bridge")
                            self.hang_up()
                            return self._finish(EXIT_BAD_FRAME)
                    if mask & selectors.EVENT_WRITE:
                        self.write_bridge()
                else:
                    if mask & selectors.EVENT_READ:
                        self.read_master()
                    if mask & selectors.EVENT_WRITE:
                        self.write_master()
            if not self.bridge_open:
                self.hang_up()
                return self._finish(EXIT_OK)
            if self.status is not None and not self.master_open:
                break
            if (
                self.exited_at is not None
                and self.master_open
                and self.now() - self.exited_at > DRAIN_AFTER_EXIT_S
            ):
                break
            if not self.master_open and self.status is None:
                # Every holder of the terminal closed it, but the shell lives
                # on: it is hung up like a closed window.
                self.hang_up()
        return self._finish(code)

    @staticmethod
    def _register(selector: selectors.BaseSelector, fileobj: object, events: int) -> None:
        if fileobj is None:
            return
        try:
            key = selector.get_key(fileobj)  # type: ignore[arg-type]
        except KeyError:
            key = None
        if events == 0:
            if key is not None:
                selector.unregister(fileobj)  # type: ignore[arg-type]
            return
        if key is None:
            selector.register(fileobj, events)  # type: ignore[arg-type]
        elif key.events != events:
            selector.modify(fileobj, events)  # type: ignore[arg-type]

    def _finish(self, code: int) -> int:
        self.reap()
        report = exit_report(self.status) if self.status is not None else {
            "exitCode": None,
            "signal": None,
        }
        self.send(EXIT, json.dumps(report).encode())
        self.flush_bridge()
        # Closed even after an EIO marked it done: the descriptor is still held.
        try:
            os.close(self.master)
        except OSError:
            pass
        self.master_open = False
        return code


def accept_bridge(port: int, timeout_s: float = ACCEPT_TIMEOUT_S) -> socket.socket | None:
    """Binds 127.0.0.1 only, takes the first connection, and stops listening."""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        listener.bind(("127.0.0.1", port))
        listener.listen(1)
        listener.settimeout(timeout_s)
        try:
            conn, _ = listener.accept()
        except TimeoutError:
            return None
    finally:
        listener.close()
    conn.setblocking(False)
    return conn


def main(
    argv: list[str],
    *,
    accept: Callable[[int], socket.socket | None] = accept_bridge,
    spawn: Callable[[int, int], tuple[int, int]] = start_shell,
) -> int:
    args = parse_args(argv)
    if args is None:
        log("bad arguments")
        return EXIT_BAD_ARGUMENTS
    try:
        conn = accept(args.port)
    except OSError:
        log("could not bind the port")
        return EXIT_CANNOT_BIND
    if conn is None:
        log("the bridge did not connect")
        return EXIT_NO_BRIDGE
    try:
        pid, master = spawn(args.rows, args.cols)
    except OSError:
        log("could not start the shell")
        conn.close()
        return EXIT_FAILED
    try:
        return Relay(conn, master, pid).run()
    finally:
        conn.close()


def entry() -> int:  # pragma: no cover - the process wrapper, exercised by the bridge's tests
    # A SIGTERM ends the host through `finally` blocks, so the shell is hung up.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(EXIT_OK))
    try:
        return main(sys.argv[1:])
    except SystemExit as stop:
        return int(stop.code or 0)
    except BaseException:  # noqa: BLE001 - a traceback could quote bytes; only a category leaves
        log("failed")
        return EXIT_FAILED


if __name__ == "__main__":  # pragma: no cover
    sys.exit(entry())
