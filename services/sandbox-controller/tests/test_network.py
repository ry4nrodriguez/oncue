"""The outbound network policy a create asks for (record 09).

A narrow preset is a security setting: a branch that widened it, or one that
cut the bridge off, would still start a sandbox. So every branch of
`network.py` is asserted here, and the route is asserted end to end."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

import images
import network
from errors import ControllerError
from models import CreateSpec, NetworkPolicy
from tests.fakes import FakeModal, create_spec, headers

# The keys Modal's `Sandbox.create` reads for outbound networking. Only the
# domain list may ever appear.
FORBIDDEN_KEYS = ("outbound_cidr_allowlist", "block_network", "cidr_allowlist")


def policy(*domains: str) -> NetworkPolicy:
    return NetworkPolicy(kind="allowlist", domains=list(domains))


def assert_only_a_domain_list(options: dict) -> list[str]:
    for key in FORBIDDEN_KEYS:
        assert key not in options
    domains = options["outbound_domain_allowlist"]
    assert domains is not None
    assert len(domains) > 0
    return domains


def test_no_policy_is_the_default_all_public_https_list() -> None:
    options = network.network_options(None)
    assert options == {"outbound_domain_allowlist": ["*"]}
    assert options == images.NETWORK_POLICY
    # A copy: a caller that edits the answer cannot change the default.
    options["outbound_domain_allowlist"].append("x.example.com")
    assert images.NETWORK_POLICY == {"outbound_domain_allowlist": ["*"]}


def test_a_policy_is_its_hosts_and_the_control_plane_host_sorted_once() -> None:
    options = network.network_options(
        policy("registry.npmjs.org", "github.com", "*.example.com", "github.com")
    )
    domains = assert_only_a_domain_list(options)
    assert domains == ["*.example.com", "github.com", "oncue.test", "registry.npmjs.org"]
    assert "*" not in domains


def test_the_control_plane_host_is_not_listed_twice() -> None:
    domains = assert_only_a_domain_list(network.network_options(policy("oncue.test")))
    assert domains == ["oncue.test"]


def test_the_control_plane_host_drops_its_port(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ONCUE_CONTROL_PLANE_ORIGIN", "https://plane.example.com:8443/")
    domains = assert_only_a_domain_list(network.network_options(policy("github.com")))
    assert domains == ["github.com", "plane.example.com"]


def test_an_empty_list_is_refused_rather_than_blocking_the_bridge() -> None:
    with pytest.raises(ControllerError) as raised:
        network.network_options(policy())
    assert raised.value.category == "configuration"
    assert raised.value.retryable is False


def test_more_hosts_than_the_limit_are_refused() -> None:
    hosts = [f"h{index}.example.com" for index in range(network.MAX_DOMAINS + 1)]
    with pytest.raises(ControllerError) as raised:
        network.network_options(policy(*hosts))
    assert raised.value.category == "configuration"
    # Exactly at the limit is accepted, with the control plane's host added.
    domains = network.network_options(policy(*hosts[: network.MAX_DOMAINS]))[
        "outbound_domain_allowlist"
    ]
    assert len(domains) == network.MAX_DOMAINS + 1


@pytest.mark.parametrize(
    "entry",
    [
        "*",
        "*.",
        "**.example.com",
        "a.*.example.com",
        "example",
        "localhost",
        "Example.com",
        "https://example.com",
        "example.com:443",
        "example.com/path",
        "example.com.",
        ".example.com",
        "exa mple.com",
        "-bad.example.com",
        "bad-.example.com",
        "10.0.0.1",
        "169.254.169.254",
        "[::1]",
        "::1",
        "ex_ample.com",
        "bücher.example",
        "",
        ("a" * 64) + ".example.com",
        ".".join(["a" * 63] * 4) + ".com",
    ],
)
def test_an_entry_that_is_not_a_host_name_is_refused_without_echoing_it(entry: str) -> None:
    with pytest.raises(ControllerError) as raised:
        network.network_options(policy("github.com", entry))
    assert raised.value.category == "configuration"
    if entry != "":
        assert entry not in raised.value.message


@pytest.mark.parametrize(
    "entry",
    [
        "example.com",
        "*.example.com",
        "xn--bcher-kva.example",
        "a-b.c-d.example.co.uk",
        "1password.com",
        "123.example.com",
        ("a" * 63) + ".example.com",
    ],
)
def test_a_host_name_is_accepted(entry: str) -> None:
    assert network.valid_host(entry)


@pytest.mark.parametrize(
    "origin",
    ["", "   ", "http://oncue.test", "oncue.test", "https://", "https://10.0.0.1"],
)
def test_a_narrow_policy_needs_the_control_plane_https_origin(
    monkeypatch: pytest.MonkeyPatch, origin: str
) -> None:
    monkeypatch.setenv("ONCUE_CONTROL_PLANE_ORIGIN", origin)
    with pytest.raises(ControllerError) as raised:
        network.network_options(policy("github.com"))
    assert raised.value.category == "configuration"


def test_a_missing_control_plane_origin_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ONCUE_CONTROL_PLANE_ORIGIN")
    with pytest.raises(ControllerError):
        network.network_options(policy("github.com"))


def test_the_spec_refuses_a_policy_of_another_kind_or_with_extra_fields() -> None:
    with pytest.raises(ValidationError):
        CreateSpec(**{**create_spec(), "networkPolicy": {"kind": "open", "domains": []}})
    with pytest.raises(ValidationError):
        CreateSpec(
            **{
                **create_spec(),
                "networkPolicy": {"kind": "allowlist", "domains": [], "cidrs": ["0.0.0.0/0"]},
            }
        )
    assert CreateSpec(**create_spec()).networkPolicy is None


def test_sandbox_options_carry_the_policy_in_place_of_the_default() -> None:
    spec = CreateSpec(
        **{**create_spec(), "networkPolicy": {"kind": "allowlist", "domains": ["github.com"]}}
    )
    built = images.sandbox_options(spec, image="img", app="app", name="n", tags={}, secrets=[])
    assert assert_only_a_domain_list(built) == ["github.com", "oncue.test"]


def test_a_create_with_a_policy_reaches_modal_with_that_list(
    client, modal_fake: FakeModal
) -> None:
    body = {
        **create_spec(),
        "networkPolicy": {"kind": "allowlist", "domains": ["registry.npmjs.org", "github.com"]},
    }
    response = client.post("/v1/create", json=body, headers=headers())

    assert response.status_code == 200
    _args, kwargs = modal_fake.create_calls[0]
    assert assert_only_a_domain_list(kwargs) == ["github.com", "oncue.test", "registry.npmjs.org"]


def test_a_create_without_a_policy_reaches_modal_with_the_default(
    client, modal_fake: FakeModal
) -> None:
    client.post("/v1/create", json=create_spec(), headers=headers())

    _args, kwargs = modal_fake.create_calls[0]
    assert kwargs["outbound_domain_allowlist"] == ["*"]
    for key in FORBIDDEN_KEYS:
        assert key not in kwargs


def test_a_create_with_a_bad_policy_starts_nothing(client, modal_fake: FakeModal) -> None:
    body = {**create_spec(), "networkPolicy": {"kind": "allowlist", "domains": ["10.0.0.1"]}}
    response = client.post("/v1/create", json=body, headers=headers())

    assert response.status_code == 400
    assert response.json()["category"] == "configuration"
    assert "10.0.0.1" not in response.text
    assert modal_fake.create_calls == []
