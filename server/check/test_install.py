"""Exercise installation transactions with private paths and no system changes."""
from contextlib import redirect_stdout, redirect_stderr
import hashlib
import io
import os
from pathlib import Path
import subprocess
import sys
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
        for name, content in [("weavora-signald", data + suffix), ("VERSION", b"1.2.1\n"),
                              ("register-node.sh", b"#!/bin/sh\nexit 0\n")]:
            sums.append(f"{hashlib.sha256(content).hexdigest()}  {name}\n")
            (self.src / name).write_bytes(content)
        (self.src / "SIGNAL-SHA256SUMS.txt").write_text("".join(sums))

    def install(self, role="center"):
        host = m.OFFICIAL if role == "center" else "node.example.org"
        m.install(host, role, "ops@example.org", "amd64", self.src)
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
        self.cert.assert_called_once_with("101.42.1.164", "ops@example.org")
        self.assertIn("-registry", (m.UNITS / m.SIGNAL).read_text())
        self.assertIn("-public wss://101.42.1.164/ws", (m.UNITS / m.SIGNAL).read_text())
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

    def test_node_register_opt_in_and_reuse(self):
        cfg = self.install("node")
        self.assertNotIn("-registry", (m.UNITS / m.SIGNAL).read_text())
        self.assertNotIn("-public", (m.UNITS / m.SIGNAL).read_text())
        self.assertNotIn(m.HEART, self.system.call_args.args)
        self.assertIn("register-node.sh run", (m.UNITS / m.HEART).read_text())
        m.register(cfg)
        directory = m.STATE / "registration"
        self.run.assert_called_once_with("runuser", "-u", "weavora", "--",
            m.APP / "current/register-node.sh", "apply", "https://" + m.OFFICIAL,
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
