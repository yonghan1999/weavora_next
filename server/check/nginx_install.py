"""Exercise an offline Docker signal backend, optionally behind real host Nginx."""

import argparse
from contextlib import closing
import http.client
import io
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from docker_install import NODE, containers, output, switch, volumes
import test_nginx


def docker(*args):
    return subprocess.check_output([*containers.DOCKER, *args], text=True).strip()


def backend_request(addr, path, body=None):
    with closing(http.client.HTTPConnection(addr, timeout=3)) as conn:
        conn.request("POST" if body else "GET", path, body, {"X-Forwarded-For": test_nginx.LOCAL})
        response = conn.getresponse()
        return response.status, response.read()


class DockerBackend:
    binary = None

    def start_backend(self, center, addr):
        project = containers.new_project()
        image = containers.local_image(project)
        stack = containers.Stack(self.root, {"project": project, "proxy": "host-nginx"})
        credentials = self.root / "settings.env" if center else None
        if credentials:
            credentials.write_text("WEAVORA_ACCOUNT_ORIGINS=https://test.example.org\n")
            # Synthetic test data, readable by the non-root container account.
            credentials.chmod(0o640)
        spec = containers.spec(self.root, test_nginx.PUBLIC if center else None, nginx=True,
                               credentials=credentials,
                               alias=test_nginx.ALIAS if center else None, project=project)
        spec["name"] = project
        if credentials:
            # CI is non-root and cannot chgrp to 65532. Match the test file group.
            spec["services"]["signal"]["group_add"] = [str(credentials.stat().st_gid)]
        services = spec["services"]
        self.assertNotIn("caddy", services)
        self.assertEqual("init" in services, not center)
        for service in services.values():
            self.assertNotIn("ports", service)
        signal = services["signal"]
        self.assertEqual(signal["image"], image)
        self.assertEqual(signal["pull_policy"], "never")
        self.assertEqual(signal["network_mode"], "host")
        self.assertEqual(signal["command"][:2], ["-listen", "127.0.0.1:8765"])
        # Exercise the generated spec on a fresh loopback port instead of reserving 8765.
        signal["command"][1] = addr
        stack.file.write_text(json.dumps(spec))
        switch(self.root, self.binary, "first")
        self.assertFalse(volumes(project))
        self.assertFalse(output(stack, "--profile", "*", "ps", "--all", "-q"))
        self.assertFalse(docker("image", "ls", "-q", image))
        self.addCleanup(self.remove_image, image)
        self.addCleanup(stack.run, "--profile", "*", "down", "--volumes")
        stack.start()
        self.addCleanup(self.check_stop, stack, project, center)
        first = self.check_running(stack, addr, center)
        if center:
            status, body = backend_request(addr, "/v1/register", NODE)
            self.assertEqual(status, 201)
            application = json.loads(body)["id"]
            self.admin(stack, "approve", application)
        switch(self.root, self.binary, "second")
        # A new container ID alone does not prove it mounted the new binary.
        # Mark only the private copy's timestamp, keeping release bytes intact.
        os.utime(self.root / "current/weavora-signald", (1, 1))
        stack.restart()
        second = self.check_running(stack, addr, center)
        self.assertNotEqual(first, second)
        archive = subprocess.check_output([*containers.DOCKER, "cp", f"{second}:/weavora-signald", "-"])
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            self.assertEqual(tar.next().mtime, 1)
        if center:
            self.check_approval(stack, application)
            self.check_stop(stack, project, center)
            # A preserved data volume must also survive a clean image cache.
            docker("image", "rm", image)
            stack.start()
            self.check_running(stack, addr, center)
            self.check_approval(stack, application)

    def check_running(self, stack, addr, center):
        deadline = time.monotonic() + 10
        while True:
            try:
                if backend_request(addr, "/healthz") == (204, b""):
                    break
            except (OSError, http.client.HTTPException):
                pass
            if time.monotonic() >= deadline:
                stack.logs()
                self.fail("Docker signal backend did not become healthy")
            time.sleep(0.1)
        stack.status()
        self.assertEqual(output(stack, "--profile", "*", "ps", "--all", "--services"), "signal")
        cid = output(stack, "ps", "-q", "signal")
        self.assertEqual(docker("inspect", "--format", "{{.Config.User}}", cid), "65532:65532")
        status, body = backend_request(addr, "/v1/nodes")
        self.assertEqual(status, 200 if center else 404)
        if center:
            self.assertNotIn("test.example.org", docker("inspect", "--format", "{{json .Config.Env}}", cid))
            with closing(http.client.HTTPConnection(addr, timeout=3)) as conn:
                headers = {"X-Forwarded-For": test_nginx.LOCAL, "X-Forwarded-Proto": "https",
                           "Origin": "https://test.example.org"}
                conn.request("OPTIONS", "/v1/account/me", headers=headers)
                self.assertEqual(conn.getresponse().status, 204)
            self.assertEqual([n["url"] for n in json.loads(body)["nodes"]],
                             [test_nginx.PUBLIC, test_nginx.ALIAS])
        return cid

    @staticmethod
    def admin(stack, *args):
        return output(stack, "exec", "-T", "signal", "/weavora-signald", "-registry", "/state", *args)

    def check_approval(self, stack, application):
        listing = self.admin(stack, "list")
        self.assertIn([application, "offline", NODE], [line.split() for line in listing.splitlines()])

    def check_stop(self, stack, project, center):
        stack.down()
        self.assertFalse(output(stack, "--profile", "*", "ps", "--all", "-q"))
        if center:
            self.assertEqual(volumes(project), {project + "_state"})

    @staticmethod
    def remove_image(image):
        if docker("image", "ls", "-q", image):
            docker("image", "rm", image)


class BackendTest(DockerBackend, unittest.TestCase):
    def exercise(self, center):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        with socket.socket() as sock:
            sock.bind((test_nginx.LOCAL, 0))
            addr = f"{test_nginx.LOCAL}:{sock.getsockname()[1]}"
        self.start_backend(center, addr)

    def test_offline_center(self):
        self.exercise(center=True)

    def test_offline_node(self):
        self.exercise(center=False)


class DockerNginxTest(DockerBackend, test_nginx.NginxTest):
    """Run the proxy and protocol assertions against the same offline Compose stack."""

    def setUp(self):
        if not self.binary or not self.nginx:
            self.skipTest("run nginx_install.py with a musl binary and Nginx")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="path to the native Linux musl weavora-signald")
    parser.add_argument("--backend-only", action="store_true", help="test both Docker roles without Nginx")
    parser.add_argument("--nginx", default=os.getenv("NGINX") or shutil.which("nginx"))
    args = parser.parse_args()
    if not args.backend_only and not args.nginx:
        parser.error("specify --nginx, set NGINX or use --backend-only")
    DockerNginxTest.nginx = args.nginx
    DockerBackend.binary = args.binary
    containers.check_engine()
    suite = BackendTest if args.backend_only else DockerNginxTest
    unittest.main(argv=[__file__, suite.__name__], verbosity=2)
