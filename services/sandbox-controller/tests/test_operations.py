"""The seven lifecycle endpoints beyond `create`, against a fake Modal."""

from __future__ import annotations

import pytest
from modal import exception as modal_exception

from modal.stream_type import StreamType

import app
import images
import sandboxes
from images import BOOTSTRAP_ENV_KEY

from tests.fakes import FakeModal, create_spec, headers

REFERENCE = {"sessionId": "sess_1", "generation": 1}


@pytest.fixture
def started(client, modal_fake: FakeModal):
    client.post("/v1/create", json=create_spec(), headers=headers())
    return client


def test_start_confirms_the_generation_exists(started) -> None:
    """Modal starts a sandbox as part of creating it, so this endpoint's whole
    job is to make a create that never landed visible."""
    response = started.post("/v1/start", json=REFERENCE, headers=headers())

    assert response.json() == {"kind": "ok", "value": REFERENCE}


def test_start_refuses_a_generation_that_was_never_created(client) -> None:
    response = client.post("/v1/start", json=REFERENCE, headers=headers())

    assert response.status_code == 404
    assert response.json()["category"] == "not_found"


def test_status_reports_a_running_sandbox_as_active(started) -> None:
    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert response.json() == {"kind": "ok", "value": "active"}


def test_status_for_a_generation_that_was_terminated_is_stopped(
    started, modal_fake: FakeModal
) -> None:
    """A finished sandbox is invisible to `Sandbox.from_name`, so the status is
    read from the generation's listing, which includes finished sandboxes."""
    modal_fake.sandboxes[0].terminate()

    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert response.json() == {"kind": "ok", "value": "stopped", "exitReason": "terminated"}


def test_status_for_a_generation_that_exited_with_an_error_is_failed(
    started, modal_fake: FakeModal
) -> None:
    sandbox = modal_fake.sandboxes[0]
    sandbox.terminated = True
    sandbox.exit_code = 3

    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert response.json() == {"kind": "ok", "value": "failed", "exitReason": "failed"}


def finished(modal_fake: FakeModal, exit_code: int, status: int, exception: str = "") -> None:
    """The generation's sandbox as Modal records it once it has ended."""
    sandbox = modal_fake.sandboxes[0]
    sandbox.terminated = True
    sandbox.exit_code = exit_code
    sandbox.status = status
    sandbox.exception = exception


@pytest.mark.parametrize(
    ("exit_code", "status", "exception", "state", "reason"),
    [
        # OnCue's own terminate: Modal marks it terminated.
        (137, sandboxes.TASK_STATUS_TERMINATED, "", "stopped", "terminated"),
        # The record a real terminate left: exit 0 in the record, though poll() said 137.
        (0, sandboxes.TASK_STATUS_TERMINATED, "Sandbox was cancelled by user", "stopped", "terminated"),
        # The kernel's kill above the memory limit, which Modal did not ask for.
        (137, sandboxes.TASK_STATUS_FAILURE, "", "failed", "out_of_memory"),
        (1, sandboxes.TASK_STATUS_FAILURE, "Container ran out of memory", "failed", "out_of_memory"),
        (137, sandboxes.TASK_STATUS_MEMORY_MANAGER_EVICTION, "", "failed", "provider_evicted"),
        (137, sandboxes.TASK_STATUS_TIMEOUT, "", "failed", "timed_out"),
        (0, sandboxes.TASK_STATUS_SUCCESS, "", "stopped", "exited"),
        # A record that names no status keeps the exit code's old reading.
        (137, sandboxes.TASK_STATUS_UNSPECIFIED, "", "stopped", "terminated"),
        (2, sandboxes.TASK_STATUS_FAILURE, "", "failed", "failed"),
    ],
)
def test_a_finished_generation_reports_why_it_ended(
    started,
    modal_fake: FakeModal,
    exit_code: int,
    status: int,
    exception: str,
    state: str,
    reason: str,
) -> None:
    """An out-of-memory kill and OnCue's terminate both exit 137, so the
    reason comes from Modal's record of the task, never from the code alone."""
    finished(modal_fake, exit_code, status, exception)

    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert response.json() == {"kind": "ok", "value": state, "exitReason": reason}


