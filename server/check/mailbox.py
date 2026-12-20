"""Loopback-only, single-use encrypted SMTP sink for the Rust mail tests."""

import base64
from contextlib import closing
from email import policy
from email.parser import BytesParser
import re
import socket
import ssl
import subprocess
from pathlib import Path
import tempfile


def openssl(root, *args):
    subprocess.run(["openssl", *args], check=True, cwd=root, stdout=subprocess.DEVNULL,
                   stderr=subprocess.PIPE, timeout=12)


def make_ca(root):
    openssl(root, "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
            "-subj", "/CN=Local mail test", "-days", "1", "-nodes", "-keyout", "ca.key",
            "-out", "ca.pem", "-addext", "basicConstraints=critical,CA:TRUE")
    openssl(root, "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
            "-subj", "/CN=localhost", "-nodes", "-keyout", "tls.key", "-out", "tls.csr")
    (root / "extensions").write_text("subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n")
    openssl(root, "x509", "-req", "-in", "tls.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
            "-CAcreateserial", "-days", "1", "-extfile", "extensions", "-out", "tls.pem")
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(root / "tls.pem", root / "tls.key")
    return context


def send(peer, line):
    peer.sendall(line.encode("ascii") + b"\r\n")


def read(peer):
    out = bytearray()
    while not out.endswith(b"\r\n"):
        byte = peer.recv(1)
        if not byte:
            raise EOFError
        out.extend(byte)
        assert len(out) <= 2000
    return bytes(out)


def receive(context, peer, mode, purpose):
    peer.settimeout(12)
    if mode in ("starttls", "plaintext"):
        send(peer, "220 localhost")
        assert read(peer).startswith(b"EHLO ")
        if mode == "plaintext":
            send(peer, "250-localhost\r\n250 AUTH PLAIN")
            # A server without STARTTLS must never receive an AUTH or MAIL command.
            try:
                assert read(peer) == b"QUIT\r\n"
            except (EOFError, ConnectionResetError):
                pass
            return
        send(peer, "250-localhost\r\n250 STARTTLS")
        assert read(peer) == b"STARTTLS\r\n"
        send(peer, "220 switch to TLS")

    try:
        secured = context.wrap_socket(peer, server_side=True)
    except ssl.SSLError:
        if mode == "untrusted":
            return
        raise
    assert mode != "untrusted"
    with secured:
        if mode == "tls":
            send(secured, "220 localhost")
        assert read(secured).startswith(b"EHLO ")
        send(secured, "250-localhost\r\n250 AUTH PLAIN")
        fields = read(secured).strip().split()
        assert fields[:2] == [b"AUTH", b"PLAIN"]
        assert base64.b64decode(fields[2]) == b"\0test-sender\0local-only"
        send(secured, "235 authenticated")
        assert read(secured).startswith(b"MAIL FROM:<mail@example.test>")
        send(secured, "250 sender OK")
        assert read(secured).startswith(b"RCPT TO:<player@example.test>")
        send(secured, "250 recipient OK")
        assert read(secured) == b"DATA\r\n"
        send(secured, "354 send")
        data = bytearray()
        while (line := read(secured)) != b".\r\n":
            data.extend(line)
            assert len(data) <= 8192
        mail = BytesParser(policy=policy.default).parsebytes(data)
        assert str(mail["To"]) == "player@example.test"
        assert str(mail["From"]) == "mail@example.test"
        assert "Weavora" in mail["Subject"] and purpose in mail["Subject"]
        text = mail.get_content()
        test_login = mode == "tls" and purpose == "reset your password"
        assert ("IP TEST" in mail["Subject"]) == test_login
        assert ("IP TEST" in text) == test_login
        assert mail.get_content_charset() == "utf-8", (mail.get_content_charset(), mail.get_content_type(), mail.get("Content-Transfer-Encoding"))
        assert "5 分钟" in text and "5 minutes" in text
        assert re.findall(r"\b[0-9]{6}\b", text) == ["025781", "025781"]
        assert "025781" not in mail["Subject"]
        send(secured, "250 queued")
        try:
            if read(secured) == b"QUIT\r\n":
                send(secured, "221 goodbye")
        except (EOFError, ConnectionResetError):
            pass


def main(root):
    context = make_ca(root)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        listener.settimeout(20)
        print(listener.getsockname()[1], flush=True)
        print(root / "ca.pem", flush=True)
        for mode, purpose in (("tls", "reset your password"), ("starttls", "change your email"),
                              ("tls", "verify your new email"), ("starttls", "delete your account"),
                              ("tls", "create your account"), ("starttls", "reset your password"),
                              ("plaintext", ""), ("untrusted", "")):
            with closing(listener.accept()[0]) as peer:
                receive(context, peer, mode, purpose)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="weavora-local-mail-") as private:
        main(Path(private))
