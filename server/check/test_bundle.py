"""Offline coverage for server/installer/bundle.py."""

import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from installer import bundle


SCRIPT = b"#!/bin/sh\nexit 1\n"
ZIP = "Weavora-signald-Linux.zip"
REPO = "yonghan1999/weavora_next"
API = f"https://api.github.com/repos/{REPO}/actions"


def elf(machine):
    header = bytearray(64)
    header[:7] = b"\x7fELF\x02\x01\x01"
    header[18:20] = machine.to_bytes(2, "little")
    return bytes(header)


def package(arch="amd64", *, machine=62, script=SCRIPT, extra=None):
    root = f"Weavora-signald-1.2.1-Linux-{arch}"
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as archive:
        for name, data in (("weavora-signald", elf(machine)),
                           ("register-node.sh", script), ("README.md", b"ignore")):
            if data is not None:
                item = tarfile.TarInfo(f"{root}/{name}")
                item.size = len(data)
                item.mode = 0o4777
                archive.addfile(item, io.BytesIO(data))
        if extra:
            name, kind = extra
            item = tarfile.TarInfo(f"{root}/{name}")
            item.type = kind
            item.linkname = "../../outside"
            archive.addfile(item)
    return root + ".tar.gz", buf.getvalue()


def listing(entries):
    return "".join(f"{hashlib.sha256(data).hexdigest()}  {name}\n"
                   for name, data in entries.items()).encode("ascii")


def artifact(entries):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("SHA256SUMS.txt", listing(entries))
        for name, data in entries.items():
            archive.writestr(name, data)
    return buf.getvalue()


class BundleTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.dest = self.root / "staging"
        self.dest.mkdir()
        self.sums = self.root / "SHA256SUMS.txt"
        self.zip = self.root / ZIP
        self.name, self.payload = package()
        self.path = self.root / self.name
        self.entries = {self.name: self.payload, "install.sh": b"ignore"}
        self.entries.update([package("arm64", machine=183)])
        self.blob = artifact(self.entries)
        token = patch.dict(os.environ, {"GH_TOKEN": ""})
        token.start()
        self.addCleanup(token.stop)
        opener = patch.object(bundle, "build_opener")
        self.open = opener.start().return_value.open
        self.addCleanup(opener.stop)

    def assert_staged(self, machine):
        self.assertEqual({p.name for p in self.dest.iterdir()}, {"weavora-signald", "register-node.sh"})
        for p in self.dest.iterdir():
            self.assertEqual(p.stat().st_mode & 0o7777, 0o755)
        self.assertEqual((self.dest / "weavora-signald").read_bytes(), elf(machine))
        self.assertEqual((self.dest / "register-node.sh").read_bytes(), SCRIPT)

    def test_directory_only_uses_packages_listed_in_manifest(self):
        self.sums.write_bytes(listing(self.entries))
        self.path.write_bytes(self.payload)
        (self.root / self.name.replace("1.2.1", "1.2.0")).write_bytes(b"stale")
        self.assertEqual(bundle.obtain(self.dest, "amd64", self.root), "1.2.1")
        self.assert_staged(62)
        self.open.assert_not_called()

    def test_specific_file_requires_its_own_checksum_and_arch(self):
        self.path.write_bytes(self.payload)
        self.sums.write_bytes(listing(self.entries))
        with self.assertRaises(ValueError):
            bundle.obtain(self.dest, "arm64", self.path)
        self.assertEqual(bundle.obtain(self.dest, "amd64", self.path), "1.2.1")
        self.assert_staged(62)

    def test_bad_manifest_or_package(self):
        self.path.write_bytes(self.payload)
        good = listing(self.entries)
        for bad in (None, good * 2, good.replace(b"Weavora", b"../Weavora"),
                    b"0" * 64 + good[64:]):
            with self.subTest(manifest=bad):
                if bad is not None:
                    self.sums.write_bytes(bad)
                with self.assertRaises(ValueError):
                    bundle.obtain(self.dest, "amd64", self.path)
                self.assertEqual(list(self.dest.iterdir()), [])

    def test_local_zip_arm64(self):
        self.zip.write_bytes(self.blob)
        self.assertEqual(bundle.obtain(self.dest, "arm64", self.zip), "1.2.1")
        self.assert_staged(183)

    def test_rejects_unsafe_or_wrong_files_before_writing(self):
        for options in (
            {"machine": 183}, {"script": None}, {"script": b""},
            {"extra": ("../../outside", tarfile.REGTYPE)},
            {"extra": ("weavora-signald", tarfile.REGTYPE)},
            {"extra": ("link", tarfile.SYMTYPE)},
            {"extra": ("link", tarfile.LNKTYPE)},
            {"extra": ("pipe", tarfile.FIFOTYPE)},
        ):
            with self.subTest(options=options):
                self.zip.write_bytes(artifact(dict([package(**options)])))
                with self.assertRaises(ValueError):
                    bundle.obtain(self.dest, "amd64", self.zip)
                self.assertEqual(list(self.dest.iterdir()), [])
                self.assertFalse((self.root / "outside").exists())

    def test_zip_traversal_and_size_limits(self):
        self.zip.write_bytes(artifact({**self.entries, "../outside": b"bad"}))
        with self.assertRaises(ValueError):
            bundle.obtain(self.dest, "amd64", self.zip)
        self.zip.write_bytes(self.blob)
        for limit in ("_ZIP_LIMIT", "_PACKAGE_LIMIT", "_TAR_LIMIT"):
            with self.subTest(limit=limit), patch.object(bundle, limit, 32):
                with self.assertRaisesRegex(ValueError, "大小"):
                    bundle.obtain(self.dest, "amd64", self.zip)
        self.assertEqual(list(self.dest.iterdir()), [])

    def test_never_overwrites_existing_destination(self):
        self.zip.write_bytes(self.blob)
        (self.dest / "weavora-signald").symlink_to(self.zip)
        with self.assertRaises(ValueError):
            bundle.obtain(self.dest, "amd64", self.zip)
        self.assertEqual(self.zip.read_bytes(), self.blob)

    def mock_online(self, *, run_changes=None, origin_changes=None, artifact_changes=None,
                    newer_expired=False):
        repo = {"full_name": REPO, "id": 100}
        run = {
            "id": 42, "head_sha": "a" * 40, "head_branch": "main",
            "repository": repo, "head_repository": repo, "event": "push",
            "status": "completed", "conclusion": "success",
            "path": ".github/workflows/windows.yml", **(run_changes or {}),
        }
        origin = {
            "id": 42, "head_branch": "main", "head_sha": "a" * 40,
            "repository_id": 100, "head_repository_id": 100, **(origin_changes or {}),
        }
        item = {
            "id": 73, "workflow_run": origin, "name": "Weavora-signald-Linux",
            "expired": False, "digest": "sha256:" + hashlib.sha256(self.blob).hexdigest(),
            **(artifact_changes or {}),
        }
        self.open.reset_mock()
        runs, responses = [run], [{"artifacts": [item]}]
        if newer_expired:
            runs.insert(0, {**run, "id": 43})
            responses.insert(0, {"artifacts": [{**item, "expired": True}]})
        responses.insert(0, {"workflow_runs": runs})
        self.open.side_effect = [io.BytesIO(json.dumps(r).encode()) for r in responses] + [
            io.BytesIO(self.blob)
        ]

    def test_anonymous_mirror_is_bound_to_a_verified_run(self):
        self.mock_online()
        self.assertEqual(bundle.obtain(self.dest, "amd64"), "1.2.1")
        self.assert_staged(62)
        requests = [call.args[0] for call in self.open.call_args_list]
        self.assertEqual(requests[0].full_url, f"{API}/workflows/windows.yml/runs?"
                        "branch=main&event=push&status=success&per_page=5")
        self.assertEqual(requests[1].full_url, f"{API}/runs/42/artifacts")
        self.assertEqual(requests[2].full_url, f"https://nightly.link/{REPO}/actions/runs/42/{ZIP}")
        self.assertFalse(any(req.has_header("Authorization") for req in requests))

    def test_expired_build_is_skipped(self):
        self.mock_online(newer_expired=True)
        self.assertEqual(bundle.obtain(self.dest, "amd64"), "1.2.1")
        urls = [call.args[0].full_url for call in self.open.call_args_list]
        self.assertEqual(urls[1:3], [f"{API}/runs/43/artifacts", f"{API}/runs/42/artifacts"])
        self.assertEqual(urls[3], f"https://nightly.link/{REPO}/actions/runs/42/{ZIP}")

    def test_rejects_inconsistent_provenance_expiry_and_digest(self):
        for changes in (
            {"run_changes": {"event": "pull_request"}},
            {"run_changes": {"head_branch": "feature"}},
            {"run_changes": {"path": ".github/workflows/other.yml"}},
            {"run_changes": {"conclusion": "failure"}},
            {"run_changes": {"head_repository": {"full_name": "other/fork", "id": 200}}},
            {"origin_changes": {"head_sha": "b" * 40}},
            {"origin_changes": {"id": 43}},
            {"origin_changes": {"head_repository_id": 200}},
            {"artifact_changes": {"expired": True}},
            {"artifact_changes": {"digest": None}},
            {"artifact_changes": {"digest": "sha256:" + "0" * 64}},
        ):
            with self.subTest(changes=changes):
                self.mock_online(**changes)
                with self.assertRaisesRegex(RuntimeError, "--bundle"):
                    bundle.obtain(self.dest, "amd64")
                self.assertEqual(list(self.dest.iterdir()), [])

    def test_token_stays_on_github_and_out_of_errors(self):
        os.environ["GH_TOKEN"] = "test-token"
        self.open.side_effect = OSError("test-token signed URL")
        with self.assertRaises(RuntimeError) as failed:
            bundle.obtain(self.dest, "amd64")
        self.assertNotIn("test-token", str(failed.exception))
        self.mock_online()
        bundle.obtain(self.dest, "amd64")
        request = self.open.call_args.args[0]
        self.assertEqual(request.full_url, f"{API}/artifacts/73/zip")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-token")
        redirect = bundle._HTTPSRedirect().redirect_request
        target = redirect(request, None, 302, "", {}, "https://storage.example/archive")
        self.assertFalse(target.has_header("Authorization"))
        with self.assertRaises(ValueError):
            redirect(request, None, 302, "", {}, "http://storage.example/archive")


if __name__ == "__main__":
    unittest.main()
