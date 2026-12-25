"""The sandbox specification, asserted directly rather than through a deploy.

A wrong network policy or Unix-user boundary would weaken isolation silently,
since the sandbox would still start and run the agent."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

import images
from errors import ControllerError
from models import CreateSpec
from tests.fakes import FakeModal, create_spec, headers

HARNESS_DIR = Path(__file__).resolve().parents[3] / "packages" / "protocol" / "src" / "harnesses"


def harness_definition(harness: str) -> str:
    """One harness's definition (`packages/protocol/src/harnesses/<id>.ts`), as text."""
    return (HARNESS_DIR / f"{harness}.ts").read_text()


def harness_ids() -> list[str]:
    """`HARNESS_IDS` in the definitions' index, in the catalog's order."""
    index = (HARNESS_DIR / "index.ts").read_text()
    found = re.search(r"export const HARNESS_IDS = \[([^\]]*)\] as const;", index)
    assert found is not None
    return re.findall(r'"(\w+)"', found.group(1))



def spec(**overrides) -> CreateSpec:
    return CreateSpec(**{**create_spec(), **overrides})


def bundle(tmp_path, name: str, content: str = "console.log('bundle')") -> str:
    """A throwaway bundle file, standing in for whatever
    `services/bridge/build.ts` would have produced."""
    path = tmp_path / name
    path.write_text(content)
    return str(path)


def image_bundles(tmp_path) -> tuple[str, str]:
    """A (bridge, supervisor) pair of present bundle files, for tests that
    need `base_image` to get past bundle resolution entirely. The runtime host
    and the Pi extension are found beside the supervisor bundle, so they are
    written there too."""
    bundle(tmp_path, "runtime-host.mjs")
    bundle(tmp_path, "pi-extension.mjs")
    bundle(tmp_path, "browser-host.mjs")
    return bundle(tmp_path, "bridge.mjs"), bundle(tmp_path, "supervisor.mjs")


def options(**overrides) -> dict:
    return images.sandbox_options(
        spec(**overrides),
        image="image:base",
        app="app:oncue-sessions",
        name="s-sess_1-g1",
        tags={"oncue_session": "sess_1", "oncue_generation": "1"},
        secrets=[],
    )


def test_the_network_policy_is_a_domain_allowlist_and_nothing_else() -> None:
    """`outbound_cidr_allowlist=["0.0.0.0/0"]` would permit every protocol to
    every address, including the metadata endpoint (record 09)."""
    assert images.NETWORK_POLICY == {"outbound_domain_allowlist": ["*"]}

    built = options()
    assert built["outbound_domain_allowlist"] == ["*"]
    assert "outbound_cidr_allowlist" not in built
    assert "cidr_allowlist" not in built
    # `block_network=True` cannot be combined with an allowlist, so it is not
    # passed at all rather than passed as False.
    assert "block_network" not in built


def test_the_sandbox_runs_the_bridge_entrypoint_not_the_agent() -> None:
    assert images.entrypoint_command() == ["/bin/sh", "/opt/oncue/entrypoint.sh"]


def test_the_entrypoint_hands_off_to_the_supervisor_as_root() -> None:
    """The entrypoint stays root and hands off to `tini`, which execs the
    supervisor; the supervisor alone reads the bootstrap credential and drops
    it from its environment before spawning anything (record 02)."""
    script = images.ENTRYPOINT_SCRIPT

    assert f"exec tini -s -- node {images.SUPERVISOR_BUNDLE_PATH}" in script
    assert "setpriv" not in script
    assert str(images.AGENT_UID) not in script.split("exec ")[1]


def test_the_entrypoint_no_longer_touches_the_bootstrap_credential() -> None:
    """The entrypoint script must not reference the bootstrap file or its env
    key; that belongs to the supervisor."""
    script = images.ENTRYPOINT_SCRIPT

    assert images.BOOTSTRAP_ENV_KEY not in script
    assert images.BOOTSTRAP_FILE_PATH not in script


def test_the_bridge_and_the_agent_are_different_unix_users() -> None:
    assert images.BRIDGE_UID != images.AGENT_UID


def test_the_agents_working_tree_is_the_workdir() -> None:
    assert options()["workdir"] == images.AGENT_WORKDIR


def test_an_idle_sandbox_stops_after_about_twenty_minutes() -> None:
    built = options()

    # Modal's idle timer never resets for a sandbox nothing is exec'd into, so
    # the object's alarm owns idleness and Modal's `timeout` is the backstop.
    assert built["idle_timeout"] is None
    assert built["timeout"] == 86_400


def test_a_region_preference_is_passed_only_when_there_is_one() -> None:
    assert "region" not in options()
    assert options(regionPreference="us-east")["region"] == "us-east"


@pytest.mark.parametrize(
    ("field", "value"),
    [("resourceClass", "enormous"), ("expirationPolicy", "never")],
)
def test_an_unknown_class_or_policy_is_a_configuration_failure(field: str, value: str) -> None:
    with pytest.raises(ControllerError) as raised:
        options(**{field: value})

    assert raised.value.category == "configuration"


def test_the_bootstrap_credential_reaches_the_sandbox_as_a_secret(
    client, modal_fake: FakeModal
) -> None:
    client.post("/v1/create", json=create_spec(), headers=headers())

    _args, kwargs = modal_fake.create_calls[0]
    assert kwargs["secrets"] == [{images.BOOTSTRAP_ENV_KEY: "boot_sess_1_1"}]


def test_the_sandbox_is_tagged_with_its_session_and_generation(
    client, modal_fake: FakeModal
) -> None:
    """Write-only on purpose: Modal's tag search is running-only and ignores
    the caller's environment, so nothing reads them back. They identify a
    session's sandbox in Modal's dashboard."""
    client.post("/v1/create", json=create_spec(generation=4), headers=headers())

    _args, kwargs = modal_fake.create_calls[0]
    assert kwargs["tags"] == {"oncue_session": "sess_1", "oncue_generation": "4"}


def test_a_long_session_id_is_truncated_but_keeps_its_generation() -> None:
    import sandboxes

    name = sandboxes.sandbox_name("s" * 200, 12)

    assert len(name) <= sandboxes.MAX_NAME_LENGTH
    assert name.endswith("-g12")


def test_the_checkout_bundle_path_points_at_the_bridge_build_output() -> None:
    assert images.REPOSITORY_BRIDGE_BUNDLE.endswith("/services/bridge/dist/bridge.mjs")


def test_the_checkout_supervisor_bundle_path_points_at_the_bridge_build_output() -> None:
    assert images.REPOSITORY_SUPERVISOR_BUNDLE.endswith("/services/bridge/dist/supervisor.mjs")


def test_a_missing_bridge_bundle_is_an_image_preparation_failure(tmp_path):
    """The bundle is gitignored build output, so its absence is the likely
    deployment mistake, reported as `image_preparation`. Checked before the
    supervisor bundle, so a build missing both names the bridge bundle."""
    with pytest.raises(ControllerError) as raised:
        images.base_image(str(tmp_path / "never-built.js"))
    assert raised.value.category == "image_preparation"
    assert raised.value.retryable is False
    assert "bridge" in raised.value.message


def test_a_missing_supervisor_bundle_is_an_image_preparation_failure(tmp_path):
    """The same failure, but for the second bundle: a present bridge bundle
    must not hide an absent supervisor one."""
    bridge_bundle, _ = image_bundles(tmp_path)
    with pytest.raises(ControllerError) as raised:
        images.base_image(bridge_bundle, str(tmp_path / "never-built-supervisor.mjs"))
    assert raised.value.category == "image_preparation"
    assert raised.value.retryable is False
    assert "supervisor" in raised.value.message


def test_codex_is_pinned_by_the_registrys_digest_and_installed_roots(monkeypatch, tmp_path) -> None:
    """Codex arrives as the exact npm tarball the registry's sha512 names,
    unpacked root-owned and not writable by group or others, and the build
    fails unless the binary reports the pinned version. The bridge's
    supervisor allowlist names the same binary path."""
    commands: list[str] = []

    class Recorder:
        def run_commands(self, *entries: str) -> "Recorder":
            commands.extend(entries)
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: Recorder())
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    images.base_image(bridge_bundle, supervisor_bundle)

    for command in images.CODEX_INSTALL_COMMANDS:
        assert command in commands
    assert len(images.CODEX_PACKAGE_SHA512) == 128
    assert images.CODEX_PACKAGE_URL.endswith(f"codex-{images.CODEX_VERSION}-linux-x64.tgz")
    assert commands.index(images.CODEX_INSTALL_COMMANDS[1]) > commands.index(
        images.CODEX_INSTALL_COMMANDS[0]
    )
    assert f"chown -R root:root {images.CODEX_INSTALL_DIR}" in commands
    assert f"chmod -R go-w {images.CODEX_INSTALL_DIR}" in commands
    assert images.AGENT_CODEX_HOME_COMMAND in commands
    definition = harness_definition("codex")
    assert f'binary: "{images.CODEX_BIN_PATH}",' in definition
    assert f'pinnedVersion: "{images.CODEX_VERSION}"' in definition


