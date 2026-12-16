"""Exercise the installer's Compose lifecycle with a local image and loopback HTTP."""

import argparse
import contextlib
import http.client
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

SERVER = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVER))
from installer import containers


CENTER = "wss://center.example.test/ws"
NODE = "wss://node.example.test/ws"
CADDYFILE = """{
    admin off
    auto_https off
}
http://:8080 {
    reverse_proxy 127.0.0.1:8765
}
"""


def check_caddy():
    for host in ("192.0.2.7", "2001:db8::2", "node.example.test"):
        # Validate exactly the rendered configuration without contacting a CA.
        config = containers.caddyfile(host, "ops@example.org")
        result = subprocess.run([
            *containers.DOCKER, "run", "--rm", "--network", "none", "-i", containers.IMAGE,
            "caddy", "adapt", "--config", "-", "--adapter", "caddyfile", "--validate",
        ], input=config, text=True, stdout=subprocess.PIPE, check=True)
        issuer = json.loads(result.stdout)["apps"]["tls"]["automation"]["policies"][0]["issuers"][0]
        assert issuer["module"] == "acme"
        assert issuer.get("profile") == ("shortlived" if host != "node.example.test" else None)


def output(stack, *args):
    return stack.run(*args, text=True, stdout=subprocess.PIPE).stdout.strip()


def volumes(project):
    return set(subprocess.check_output([
        *containers.DOCKER, "volume", "ls", "-q",
        "--filter", f"label=com.docker.compose.project={project}",
    ], text=True).splitlines())


def switch(app, binary, version):
    release = app / version
    release.mkdir()
    for source in [binary, SERVER / "register-node.sh"]:
        target = release / source.name
        shutil.copyfile(source, target)
        target.chmod(0o755)
    link = app / ".next"
    link.symlink_to(release)
    link.replace(app / "current")


def request(port, path, body=None):
    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as conn:
        conn.request("GET" if body is None else "POST", path, body)
        response = conn.getresponse()
        return response.status, response.read()


def check_stack(stack, center):
    address, port = output(stack, "port", "caddy", "8080").rsplit(":", 1)
    assert address == "127.0.0.1" and int(port) > 0
    deadline = time.monotonic() + 15
    while True:
        try:
            if request(port, "/healthz") == (204, b""):
                break
        except (OSError, http.client.HTTPException):
            pass
        if time.monotonic() >= deadline:
            raise RuntimeError("Local Caddy did not forward /healthz to the Rust service")
        time.sleep(0.2)
    stack.status()
    assert output(stack, "exec", "-T", "signal", "id", "-u") == "65532"
    # Production account traffic can never use this cleartext test Caddy.
    assert request(port, "/v1/account/me", "{}")[0] == (403 if center else 404)
    status, body = request(port, "/v1/nodes")
    if center:
        assert status == 200 and json.loads(body)["nodes"][0]["url"] == CENTER
    else:
        assert status == 404
    return port, output(stack, "exec", "-T", "signal", "stat", "-c", "%i", "/weavora-signald")


def exercise(app, binary, center):
    project = containers.new_project()
    stack = containers.Stack(app, {"project": project})
    credentials = app / "accounts.env" if center else None
    if credentials:
        credentials.write_text("# synthetic test configuration\n")
        credentials.chmod(0o640)
    spec = containers.spec(app, CENTER if center else None, credentials=credentials)
    spec["name"] = project
    if credentials:
        # CI is non-root and cannot chgrp to 65532. Match the test file group.
        spec["services"]["signal"]["group_add"] = [str(credentials.stat().st_gid)]
    for service in spec["services"].values():
        service["pull_policy"] = "never"
    spec["services"]["caddy"]["ports"] = ["127.0.0.1::8080"]
    (app / "Caddyfile").write_text(CADDYFILE)
    (app / "Caddyfile").chmod(0o644)
    stack.file.write_text(json.dumps(spec))
    switch(app, binary, "first")
    if volumes(project) or output(stack, "--profile", "*", "ps", "--all", "-q"):
        raise RuntimeError("Refusing to use an existing Compose project")
    try:
        stack.start()
        port, old_inode = check_stack(stack, center)
        if center:
            status, body = request(port, "/v1/register", NODE)
            assert status == 201
            application = json.loads(body)["id"]
        switch(app, binary, "second")
        stack.restart()
        _, inode = check_stack(stack, center)
        assert inode != old_inode, "Compose reused the old binary after switching current"
        if center:
            listing = output(stack, "exec", "-T", "signal", "/weavora-signald", "-registry", "/state", "list")
            assert [application, "pending", NODE] in [line.split() for line in listing.splitlines()]
        stack.down()
        if center:
            stack.start()
            check_stack(stack, center)
            listing = output(stack, "exec", "-T", "signal", "/weavora-signald", "-registry", "/state", "list")
            assert application in listing
            stack.down()
        assert not output(stack, "--profile", "*", "ps", "--all", "-q")
        assert volumes(project) == {f"{project}_{name}" for name in spec["volumes"]}
    except Exception:
        stack.logs()
        raise
    finally:
        # Only the test removes volumes. The installer's down() must retain them.
        stack.run("--profile", "*", "down", "--volumes")
    assert not volumes(project)
    print("Compose smoke test passed for", "center" if center else "node", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="path to a native Linux weavora-signald")
    args = parser.parse_args()
    containers.check_engine()
    subprocess.run([*containers.DOCKER, "image", "inspect", containers.IMAGE],
                   check=True, stdout=subprocess.DEVNULL)
    check_caddy()
    for center in (True, False):
        with tempfile.TemporaryDirectory(prefix="weavora-compose-") as directory:
            exercise(Path(directory), args.binary, center)
