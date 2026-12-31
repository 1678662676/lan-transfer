"""Optional Windows LAN transfer companion. Run only when explicitly enabled."""
import datetime
import hashlib
import http.client
import ipaddress
import json
import os
import secrets
import shutil
import socket
import ssl
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

CONTROL = 18765
LAN = 18766
MAX_FILE = 20 * 1024**3
MAX_PULL = 8 * 1024**2
ORIGINS = {"https://1678662676.github.io", "http://localhost:8080", "http://127.0.0.1:8080"}
PRIVATE = tuple(ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


def private_ip(value):
    try:
        ip = ipaddress.ip_address(value)
        return isinstance(ip, ipaddress.IPv4Address) and any(ip in n for n in PRIVATE)
    except ValueError:
        return False


def addresses():
    found = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 80))
            found.append(s.getsockname()[0])
    except OSError:
        pass
    try:
        found.extend(socket.gethostbyname_ex(socket.gethostname())[2])
    except OSError:
        pass
    return list(dict.fromkeys(ip for ip in found if private_ip(ip)))[:8]


def certificate(folder):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Transfer Helper")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(minutes=5))
            .not_valid_after(now + datetime.timedelta(days=1)).sign(key, hashes.SHA256()))
    cert_path, key_path = folder / "cert.pem", folder / "key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                         serialization.NoEncryption()))
    return cert_path, key_path, cert.fingerprint(hashes.SHA256()).hex()


