"""Exercise installation transactions with private paths and no system changes."""
from contextlib import redirect_stdout, redirect_stderr
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "installer"))
import manage as m


class InstallTest(unittest.TestCase):
    def replace(self, target, field, **kwargs):
        change = patch.object(target, field, **kwargs)
        self.addCleanup(change.stop)
        return change.start()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name)
        for field in ("APP", "ETC", "STATE", "PROXY_STATE", "UNITS", "COMMAND"):
            self.replace(m, field, new=root / field)
        m.UNITS.mkdir()
        self.src = root / "bundle"
        self.src.mkdir()
        self.make_build()
        self.output = io.StringIO()
        for ctx in (redirect_stdout(self.output), redirect_stderr(self.output)):
            ctx.__enter__()
            self.addCleanup(ctx.__exit__, None, None, None)
        env = patch.dict(os.environ, GH_TOKEN="test-token", WEAVORA_INPUT_DIR="")
        env.start()
        self.addCleanup(env.stop)
        self.prepare = self.replace(m, "prepare")
        self.replace(m, "check_ports")
        self.replace(m.pwd, "getpwnam", side_effect=KeyError)
        self.replace(m.grp, "getgrnam", side_effect=KeyError)
        self.replace(m.tls, "install_tools")
        self.cert = self.replace(m.tls, "provision")
        self.health = self.replace(m, "health")
        self.system = self.replace(m, "system")
        self.run = self.replace(m, "run")
        self.real_run = subprocess.run
        self.service = self.replace(m.subprocess, "run", return_value=subprocess.CompletedProcess([], 0))

    def make_build(self, suffix=b""):
        data = bytearray(64)
        data[:7] = b"\x7fELF\x02\x01\x01"
        data[18] = 62
        sums = []
        for name, content in [("weavora-signald", data + suffix), ("VERSION", b"0.6.0\n"),
                              ("register-node.sh", b"#!/bin/sh\nexit 0\n")]:
            sums.append(f"{hashlib.sha256(content).hexdigest()}  {name}\n")
            (self.src / name).write_bytes(content)
        (self.src / "SIGNAL-SHA256SUMS.txt").write_text("".join(sums))

    def install(self, role="center", docker=False):
        host = m.OFFICIAL if role == "center" else "node.example.org"
        m.install(host, role, "ops@example.org", "amd64", self.src, docker)
        return m.config()

    def new_release(self):
        self.make_build(b"rebuild")
        with m.verified("amd64", self.src) as (folder, build):
            m.store(folder, build)
            return build

    def test_center_permissions_and_data_retention(self):
        cfg = self.install()
        self.assertEqual(cfg["status"], "installed")
        self.assertNotIn("GH_TOKEN", os.environ)
        self.cert.assert_called_once_with("api.weavora.nullptr.work", "ops@example.org")
        self.assertIn("-registry", (m.UNITS / m.SIGNAL).read_text())
        self.assertIn("-public wss://api.weavora.nullptr.work/ws", (m.UNITS / m.SIGNAL).read_text())
        self.assertFalse((m.UNITS / m.HEART).exists())
        self.system.assert_called_with("enable", "--now", m.SIGNAL, m.PROXY, m.RENEW)
        for path in [m.APP, m.COMMAND, m.APP / "releases", m.APP / "current",
                     m.APP / "current/weavora-signald", m.APP / "current/register-node.sh"]:
            self.assertEqual(path.stat().st_mode & 0o777, 0o755)
        self.assertEqual((m.ETC / "install.json").stat().st_mode & 0o777, 0o600)
        m.STATE.mkdir()
        (m.STATE / "nodes.json").write_text("saved")
        (m.ETC / "acme").mkdir()
        m.uninstall(cfg)
        self.assertFalse(m.COMMAND.exists() or m.APP.exists() or any(m.UNITS.iterdir()))
        self.assertEqual((m.STATE / "nodes.json").read_text(), "saved")
        self.assertTrue((m.ETC / "acme").is_dir())
        self.assertEqual(m.config()["status"], "removed")
        with self.assertRaisesRegex(RuntimeError, "保留的数据"):
            m.preflight(m.config(), "other.example.org", "node")

    def test_center_scopes_account_credentials_and_refreshes_old_systemd(self):
        cfg = self.install()
        file = m.ETC / "credentials" / "accounts.env"
        self.assertEqual(file.parent.stat().st_mode & 0o777, 0o700)
        self.assertEqual(file.stat().st_mode & 0o777, 0o600)
        secret = "not-a-real-password"
        file.write_text(f"WEAVORA_SMTP_PASSWORD={secret}\n")
        unit = m.UNITS / m.SIGNAL
        original = unit.read_text()
        self.assertIn("LoadCredential=accounts.env:" + str(file), original)
        self.assertNotIn(secret, original)
        old = "".join(line for line in original.splitlines(True)
                      if not line.startswith(("LoadCredential", "Environment=")))
        unit.write_text(old)
        self.assertTrue(m.refresh_center(cfg))
        self.assertEqual(unit.read_text(), original)
        self.assertFalse(m.refresh_center(cfg))
        self.assertNotIn(secret, (m.ETC / "install.json").read_text() + self.output.getvalue())
        file.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, "凭据"):
            m.refresh_center(cfg)
        file.unlink()
        file.symlink_to(self.root / "file")
        with self.assertRaisesRegex(RuntimeError, "凭据"):
            m.refresh_center(cfg)

    def test_center_docker_never_serializes_smtp_password_and_upgrades_managed_snippets(self):
        m.install(m.OFFICIAL, "center", None, "amd64", self.src, nginx=True)
        cfg = m.config()
        credentials = m.ETC / "credentials" / "accounts.env"
        credentials.write_text("WEAVORA_SMTP_PASSWORD=private-sentinel\n")
        self.assertEqual(credentials.stat().st_mode & 0o777, 0o640)
        compose = m.APP / "compose.yaml"
        original = json.loads(compose.read_text())
        signal = original["services"]["signal"]
        self.assertEqual(signal["environment"], {"WEAVORA_ACCOUNT_FILE": "/weavora-accounts.env"})
        self.assertTrue(any(isinstance(v, dict) and v["source"] == str(credentials) and v["read_only"]
                            for v in signal["volumes"]))
        conf = m.ETC / "nginx-wss.conf"
        for prefix in ("/v1/account/", "/v1/rooms/", "/v1/social/"):
            self.assertIn("location ^~ " + prefix, conf.read_text())
            self.assertNotIn(prefix, (m.ETC / "nginx-ws.conf").read_text())
        conf.write_text(m.containers.snippet(True, False, accounts=False))
        del signal["environment"]
        signal["volumes"].pop()
        compose.write_text(json.dumps(original))
        self.assertTrue(m.refresh_center(cfg))
        self.assertIn("/v1/account/", conf.read_text())
        self.assertIn("/weavora-accounts.env", compose.read_text())
        self.assertNotIn("private-sentinel", compose.read_text() + self.output.getvalue())
        conf.write_text("# keep my edits")
        self.assertFalse(m.refresh_center(cfg))
        self.assertEqual(conf.read_text(), "# keep my edits")

    def test_ip_testing_uses_a_separate_opt_in_include_on_upgrade(self):
        alias = "ws://101.42.1.164:18080/ws"
        m.install("101.42.1.164", "center", None, "amd64", self.src, nginx=True,
                  insecure=True, alias=alias)
        cfg = m.config()
        test_conf = m.ETC / "nginx-ip-test.conf"
        expected = test_conf.read_text()
        for name in ("nginx-ws.conf", "nginx-wss.conf"):
            self.assertNotIn("ip-test", (m.ETC / name).read_text())
        self.assertEqual(expected.count("location "), 3)
        for name in ("account", "rooms", "social"):
            self.assertIn(f"location ^~ /v1/ip-test/{name}/", expected)
            self.assertNotIn(f"/v1/{name}/", expected)
        for directive in ("proxy_set_header Host $http_host;", "client_max_body_size 32k;",
                          "proxy_set_header Authorization $http_authorization;",
                          "proxy_set_header X-Forwarded-For $remote_addr;",
                          "proxy_set_header X-Forwarded-Proto $scheme;",
                          "access_log off;", "proxy_cache off;"):
            self.assertEqual(expected.count(directive), 3)
        credentials = m.ETC / "credentials/accounts.env"
        self.assertNotIn("\nWEAVORA_IP_TEST_CENTER=", credentials.read_text())
        # An existing installation lacks this optional file. Update should
        # provision it but must not activate the mode or touch site edits.
        test_conf.unlink()
        credentials.write_text("# existing settings\n")
        self.make_build(b"test-mode")
        with m.verified("amd64", self.src) as (folder, build):
            m.update(cfg, folder, build)
        self.assertEqual(test_conf.read_text(), expected)
        self.assertEqual(credentials.read_text(), "# existing settings\n")
        self.assertEqual(m.config()["alias"], alias)
        test_conf.write_text("# operator edit")
        self.assertFalse(m.refresh_center(m.config()))
        self.assertEqual(test_conf.read_text(), "# operator edit")

    def test_ip_test_endpoint_must_match_an_actual_public_ip_entry_before_restart(self):
        alias = "ws://101.42.1.164:18080/ws"
        m.install("example.org", "center", None, "amd64", self.src, nginx=True,
                  insecure=True, alias=alias)
        cfg = m.config()
        credentials = m.ETC / "credentials/accounts.env"
        line = "WEAVORA_IP_TEST_CENTER="
        self.service.reset_mock()
        for value in ("", "ws://example.org/ws", "ws://101.42.1.164/ws",
                      "wss://101.42.1.164:18080/ws", alias + "\n" + line + alias):
            credentials.write_text(line + value + "\n")
            with self.assertRaisesRegex(RuntimeError, "WEAVORA_IP_TEST_CENTER"):
                m.refresh_center(cfg)
        credentials.write_text("# testing\n" + line + alias + "\n")
        self.assertFalse(m.refresh_center(cfg))
        self.service.assert_not_called()

    def test_node_register_opt_in_and_reuse(self):
        cfg = self.install("node")
        self.assertNotIn("-registry", (m.UNITS / m.SIGNAL).read_text())
        self.assertNotIn("Credential", (m.UNITS / m.SIGNAL).read_text())
        self.assertFalse((m.ETC / "credentials").exists())
        self.assertNotIn("-public", (m.UNITS / m.SIGNAL).read_text())
        self.assertNotIn(m.HEART, self.system.call_args.args)
        self.assertIn("register-node.sh run", (m.UNITS / m.HEART).read_text())
        m.register(cfg)
        directory = m.STATE / "registration"
        self.run.assert_called_once_with("runuser", "-u", "weavora", "--",
            m.APP / "current/register-node.sh", "apply", "https://api.weavora.nullptr.work",
            "wss://node.example.org/ws", directory)
        self.system.assert_called_with("enable", "--now", m.HEART)
        directory.mkdir(parents=True)
        self.run.reset_mock()
        self.run.side_effect = [subprocess.CompletedProcess([], 0, (url + "\n").encode())
                                for url in ("https://" + m.OFFICIAL, m.endpoint(cfg["host"]),
                                            "0123456789abcdef", "")]
        m.register(cfg)
        self.assertIn("0123456789abcdef", self.output.getvalue())
        self.assertEqual([c.args[-1].name for c in self.run.call_args_list], ["center", "node", "id", "header"])
        self.run.side_effect = [subprocess.CompletedProcess([], 0, b"bad\n")]
        with self.assertRaisesRegex(RuntimeError, "不匹配"):
            m.register(cfg)
        self.assertNotIn("test-token", self.output.getvalue())

    def test_docker_menu_and_cli_preview_do_not_start_engine(self):
        with patch.object(sys, "argv", ["install.sh", "--dry-run"]), patch(
                "builtins.input", side_effect=["9", "1"]):
            m.main()
        self.assertIn("Docker Compose", self.output.getvalue())
        self.assertIn(m.endpoint(m.OFFICIAL), self.output.getvalue())
        with patch.object(sys, "argv", ["install.sh", "install-node", "--docker", "--dry-run",
                                        "--host", "node.example.org"]):
            m.main()
        self.assertIn("wss://node.example.org/ws", self.output.getvalue())
        self.prepare.assert_not_called()
        self.service.assert_not_called()
        self.assertFalse(m.APP.exists() or m.ETC.exists())

    def test_docker_center_storage_and_certificates(self):
        cfg = self.install(docker=True)
        self.prepare.assert_not_called()
        self.system.assert_not_called()
        self.cert.assert_not_called()
        self.assertFalse(any(m.UNITS.iterdir()))
        self.assertEqual(m.APP.stat().st_mode & 0o777, 0o700)
        self.assertTrue((m.APP / "containers.py").is_file())
        spec = json.loads((m.APP / "compose.yaml").read_text())
        self.assertEqual(spec["name"], cfg["project"])
        services = spec["services"]
        self.assertEqual(set(services), {"init", "caddy", "signal"})
        self.assertEqual(services["caddy"]["ports"], ["80:80", "443:443"])
        self.assertNotIn("ports", services["signal"])
        self.assertNotIn("docker.sock", json.dumps(spec))
        self.assertEqual(services["signal"]["network_mode"], "service:caddy")
        self.assertIn(m.endpoint(m.OFFICIAL), services["signal"]["command"])
        caddy = (m.APP / "Caddyfile").read_text()
        self.assertIn("https://api.weavora.nullptr.work {", caddy)
        self.assertNotIn("default_sni", caddy)
        self.assertNotIn("profile shortlived", caddy)
        self.assertIn("issuer acme https://acme-v02.api.letsencrypt.org/directory", caddy)
        self.assertIn("https://[2606:4700:4700::1111]", m.containers.caddyfile(
            "2606:4700:4700::1111", "ops@example.org"))
        m.uninstall(cfg)
        self.assertEqual(self.service.call_args.args[0][-1], "down")
        self.assertFalse(m.APP.exists() or m.COMMAND.exists())
        self.assertEqual(m.config()["project"], cfg["project"])
        with self.assertRaisesRegex(RuntimeError, "另一种安装方式"):
            m.preflight(m.config(), m.OFFICIAL, "center")
        self.assertEqual(self.install(docker=True)["project"], cfg["project"])
        for invocation in self.service.call_args_list:
            argv = invocation.args[0]
            self.assertIn(cfg["project"], argv)
            self.assertNotIn("--volumes", argv)

    def test_docker_explicit_ip_uses_short_lived_certificate(self):
        m.install("101.42.1.164", "center", "ops@example.org", "amd64", self.src, docker=True)
        spec = json.loads((m.APP / "compose.yaml").read_text())
        self.assertIn("wss://101.42.1.164/ws", spec["services"]["signal"]["command"])
        caddy = (m.APP / "Caddyfile").read_text()
        self.assertIn("default_sni 101.42.1.164", caddy)
        self.assertIn("profile shortlived", caddy)

    def test_docker_opt_in_registration_and_updates(self):
        cfg = self.install("node", docker=True)
        spec = json.loads((m.APP / "compose.yaml").read_text())
        self.assertNotIn("-registry", spec["services"]["signal"]["command"])
        self.assertIn("state:/state:ro", spec["services"]["heartbeat"]["volumes"])
        self.assertNotIn("profile shortlived", (m.APP / "Caddyfile").read_text())
        self.assertFalse(any("heartbeat" in cmd.args[0] for cmd in self.service.call_args_list))
        m.register(cfg)
        self.assertTrue(m.config()["registered"])
        self.assertIn("ensure", self.service.call_args_list[-2].args[0])
        self.assertEqual(self.service.call_args.args[0][-1], "heartbeat")
        self.service.reset_mock()
        m.switch(m.config(), self.new_release())
        self.assertEqual([cmd.args[0][-1] for cmd in self.service.call_args_list], ["signal", "heartbeat"])
        m.status(m.config())
        self.system.assert_not_called()

    def test_docker_failed_update_restores_active_release(self):
        cfg = self.install(docker=True)
        self.service.reset_mock()
        self.health.side_effect = [RuntimeError("bad proxy"), None]
        with self.assertRaisesRegex(RuntimeError, "bad proxy"):
            m.switch(cfg, self.new_release())
        self.assertEqual(m.config(), cfg)
        self.assertEqual((m.APP / "current").resolve().name, cfg["active"])
        self.assertEqual([cmd.args[0][-1] for cmd in self.service.call_args_list], ["signal", "signal"])
        self.system.assert_not_called()

    def test_docker_failure_keeps_volume_identity(self):
        self.health.side_effect = RuntimeError("no certificate")
        with self.assertRaisesRegex(RuntimeError, "no certificate"):
            self.install(docker=True)
        cfg = m.config()
        self.assertEqual(cfg["status"], "removed")
        self.assertEqual(self.service.call_args.args[0][-1], "down")
        self.assertEqual(self.service.call_args_list[-2].args[0][-4], "logs")
        self.health.side_effect = None
        self.assertEqual(self.install(docker=True)["project"], cfg["project"])

    def test_nginx_menu_and_cli_preview(self):
        for args, choices, expected in [
            ([], ["10", "1", "", ""], ["wss://api.weavora.nullptr.work/ws"]),
            ([], ["10", "1", "2", "wss://join.example.org/ws"],
             ["ws://api.weavora.nullptr.work/ws", "wss://join.example.org/ws", "窃听"]),
            (["install-node", "--host", "node.example.org", "--nginx"], [],
             ["wss://node.example.org/ws"]),
            (["install-center", "--nginx", "--insecure", "--host", "101.42.1.164",
              "--alias", "wss://join.example.org/ws"],
             [], ["ws://101.42.1.164/ws", "wss://join.example.org/ws"]),
        ]:
            out = io.StringIO()
            with self.subTest(args=args, choices=choices), redirect_stdout(out), patch.object(
                    sys, "argv", ["install.sh", "--dry-run", *args]), patch("builtins.input", side_effect=choices):
                m.main()
                for value in [*expected, "nginx-wss.conf", "nginx-ws.conf", "127.0.0.1:8765"]:
                    self.assertIn(value, out.getvalue())
                self.assertNotIn("Let's Encrypt", out.getvalue())
        self.service.assert_not_called()
        self.assertFalse(m.APP.exists() or m.ETC.exists())

    def test_nginx_rejects_unrelated_flags_and_invalid_aliases(self):
        for args in [
            ["install-node", "--nginx", "--alias", "wss://node.example.org/ws"],
            ["install-center", "--docker", "--insecure"],
            ["install-center", "--nginx", "--email", "ops@example.org"],
            ["install-center", "--alias", "ws://node.example.org/ws"],
            ["install-node", "--center", "https://example.org"],
            ["update", "--nginx"],
        ]:
            with self.subTest(args=args), patch.object(
                    sys, "argv", ["install.sh", *args, "--dry-run"]), self.assertRaises(SystemExit):
                m.options()
        main = m.endpoint(m.OFFICIAL)
        m.check_alias("ws://[2606:4700:4700::1111]:8888/ws", main)
        m.check_alias("ws://101.42.1.164/ws", main)
        for value in (main, "https://example.org/ws", "ws://example.org/ws?", "ws://127.0.0.1/ws",
                      "wss://example.org:443/ws", "ws://example.org:80/ws", "ws://example.org:70000/ws",
                      "ws://EXAMPLE.org/ws", "ws://user@example.org/ws", "wss://example.org/ws#"):
            with self.subTest(alias=value), self.assertRaises(ValueError):
                m.check_alias(value, main)

    def test_nginx_center_retains_includes_and_never_runs_a_proxy(self):
        alias = "wss://join.example.org/ws"
        def install():
            m.install("101.42.1.164", "center", None, "amd64", self.src,
                      nginx=True, insecure=True, alias=alias)
            return m.config()

        cfg = install()
        self.assertEqual(cfg["proxy"], "host-nginx")
        self.assertEqual(cfg["alias"], alias)
        self.assertFalse((m.APP / "Caddyfile").exists())
        self.assertEqual(self.service.call_args.args[0][-3:], ["up", "-d", "signal"])
        self.assertFalse(any("caddy" in event.args[0] for event in self.service.call_args_list))
        self.prepare.assert_not_called()
        self.system.assert_not_called()
        self.cert.assert_not_called()
        self.health.assert_called_once_with(cfg, 12)
        spec = json.loads((m.APP / "compose.yaml").read_text())
        self.assertEqual(spec["volumes"], {"state": {}})
        self.assertEqual(set(spec["services"]), {"signal"})
        signal = spec["services"]["signal"]
        self.assertEqual(signal["pull_policy"], "never")
        self.assertEqual(signal["image"], m.containers.local_image(cfg["project"]))
        self.assertNotIn(m.containers.IMAGE, json.dumps(spec))
        self.assertNotIn("init", [c.args[0][-1] for c in self.service.call_args_list])
        self.assertNotIn("ports", signal)
        self.assertEqual(signal["network_mode"], "host")
        self.assertEqual(signal["command"], [
            "-listen", "127.0.0.1:8765", "-trusted-proxy", "127.0.0.1",
            "-registry", "/state", "-public", "ws://101.42.1.164/ws", "-alias", alias])
        http, https = (m.ETC / "nginx-ws.conf").read_text(), (m.ETC / "nginx-wss.conf").read_text()
        for text in (http, https):
            for path in ("/ws", "/numbers", "/healthz", "/v1/nodes"):
                self.assertIn("location = " + path + " {", text)
            self.assertNotIn("$proxy_add_x_forwarded_for", text)
            self.assertIn("proxy_set_header X-Forwarded-For $remote_addr;", text)
            self.assertEqual(text.count("proxy_set_header Upgrade $http_upgrade;"), 2)
        for path in ("/", "/v1/register", "/v1/heartbeat"):
            self.assertNotIn("location = " + path + " {", http)
            self.assertIn("location = " + path + " {", https)
        self.service.return_value.stdout = b"running-container\n"
        m.status(cfg)
        self.assertNotIn("curl", self.service.call_args.args[0])
        self.health.assert_called_with(cfg, proxy=True)
        self.service.return_value.stdout = b""
        with self.assertRaisesRegex(RuntimeError, "信令容器未运行"):
            m.status(cfg)
        m.switch(cfg, self.new_release())
        self.assertEqual(m.config()["alias"], alias)
        m.uninstall(m.config())
        self.assertEqual((m.ETC / "nginx-ws.conf").read_text(), http)
        self.assertEqual(install()["project"], cfg["project"])
        m.uninstall(m.config())
        (m.ETC / "nginx-ws.conf").write_text("operator edit")
        with self.assertRaisesRegex(RuntimeError, "不会覆盖"):
            install()
        self.assertFalse(m.APP.exists())
        self.assertEqual((m.ETC / "nginx-ws.conf").read_text(), "operator edit")

    def test_nginx_retry_after_init_pull_timeout_with_no_cached_image(self):
        # A failed 1.2.2 install has retained only its project ID and any existing volume.
        project = m.containers.new_project()
        m.ETC.mkdir()
        m.save({"status": "removed", "failed": True, "project": project, "proxy": "host-nginx",
                "host": m.OFFICIAL, "role": "center"})
        with patch.object(m.containers, "check_engine"):
            m.preflight(m.config(), m.OFFICIAL, "center", docker=True, nginx=True)
        self.service.reset_mock()

        def docker(args, **kwargs):
            self.assertNotIn("pull", args)
            self.assertNotIn("init", args)
            return subprocess.CompletedProcess(args, int("inspect" in args))

        self.service.side_effect = docker
        m.install(m.OFFICIAL, "center", None, "amd64", self.src, nginx=True, insecure=True)
        self.assertEqual(m.config()["project"], project)
        self.assertEqual(m.config()["status"], "installed")
        imports = [c for c in self.service.call_args_list if "import" in c.args[0]]
        self.assertEqual(len(imports), 1)
        self.assertEqual(imports[0].args[0][-2:], ["-", m.containers.local_image(project)])
        with tarfile.open(fileobj=io.BytesIO(imports[0].kwargs["input"])) as rootfs:
            self.assertEqual(rootfs.getnames(), ["state", "weavora-signald"])
            state = rootfs.getmember("state")
            self.assertTrue(state.isdir())
            self.assertEqual((state.mode, state.uid, state.gid), (0o700, 65532, 65532))
            self.assertEqual(rootfs.getmember("weavora-signald").size, 0)

    def test_nginx_import_failure_allows_retry_without_touching_site(self):
        def fail_import(args, **kwargs):
            if "import" in args:
                raise subprocess.CalledProcessError(1, args)
            return subprocess.CompletedProcess(args, int("inspect" in args))

        self.service.side_effect = fail_import
        with self.assertRaises(subprocess.CalledProcessError):
            m.install(m.OFFICIAL, "center", None, "amd64", self.src, nginx=True)
        self.assertEqual(m.config()["status"], "removed")
        self.assertFalse(m.APP.exists() or (m.ETC / "nginx-ws.conf").exists())
        self.assertNotIn("移除织界 include", self.output.getvalue())
        self.assertIn("可直接重新安装", self.output.getvalue())

    def test_nginx_plain_node_uses_https_registration_and_keeps_existing_center(self):
        m.install("node.example.org", "node", None, "amd64", self.src, nginx=True, insecure=True)
        self.assertFalse((m.ETC / "nginx-ip-test.conf").exists())
        self.assertNotIn("init", [c.args[0][-1] for c in self.service.call_args_list])
        spec = json.loads((m.APP / "compose.yaml").read_text())
        self.assertEqual(spec["services"]["signal"]["pull_policy"], "never")
        self.assertEqual(spec["services"]["init"]["profiles"], ["setup"])
        for file in ["nginx-ws.conf", "nginx-wss.conf"]:
            text = (m.ETC / file).read_text()
            self.assertNotIn("/numbers", text)
            self.assertNotIn("/v1/", text)
        m.register(m.config(), "https://join.example.org:443")
        self.assertEqual(self.service.call_args_list[-3].args[0][-1], "init")
        self.assertEqual(self.service.call_args_list[-2].args[0][-4:], [
            "ensure", "https://join.example.org", "ws://node.example.org/ws", "/state/registration"])
        self.assertEqual(m.config()["center"], "https://join.example.org")
        self.service.reset_mock()
        with self.assertRaisesRegex(RuntimeError, "原 --center"):
            m.register(m.config())
        self.service.assert_not_called()
        m.register(m.config(), "https://join.example.org")
        self.assertEqual(self.service.call_args.args[0][-1], "heartbeat")

    def test_center_must_be_an_https_origin(self):
        self.assertEqual(m.center_origin("https://[2606:4700:4700::1111]:8443"),
                         "https://[2606:4700:4700::1111]:8443")
        for center in ("http://join.example.org", "https://user@join.example.org",
                       "https://join.example.org/", "https://join.example.org?",
                       "https://join.example.org#x", "https://127.0.0.1", "https://join.example.org:0",
                       "https://join.example.org:65536", "https://join.example.org\nx",
                       "https://join.example.org/.well-known"):
            with self.subTest(center=center), self.assertRaises(ValueError):
                m.center_origin(center)
        with patch.object(sys, "argv", ["install.sh", "register", "--dry-run"]):
            m.main()
        self.assertIn("https://api.weavora.nullptr.work", self.output.getvalue())
        with patch.object(sys, "argv", ["install.sh", "register", "--dry-run",
                                        "--center", "https://join.example.org"]):
            m.main()
        self.assertIn("https://join.example.org", self.output.getvalue())
        self.service.assert_not_called()

    def test_bad_package_never_installs(self):
        (self.src / "VERSION").write_text("9.9.9")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            self.install()
        self.assertFalse(m.ETC.exists() or m.APP.exists())
        self.prepare.assert_not_called()
        self.system.assert_not_called()
        (self.src / "VERSION").unlink()
        (self.src / "VERSION").symlink_to(self.src / "register-node.sh")
        with self.assertRaisesRegex(ValueError, "普通文件"):
            self.install()

    def test_conflicts_block_before_install(self):
        for path in [m.COMMAND, m.ETC, m.STATE, m.PROXY_STATE, m.UNITS / m.SIGNAL]:
            path.touch()
            with self.assertRaisesRegex(RuntimeError, "不会覆盖"):
                m.preflight(None, m.OFFICIAL, "center")
            path.unlink()
        self.prepare.assert_not_called()

    def test_failed_initial_install_allows_corrected_address(self):
        self.health.side_effect = RuntimeError("test failure")
        with self.assertRaisesRegex(RuntimeError, "test failure"):
            self.install()
        self.assertFalse(m.APP.exists() or any(m.UNITS.iterdir()))
        m.preflight(m.config(), "node.example.org", "node")
        self.health.side_effect = None
        self.assertEqual(self.install("node")["role"], "node")

    def test_update_rebuild_noop_and_explicit_rollback(self):
        cfg = self.install()
        self.system.reset_mock()
        m.switch(cfg, cfg["active"])
        self.system.assert_not_called()
        new = self.new_release()
        m.switch(cfg, new)
        self.assertEqual(m.config()["previous"], cfg["active"])
        self.assertEqual((m.APP / "current").resolve().name, new)
        m.switch(m.config(), cfg["active"])
        self.assertEqual(m.config()["active"], cfg["active"])
        self.assertEqual(m.config()["previous"], new)

    def test_bad_health_restores_old_binary_and_heartbeat(self):
        cfg = self.install("node")
        self.system.reset_mock()
        self.health.side_effect = [RuntimeError("test failure"), None]
        with self.assertRaisesRegex(RuntimeError, "test failure"):
            m.switch(cfg, self.new_release())
        self.assertEqual((m.APP / "current").resolve().name, cfg["active"])
        self.assertEqual(m.config(), cfg)
        self.assertEqual(self.system.call_args_list, [
            call("restart", m.SIGNAL), call("restart", m.SIGNAL), call("try-restart", m.HEART)])

    def test_disabled_heartbeat_stays_disabled(self):
        cfg = self.install("node")
        self.system.reset_mock()
        self.service.return_value.returncode = 1
        m.switch(cfg, self.new_release())
        self.system.assert_called_once_with("restart", m.SIGNAL)

    def test_restore_interrupted_switch(self):
        cfg = self.install()
        new = self.new_release()
        m.save(dict(cfg, pending=new))
        m.activate(new)
        m.restore(m.config())
        self.assertEqual((m.APP / "current").resolve().name, cfg["active"])
        self.assertEqual(m.config(), cfg)

    def test_corrupt_rollback_rejected(self):
        cfg = self.install()
        new = self.new_release()
        m.switch(cfg, new)
        (m.APP / "releases" / cfg["active"] / "register-node.sh").write_text("bad")
        with self.assertRaisesRegex(ValueError, "校验"):
            m.switch(m.config(), cfg["active"])
        self.assertEqual((m.APP / "current").resolve().name, new)

    def test_dead_renewal_timer_is_a_failure(self):
        cfg = self.install()
        for codes, name in [((0, 0, 3, 1), m.RENEW), ((0, 0, 0, 0), "weavora-renew.service")]:
            self.service.side_effect = [subprocess.CompletedProcess([], x) for x in codes]
            with self.assertRaisesRegex(RuntimeError, name):
                m.status(cfg)

    def test_automatic_downgrade_blocked_before_writes(self):
        with patch.object(m, "staged_files", return_value="1.2.0"):
            with self.assertRaisesRegex(ValueError, "偏旧"):
                m.install(m.OFFICIAL, "center", "ops@example.org", "amd64", None)
        self.assertFalse(m.ETC.exists() or m.APP.exists())
        self.prepare.assert_not_called()

    def test_alpha_version_reset_keeps_automatic_updates_on_the_new_series(self):
        self.assertEqual(m.VERSION, "0.6.0")
        for candidate, active in [("1.3.0", "0.6.0"), ("0.5.9", "0.6.0"), ("0.6.1", "0.6.2")]:
            with self.subTest(candidate=candidate, active=active):
                with patch.object(m, "staged_files", return_value=candidate):
                    with self.assertRaisesRegex(ValueError, "偏旧"):
                        with m.verified("amd64", None, active + "-0123456789abcdef"):
                            self.fail("unexpected automatic update")

        # Use real, checksum-verified files for the explicit numbering reset.
        with m.verified("amd64", self.src, "1.3.0-0123456789abcdef") as (_, build):
            self.assertTrue(build.startswith("0.6.0-"))
        with patch.object(m, "staged_files", return_value="0.6.10"), patch.object(
                m, "build_id", return_value="0.6.10-0123456789abcdef"):
            with m.verified("amd64", None, "0.6.2-0123456789abcdef") as (_, build):
                self.assertTrue(build.startswith("0.6.10-"))

    def test_bootstrap_rejects_changed_local_code(self):
        from shutil import copy
        script = copy(m.HERE.parent / "install.sh", self.root)
        subdir = self.root / "installer"
        subdir.mkdir()
        (subdir / "manage.py").write_text("raise SystemExit('executed modified code')")
        result = self.real_run(["bash", script, "install-center", "--dry-run"],
                               capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("校验部署模块", result.stderr)
        self.assertNotIn("executed modified code", result.stderr)

    def test_addresses_arch_and_preview(self):
        for invalid in ("127.0.0.1", "192.168.0.4", "100.64.0.1", "2001:db8::1",
                        "fe80::1", "host.local", "a.org\nx", "https://host.org", "host.org:443"):
            with self.subTest(invalid), self.assertRaises(ValueError):
                m.public_host(invalid)
        self.assertEqual(m.endpoint(m.public_host("[2606:4700:4700::1111]")),
                         "wss://[2606:4700:4700::1111]/ws")
        with patch.object(m.platform, "machine", return_value="aarch64"):
            self.assertEqual(m.arch_name(), "arm64")
        with patch.object(sys, "argv", ["install.sh", "--dry-run"]), patch("builtins.input", return_value="1"):
            m.main()
        self.assertIn(m.endpoint(m.OFFICIAL), self.output.getvalue())
        self.prepare.assert_not_called()
        self.assertFalse(m.ETC.exists())


if __name__ == "__main__":
    unittest.main()