def test_a_missing_runtime_host_bundle_is_an_image_preparation_failure(tmp_path):
    """The third bundle, found beside the supervisor bundle: present bridge and
    supervisor bundles must not hide an absent runtime host."""
    bridge_bundle = bundle(tmp_path, "bridge.mjs")
    supervisor_bundle = bundle(tmp_path, "supervisor.mjs")
    with pytest.raises(ControllerError) as raised:
        images.base_image(bridge_bundle, supervisor_bundle)
    assert raised.value.category == "image_preparation"
    assert raised.value.retryable is False
    assert "runtime host" in raised.value.message


def test_the_runtime_host_is_roots_and_read_only_and_the_bridge_names_the_same_path(
    monkeypatch, tmp_path
) -> None:
    """The agent user runs the runtime host and must read it; nobody but root
    may change it. The bridge's supervisor allowlist names the same path, so a
    move in one place and not the other would refuse every stdio harness."""
    order: list[tuple[str, str]] = []

    class Recorder:
        def add_local_file(self, source: str, remote_path: str, **_kwargs: object) -> "Recorder":
            order.append(("file", remote_path))
            return self

        def run_commands(self, *commands: str) -> "Recorder":
            for command in commands:
                order.append(("run", command))
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: Recorder())
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    images.base_image(bridge_bundle, supervisor_bundle)

    placed = order.index(("file", images.RUNTIME_HOST_PATH))
    owned = order.index(
        (
            "run",
            f"chown root:root {images.RUNTIME_HOST_DIR} {images.RUNTIME_HOST_PATH} "
            f"{images.PI_EXTENSION_PATH} {images.TERMINAL_HOST_PATH} {images.BROWSER_HOST_PATH}",
        )
    )
    assert placed < owned
    assert ("run", f"chmod 0755 {images.RUNTIME_HOST_DIR}") in order
    assert (
        "run",
        f"chmod 0444 {images.RUNTIME_HOST_PATH} {images.PI_EXTENSION_PATH} "
        f"{images.TERMINAL_HOST_PATH} {images.BROWSER_HOST_PATH}",
    ) in order
    # The ownership check runs again after the host lands under /usr/local/lib,
    # over every harness's directory too.
    assert order[-1] == ("run", images.image_ownership_check(images.installed_harnesses()))
    assert images.RUNTIME_HOST_PATH.startswith("/usr/local/lib/")

    protocol = (
        Path(__file__).resolve().parents[2] / "bridge" / "src" / "supervisor-protocol.ts"
    ).read_text()
    assert f'export const RUNTIME_HOST_PATH = "{images.RUNTIME_HOST_PATH}";' in protocol


def test_a_present_bundle_pair_is_accepted(tmp_path):
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    assert images.base_image(bridge_bundle, supervisor_bundle) is not None


def test_the_controller_image_carries_both_bundles() -> None:
    """The deployed controller can create nothing without these lines.

    `add_local_python_source` ships only `.py` files, so without the
    `add_local_file` lines neither bundle ships and every create fails.
    Asserted by recording what the image definition asks for, since a built
    `modal.Image` keeps its layers private.
    """
    recorded: list[tuple[str, str]] = []

    class Recorder:
        def add_local_file(self, source: str, remote_path: str, **_kwargs: object) -> "Recorder":
            recorded.append((source, remote_path))
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    images.controller_image(base=Recorder())

    assert (images.REPOSITORY_BRIDGE_BUNDLE, images.DEPLOYED_BRIDGE_BUNDLE) in recorded
    assert (images.REPOSITORY_PI_EXTENSION_BUNDLE, images.DEPLOYED_PI_EXTENSION_BUNDLE) in recorded
    assert (images.REPOSITORY_TERMINAL_HOST, images.DEPLOYED_TERMINAL_HOST) in recorded
    for name in images.PI_LOCK_FILES:
        assert (
            str(images.REPOSITORY_PI_LOCK_DIR / name),
            str(images.DEPLOYED_PI_LOCK_DIR / name),
        ) in recorded
    assert (images.REPOSITORY_SUPERVISOR_BUNDLE, images.DEPLOYED_SUPERVISOR_BUNDLE) in recorded
    assert (
        images.REPOSITORY_RUNTIME_HOST_BUNDLE,
        images.DEPLOYED_RUNTIME_HOST_BUNDLE,
    ) in recorded
    # Beside the supervisor bundle in both places, which is where `base_image` looks.
    assert Path(images.DEPLOYED_RUNTIME_HOST_BUNDLE).parent == Path(
        images.DEPLOYED_SUPERVISOR_BUNDLE
    ).parent
    assert Path(images.REPOSITORY_RUNTIME_HOST_BUNDLE).parent == Path(
        images.REPOSITORY_SUPERVISOR_BUNDLE
    ).parent


def test_the_deployed_bundle_is_preferred_over_the_checkout(monkeypatch, tmp_path) -> None:
    """The deployed container has no checkout, so the fixed path the image
    copied to must win."""
    deployed = tmp_path / "deployed.js"
    deployed.write_text("console.log('bridge')")
    monkeypatch.setattr(images, "DEPLOYED_BRIDGE_BUNDLE", str(deployed))

    assert images.bridge_bundle_path() == str(deployed)


def test_the_deployed_supervisor_bundle_is_preferred_over_the_checkout(monkeypatch, tmp_path) -> None:
    deployed = tmp_path / "deployed-supervisor.js"
    deployed.write_text("console.log('supervisor')")
    monkeypatch.setattr(images, "DEPLOYED_SUPERVISOR_BUNDLE", str(deployed))

    assert images.supervisor_bundle_path() == str(deployed)


def test_the_checkout_bundle_is_used_when_there_is_no_deployed_copy(monkeypatch, tmp_path) -> None:
    built = tmp_path / "dist" / "bridge.mjs"
    built.parent.mkdir()
    built.write_text("console.log('bridge')")
    monkeypatch.setattr(images, "DEPLOYED_BRIDGE_BUNDLE", str(tmp_path / "absent.js"))
    monkeypatch.setattr(images, "REPOSITORY_BRIDGE_BUNDLE", str(built))

    assert images.bridge_bundle_path() == str(built)


def test_the_checkout_supervisor_bundle_is_used_when_there_is_no_deployed_copy(
    monkeypatch, tmp_path
) -> None:
    built = tmp_path / "dist" / "supervisor.mjs"
    built.parent.mkdir()
    built.write_text("console.log('supervisor')")
    monkeypatch.setattr(images, "DEPLOYED_SUPERVISOR_BUNDLE", str(tmp_path / "absent.js"))
    monkeypatch.setattr(images, "REPOSITORY_SUPERVISOR_BUNDLE", str(built))

    assert images.supervisor_bundle_path() == str(built)


def test_no_bundle_anywhere_names_the_build_that_was_not_run(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(images, "DEPLOYED_BRIDGE_BUNDLE", str(tmp_path / "absent.js"))
    monkeypatch.setattr(images, "REPOSITORY_BRIDGE_BUNDLE", str(tmp_path / "also-absent.js"))

    with pytest.raises(ControllerError) as raised:
        images.bridge_bundle_path()

    assert raised.value.category == "image_preparation"
    assert "@oncue/bridge" in raised.value.message
    assert "bridge" in raised.value.message


def test_no_supervisor_bundle_anywhere_names_the_build_that_was_not_run(
    monkeypatch, tmp_path
) -> None:
    monkeypatch.setattr(images, "DEPLOYED_SUPERVISOR_BUNDLE", str(tmp_path / "absent.js"))
    monkeypatch.setattr(images, "REPOSITORY_SUPERVISOR_BUNDLE", str(tmp_path / "also-absent.js"))

    with pytest.raises(ControllerError) as raised:
        images.supervisor_bundle_path()

    assert raised.value.category == "image_preparation"
    assert "@oncue/bridge" in raised.value.message
    assert "supervisor" in raised.value.message


def test_base_image_resolves_the_bundles_when_it_is_not_told_where_they_are(
    monkeypatch, tmp_path
) -> None:
    deployed_bridge = tmp_path / "deployed-bridge.js"
    deployed_bridge.write_text("console.log('bridge')")
    deployed_supervisor = tmp_path / "deployed-supervisor.js"
    deployed_supervisor.write_text("console.log('supervisor')")
    # The runtime host is found beside the supervisor bundle.
    (tmp_path / "runtime-host.mjs").write_text("console.log('runtime host')")
    (tmp_path / "pi-extension.mjs").write_text("console.log('pi extension')")
    (tmp_path / "browser-host.mjs").write_text("console.log('browser host')")
    monkeypatch.setattr(images, "DEPLOYED_BRIDGE_BUNDLE", str(deployed_bridge))
    monkeypatch.setattr(images, "DEPLOYED_SUPERVISOR_BUNDLE", str(deployed_supervisor))

    assert images.base_image() is not None


def test_bridge_home_is_closed_after_the_file_layers_land(monkeypatch, tmp_path) -> None:
    """Order is the assertion: `add_local_file` recreates the bridge home
    root-owned and world-listable, so ownership must be set after every file
    lands."""
    order: list[tuple[str, str]] = []

    class Recorder:
        def add_local_file(self, _source: str, remote_path: str, **_kwargs: object) -> "Recorder":
            order.append(("file", remote_path))
            return self

        def run_commands(self, *commands: str) -> "Recorder":
            for command in commands:
                order.append(("run", command))
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: Recorder())
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)

    images.base_image(bridge_bundle, supervisor_bundle)

    last_file = max(i for i, (kind, _) in enumerate(order) if kind == "file")
    closing = [i for i, (kind, command) in enumerate(order)
               if kind == "run" and command == f"chmod 0700 {images.BRIDGE_HOME}"]
    assert closing, "nothing closes the bridge home"
    assert closing[0] > last_file
    assert (
        "run",
        f"chown -R {images.BRIDGE_UID}:{images.BRIDGE_UID} {images.BRIDGE_HOME}",
    ) in order[last_file:]

    # The sweep sets everything under the bridge home to the bridge user;
    # `supervisor.mjs` and `askpass` are reclaimed for root after it, or the
    # sweep would undo the reclaim.
    sweep_index = next(
        i for i, (kind, command) in enumerate(order)
        if kind == "run" and command == f"chown -R {images.BRIDGE_UID}:{images.BRIDGE_UID} {images.BRIDGE_HOME}"
    )
    reclaim = [
        i for i, (kind, command) in enumerate(order)
        if kind == "run"
        and command == f"chown root:root {images.SUPERVISOR_BUNDLE_PATH} {images.ASKPASS_PATH}"
    ]
    assert reclaim, "supervisor.mjs and askpass are never reclaimed for root"
    assert reclaim[0] > sweep_index