def test_the_exception_text_is_never_relayed(started, modal_fake: FakeModal) -> None:
    finished(modal_fake, 1, sandboxes.TASK_STATUS_FAILURE, "OOM killed pid 42 /secret/path")

    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert response.json()["exitReason"] == "out_of_memory"
    assert "secret" not in response.text and "pid" not in response.text


def test_a_running_generation_carries_no_exit_reason(started) -> None:
    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert "exitReason" not in response.json()


def test_the_status_constants_are_the_sdks() -> None:
    from modal_proto import api_pb2

    result = api_pb2.GenericResult
    assert sandboxes.TASK_STATUS_UNSPECIFIED == result.GENERIC_STATUS_UNSPECIFIED
    assert sandboxes.TASK_STATUS_SUCCESS == result.GENERIC_STATUS_SUCCESS
    assert sandboxes.TASK_STATUS_FAILURE == result.GENERIC_STATUS_FAILURE
    assert sandboxes.TASK_STATUS_TERMINATED == result.GENERIC_STATUS_TERMINATED
    assert sandboxes.TASK_STATUS_TIMEOUT == result.GENERIC_STATUS_TIMEOUT
    assert sandboxes.TASK_STATUS_IDLE_TIMEOUT == result.GENERIC_STATUS_IDLE_TIMEOUT
    assert (
        sandboxes.TASK_STATUS_MEMORY_MANAGER_EVICTION
        == result.GENERIC_STATUS_MEMORY_MANAGER_EVICTION
    )


@pytest.mark.parametrize(
    ("text", "names_memory"),
    [
        ("Container ran out of memory", True),
        ("task exceeded its memory limit", True),
        ("OOM", True),
        ("killed: oom", True),
        ("room for more", False),
        ("", False),
    ],
)
def test_only_text_naming_memory_counts(text: str, names_memory: bool) -> None:
    assert sandboxes.mentions_memory(text) is names_memory


def test_status_for_a_generation_modal_never_had_is_not_found(client) -> None:
    response = client.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert response.status_code == 404
    assert response.json()["category"] == "not_found"


def test_status_ignores_a_finished_sandbox_with_the_tags_but_another_name(
    started, modal_fake: FakeModal
) -> None:
    """The tags are only a filter; the name decides."""
    modal_fake.sandboxes[0].terminate()
    modal_fake.sandboxes[0].name = "someone-elses"

    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert response.status_code == 404


def test_a_nonzero_exit_is_reported_as_failed(started, modal_fake: FakeModal) -> None:
    """The window `state_of` exists for: the lookup found the sandbox and it
    finished before `poll()`. Exit 1, because 137 is what OnCue's own
    `terminate()` produces."""
    modal_fake.sandboxes[0].exit_code = 1

    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert response.json() == {"kind": "ok", "value": "failed"}


def test_a_zero_exit_in_that_same_window_is_reported_as_stopped(
    started, modal_fake: FakeModal
) -> None:
    modal_fake.sandboxes[0].exit_code = 0

    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())

    assert response.json() == {"kind": "ok", "value": "stopped"}


@pytest.mark.parametrize("operation", ["stop", "destroy"])
def test_stopping_terminates_the_sandbox(started, modal_fake: FakeModal, operation: str) -> None:
    response = started.post(f"/v1/{operation}", json=REFERENCE, headers=headers())

    assert response.json() == {"kind": "ok", "value": REFERENCE}
    assert modal_fake.sandboxes[0].terminated is True


@pytest.mark.parametrize("operation", ["stop", "destroy"])
def test_stopping_something_already_gone_still_succeeds(client, operation: str) -> None:
    """A retried stop whose first response was lost has to converge, not report
    a failure the Worker cannot act on."""
    response = client.post(f"/v1/{operation}", json=REFERENCE, headers=headers())

    assert response.json() == {"kind": "ok", "value": REFERENCE}


def test_execute_runs_the_command_line_and_returns_an_opaque_handle(
    started, modal_fake: FakeModal
) -> None:
    response = started.post(
        "/v1/execute",
        json={"reference": REFERENCE, "command": {"commandLine": "pnpm test", "timeoutMs": 5000}},
        headers=headers(),
    )

    body = response.json()
    assert body["kind"] == "ok"
    assert body["value"]["executionId"].startswith("sb-s-sess_1-g1-")
    args, kwargs = modal_fake.sandboxes[0].execs[0]
    assert args == ("/bin/sh", "-c", "pnpm test")
    assert kwargs["timeout"] == 5


