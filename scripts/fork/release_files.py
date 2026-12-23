#!/usr/bin/env python3
"""release_files.py <assets folder> <version>: add what switch-to-tx.sh needs to a release.

Copies the two scripts and writes tx-release.json: the version, the database step and the unpacked
size of each package. The step is what the program in the release itself says after it has started
on an empty home, so nobody has to type it. Runs on Linux x64, before the checksums are made.
"""
import json, os, pathlib, re, shutil, socket, subprocess, sys, tarfile, tempfile, time, urllib.request, zipfile

HERE = pathlib.Path(__file__).resolve().parent


def on_disk(sizes):
    """Files take whole blocks of 4096 bytes."""
    return sum(-(-size // 4096) * 4096 for size in sizes)


def answer(program, scratch):
    """What a freshly started program says about itself: (version, database step)."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    home = scratch / "home"
    home.mkdir()
    env = {"PATH": "", "HOME": str(home), "TMPDIR": str(scratch), "T3CODE_HOME": str(home), "T3CODE_TELEMETRY_ENABLED": "false"}
    with open(scratch / "log", "w+") as log:
        server = subprocess.Popen([program, "serve", "--host", "127.0.0.1", "--port", str(port), "--no-browser"],
                                  cwd=scratch, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        try:
            for _ in range(120):
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/.well-known/t3/environment", timeout=5) as r:
                        text = r.read().decode()
                    return re.search(r'"serverVersion":"([^"]+)"', text)[1], int(re.search(r'"databaseMigration":(\d+)', text)[1])
                except (OSError, TypeError):
                    if server.poll() is not None:
                        break
                    time.sleep(0.5)
            log.seek(0)
            raise SystemExit(f"The program did not say its database step:\n{log.read()[-2000:]}")
        finally:
            server.terminate()
            try:
                server.wait(15)
            except subprocess.TimeoutExpired:
                server.kill()


def main(assets, version):
    linux, mac = assets / f"t3-{version}-linux-x64.tar.gz", assets / f"TX-{version}-arm64.zip"
    unpacked = {}
    with tempfile.TemporaryDirectory() as folder:
        scratch = pathlib.Path(folder)
        subprocess.run(["tar", "-xzf", linux, "-C", scratch, "--strip-components=1"], check=True)
        said, step = answer(scratch / "t3", scratch)
    if said != version:
        raise SystemExit(f"the program says {said}, not {version}")
    with tarfile.open(linux) as t:
        unpacked[linux.name] = on_disk(m.size for m in t if m.isfile())
    if mac.exists():
        with zipfile.ZipFile(mac) as z:
            unpacked[mac.name] = on_disk(i.file_size for i in z.infolist())
    for name in ("switch-to-tx.sh", "tx_switch.py"):
        shutil.copyfile(HERE / name, assets / name)
    (assets / "tx-release.json").write_text(json.dumps({"version": version, "step": step, "unpacked": unpacked}, indent=2) + "\n")
    print((assets / "tx-release.json").read_text(), end="")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    main(pathlib.Path(sys.argv[1]).resolve(), sys.argv[2])