def test_the_entrypoint_removes_every_setuid_and_setgid_file_at_start() -> None:
    """The image ships setuid and setgid files, and Modal's image capture does
    not keep their removal, so the root entrypoint removes them at start,
    before the credential is written and before `setpriv`."""
    script = images.ENTRYPOINT_SCRIPT
    assert images.STRIP_SETUID_COMMAND in script
    assert "-perm -4000" in images.STRIP_SETUID_COMMAND
    assert "-perm -2000" in images.STRIP_SETUID_COMMAND
    assert "-delete" in images.STRIP_SETUID_COMMAND
    assert script.index(images.STRIP_SETUID_COMMAND) < script.index("umask 022")
    assert script.index(images.STRIP_SETUID_COMMAND) < script.index("exec tini")


def test_the_entrypoint_makes_the_shared_temporary_directories_sticky_before_anything_starts() -> None:
    """Modal starts `/tmp` at 777 with no sticky bit, so either user could
    remove the other's files. Root sets 1777 before the supervisor exists, and
    skips a directory the container lacks rather than failing the start."""
    script = images.ENTRYPOINT_SCRIPT
    assert images.STICKY_TMP_COMMAND in script
    assert images.SHARED_TMP_DIRS == ("/tmp", "/var/tmp", "/dev/shm")
    assert 'chmod 1777 "$d"' in images.STICKY_TMP_COMMAND
    assert 'if [ -d "$d" ]' in images.STICKY_TMP_COMMAND
    assert script.index(images.STICKY_TMP_COMMAND) < script.index("exec tini")


def test_the_standard_class_asks_little_and_allows_much() -> None:
    """Modal bills max(request, use): a small request is what an idle sandbox
    costs while the agent waits, and the limit is what tests may burst to."""
    standard = images._RESOURCE_CLASSES["standard"]
    assert standard == {"cpu": (0.5, 4.0), "memory": (2048, 16384)}
    built = options(resourceClass="standard")
    assert built["cpu"] == (0.5, 4.0)
    assert built["memory"] == (2048, 16384)


def test_the_sandbox_gets_the_environment_the_bridge_reads(monkeypatch) -> None:
    """The bridge exits without these variables. The bootstrap credential is
    absent; it is a Secret the entrypoint moves into a file."""
    monkeypatch.setenv(images.CONTROL_PLANE_ORIGIN_ENV_KEY, "https://oncue.example")
    options = images.sandbox_options(spec(), image="img", app="app", name="n", tags={}, secrets=[])
    assert options["env"] == {
        "ONCUE_SESSION_ID": "sess_1",
        "ONCUE_SANDBOX_GENERATION": "1",
        "ONCUE_CONTROL_PLANE_ORIGIN": "https://oncue.example",
        "ONCUE_BOOTSTRAP_FILE": images.BOOTSTRAP_FILE_PATH,
    }
    assert images.BOOTSTRAP_ENV_KEY not in options["env"]


def test_a_preview_declares_one_encrypted_port_and_tells_the_supervisor(monkeypatch) -> None:
    """Record 09: only a create that asks for the preview opens a tunnel, and
    the container's environment then names the port the supervisor holds."""
    monkeypatch.setenv(images.CONTROL_PLANE_ORIGIN_ENV_KEY, "https://oncue.example")
    plain = images.sandbox_options(spec(), image="img", app="app", name="n", tags={}, secrets=[])
    assert "encrypted_ports" not in plain
    assert "unencrypted_ports" not in plain
    assert images.PREVIEW_PORT_ENV_KEY not in plain["env"]

    preview = images.sandbox_options(
        spec(preview=True), image="img", app="app", name="n", tags={}, secrets=[]
    )
    assert preview["encrypted_ports"] == [images.PREVIEW_PORT]
    assert "unencrypted_ports" not in preview
    assert preview["env"][images.PREVIEW_PORT_ENV_KEY] == "4097"
    # The network policy is the same with or without it.
    assert preview["outbound_domain_allowlist"] == ["*"]
    assert "block_network" not in preview


def test_the_preview_port_is_the_bridge_and_protocol_constant() -> None:
    root = Path(__file__).resolve().parents[3]
    supervisor = (root / "services" / "bridge" / "src" / "supervisor-protocol.ts").read_text()
    protocol = (root / "packages" / "protocol" / "src" / "preview.ts").read_text()
    assert f"export const PREVIEW_RELAY_PORT = {images.PREVIEW_PORT};" in supervisor
    assert f"export const PREVIEW_RELAY_PORT = {images.PREVIEW_PORT};" in protocol
    assert f'export const PREVIEW_PORT_ENV_KEY = "{images.PREVIEW_PORT_ENV_KEY}";' in supervisor


def test_a_missing_or_plain_http_control_plane_origin_is_a_configuration_failure(monkeypatch) -> None:
    for value in (None, "", "http://oncue.example"):
        if value is None:
            monkeypatch.delenv(images.CONTROL_PLANE_ORIGIN_ENV_KEY, raising=False)
        else:
            monkeypatch.setenv(images.CONTROL_PLANE_ORIGIN_ENV_KEY, value)
        with pytest.raises(ControllerError) as raised:
            images.sandbox_options(spec(), image="img", app="app", name="n", tags={}, secrets=[])
        assert raised.value.category == "configuration"


def test_tini_is_an_apt_package() -> None:
    """The entrypoint execs `tini`, so it must be in the package list."""
    assert "tini" in images._APT_PACKAGES


def test_opencode_is_pinned_by_version_url_size_and_checksum() -> None:
    """One constants block, so an upgrade is a single edit that cannot drift."""
    assert images.OPENCODE_VERSION == "1.19.4"
    assert images.OPENCODE_URL == (
        "https://github.com/anomalyco/opencode/releases/download/"
        "v1.19.4/opencode-linux-x64.tar.gz"
    )
    assert images.OPENCODE_ARCHIVE_SIZE_BYTES == 79667571
    assert (
        images.OPENCODE_SHA256
        == "849bd6b3d959a1d2ef200ed1634a51c79a45ca236aa26665d75debd694805cce"
    )
    assert len(images.OPENCODE_SHA256) == 64


def test_the_build_downloads_verifies_and_installs_opencode(monkeypatch, tmp_path) -> None:
    """The build commands use the pinned download, checksum, and extraction,
    and a checksum mismatch fails the build."""
    commands: list[str] = []

    class Recorder:
        def add_local_file(self, *_args: object, **_kwargs: object) -> "Recorder":
            return self

        def run_commands(self, *cmds: str) -> "Recorder":
            commands.extend(cmds)
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: Recorder())
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)

    images.base_image(bridge_bundle, supervisor_bundle)

    assert f"curl -fsSL -o /tmp/opencode.tar.gz {images.OPENCODE_URL}" in commands
    assert any(
        str(images.OPENCODE_ARCHIVE_SIZE_BYTES) in command and "stat" in command
        for command in commands
    )
    assert any(
        images.OPENCODE_SHA256 in command and "sha256sum -c" in command
        for command in commands
    )
    assert any(
        "tar -xzf /tmp/opencode.tar.gz" in command and images.OPENCODE_INSTALL_DIR in command
        for command in commands
    )


def test_opencode_is_installed_root_owned_and_agent_executable(monkeypatch, tmp_path) -> None:
    """Root:root 0755, both the binary and its directory: the agent user (who
    runs it) can read and execute it, but only root can change it."""
    commands: list[str] = []

    class Recorder:
        def add_local_file(self, *_args: object, **_kwargs: object) -> "Recorder":
            return self

        def run_commands(self, *cmds: str) -> "Recorder":
            commands.extend(cmds)
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: Recorder())
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)

    images.base_image(bridge_bundle, supervisor_bundle)

    assert (
        f"chown root:root {images.OPENCODE_INSTALL_DIR} {images.OPENCODE_BIN_PATH}" in commands
    )
    assert f"chmod 0755 {images.OPENCODE_INSTALL_DIR} {images.OPENCODE_BIN_PATH}" in commands