def test_execute_discards_both_output_streams(started, modal_fake: FakeModal) -> None:
    """Modal defaults both streams to pipes and nobody reads them, so a command
    with real output would stall. The bridge carries command output."""
    started.post(
        "/v1/execute",
        json={"reference": REFERENCE, "command": {"commandLine": "pnpm test", "timeoutMs": 5000}},
        headers=headers(),
    )

    _args, kwargs = modal_fake.sandboxes[0].execs[0]
    assert kwargs["stdout"] is StreamType.DEVNULL
    assert kwargs["stderr"] is StreamType.DEVNULL


def test_a_sub_second_timeout_still_asks_for_at_least_one_second(
    started, modal_fake: FakeModal
) -> None:
    started.post(
        "/v1/execute",
        json={"reference": REFERENCE, "command": {"commandLine": "true", "timeoutMs": 10}},
        headers=headers(),
    )

    _args, kwargs = modal_fake.sandboxes[0].execs[0]
    assert kwargs["timeout"] == 1


def test_create_does_not_pass_the_deprecated_environment_to_the_sandbox(
    client, modal_fake: FakeModal
) -> None:
    """`Sandbox.create`'s `environment_name` is deprecated and ignored in 1.5.5;
    the environment comes from the App `ensure_app` looked up."""
    client.post("/v1/create", json=create_spec(), headers=headers(environment="staging"))

    _args, kwargs = modal_fake.create_calls[0]
    assert "environment_name" not in kwargs
    assert modal_fake.apps_looked_up == [("oncue-sessions", "staging")]


def test_get_connection_addresses_the_sandbox_and_returns_no_credential(started) -> None:
    """The bridge dials the Durable Object outbound, so there is no socket to
    hand back -- and a stateless controller could not return the bootstrap
    credential it was given at create even if it were allowed to."""
    response = started.post("/v1/getConnection", json=REFERENCE, headers=headers())

    assert response.json() == {
        "kind": "ok",
        "value": {"bridgeUrl": "modal://oncue-sessions/sb-s-sess_1-g1"},
    }
    assert "bootstrapCredential" not in response.text


def test_a_preview_tunnel_answers_its_origin_and_no_token(client, modal_fake: FakeModal) -> None:
    """Record 09: the Worker gets the tunnel's host; the relay checks access,
    so no connect token is minted and none comes back."""
    client.post("/v1/create", json={**create_spec(), "preview": True}, headers=headers())
    response = client.post("/v1/previewTunnel", json=REFERENCE, headers=headers())

    sandbox = modal_fake.sandboxes[0]
    assert sandbox.options["encrypted_ports"] == [images.PREVIEW_PORT]
    assert response.json() == {
        "kind": "ok",
        "value": {"origin": f"https://ta-{sandbox.name.replace('_', '-')}.r5.modal.host"},
    }
    assert sandbox.tunnel_timeouts == [sandboxes.PREVIEW_TUNNEL_TIMEOUT_SECONDS]
    assert "token" not in response.text.lower()


def test_a_sandbox_created_without_the_preview_has_no_tunnel(started) -> None:
    response = started.post("/v1/previewTunnel", json=REFERENCE, headers=headers())
    assert response.status_code == 404
    assert response.json()["category"] == "not_found"


def test_a_preview_address_of_another_shape_is_refused(client, modal_fake: FakeModal) -> None:
    client.post("/v1/create", json={**create_spec(), "preview": True}, headers=headers())
    sandbox = modal_fake.sandboxes[0]
    for url in ("http://plain.modal.host", "https://a.modal.host/path", "https://a b"):
        sandbox.tunnel_map[images.PREVIEW_PORT].url = url
        response = client.post("/v1/previewTunnel", json=REFERENCE, headers=headers())
        assert response.status_code == 500
        assert response.json()["category"] == "unknown"


def test_a_preview_tunnel_for_a_generation_that_does_not_run_is_not_found(client) -> None:
    response = client.post("/v1/previewTunnel", json=REFERENCE, headers=headers())
    assert response.status_code == 404


