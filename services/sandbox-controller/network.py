"""The outbound network policy a sandbox is created with (record 09).

A create with no `networkPolicy` gets `NETWORK_POLICY`: TLS on 443 to any
host. A create with one gets exactly its host list plus the control plane's
own host, which only the controller knows (it is the origin it hands the
bridge), so a narrow preset can never cut the bridge off.

Three shapes are never produced. `None` for the domain list, with no CIDR
list, makes Modal's policy open to every protocol and address. An empty list
blocks everything, the bridge's own connection included. A CIDR list is
additive with the domain list, so it would widen whatever the hosts allow.
"""

from __future__ import annotations

import os
import re
from typing import Any
from urllib.parse import urlsplit

from errors import error
from images import CONTROL_PLANE_ORIGIN_ENV_KEY, NETWORK_POLICY
from models import NetworkPolicy

# What one create may name, before the control plane's host is added. The
# Worker's own limit (`MAX_EGRESS_DOMAINS` in `packages/protocol/src/egress.ts`)
# is the same number; a list Modal refuses at create fails the create.
MAX_DOMAINS = 150

# A lower-case host name of at least two labels whose last label is not all
# digits (so no IPv4 address), optionally `*.` before it. The same rule as
# `parseEgressHost` in `packages/protocol/src/egress.ts`.
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_HOST = re.compile(rf"^(?:\*\.)?(?:{_LABEL}\.)+(?=[a-z0-9-]*[a-z])(?:{_LABEL})$")
MAX_HOST_LENGTH = 253


def valid_host(entry: str) -> bool:
    """Whether `entry` is a host name Modal's allowlist can match on the TLS
    server name: no scheme, port, path, IP literal, or bare `*`."""
    return len(entry) <= MAX_HOST_LENGTH and _HOST.match(entry) is not None


def control_plane_host() -> str:
    """The host of the origin the bridge dials, from the controller's own
    environment, as `bridge_environment` reads it."""
    origin = os.environ.get(CONTROL_PLANE_ORIGIN_ENV_KEY, "").strip()
    host = urlsplit(origin).hostname if origin.startswith("https://") else None
    if host is None or not valid_host(host):
        raise _refused(f"{CONTROL_PLANE_ORIGIN_ENV_KEY} must be the control plane's https origin")
    return host


def network_options(policy: NetworkPolicy | None) -> dict[str, Any]:
    """The `Sandbox.create` keywords for the network, and nothing else."""
    if policy is None:
        return {key: list(value) for key, value in NETWORK_POLICY.items()}
    if len(policy.domains) == 0:
        raise _refused("A network policy must name at least one host.")
    if len(policy.domains) > MAX_DOMAINS:
        raise _refused(f"A network policy may name at most {MAX_DOMAINS} hosts.")
    # The entries are the caller's; the message never repeats one.
    if not all(valid_host(entry) for entry in policy.domains):
        raise _refused("A network policy names something that is not a host name.")
    domains = sorted({*policy.domains, control_plane_host()})
    return {"outbound_domain_allowlist": domains}


def _refused(message: str) -> Exception:
    return error("configuration", message, retryable=False)