def test_pnpm_is_pinned_to_the_repositorys_own_version() -> None:
    """Verification installs from a pnpm lockfile as the agent user, so the
    image carries pnpm. The pin is exact, not a range, and it matches the
    `packageManager` this repository declares."""
    assert images.PNPM_VERSION == "10.24.0"
    assert images.PNPM_INSTALL_COMMAND == "npm install --global pnpm@10.24.0"
    assert images.PNPM_VERIFY_COMMAND == '[ "$(pnpm --version)" = "10.24.0" ]'
    assert "yarn" not in images._APT_PACKAGES


def test_the_build_installs_pnpm_after_node_and_checks_its_version(monkeypatch, tmp_path) -> None:
    """Installed in a build step, as root, and verified in the next one, so a
    registry answer of any other version fails the build rather than shipping."""
    commands: list[str] = []

    class Recorder:
        def add_local_file(self, *_args: object, **_kwargs: object) -> "Recorder":
            return self

        def run_commands(self, *cmds: str) -> "Recorder":
            commands.extend(cmds)
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: Recorder())
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)

    images.base_image(bridge_bundle, supervisor_bundle)

    install = commands.index(images.PNPM_INSTALL_COMMAND)
    assert commands.index(images.PNPM_VERIFY_COMMAND) == install + 1
    assert install > max(commands.index(command) for command in images.NODE_INSTALL_COMMANDS)


def _recorded_build_commands(monkeypatch, tmp_path) -> list[str]:
    commands: list[str] = []

    class Recorder:
        def add_local_file(self, *_args: object, **_kwargs: object) -> "Recorder":
            return self

        def run_commands(self, *cmds: str) -> "Recorder":
            commands.extend(cmds)
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: Recorder())
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    images.base_image(bridge_bundle, supervisor_bundle)
    return commands


def test_node_is_pinned_by_version_url_size_and_checksum() -> None:
    """Debian's Node 18 cannot install a repository that needs a current Node.
    The pin names one release, its archive, and nodejs.org's size and checksum
    in one block."""
    assert images.NODE_VERSION == "24.21.0"
    assert images.NODE_DIST == "node-v24.21.0-linux-x64"
    assert images.NODE_URL == (
        "https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-x64.tar.gz"
    )
    assert images.NODE_ARCHIVE_SIZE_BYTES == 58088022
    assert (
        images.NODE_SHA256
        == "6e1db87ef58b8819e5d5402eff1536491b18edd8eb7bee5ef7897876e88dc5ff"
    )
    assert images.NODE_INSTALL_PREFIX == "/usr/local"


def test_node_does_not_come_from_the_distribution() -> None:
    """Debian's `nodejs` is Node 18 and its `npm` would sit beside the pinned
    one; neither may come back through the package list."""
    assert "nodejs" not in images._APT_PACKAGES
    assert "npm" not in images._APT_PACKAGES


def test_the_build_verifies_node_before_unpacking_it_and_checks_the_version(
    monkeypatch, tmp_path
) -> None:
    """Download, size, checksum, extract, clean up, version, presence: in that
    order and adjacent, so nothing runs from an archive that was not verified,
    a registry answer of any other release fails the build, and a path the
    ownership check relies on cannot be silently absent."""
    commands = _recorded_build_commands(monkeypatch, tmp_path)

    start = commands.index(images.NODE_INSTALL_COMMANDS[0])
    assert tuple(commands[start : start + len(images.NODE_INSTALL_COMMANDS)]) == (
        images.NODE_INSTALL_COMMANDS
    )
    download, size, checksum, extract, cleanup, version, present = images.NODE_INSTALL_COMMANDS
    assert download == f"curl -fsSL -o /tmp/node.tar.gz {images.NODE_URL}"
    assert "stat -c%s /tmp/node.tar.gz" in size and str(images.NODE_ARCHIVE_SIZE_BYTES) in size
    assert checksum == f"echo '{images.NODE_SHA256}  /tmp/node.tar.gz' | sha256sum -c -"
    assert extract.startswith("tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1")
    assert cleanup == "rm /tmp/node.tar.gz"
    assert version == '[ "$(node --version)" = "v24.21.0" ]'
    assert present.startswith("for p in ") and '[ -e "$p" ] || { echo "missing $p"; exit 1; }' in present


def test_node_is_unpacked_root_owned_and_only_its_runtime_directories(
    monkeypatch, tmp_path
) -> None:
    """The root supervisor executes this Node. A root tar keeps the archive's
    builder uid unless told not to, so `--no-same-owner` is required, and every
    Node path must exist. Only `bin`, `include`, `lib`, and `share` are
    extracted into /usr/local."""
    commands = _recorded_build_commands(monkeypatch, tmp_path)
    extract = images.NODE_INSTALL_COMMANDS[3]
    owners = images.NODE_INSTALL_COMMANDS[6]

    assert extract in commands and owners in commands
    assert "--no-same-owner" in extract
    dist = images.NODE_DIST
    assert extract.endswith(f"{dist}/bin {dist}/include {dist}/lib {dist}/share")
    for path in (
        "/usr/local/bin/node",
        "/usr/local/bin/npm",
        "/usr/local/bin/npx",
        "/usr/local/bin/corepack",
        "/usr/local/include/node",
        "/usr/local/lib/node_modules",
    ):
        assert path in images.NODE_OWNED_PATHS
        assert path in owners


def test_the_runtime_under_usr_local_is_checked_after_pnpm(monkeypatch, tmp_path) -> None:
    """After pnpm's global install, nothing under `/usr/local`'s `bin`, `lib`,
    or `include` may be another user's or writable by group or others, and an
    error from `find` fails the check rather than emptying its output."""
    check = images.RUNTIME_OWNERSHIP_CHECK
    assert check.startswith('[ -z "$(find /usr/local/bin /usr/local/lib /usr/local/include ')
    assert "! -type l" in check
    assert "! -user root -o ! -group root -o -perm /022" in check
    assert check.endswith('-print 2>&1)" ]')
    commands = _recorded_build_commands(monkeypatch, tmp_path)
    assert commands.index(check) == commands.index(images.PNPM_VERIFY_COMMAND) + 1


def test_the_agent_gets_a_private_temporary_directory(monkeypatch, tmp_path) -> None:
    """A sandbox's `/tmp` is 777 with no sticky bit, so the agent's tools write
    temporary files under its home instead: the directory the bridge names as
    `TMPDIR` (`agentTmpDir` in `opencode.ts`), agent-owned and 0700, created
    right after the agent user and before anything runs as it."""
    assert images.AGENT_HOME == "/home/oncue-agent"
    assert images.AGENT_TMP_DIR == "/home/oncue-agent/.tmp"
    assert images.AGENT_TMP_DIR_COMMAND == (
        "install -d -m 0700 -o 1001 -g 1001 /home/oncue-agent/.tmp"
    )
    commands = _recorded_build_commands(monkeypatch, tmp_path)
    useradd = commands.index(
        f"useradd --uid {images.AGENT_UID} --create-home --shell /bin/sh oncue-agent"
    )
    assert commands.index(images.AGENT_TMP_DIR_COMMAND) == useradd + 1
    assert not any("chmod" in c and "/tmp" in c and "1777" in c for c in commands)


def test_node_is_installed_after_curl_is_available(monkeypatch, tmp_path) -> None:
    """The download uses the distribution's curl, which the package list
    installs before any build command runs."""
    assert "curl" in images._APT_PACKAGES
    commands = _recorded_build_commands(monkeypatch, tmp_path)
    assert images.NODE_INSTALL_COMMANDS[0] in commands


def test_opencode_version_is_exposed_for_the_controller_to_report() -> None:
    assert images.OPENCODE_VERSION


def test_the_askpass_script_answers_gits_two_prompts_without_argv_or_echo() -> None:
    """Git calls this once for the username prompt and once for the password
    prompt, passing the prompt text as `$1`. The token must never travel as an
    argument, an environment variable, or a file -- only through file
    descriptor 3, which the caller opens onto the token before invoking git."""
    script = images.ASKPASS_SCRIPT

    assert "x-access-token" in script
    assert "<&3" in script
    assert "read -r token" in script
    # `$1` is only matched against a pattern, never printed: an echoed prompt
    # could leak the token into a log.
    assert 'echo "$1"' not in script
    assert "printf '%s\\n' \"$1\"" not in script
    assert script.count("$1") == 1


def test_the_askpass_script_is_root_owned_and_agent_executable(monkeypatch, tmp_path) -> None:
    """0555 root-owned: the agent user (who git runs as) can execute it, but
    neither the agent nor the bridge user can read or modify what it does."""
    order: list[tuple[str, str]] = []

    class Recorder:
        def add_local_file(self, _source: str, remote_path: str, **_kwargs: object) -> "Recorder":
            order.append(("file", remote_path))
            return self

        def run_commands(self, *commands: str) -> "Recorder":
            for command in commands:
                order.append(("run", command))
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: Recorder())
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)

    images.base_image(bridge_bundle, supervisor_bundle)

    assert ("file", images.ASKPASS_PATH) in order
    assert (
        "run",
        f"chown root:root {images.SUPERVISOR_BUNDLE_PATH} {images.ASKPASS_PATH}",
    ) in order
    assert ("run", f"chmod 0555 {images.ASKPASS_PATH}") in order