def test_a_snapshot_copies_the_work_tree_alone_for_the_lifetime_asked(started, modal_fake: FakeModal) -> None:
    response = started.post(
        "/v1/snapshotWorkspace", json={"reference": REFERENCE, "ttlSeconds": 3600}, headers=headers()
    )

    sandbox = modal_fake.sandboxes[0]
    assert response.json() == {"kind": "ok", "value": {"workspaceImageId": f"im-snap-{sandbox.name}-1"}}
    assert sandbox.snapshots == [("/workspace", images.SNAPSHOT_TIMEOUT_SECONDS, 3600)]


@pytest.mark.parametrize("ttl", [0, 59, images.MAX_SNAPSHOT_TTL_SECONDS + 1])
def test_a_snapshot_lifetime_out_of_range_is_refused(started, modal_fake: FakeModal, ttl: int) -> None:
    response = started.post(
        "/v1/snapshotWorkspace", json={"reference": REFERENCE, "ttlSeconds": ttl}, headers=headers()
    )

    assert response.status_code == 400
    assert response.json()["category"] == "configuration"
    assert modal_fake.sandboxes[0].snapshots == []


@pytest.mark.parametrize("operation", ["snapshotWorkspace", "restoreWorkspace"])
def test_no_request_can_name_the_directory(started, modal_fake: FakeModal, operation: str) -> None:
    body = {"reference": REFERENCE, "ttlSeconds": 3600, "workspaceImageId": "im-1", "path": "/"}
    if operation == "snapshotWorkspace":
        body.pop("workspaceImageId")
    else:
        body.pop("ttlSeconds")

    response = started.post(f"/v1/{operation}", json=body, headers=headers())

    assert response.status_code == 400
    assert modal_fake.sandboxes[0].snapshots == []
    assert modal_fake.sandboxes[0].mounts == []


def test_a_snapshot_of_a_generation_modal_never_had_is_not_found(client) -> None:
    response = client.post(
        "/v1/snapshotWorkspace", json={"reference": REFERENCE, "ttlSeconds": 3600}, headers=headers()
    )

    assert response.status_code == 404
    assert response.json()["category"] == "not_found"


def test_a_restore_mounts_the_image_beside_the_work_tree(started, modal_fake: FakeModal) -> None:
    response = started.post(
        "/v1/restoreWorkspace",
        json={"reference": REFERENCE, "workspaceImageId": "im-abc"},
        headers=headers(),
    )

    assert response.json() == {"kind": "ok", "value": REFERENCE}
    assert modal_fake.sandboxes[0].mounts == [("/mnt/oncue-restore", "image:im-abc")]
    assert modal_fake.images_from_id == ["im-abc"]


def test_a_restore_of_an_expired_or_deleted_image_is_not_found(started, modal_fake: FakeModal) -> None:
    response = started.post(
        "/v1/restoreWorkspace",
        json={"reference": REFERENCE, "workspaceImageId": "im-gone-1"},
        headers=headers(),
    )

    assert response.status_code == 404
    assert response.json()["category"] == "not_found"
    assert response.json()["retryable"] is False
    assert response.json()["message"] == "That snapshot image no longer exists."


def test_deleting_snapshots_counts_one_already_gone_as_deleted(client, modal_fake: FakeModal) -> None:
    response = client.post(
        "/v1/deleteSnapshots", json={"imageIds": ["im-a", "im-gone-b", "im-c"]}, headers=headers()
    )

    assert response.json() == {"kind": "ok", "value": {"deleted": 3}}
    assert modal_fake.images_deleted == ["im-a", "im-gone-b", "im-c"]


def test_an_id_that_is_not_an_image_keeps_no_other_image_from_being_deleted(client, modal_fake: FakeModal) -> None:
    """Modal refuses a malformed id with `InvalidError`, which must not fail the
    whole request and leave a real image behind."""
    response = client.post(
        "/v1/deleteSnapshots", json={"imageIds": ["bad-1", "im-a"]}, headers=headers()
    )

    assert response.json() == {"kind": "ok", "value": {"deleted": 2}}
    assert modal_fake.images_deleted == ["bad-1", "im-a"]


def test_a_delete_that_fails_still_asks_every_other_image_first(client, modal_fake: FakeModal) -> None:
    response = client.post(
        "/v1/deleteSnapshots", json={"imageIds": ["im-down-1", "im-b"]}, headers=headers()
    )

    assert response.status_code >= 500
    assert response.json()["retryable"] is True
    assert modal_fake.images_deleted == ["im-down-1", "im-b"]


