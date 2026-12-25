"""The wire shapes, mirroring `apps/web/worker/sandbox/driver.ts`, with its
camelCase field names since the driver is the only client."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict


class Strict(BaseModel):
    # An unexpected field means the driver and controller disagree; fail on the
    # first request after a deploy rather than later.
    model_config = ConfigDict(extra="forbid")


class Reference(Strict):
    sessionId: str
    generation: int


class NetworkPolicy(Strict):
    """A narrow egress preset: TLS on 443 to these hosts only. `network.py`
    validates the entries and adds the control plane's host."""

    kind: Literal["allowlist"]
    domains: list[str]


class CreateSpec(Strict):
    sessionId: str
    generation: int
    imageReference: str
    resourceClass: str
    regionPreference: str | None
    expirationPolicy: str
    bootstrapCredential: str
    # An ISO-8601 instant after which the caller has stopped waiting. Optional
    # so a Worker deployed before it existed still creates.
    notAfter: str | None = None
    # Absent for "all public HTTPS", so a Worker deployed before presets, and
    # one sending the default, create exactly as before.
    networkPolicy: NetworkPolicy | None = None
    # Declare the live preview's tunnel (record 09). Optional and off, so a
    # Worker deployed before previews creates exactly what it did.
    preview: bool = False


class PrepareRequest(Strict):
    # How long to hold the request for a build already under way, capped by
    # the controller. Zero answers at once.
    waitMs: int = 0


class Command(Strict):
    commandLine: str
    timeoutMs: int


class ExecuteRequest(Strict):
    reference: Reference
    command: Command


class OutputRequest(Strict):
    reference: Reference
    # An ISO-8601 instant, or null for "from the sandbox's start". The answer
    # carries the instant to ask from next.
    since: str | None


class SnapshotRequest(Strict):
    reference: Reference
    # How long Modal keeps the image. The directory is the controller's own
    # constant; no request names a path.
    ttlSeconds: int


class RestoreRequest(Strict):
    reference: Reference
    workspaceImageId: str


class DeleteSnapshotsRequest(Strict):
    imageIds: list[str]