def test_the_workspace_is_owned_by_the_bridge_user_at_build(monkeypatch, tmp_path) -> None:
    """The bridge clones into `/workspace` at build time, so the image chowns it
    to the bridge user; the supervisor chowns it to the agent user at runtime
    before starting OpenCode."""
    commands: list[str] = []

    class Recorder:
        def add_local_file(self, *_args: object, **_kwargs: object) -> "Recorder":
            return self

        def run_commands(self, *cmds: str) -> "Recorder":
            commands.extend(cmds)
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: Recorder())
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)

    images.base_image(bridge_bundle, supervisor_bundle)

    assert f"chown {images.BRIDGE_UID}:{images.BRIDGE_UID} {images.AGENT_WORKDIR}" in commands
    assert f"chown {images.AGENT_UID}:{images.AGENT_UID} {images.AGENT_WORKDIR}" not in commands


class _LayerRecorder:
    """Each `run_commands` call is one image layer; each `add_local_file` a file layer."""

    def __init__(self) -> None:
        self.layers: list[tuple[str, tuple[str, ...]]] = []

    def run_commands(self, *commands: str) -> "_LayerRecorder":
        self.layers.append(("run", commands))
        return self

    def add_local_file(self, _source: str, remote_path: str, **_kwargs: object) -> "_LayerRecorder":
        self.layers.append(("file", (remote_path,)))
        return self

    def __getattr__(self, _name: str):
        return lambda *_args, **_kwargs: self


def _layers(
    monkeypatch, tmp_path, harnesses: tuple[str, ...] | None = None
) -> list[tuple[str, tuple[str, ...]]]:
    recorder = _LayerRecorder()
    monkeypatch.setattr(images.modal.Image, "debian_slim", lambda **_kwargs: recorder)
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    images.base_image(bridge_bundle, supervisor_bundle, harnesses)
    return recorder.layers


@pytest.mark.parametrize(
    "setting",
    [None, "claude", "antigravity", "all"],
)
def test_each_installed_harness_has_its_own_layer_between_opencodes_and_the_bundles(
    monkeypatch, tmp_path, setting: str | None
) -> None:
    """The OpenCode, Node, and pnpm layer first, then one layer per installed
    harness, then the bridge's files. Modal caches a layer by its commands and
    everything before it, so a Codex bump never rebuilds OpenCode's layer, and
    the open-source layers come first, so naming a proprietary harness never
    rebuilds them."""
    if setting is not None:
        monkeypatch.setenv(images.SANDBOX_HARNESSES_ENV_KEY, setting)
    installed = images.installed_harnesses()
    layers = _layers(monkeypatch, tmp_path)
    runs = [commands for kind, commands in layers if kind == "run"]
    base = runs[0]
    assert any(images.OPENCODE_URL in command for command in base)
    assert set(images.NODE_INSTALL_COMMANDS) <= set(base)
    assert images.PNPM_INSTALL_COMMAND in base
    assert base[-1] == images.RUNTIME_OWNERSHIP_CHECK
    # Nothing of any harness but OpenCode is in the base layer.
    assert not any(images.CODEX_INSTALL_DIR in command for command in base)
    assert images.AGENT_CODEX_HOME_COMMAND not in base

    assert [harness for harness, _ in images.HARNESS_LAYERS] == [
        "codex",
        "pi",
        "claude",
        "antigravity",
    ]
    # The harness layers come straight after the base layer, each preceded only
    # by its own files (Pi's lockfile), and before the bridge's files land.
    expected: list[tuple[str, tuple[str, ...]]] = []
    for harness, commands in images.HARNESS_LAYERS:
        if harness not in installed:
            continue
        expected.extend(("file", (remote,)) for _, remote in images.harness_layer_files(harness))
        expected.append(("run", commands))
    assert layers[1 : 1 + len(expected)] == expected
    assert ("file", (f"{images.PI_INSTALL_DIR}/package-lock.json",)) in expected
    # Then the browser's layer, its lockfile first, then the bridge's files.
    browser = [("file", (remote,)) for _, remote in images.browser_layer_files()]
    browser.append(("run", images.browser_layer_commands(images.CHROME_HEADLESS_SHELL_SHA256)))
    after = 1 + len(expected)
    assert layers[after : after + len(browser)] == browser
    assert layers[after + len(browser)] == ("file", (images.BRIDGE_BUNDLE_PATH,))
    # The last step checks ownership over exactly the installed directories.
    assert layers[-1][1][-1] == images.image_ownership_check(installed)


def test_the_default_image_installs_the_open_source_harnesses_only(monkeypatch, tmp_path) -> None:
    """With no setting, the image carries OpenCode, Codex, and Pi, and nothing
    of Claude Code or Antigravity: no download, no directory."""
    assert images.installed_harnesses() == ("opencode", "codex", "pi")
    commands = [c for kind, run in _layers(monkeypatch, tmp_path) if kind == "run" for c in run]
    assert any(images.CODEX_PACKAGE_URL in c for c in commands)
    assert any(c.startswith(f"cd {images.PI_INSTALL_DIR} && npm ci") for c in commands)
    for absent in (
        images.CLAUDE_PACKAGE_URL,
        images.ANTIGRAVITY_URL,
        images.CLAUDE_INSTALL_DIR,
        images.ANTIGRAVITY_INSTALL_DIR,
    ):
        assert not any(absent in c for c in commands), absent


@pytest.mark.parametrize(
    ("setting", "installed"),
    [
        (None, ("opencode", "codex", "pi")),
        ("", ("opencode", "codex", "pi")),
        (" , ", ("opencode", "codex", "pi")),
        ("claude", ("opencode", "codex", "pi", "claude")),
        ("antigravity,claude", ("opencode", "codex", "pi", "claude", "antigravity")),
        (" Antigravity , pi ", ("opencode", "codex", "pi", "antigravity")),
        ("codex,pi,opencode", ("opencode", "codex", "pi")),
        ("all", ("opencode", "codex", "pi", "claude", "antigravity")),
        ("ALL", ("opencode", "codex", "pi", "claude", "antigravity")),
    ],
)
def test_the_setting_names_the_installed_harnesses(
    setting: str | None, installed: tuple[str, ...]
) -> None:
    assert images.parse_sandbox_harnesses(setting) == installed


@pytest.mark.parametrize(
    ("setting", "message"),
    [
        (
            "cursor",
            "ONCUE_SANDBOX_HARNESSES names an unknown harness: cursor. Name any of "
            "claude, antigravity, or `all`; opencode, codex, pi are always installed.",
        ),
        ("claude,gemini,aider", "ONCUE_SANDBOX_HARNESSES names an unknown harness: aider, gemini."),
        ("all,claude", "ONCUE_SANDBOX_HARNESSES is `all` or a list of harnesses, not both"),
    ],
)
def test_an_unknown_harness_is_refused(setting: str, message: str) -> None:
    with pytest.raises(ControllerError) as raised:
        images.parse_sandbox_harnesses(setting)
    assert raised.value.category == "configuration"
    assert raised.value.retryable is False
    assert message in raised.value.message


def test_an_unknown_harness_fails_the_image_build_and_the_deploy(monkeypatch, tmp_path) -> None:
    """`base_image` (the build) and `controller_image` (run by `modal deploy`)
    both read the setting first, so a typo builds and deploys nothing."""
    monkeypatch.setenv(images.SANDBOX_HARNESSES_ENV_KEY, "claud")
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    with pytest.raises(ControllerError) as built:
        images.base_image(bridge_bundle, supervisor_bundle)
    assert "unknown harness: claud." in built.value.message
    with pytest.raises(ControllerError) as deployed:
        images.controller_image(base=_LayerRecorder())
    assert "unknown harness: claud." in deployed.value.message


@pytest.mark.parametrize(
    ("setting", "baked"),
    [(None, ""), ("antigravity,claude", "claude,antigravity"), ("all", "claude,antigravity")],
)
def test_the_deploy_bakes_the_setting_into_the_controllers_environment(
    monkeypatch, setting: str | None, baked: str
) -> None:
    """The deployed controller has no checkout and no deploying shell, so the
    deploy sets the canonical value in its image's environment, and that value
    names the same set again."""
    if setting is not None:
        monkeypatch.setenv(images.SANDBOX_HARNESSES_ENV_KEY, setting)
    seen: list[dict[str, str]] = []

    class Recorder(_LayerRecorder):
        def env(self, values: dict[str, str]) -> "Recorder":
            seen.append(values)
            return self

    images.controller_image(base=Recorder())
    assert seen == [{images.SANDBOX_HARNESSES_ENV_KEY: baked}]
    assert images.parse_sandbox_harnesses(baked) == images.installed_harnesses()