def test_deleting_more_snapshots_than_one_request_allows_is_refused(client, modal_fake: FakeModal) -> None:
    ids = [f"im-{n}" for n in range(images.MAX_SNAPSHOT_DELETES + 1)]

    response = client.post("/v1/deleteSnapshots", json={"imageIds": ids}, headers=headers())

    assert response.status_code == 400
    assert modal_fake.images_deleted == []


def test_the_controller_has_no_whole_filesystem_snapshot() -> None:
    """The checkpoint route copied the whole filesystem, secrets included."""
    paths = {route.path for route in app.api.routes}

    assert "/v1/createCheckpoint" not in paths
    assert not hasattr(sandboxes, "checkpoint")


@pytest.mark.parametrize(
    "path",
    [
        "start",
        "stop",
        "destroy",
        "getStatus",
        "execute",
        "getConnection",
        "previewTunnel",
        "snapshotWorkspace",
        "restoreWorkspace",
        "deleteSnapshots",
    ],
)
def test_every_endpoint_needs_authentication(client, path: str) -> None:
    bodies = {
        "execute": {"reference": REFERENCE, "command": {"commandLine": "true", "timeoutMs": 1000}},
        "snapshotWorkspace": {"reference": REFERENCE, "ttlSeconds": 3600},
        "restoreWorkspace": {"reference": REFERENCE, "workspaceImageId": "im-1"},
        "deleteSnapshots": {"imageIds": ["im-1"]},
    }
    body = bodies.get(path, REFERENCE)

    response = client.post(f"/v1/{path}", json=body, headers=headers(controller_token=None))

    assert response.status_code == 401


def test_a_sigkill_exit_after_terminate_is_stopped_not_failed(started, modal_fake: FakeModal) -> None:
    """Modal's terminate sends SIGKILL, so `poll()` returns 137 after it. A
    sandbox OnCue stopped on purpose must not be reported as failed."""
    sandbox = modal_fake.sandboxes[0]
    sandbox.exit_code = 137
    response = started.post("/v1/getStatus", json=REFERENCE, headers=headers())
    assert response.json() == {"kind": "ok", "value": "stopped"}


def test_execute_unsets_the_bootstrap_credential_in_the_exec_environment(
    started, modal_fake: FakeModal
) -> None:
    """A `Sandbox.exec` process inherits the container's base environment,
    Secret included, whatever uid it runs as. The controller's own exec must
    not carry it."""
    started.post(
        "/v1/execute",
        json={"reference": REFERENCE, "command": {"commandLine": "true", "timeoutMs": 1000}},
        headers=headers(),
    )
    _args, kwargs = modal_fake.sandboxes[0].execs[-1]
    assert kwargs["env"] == {BOOTSTRAP_ENV_KEY: None}


from datetime import datetime as _datetime, timedelta as _timedelta, timezone as _timezone

# Recent, because the first request looks back one hour from now; fixed once so
# a cursor compared against a stamp is compared against the same clock.
_BASE = _datetime.now(_timezone.utc) - _timedelta(minutes=5)


def _stamp(seconds: float):
    return _BASE + _timedelta(seconds=seconds)


def test_get_output_relays_the_entrypoint_lines_with_a_cursor(started, modal_fake: FakeModal) -> None:
    """Each line once, in order, with the instant to ask from next."""
    from tests.fakes import FakeLogEntry

    sandbox = modal_fake.sandboxes[0]
    sandbox.printed.extend(
        [
            FakeLogEntry("bridge starting\n", _stamp(1), "stdout"),
            FakeLogEntry("bridge could not reach the control plane\n", _stamp(2), "stderr"),
            FakeLogEntry("", _stamp(2.5), "stdout"),
        ]
    )

    first = started.post(
        "/v1/getOutput", json={"reference": REFERENCE, "since": None}, headers=headers()
    )
    assert first.status_code == 200
    body = first.json()
    assert body["kind"] == "ok"
    assert [line["text"] for line in body["value"]["lines"]] == [
        "bridge starting",
        "bridge could not reach the control plane",
    ]
    assert [line["stream"] for line in body["value"]["lines"]] == ["stdout", "stderr"]
    cursor = body["value"]["next"]
    assert cursor > _stamp(2).isoformat()

    sandbox.printed.append(FakeLogEntry("bridge finished: shutdown\n", _stamp(5), "stdout"))
    second = started.post(
        "/v1/getOutput", json={"reference": REFERENCE, "since": cursor}, headers=headers()
    )
    assert [line["text"] for line in second.json()["value"]["lines"]] == [
        "bridge finished: shutdown"
    ]


