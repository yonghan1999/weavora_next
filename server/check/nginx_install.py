"""Exercise host Nginx with an isolated Docker backend, local TLS and both protocols."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import unittest

from docker_install import containers, output, switch, volumes
import test_nginx


class DockerNginxTest(test_nginx.NginxTest):
    """Run the same proxy and protocol assertions against the installer's Compose stack."""

    binary = None

    def setUp(self):
        if not self.binary or not self.nginx:
            self.skipTest("run nginx_install.py with a musl binary and Nginx")

    def start_backend(self, center, addr):
        project = containers.new_project()
        stack = containers.Stack(self.root, {"project": project, "proxy": "host-nginx"})
        spec = containers.spec(self.root, test_nginx.PUBLIC if center else None,
                               nginx=True, alias=test_nginx.ALIAS if center else None)
        spec["name"] = project
        self.assertNotIn("caddy", spec["services"])
        self.assertEqual(spec["volumes"], {"state": {}})
        for service in spec["services"].values():
            self.assertNotIn("ports", service)
            service["pull_policy"] = "never"
        signal = spec["services"]["signal"]
        self.assertEqual(signal["network_mode"], "host")
        self.assertEqual(signal["command"][:2], ["-listen", "127.0.0.1:8765"])
        # The Nginx fixture uses a fresh loopback port instead of reserving 8765.
        signal["command"][1] = addr
        stack.file.write_text(json.dumps(spec))
        switch(self.root, self.binary, "first")
        self.assertFalse(volumes(project))
        self.assertFalse(output(stack, "--profile", "*", "ps", "--all", "-q"))
        self.addCleanup(stack.run, "--profile", "*", "down", "--volumes")
        stack.start()
        self.addCleanup(self.check_stop, stack, project)
        self.assertEqual(output(stack, "exec", "-T", "signal", "id", "-u"), "65532")
        inode = ("exec", "-T", "signal", "stat", "-c", "%i", "/weavora-signald")
        previous = output(stack, *inode)
        switch(self.root, self.binary, "second")
        stack.restart()
        self.assertNotEqual(previous, output(stack, *inode))
        stack.run("exec", "-T", "signal", "curl", "-fsS", "--max-time", "3", "--retry", "5",
                  "--retry-connrefused", "--retry-delay", "1", f"http://{addr}/healthz")

    def check_stop(self, stack, project):
        stack.down()
        self.assertEqual(volumes(project), {project + "_state"})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="path to the native Linux musl weavora-signald")
    parser.add_argument("--nginx", default=os.getenv("NGINX") or shutil.which("nginx"))
    args = parser.parse_args()
    if not args.nginx:
        parser.error("specify --nginx or set NGINX")
    DockerNginxTest.nginx = args.nginx
    DockerNginxTest.binary = args.binary
    containers.check_engine()
    subprocess.run([*containers.DOCKER, "image", "inspect", containers.IMAGE],
                   check=True, stdout=subprocess.DEVNULL)
    unittest.main(argv=[__file__], verbosity=2)