def test_the_image_version_differs_for_each_harness_set(monkeypatch, tmp_path) -> None:
    """Two sets never share a version, so a workspace's prepared image is never
    taken for another set's, and the same set always gives the same one."""
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    monkeypatch.setattr(images, "DEPLOYED_BRIDGE_BUNDLE", bridge_bundle)
    monkeypatch.setattr(images, "DEPLOYED_SUPERVISOR_BUNDLE", supervisor_bundle)
    versions = {}
    for setting in ("", "claude", "antigravity", "claude,antigravity"):
        monkeypatch.setenv(images.SANDBOX_HARNESSES_ENV_KEY, setting)
        versions[setting] = images.image_version()
    assert len(set(versions.values())) == len(versions)
    monkeypatch.setenv(images.SANDBOX_HARNESSES_ENV_KEY, "antigravity , claude")
    assert images.image_version() == versions["claude,antigravity"]
    monkeypatch.delenv(images.SANDBOX_HARNESSES_ENV_KEY)
    assert images.image_version() == versions[""]


def test_the_harness_ids_are_the_catalogs() -> None:
    """The setting's names are the catalog's ids, in its order, and the
    always-installed ones are the catalog's `installedByDefault`."""
    assert list(images.ALL_HARNESSES) == harness_ids()
    by_default = []
    for harness in harness_ids():
        found = re.search(
            r"^  installedByDefault: (true|false),$", harness_definition(harness), re.MULTILINE
        )
        assert found is not None, harness
        if found.group(1) == "true":
            by_default.append(harness)
    assert tuple(by_default) == images.ALWAYS_INSTALLED_HARNESSES
    assert set(images.HARNESS_INSTALL_DIR_OF) == {harness for harness, _ in images.HARNESS_LAYERS}


def test_no_harness_layer_alters_a_vendors_binary() -> None:
    """The layers download, check, unpack, and install the vendor's published
    artifact as it is: nothing strips, patches, or rewrites one."""
    altering = re.compile(r"(^|[\s;&|])(strip|patchelf|upx|objcopy|sed|perl|dd)(\s|$)")
    for _, commands in images.HARNESS_LAYERS:
        for command in commands:
            assert altering.search(command) is None, command


def test_the_codex_layer_is_the_whole_codex_install_and_checks_its_own_ownership() -> None:
    """Codex's layer creates the agent's `CODEX_HOME`, installs the pinned
    package, and fails the build unless `/opt/codex` and `/usr/local` are
    root's and writable by nobody else; the image's last step repeats the
    check over every harness directory."""
    codex = dict(images.HARNESS_LAYERS)["codex"]
    assert codex[0] == images.AGENT_CODEX_HOME_COMMAND
    assert codex[1:-1] == images.CODEX_INSTALL_COMMANDS
    check = codex[-1]
    assert check == images.ownership_check(*images.RUNTIME_ROOTS, images.CODEX_INSTALL_DIR)
    assert f" {images.CODEX_INSTALL_DIR} ! -type l" in check
    assert images.HARNESS_INSTALL_DIR_OF["codex"] == images.CODEX_INSTALL_DIR
    default_check = images.image_ownership_check(images.installed_harnesses())
    assert images.CODEX_INSTALL_DIR in default_check
    assert default_check.startswith(
        '[ -z "$(find /usr/local/bin /usr/local/lib /usr/local/include '
    )


def test_the_runtime_catalog_says_in_image_for_exactly_the_harnesses_installable() -> None:
    """The Worker refuses a harness whose catalog entry is not `inImage`, so the
    flag must name OpenCode (the base layer) and each `HARNESS_LAYERS` row,
    and nothing else, whichever of them an operator installs."""
    entries = []
    for harness in harness_ids():
        found = re.search(r"^  inImage: (true|false),$", harness_definition(harness), re.MULTILINE)
        assert found is not None, harness
        entries.append((harness, found.group(1)))
    assert [harness for harness, _ in entries] == list(images.ALL_HARNESSES)
    in_image = {harness for harness, flag in entries if flag == "true"}
    assert in_image == {"opencode", *(harness for harness, _ in images.HARNESS_LAYERS)}


def test_antigravity_is_installed_from_its_pinned_tarball_roots() -> None:
    """Antigravity's layer checks the tarball's size and the SHA-512 its
    installer's manifest published before unpacking, installs its one binary
    root's at the definition's path, and fails unless it reports the pinned
    version; its definition says it is in the image."""
    definition = harness_definition("antigravity")
    assert re.search(r"^  inImage: true,$", definition, re.MULTILINE)
    assert f'  pinnedVersion: "{images.ANTIGRAVITY_VERSION}",' in definition
    assert f'binary: "{images.ANTIGRAVITY_BIN_PATH}",' in definition
    commands = dict(images.HARNESS_LAYERS)["antigravity"]
    assert commands == images.ANTIGRAVITY_LAYER_COMMANDS
    assert commands[0] == f"curl -fsSL -o /tmp/agy.tar.gz {images.ANTIGRAVITY_URL}"
    assert images.ANTIGRAVITY_URL.startswith(
        "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.23-"
    )
    assert commands[1] == '[ "$(stat -c%s /tmp/agy.tar.gz)" = "105384468" ]'
    assert len(images.ANTIGRAVITY_SHA512) == 128
    assert commands[2] == f"echo '{images.ANTIGRAVITY_SHA512}  /tmp/agy.tar.gz' | sha512sum -c -"
    assert (
        "install -D -o root -g root -m 0755 /tmp/agy/antigravity /opt/antigravity/bin/agy"
        in commands
    )
    run = next(c for c in commands if c.startswith("env -i "))
    assert "AGY_CLI_DISABLE_AUTO_UPDATE=true" in run
    assert run.endswith('/opt/antigravity/bin/agy --version | grep -qF "1.5.23"')
    assert commands[-1] == images.ownership_check(*images.RUNTIME_ROOTS, "/opt/antigravity")
    assert "/opt/antigravity" in images.image_ownership_check(images.ALL_HARNESSES)
    assert "/opt/antigravity" not in images.image_ownership_check(images.installed_harnesses())


def test_claude_code_is_the_pinned_native_binary_installed_roots() -> None:
    """Claude Code arrives as the exact npm tarball the registry's sha512 names
    (the Agent SDK's linux-x64 package, glibc), unpacked root-owned, and the
    build fails unless it reports the pinned version. Its layer checks its own
    ownership, and the bridge's supervisor names the same binary path."""
    claude = dict(images.HARNESS_LAYERS)["claude"]
    assert claude[:-1] == images.CLAUDE_INSTALL_COMMANDS
    assert claude[-1] == images.ownership_check(*images.RUNTIME_ROOTS, images.CLAUDE_INSTALL_DIR)
    assert len(images.CLAUDE_PACKAGE_SHA512) == 128
    assert images.CLAUDE_PACKAGE_URL.endswith(
        f"claude-agent-sdk-linux-x64-{images.CLAUDE_SDK_VERSION}.tgz"
    )
    commands = images.CLAUDE_INSTALL_COMMANDS
    assert commands[1] == f"echo '{images.CLAUDE_PACKAGE_SHA512}  /tmp/claude.tgz' | sha512sum -c -"
    assert f"chown -R root:root {images.CLAUDE_INSTALL_DIR}" in commands
    assert commands[-1].endswith(f'| grep -qF "{images.CLAUDE_VERSION}"')
    assert images.HARNESS_INSTALL_DIR_OF["claude"] == images.CLAUDE_INSTALL_DIR
    definition = harness_definition("claude")
    assert f'binary: "{images.CLAUDE_BIN_PATH}",' in definition
    assert f'pinnedVersion: "{images.CLAUDE_VERSION}"' in definition


def test_pi_is_installed_from_its_lockfile_with_scripts_off() -> None:
    """Pi's every package is pinned by the committed lockfile's integrity, from
    npm's registry, installed by `npm ci` with install scripts off, root-owned,
    and the build fails unless Pi reports the pinned version."""
    pi = dict(images.HARNESS_LAYERS)["pi"]
    assert pi[:-1] == images.PI_INSTALL_COMMANDS
    assert pi[-1] == images.ownership_check(*images.RUNTIME_ROOTS, images.PI_INSTALL_DIR)
    install = images.PI_INSTALL_COMMANDS[0]
    assert "npm ci" in install and "--ignore-scripts" in install and "--omit=dev" in install
    assert f"chown -R root:root {images.PI_INSTALL_DIR}" in images.PI_INSTALL_COMMANDS
    assert any(
        f'= "{images.PI_VERSION}" ]' in command for command in images.PI_INSTALL_COMMANDS
    )
    files = images.harness_layer_files("pi")
    assert [remote for _, remote in files] == [
        f"{images.PI_INSTALL_DIR}/package.json",
        f"{images.PI_INSTALL_DIR}/package-lock.json",
    ]
    assert images.harness_layer_files("codex") == ()
    lock = json.loads((images.REPOSITORY_PI_LOCK_DIR / "package-lock.json").read_text())
    manifest = json.loads((images.REPOSITORY_PI_LOCK_DIR / "package.json").read_text())
    assert manifest["dependencies"] == {"@earendil-works/pi-coding-agent": images.PI_VERSION}
    packages = {path: entry for path, entry in lock["packages"].items() if path}
    assert packages["node_modules/@earendil-works/pi-coding-agent"]["version"] == images.PI_VERSION
    for path, entry in packages.items():
        assert entry["resolved"].startswith("https://registry.npmjs.org/"), path
        assert entry["integrity"].startswith("sha512-"), path
    assert f'binary: "{images.PI_BIN_PATH}",' in harness_definition("pi")
    protocol = (
        Path(__file__).resolve().parents[2] / "bridge" / "src" / "supervisor-protocol.ts"
    ).read_text()
    assert f'export const PI_EXTENSION_PATH = "{images.PI_EXTENSION_PATH}";' in protocol


