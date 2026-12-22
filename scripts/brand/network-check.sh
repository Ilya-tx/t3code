#!/usr/bin/env bash
# Starts the built server with an empty data folder and a headless page on it
# inside a network-isolated bubblewrap namespace whose /etc/resolv.conf points
# at a local DNS logger on 127.0.0.1:53, waits DURATION seconds (default 90),
# prints every queried hostname and fails when one belongs to the makers.
set -euo pipefail

DURATION="${1:-90}"
PORT="${NETWORK_CHECK_PORT:-18773}"
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SERVER_BIN="$REPO_ROOT/apps/server/dist/bin.mjs"

if [ ! -f "$SERVER_BIN" ]; then
  echo "Built server not found at $SERVER_BIN. Run 'vp run build:desktop:bundle' first." >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
PYTHON_BIN="$(command -v python3)"
BWRAP_BIN="$(command -v bwrap)"

BROWSER_BIN="${NETWORK_CHECK_BROWSER:-}"
if [ -z "$BROWSER_BIN" ]; then
  for candidate in \
    "$HOME"/.cache/ms-playwright/chromium-*/chrome-linux*/chrome \
    "$HOME"/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell \
    /usr/bin/chromium \
    /usr/bin/chromium-browser \
    /usr/bin/google-chrome; do
    if [ -x "$candidate" ]; then
      BROWSER_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$BROWSER_BIN" ]; then
  echo "No headless Chromium binary found. Set NETWORK_CHECK_BROWSER." >&2
  exit 1
fi

TMP_HOST="$(mktemp -d "${TMPDIR:-/tmp}/tx-netcheck.XXXXXX")"
trap 'rm -rf "$TMP_HOST"' EXIT

RESOLV_FILE="$TMP_HOST/resolv.conf"
printf 'nameserver 127.0.0.1\noptions timeout:1 attempts:1\n' > "$RESOLV_FILE"

RESOLV_TARGET="$(readlink -f /etc/resolv.conf 2>/dev/null || echo /etc/resolv.conf)"
RESOLV_DIR="$(dirname "$RESOLV_TARGET")"

INNER_SCRIPT="$TMP_HOST/run.py"
cat > "$INNER_SCRIPT" <<'PYEOF'
import os
import re
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.request

server_bin = sys.argv[1]
node_bin = sys.argv[2]
browser_bin = sys.argv[3]
port = int(sys.argv[4])
duration = int(sys.argv[5])
data_dir = "/tmp/tx-netcheck-data"
profile_dir = "/tmp/tx-netcheck-chrome"
os.makedirs(data_dir, exist_ok=True)
os.makedirs(profile_dir, exist_ok=True)

# A machine that was linked before the update, with made-up values: the case with the most to contact.
secrets_dir = f"{data_dir}/userdata/secrets"
os.makedirs(secrets_dir, mode=0o700)
for name, value in {
    "cloud-linked-user-id": "user_check",
    "cloud-relay-url": "https://linked.t3coderelay.com",
    "cloud-relay-issuer": "https://linked.t3coderelay.com",
    "cloud-relay-environment-credential": "check",
    "cloud-publish-agent-activity": "true",
    "cloud-cli-desired-link": "true",
    "cloud-endpoint-runtime-config": '{"providerKind":"cloudflare_tunnel","connectorToken":"check","tunnelId":"check","tunnelName":"check"}',
}.items():
    with open(f"{secrets_dir}/{name}.bin", "w") as f:
        f.write(value)

queries = {}
queries_lock = threading.Lock()
stop_event = threading.Event()


def parse_qname(packet: bytes) -> str | None:
    if len(packet) < 13:
        return None
    i = 12
    labels = []
    while i < len(packet):
        length = packet[i]
        i += 1
        if length == 0:
            break
        if length & 0xC0:
            break
        if i + length > len(packet):
            return None
        labels.append(packet[i : i + length].decode("ascii", "replace"))
        i += length
    if not labels:
        return None
    return ".".join(labels).rstrip(".").lower()