def test_get_output_with_nothing_new_leaves_the_cursor_where_it_was(started, modal_fake: FakeModal) -> None:
    """A line Modal surfaces late is stamped when it was printed, so an empty
    poll must not move the cursor past it."""
    from tests.fakes import FakeLogEntry

    # The first poll has no cursor; its window opens FIRST_OUTPUT_WINDOW back
    # and, with nothing printed, stays open there.
    first = started.post(
        "/v1/getOutput", json={"reference": REFERENCE, "since": None}, headers=headers()
    ).json()["value"]
    assert first["lines"] == []
    assert first["next"] < _stamp(0).isoformat()

    cursor = _stamp(1).isoformat()
    empty = started.post(
        "/v1/getOutput", json={"reference": REFERENCE, "since": cursor}, headers=headers()
    )
    body = empty.json()["value"]
    assert body["lines"] == []
    assert body["next"] == cursor

    # Printed at +2s, surfaced after the empty poll: still found from the same cursor.
    modal_fake.sandboxes[0].printed.append(FakeLogEntry("late line\n", _stamp(2), "stdout"))
    later = started.post(
        "/v1/getOutput", json={"reference": REFERENCE, "since": body["next"]}, headers=headers()
    )
    assert [line["text"] for line in later.json()["value"]["lines"]] == ["late line"]


def test_get_output_for_a_generation_not_running_is_not_found(client) -> None:
    response = client.post(
        "/v1/getOutput", json={"reference": REFERENCE, "since": None}, headers=headers()
    )
    assert response.status_code == 404
    assert response.json()["category"] == "not_found"


def test_parse_since_reads_a_zulu_instant_and_a_naive_one_as_utc() -> None:
    from datetime import datetime, timezone

    now = datetime(2026, 9, 10, tzinfo=timezone.utc)
    assert sandboxes.parse_since("2026-09-10T11:00:00Z", now).tzinfo is not None
    assert sandboxes.parse_since("2026-09-10T11:00:00", now).isoformat() == "2026-09-10T11:00:00+00:00"
    assert sandboxes.parse_since(None, now) == now - sandboxes.FIRST_OUTPUT_WINDOW


def test_every_route_runs_on_the_thread_pool() -> None:
    """The Modal SDK's calls block. An `async def` route making them would
    hold the event loop, so one slow create or image build would stall every
    other request; a plain `def` route runs on FastAPI's thread pool."""
    import inspect

    import app as controller

    routes = [route for route in controller.api.routes if route.path.startswith("/v1/")]
    assert routes
    for route in routes:
        assert not inspect.iscoroutinefunction(route.endpoint), route.path
    # Modal admits no more at once than the pool has threads for.
    assert controller.CONCURRENT_REQUESTS < 40


def test_two_requests_are_served_at_once(client, modal_fake: FakeModal) -> None:
    """A create waits behind nothing: while one request is held inside Modal,
    another is answered."""
    import threading

    gate = threading.Event()
    entered = threading.Event()
    original = modal_fake.sandbox_create

    def held(*args, **kwargs):
        entered.set()
        gate.wait(timeout=10)
        return original(*args, **kwargs)

    modal_fake.sandbox_create = held  # type: ignore[method-assign]
    results: list[int] = []
    slow = threading.Thread(
        target=lambda: results.append(
            client.post("/v1/create", json=create_spec(), headers=headers()).status_code
        )
    )
    slow.start()
    assert entered.wait(timeout=10)

    quick = client.post("/v1/getStatus", json={"sessionId": "other", "generation": 1}, headers=headers())

    assert quick.status_code == 404
    gate.set()
    slow.join(timeout=10)
    assert results == [200]


def test_a_record_still_running_has_no_exit_reason() -> None:
    assert sandboxes.exit_reason(sandboxes.GenerationRecord(name="n", exit_code=None)) is None