def test_the_pi_extension_lands_beside_the_runtime_host_read_only(monkeypatch, tmp_path) -> None:
    """Pi loads OnCue's extension into itself, so it is root's and 0444 in the
    runtime host's root-owned directory, and the controller image ships it."""
    layers = _layers(monkeypatch, tmp_path)
    assert ("file", (images.PI_EXTENSION_PATH,)) in layers
    last = [commands for kind, commands in layers if kind == "run"][-1]
    assert (
        f"chown root:root {images.RUNTIME_HOST_DIR} {images.RUNTIME_HOST_PATH} "
        f"{images.PI_EXTENSION_PATH} {images.TERMINAL_HOST_PATH} {images.BROWSER_HOST_PATH}"
    ) in last
    assert (
        f"chmod 0444 {images.RUNTIME_HOST_PATH} {images.PI_EXTENSION_PATH} "
        f"{images.TERMINAL_HOST_PATH} {images.BROWSER_HOST_PATH}"
    ) in last


def test_a_missing_pi_extension_names_the_bridge_build(tmp_path) -> None:
    bundle(tmp_path, "runtime-host.mjs")
    bridge, supervisor = bundle(tmp_path, "bridge.mjs"), bundle(tmp_path, "supervisor.mjs")
    with pytest.raises(ControllerError) as raised:
        images.base_image(bridge, supervisor)
    assert "Pi extension" in raised.value.message

def test_script_files_are_named_by_their_content(monkeypatch, tmp_path) -> None:
    """Two requests building the image at once must never read a half-written
    script, and a path holds only its own content."""
    monkeypatch.setattr(images.tempfile, "gettempdir", lambda: str(tmp_path))

    first = images._script_file("stem", "one")
    second = images._script_file("stem", "two")

    assert first != second
    assert Path(first).read_text() == "one"
    assert Path(second).read_text() == "two"
    # Only the two named files remain: each write renamed its staging file away.
    assert sorted(path.name for path in tmp_path.iterdir()) == sorted(
        [Path(first).name, Path(second).name]
    )