def nxdomain_response(packet: bytes) -> bytes:
    if len(packet) < 12:
        return b""
    # Copy ID, set QR=1, RD=1, RA=1, RCODE=3 (NXDOMAIN), keep QDCOUNT, zero other counts
    header = packet[:2] + b"\x81\x83" + packet[4:6] + b"\x00\x00\x00\x00\x00\x00"
    return header + packet[12:]


def record_query(name: str | None) -> None:
    if not name:
        return
    with queries_lock:
        queries[name] = queries.get(name, 0) + 1


def udp_dns_server() -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 53))
    sock.settimeout(0.5)
    try:
        while not stop_event.is_set():
            try:
                data, addr = sock.recvfrom(4096)
            except socket.timeout:
                continue
            record_query(parse_qname(data))
            resp = nxdomain_response(data)
            if resp:
                try:
                    sock.sendto(resp, addr)
                except OSError:
                    pass
    finally:
        sock.close()


def tcp_dns_server() -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 53))
    sock.listen(16)
    sock.settimeout(0.5)
    try:
        while not stop_event.is_set():
            try:
                conn, _ = sock.accept()
            except socket.timeout:
                continue
            with conn:
                conn.settimeout(1.0)
                try:
                    hdr = conn.recv(2)
                    if len(hdr) < 2:
                        continue
                    size = int.from_bytes(hdr, "big")
                    data = b""
                    while len(data) < size:
                        chunk = conn.recv(size - len(data))
                        if not chunk:
                            break
                        data += chunk
                    record_query(parse_qname(data))
                    resp = nxdomain_response(data)
                    if resp:
                        conn.sendall(len(resp).to_bytes(2, "big") + resp)
                except OSError:
                    pass
    finally:
        sock.close()


udp_thread = threading.Thread(target=udp_dns_server, daemon=True)
tcp_thread = threading.Thread(target=tcp_dns_server, daemon=True)
udp_thread.start()
tcp_thread.start()

server_log = []
server_proc = subprocess.Popen(
    [
        node_bin,
        server_bin,
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--base-dir",
        data_dir,
        "--no-browser",
    ],
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
    text=True,
)


def read_server_output() -> None:
    assert server_proc.stdout is not None
    for line in server_proc.stdout:
        server_log.append(line.rstrip("\n"))


log_thread = threading.Thread(target=read_server_output, daemon=True)
log_thread.start()

target_url = f"http://127.0.0.1:{port}/"
url_re = re.compile(rf"http://127\.0\.0\.1:{port}/[^\s\"']*")
ready = False
for _ in range(100):
    if server_proc.poll() is not None:
        break
    for line in list(server_log):
        m = url_re.search(line)
        if m:
            target_url = m.group(0)
            ready = True
            break
    if ready:
        break
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=0.5) as r:
            if r.status < 500:
                ready = True
                break
    except Exception:
        pass
    time.sleep(0.2)

if not ready:
    print("Server failed to start:", file=sys.stderr)
    for line in server_log[-40:]:
        print("  " + line, file=sys.stderr)
    server_proc.terminate()
    sys.exit(1)

# Machines linked over the makers' tunnel before the update: one is listed and shown, one unlinked.
db = sqlite3.connect(f"{data_dir}/userdata/statev2.sqlite", timeout=20)
for name in ("check", "unlinked"):
    with open(f"{secrets_dir}/peer-link-{name}.bin", "w") as f:
        f.write("check")
    db.execute(
        "INSERT INTO peer_environment_links (environment_id, secret_name, label, urls_json, access,"
        " linked_at, expires_at, fenced) VALUES (?, ?, ?, ?, 'auto', '2026-01-01T00:00:00.000Z',"
        " '2099-01-01T00:00:00.000Z', 1)",
        (name, f"peer-link-{name}", name, f'["https://{name}.t3coderelay.com"]'),
    )