class State:
    def __init__(self, folder):
        self.folder = folder
        self.secret = secrets.token_hex(32)
        self.files = {}
        self.grants = {}
        self.lock = threading.RLock()
        self.fingerprint = ""


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass  # Never log bearer tokens.

    def reply(self, status, body=b"", content_type="application/json"):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(status)
        origin = self.headers.get("Origin")
        if self.server.control and origin in ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def control_ok(self, authenticated=True):
        return (self.server.control
                and self.headers.get("Host") == f"127.0.0.1:{CONTROL}"
                and self.headers.get("Origin") in ORIGINS
                and (not authenticated or secrets.compare_digest(
                    self.headers.get("X-Transfer-Key", ""), self.server.state.secret)))

    def do_OPTIONS(self):
        if not self.control_ok(False):
            self.reply(403)
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Transfer-Key")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        try:
            if self.server.control:
                if self.path == "/session" and self.control_ok(False):
                    self.reply(200, {"key": self.server.state.secret, "version": 1})
                else:
                    self.reply(403)
                return
            # LAN endpoint accepts only pinned TLS connections with an unguessable grant.
            token = self.path.removeprefix("/file/") if self.path.startswith("/file/") else ""
            with self.server.state.lock:
                grant = self.server.state.grants.get(token)
                path = self.server.state.files.get(grant["file"]) if grant else None
            if not path:
                self.reply(404)
                return
            size = path.stat().st_size
            r = self.headers.get("Range", "")
            import re
            m = re.fullmatch(r"bytes=(\d+)-(\d+)", r)
            if not m:
                self.reply(416)
                return
            start, end = map(int, m.groups())
            if not (0 <= start <= end < size and end - start + 1 <= MAX_PULL):
                self.reply(416)
                return
            self.send_response(206)
            self.send_header("Content-Length", str(end - start + 1))
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.send_header("Content-Type", "application/octet-stream")
            self.end_headers()
            with path.open("rb") as f:
                f.seek(start)
                left = end - start + 1
                sent = 0
                while left:
                    with self.server.state.lock:
                        if token not in self.server.state.grants:
                            self.close_connection = True
                            return
                    data = f.read(min(256 * 1024, left))
                    if not data:
                        break
                    self.wfile.write(data)
                    left -= len(data)
                    sent += len(data)
                    with self.server.state.lock:
                        if token in self.server.state.grants:
                            g = self.server.state.grants[token]
                            g["ranges"][start] = max(g["ranges"].get(start, 0), sent)
                            g["last"] = time.monotonic()
        except (OSError, ValueError):
            self.close_connection = True

    def do_POST(self):
        if not self.control_ok():
            self.close_connection = True
            self.reply(403)
            return
        state = self.server.state
        try:
            length = int(self.headers.get("Content-Length", "-1"))
            if self.path == "/stage":
                if not 0 <= length <= MAX_FILE or shutil.disk_usage(state.folder).free < length + 16 * 1024**2:
                    self.close_connection = True
                    self.reply(413)
                    return
                ident = secrets.token_hex(32)
                path = state.folder / ident
                try:
                    with path.open("xb") as f:
                        left = length
                        while left:
                            data = self.rfile.read(min(left, 1024 * 1024))
                            if not data:
                                raise OSError("incomplete upload")
                            f.write(data)
                            left -= len(data)
                    with state.lock:
                        state.files[ident] = path
                    self.reply(200, {"id": ident})
                except BaseException:
                    path.unlink(missing_ok=True)
                    raise
                return
            if not 0 <= length <= 8192:
                self.close_connection = True
                self.reply(413)
                return
            data = json.loads(self.rfile.read(length) or b"{}")
            if self.path == "/grant":
                with state.lock:
                    if data.get("id") not in state.files:
                        self.reply(404)
                        return
                    token = secrets.token_hex(32)
                    state.grants[token] = {"file": data["id"], "ranges": {}, "last": time.monotonic()}
                self.reply(200, {"token": token, "hosts": addresses(), "fingerprint": state.fingerprint})
            elif self.path == "/stats":
                with state.lock:
                    result = [{"token": t, "bytes": sum(g["ranges"].values()),
                               "idle": time.monotonic() - g["last"]} for t, g in state.grants.items()]
                self.reply(200, result)
            elif self.path == "/revoke":
                with state.lock:
                    state.grants.pop(data.get("token"), None)
                self.reply(200, {})
            elif self.path == "/remove":
                with state.lock:
                    ident = data.get("id")
                    path = state.files.pop(ident, None)
                    for token, g in list(state.grants.items()):
                        if g["file"] == ident:
                            del state.grants[token]
                if path:
                    try:
                        path.unlink(missing_ok=True)
                    except OSError:
                        pass
                self.reply(200, {})
            elif self.path == "/pull":
                self.pull(data)
            else:
                self.reply(404)
        except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException):
            self.close_connection = True
            try:
                self.reply(502)
            except OSError:
                pass

    def pull(self, data):
        import re
        hosts = data.get("hosts", [])
        token, pin = data.get("token", ""), data.get("fingerprint", "")
        start, length = data.get("start"), data.get("length")
        if (not isinstance(hosts, list) or len(hosts) > 8 or not re.fullmatch(r"[a-f0-9]{64}", token)
                or not re.fullmatch(r"[a-f0-9]{64}", pin) or type(start) is not int or type(length) is not int
                or start < 0 or not 0 < length <= MAX_PULL):
            self.reply(400)
            return
        for host in hosts:
            if not isinstance(host, str) or not private_ip(host):
                continue
            conn = http.client.HTTPSConnection(host, LAN, timeout=1.5, context=ssl._create_unverified_context())
            try:
                conn.connect()
                # Pin the ephemeral certificate obtained through the encrypted room.
                digest = hashlib.sha256(conn.sock.getpeercert(binary_form=True)).hexdigest()
                if not secrets.compare_digest(digest, pin):
                    continue
                conn.sock.settimeout(30)
                conn.request("GET", "/file/" + token, headers={"Range": f"bytes={start}-{start + length - 1}"})
                res = conn.getresponse()
                if res.status != 206:
                    continue
                body = res.read(length + 1)
                if len(body) != length:
                    continue
                self.reply(200, body, "application/octet-stream")
                return
            except (OSError, http.client.HTTPException):
                continue
            finally:
                conn.close()
        self.reply(502)


def main():
    with tempfile.TemporaryDirectory(prefix="transfer-helper-") as tmp:
        folder = Path(tmp)
        cert, key, fingerprint = certificate(folder)
        state = State(folder)
        state.fingerprint = fingerprint
        control = Server(("127.0.0.1", CONTROL), Handler)
        control.control, control.state = True, state
        lan = Server(("0.0.0.0", LAN), Handler)
        lan.control, lan.state = False, state
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(cert, key)
        lan.socket = context.wrap_socket(lan.socket, server_side=True)
        threading.Thread(target=lan.serve_forever, daemon=True).start()
        print("传输助手已启动。请在网页启用局域网高速模式。关闭此窗口即可退出。", flush=True)
        try:
            control.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            control.server_close()
            lan.shutdown()
            lan.server_close()


if __name__ == "__main__":
    main()