def test_an_existing_script_file_is_reused(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(images.tempfile, "gettempdir", lambda: str(tmp_path))
    path = Path(images._script_file("stem", "same"))
    before = path.stat().st_mtime_ns

    again = images._script_file("stem", "same")

    assert again == str(path)
    assert path.stat().st_mtime_ns == before


def test_a_tampered_script_file_is_rewritten(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(images.tempfile, "gettempdir", lambda: str(tmp_path))
    path = Path(images._script_file("stem", "content"))
    path.write_text("something else")

    images._script_file("stem", "content")

    assert path.read_text() == "content"


def test_concurrent_writers_of_one_script_all_see_the_whole_script(monkeypatch, tmp_path) -> None:
    import threading

    monkeypatch.setattr(images.tempfile, "gettempdir", lambda: str(tmp_path))
    content = "x" * 200_000
    seen: list[str] = []

    def write() -> None:
        seen.append(Path(images._script_file("stem", content)).read_text())

    threads = [threading.Thread(target=write) for _ in range(16)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert seen == [content] * 16
    assert len(list(tmp_path.iterdir())) == 1


def test_the_entrypoint_and_askpass_files_hold_their_scripts() -> None:
    assert Path(images._entrypoint_file()).read_text() == images.ENTRYPOINT_SCRIPT
    assert Path(images._askpass_file()).read_text() == images.ASKPASS_SCRIPT


def test_the_image_version_follows_the_bundles(monkeypatch, tmp_path) -> None:
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    monkeypatch.setattr(images, "DEPLOYED_BRIDGE_BUNDLE", bridge_bundle)
    monkeypatch.setattr(images, "DEPLOYED_SUPERVISOR_BUNDLE", supervisor_bundle)

    first = images.image_version()
    again = images.image_version()
    Path(bridge_bundle).write_text("console.log('a different bridge')")
    changed = images.image_version()

    assert first == again
    assert changed != first
    assert len(first) == 20


def test_an_unchanged_image_version_is_not_read_again(monkeypatch, tmp_path) -> None:
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    monkeypatch.setattr(images, "DEPLOYED_BRIDGE_BUNDLE", bridge_bundle)
    monkeypatch.setattr(images, "DEPLOYED_SUPERVISOR_BUNDLE", supervisor_bundle)
    images.image_version()
    reads: list[Path] = []
    original = Path.read_bytes

    def counting(self: Path) -> bytes:
        reads.append(self)
        return original(self)

    monkeypatch.setattr(Path, "read_bytes", counting)

    images.image_version()

    assert reads == []


def test_postgres_and_redis_are_installed_but_nothing_starts_them_in_the_image() -> None:
    """A repository asks for them (record 08); the supervisor starts one on
    request, so the image only installs the packages."""
    assert "postgresql" in images._APT_PACKAGES
    assert "redis-server" in images._APT_PACKAGES
    assert "redis-server" not in images.ENTRYPOINT_SCRIPT
    assert "postgres" not in images.ENTRYPOINT_SCRIPT


def test_the_terminal_host_lands_read_only_beside_the_runtime_host(monkeypatch, tmp_path) -> None:
    """The supervisor's `start_terminal` runs this file as the agent, so it is
    root's and 0444 in root's directory, checked at build with the Python and
    shell it needs, and named the same on both sides of the boundary."""
    layers = _layers(monkeypatch, tmp_path)
    assert ("file", (images.TERMINAL_HOST_PATH,)) in layers
    last = [commands for kind, commands in layers if kind == "run"][-1]
    assert images.TERMINAL_HOST_CHECK in last
    assert last.index(images.TERMINAL_HOST_CHECK) < last.index(
        images.image_ownership_check(images.installed_harnesses())
    )
    assert images.TERMINAL_HOST_PATH.startswith("/usr/local/lib/oncue/")
    assert Path(images.REPOSITORY_TERMINAL_HOST).is_file()
    assert images.terminal_host_path() == images.REPOSITORY_TERMINAL_HOST
    protocol = (
        Path(__file__).resolve().parents[2] / "bridge" / "src" / "supervisor-protocol.ts"
    ).read_text()
    assert f'export const TERMINAL_HOST_PATH = "{images.TERMINAL_HOST_PATH}";' in protocol
    assert f'export const PYTHON_BINARY = "{images.TERMINAL_PYTHON_PATH}";' in protocol


def test_the_terminal_host_resolves_the_deployed_copy_first(monkeypatch, tmp_path) -> None:
    deployed = tmp_path / "terminal-host.py"
    deployed.write_text("")
    monkeypatch.setattr(images, "DEPLOYED_TERMINAL_HOST", str(deployed))
    assert images.terminal_host_path() == str(deployed)


def test_the_terminal_needs_ps_and_a_pager() -> None:
    assert "procps" in images._APT_PACKAGES
    assert "less" in images._APT_PACKAGES


def test_the_image_version_covers_the_terminal_host(monkeypatch, tmp_path) -> None:
    """A change to the host's source names a new image."""
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    monkeypatch.setattr(images, "DEPLOYED_BRIDGE_BUNDLE", bridge_bundle)
    monkeypatch.setattr(images, "DEPLOYED_SUPERVISOR_BUNDLE", supervisor_bundle)
    host = tmp_path / "terminal-host.py"
    host.write_text("one")
    monkeypatch.setattr(images, "DEPLOYED_TERMINAL_HOST", str(host))
    before = images.image_version()
    host.write_text("two, longer")
    assert images.image_version() != before


def test_the_browser_runs_as_a_third_user_whose_home_only_it_can_open() -> None:
    """The browser's profile and downloads must be out of the agent's reach,
    and the agent's tree out of the browser's, so it is neither user. The
    bridge's supervisor names the same uid, home, host, and shell."""
    layer = images.browser_layer_commands(None)
    assert layer[0] == (
        f"useradd --uid {images.BROWSER_UID} --create-home --shell /usr/sbin/nologin oncue-browser"
    )
    assert layer[1] == (
        f"install -d -m 0700 -o {images.BROWSER_UID} -g {images.BROWSER_UID} {images.BROWSER_HOME}"
    )
    assert len({images.BRIDGE_UID, images.AGENT_UID, images.BROWSER_UID}) == 3
    assert images.BROWSER_HOST_PATH.startswith(f"{images.RUNTIME_HOST_DIR}/")
    protocol = (
        Path(__file__).resolve().parents[2] / "bridge" / "src" / "supervisor-protocol.ts"
    ).read_text()
    assert f"export const BROWSER_UID = {images.BROWSER_UID};" in protocol
    assert f'export const BROWSER_HOME = "{images.BROWSER_HOME}";' in protocol
    assert f'export const BROWSER_HOST_PATH = "{images.BROWSER_HOST_PATH}";' in protocol
    assert f'export const BROWSER_EXECUTABLE = "{images.BROWSER_EXECUTABLE}";' in protocol


def test_playwright_core_is_installed_from_its_lockfile_with_scripts_off() -> None:
    """Install scripts off, so playwright-core downloads no browser of its own,
    every package pinned by the committed lockfile's integrity, and the same
    version the bridge is built and tested against."""
    layer = images.browser_layer_commands(None)
    install = next(command for command in layer if "npm ci" in command)
    assert install.startswith(f"cd {images.RUNTIME_HOST_DIR} && ")
    assert "--ignore-scripts" in install and "--omit=dev" in install
    version_check = layer[layer.index(install) + 1]
    assert f'= "{images.PLAYWRIGHT_VERSION}" ]' in version_check
    assert [remote for _, remote in images.browser_layer_files()] == [
        f"{images.RUNTIME_HOST_DIR}/package.json",
        f"{images.RUNTIME_HOST_DIR}/package-lock.json",
    ]
    lock = json.loads((images.REPOSITORY_PLAYWRIGHT_LOCK_DIR / "package-lock.json").read_text())
    manifest = json.loads((images.REPOSITORY_PLAYWRIGHT_LOCK_DIR / "package.json").read_text())
    assert manifest["dependencies"] == {"playwright-core": images.PLAYWRIGHT_VERSION}
    packages = {path: entry for path, entry in lock["packages"].items() if path}
    assert list(packages) == ["node_modules/playwright-core"]
    entry = packages["node_modules/playwright-core"]
    assert entry["version"] == images.PLAYWRIGHT_VERSION
    assert entry["resolved"].startswith("https://registry.npmjs.org/")
    assert entry["integrity"].startswith("sha512-")
    bridge = json.loads(
        (Path(__file__).resolve().parents[2] / "bridge" / "package.json").read_text()
    )
    assert bridge["devDependencies"]["playwright-core"] == images.PLAYWRIGHT_VERSION


def test_the_headless_shell_is_pinned_and_installed() -> None:
    assert images.CHROME_HEADLESS_SHELL_SHA256 == (
        "18352d22cb0cdf520cbff2ad8c41391f0e02a72886cb53b0fde4bdfc4bd075d6"
    )
    assert images.CHROME_HEADLESS_SHELL_SIZE_BYTES == 131998580
    assert images.BROWSER_INSTALL_DIR in images.image_ownership_check(images.installed_harnesses())


def test_the_headless_shell_is_left_out_without_a_checksum() -> None:
    """Without a checksum nothing is downloaded, the image has no shell, and
    the bridge offers no browser tools; the ownership check then covers only
    `/usr/local`, since `find` fails on a missing directory."""
    layer = images.browser_layer_commands(None)
    assert not any(images.CHROME_HEADLESS_SHELL_URL in command for command in layer)
    assert layer[-1] == images.ownership_check(*images.RUNTIME_ROOTS)
    assert images.browser_install_dirs(None) == ()


def test_a_recorded_checksum_installs_the_pinned_shell_roots_and_checks_it() -> None:
    sha = "a" * 64
    layer = images.browser_layer_commands(sha)
    shell = images.browser_shell_commands(sha)
    assert shell and all(command in layer for command in shell)
    assert shell[0].endswith(images.CHROME_HEADLESS_SHELL_URL)
    assert shell[1] == (
        f'[ "$(stat -c%s /tmp/chrome-headless-shell.zip)" = '
        f'"{images.CHROME_HEADLESS_SHELL_SIZE_BYTES}" ]'
    )
    assert shell[2] == f"echo '{sha}  /tmp/chrome-headless-shell.zip' | sha256sum -c -"
    assert f"chown -R root:root {images.BROWSER_INSTALL_DIR}" in shell
    assert f"chmod -R go-w {images.BROWSER_INSTALL_DIR}" in shell
    assert shell[-1] == (
        f'"{images.BROWSER_EXECUTABLE}" --version | '
        f'grep -qF "{images.CHROME_HEADLESS_SHELL_VERSION}"'
    )
    assert layer[-1] == images.ownership_check(*images.RUNTIME_ROOTS, images.BROWSER_INSTALL_DIR)
    assert images.browser_install_dirs(sha) == (images.BROWSER_INSTALL_DIR,)
    assert images.BROWSER_EXECUTABLE.startswith(f"{images.BROWSER_INSTALL_DIR}/")
    assert f"/{images.CHROME_HEADLESS_SHELL_VERSION}/" in images.CHROME_HEADLESS_SHELL_URL


def test_the_shell_is_the_one_playwright_core_names() -> None:
    """playwright-core drives one Chrome build; a different shell may not
    speak the protocol it expects."""
    root = Path(__file__).resolve().parents[3]
    found = sorted(root.glob("node_modules/.pnpm/playwright-core@*/node_modules/playwright-core/browsers.json"))
    pinned = [path for path in found if f"playwright-core@{images.PLAYWRIGHT_VERSION}/" in str(path)]
    if not pinned:
        pytest.skip("playwright-core is not installed in this checkout")
    browsers = json.loads(pinned[0].read_text())["browsers"]
    shell = next(entry for entry in browsers if entry["name"] == "chromium-headless-shell")
    assert shell["browserVersion"] == images.CHROME_HEADLESS_SHELL_VERSION


def test_the_browser_has_fonts_to_draw_with() -> None:
    layer = images.browser_layer_commands(None)
    install = next(command for command in layer if command.startswith("apt-get install"))
    for package in images.BROWSER_APT_PACKAGES:
        assert package in install
    assert "fonts-liberation" in images.BROWSER_APT_PACKAGES


def test_a_missing_browser_host_names_the_bridge_build(tmp_path) -> None:
    bundle(tmp_path, "runtime-host.mjs")
    bundle(tmp_path, "pi-extension.mjs")
    bridge, supervisor = bundle(tmp_path, "bridge.mjs"), bundle(tmp_path, "supervisor.mjs")
    with pytest.raises(ControllerError) as raised:
        images.base_image(bridge, supervisor)
    assert "browser host" in raised.value.message


def test_the_browser_host_lands_beside_the_runtime_host_read_only(monkeypatch, tmp_path) -> None:
    layers = _layers(monkeypatch, tmp_path)
    assert ("file", (images.BROWSER_HOST_PATH,)) in layers
    last = [commands for kind, commands in layers if kind == "run"][-1]
    assert any(
        command.startswith("chmod 0444 ") and command.endswith(images.BROWSER_HOST_PATH)
        for command in last
    )


def test_the_controller_image_carries_the_browser_host_and_its_lockfile() -> None:
    recorded: list[tuple[str, str]] = []

    class Recorder:
        def add_local_file(self, source: str, remote_path: str, **_kwargs: object) -> "Recorder":
            recorded.append((source, remote_path))
            return self

        def __getattr__(self, _name: str):
            return lambda *_args, **_kwargs: self

    images.controller_image(base=Recorder())
    assert (
        images.REPOSITORY_BROWSER_HOST_BUNDLE,
        images.DEPLOYED_BROWSER_HOST_BUNDLE,
    ) in recorded
    for name in images.PLAYWRIGHT_LOCK_FILES:
        assert (
            str(images.REPOSITORY_PLAYWRIGHT_LOCK_DIR / name),
            str(images.DEPLOYED_PLAYWRIGHT_LOCK_DIR / name),
        ) in recorded
    assert Path(images.DEPLOYED_BROWSER_HOST_BUNDLE).parent == Path(
        images.DEPLOYED_SUPERVISOR_BUNDLE
    ).parent


def test_playwrights_lockfile_is_found_deployed_first_then_in_the_checkout(
    monkeypatch, tmp_path
) -> None:
    deployed = tmp_path / "deployed"
    deployed.mkdir()
    monkeypatch.setattr(images, "DEPLOYED_PLAYWRIGHT_LOCK_DIR", deployed)
    assert images.playwright_lock_dir() == images.REPOSITORY_PLAYWRIGHT_LOCK_DIR
    for name in images.PLAYWRIGHT_LOCK_FILES:
        (deployed / name).write_text("{}")
    assert images.playwright_lock_dir() == deployed
    monkeypatch.setattr(images, "DEPLOYED_PLAYWRIGHT_LOCK_DIR", tmp_path / "none")
    monkeypatch.setattr(images, "REPOSITORY_PLAYWRIGHT_LOCK_DIR", tmp_path / "none")
    with pytest.raises(ControllerError) as raised:
        images.playwright_lock_dir()
    assert raised.value.category == "image_preparation"
    assert "playwright" in raised.value.message


def test_the_image_version_follows_the_browser_host(monkeypatch, tmp_path) -> None:
    bridge_bundle, supervisor_bundle = image_bundles(tmp_path)
    monkeypatch.setattr(images, "DEPLOYED_BRIDGE_BUNDLE", bridge_bundle)
    monkeypatch.setattr(images, "DEPLOYED_SUPERVISOR_BUNDLE", supervisor_bundle)
    first = images.image_version()
    (tmp_path / "browser-host.mjs").write_text("console.log('a different host')")
    assert images.image_version() != first