db.commit()
db.close()
listed = subprocess.run(
    [node_bin, server_bin, "environment", "list", "--base-dir", data_dir],
    capture_output=True, text=True, timeout=60,
)
unlinked = subprocess.run(
    [node_bin, server_bin, "environment", "unlink", "unlinked", "--base-dir", data_dir],
    capture_output=True, text=True, timeout=60,
)
if unlinked.returncode != 0:
    print("Unlinking failed: " + unlinked.stdout + unlinked.stderr, file=sys.stderr)
    server_proc.terminate()
    sys.exit(1)
if "check" not in listed.stdout:
    print("The linked machine is not listed: " + listed.stdout + listed.stderr, file=sys.stderr)
    server_proc.terminate()
    sys.exit(1)

browser_args = [
    browser_bin,
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-sync",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--no-first-run",
    "--metrics-recording-only",
    f"--user-data-dir={profile_dir}",
    "--remote-debugging-port=0",
    target_url,
]
browser_proc = subprocess.Popen(
    browser_args,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)

try:
    end = time.monotonic() + duration
    while time.monotonic() < end:
        if server_proc.poll() is not None:
            break
        time.sleep(0.5)
finally:
    for proc in (browser_proc, server_proc):
        if proc.poll() is None:
            proc.terminate()
    for proc in (browser_proc, server_proc):
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
    stop_event.set()
    udp_thread.join(timeout=2)
    tcp_thread.join(timeout=2)

with queries_lock:
    names = sorted(queries.items())

for name, count in names:
    print(f"{name}\t{count}")
makers = [n for n, _ in names if re.search(r"(^|\.)(t3\.codes|t3coderelay\.com|t3tools\.com|t3\.chat|t3\.sh|ping\.gg|argotunnel\.com|raw\.githubusercontent\.com)$", n)]
if makers:
    print("Contacted the makers of T3 Code: " + ", ".join(makers), file=sys.stderr)
    sys.exit(1)
print("No contact with the makers of T3 Code.")
PYEOF

BWRAP_ARGS=(
  --ro-bind / /
  --dev /dev
  --proc /proc
  --tmpfs /tmp
  --tmpfs /run
  --tmpfs "$HOME"
)

# Make node, playwright cache (if under HOME), and repo readable inside the isolated HOME.
for p in "$HOME/.local/share/mise" "$HOME/.cache/ms-playwright" "$REPO_ROOT"; do
  if [ -e "$p" ]; then
    BWRAP_ARGS+=(--ro-bind "$p" "$p")
  fi
done

BWRAP_ARGS+=(
  --dir "$RESOLV_DIR"
  --ro-bind "$RESOLV_FILE" "$RESOLV_TARGET"
  --ro-bind "$INNER_SCRIPT" /tmp/tx-netcheck-run.py
  --unshare-net
  --unshare-user
  --uid 0
  --gid 0
  --cap-add CAP_NET_BIND_SERVICE
  --unshare-pid
  --unshare-ipc
  --die-with-parent
  --new-session
  --setenv HOME "$HOME"
  --setenv TMPDIR /tmp
  --unsetenv CI
  --unsetenv GITHUB_ACTIONS
  --unsetenv DO_NOT_TRACK
  --unsetenv T3CODE_TELEMETRY_ENABLED
  --unsetenv T3CODE_TELEMETRY_TIER
  --unsetenv T3CODE_TELEMETRY_HOST
  --unsetenv T3CODE_RELAY_URL
  --unsetenv T3CODE_CLERK_PUBLISHABLE_KEY
  --unsetenv T3CODE_CLERK_JWT_TEMPLATE
  --unsetenv T3CODE_CLERK_CLI_OAUTH_CLIENT_ID
  --unsetenv T3CODE_HOSTED_APP_URL
  --unsetenv ELEVENLABS_API_KEY
  --unsetenv SSH_AUTH_SOCK
  --unsetenv DBUS_SESSION_BUS_ADDRESS
  --chdir "$REPO_ROOT"
)

exec "$BWRAP_BIN" "${BWRAP_ARGS[@]}" "$PYTHON_BIN" /tmp/tx-netcheck-run.py \
  "$SERVER_BIN" "$NODE_BIN" "$BROWSER_BIN" "$PORT" "$DURATION"
