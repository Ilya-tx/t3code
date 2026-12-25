#!/usr/bin/env python3
"""Runs the real switch-to-tx.sh and tx_switch.py on a made-up T3 Code, with a stand-in for GitHub.

  python3 scripts/fork/switch-to-tx.test.py [words from a test name]

On Linux it plays the service, on a Mac the app. Everything lies in a temp folder: no real home, app,
service, keychain or network. No program is ever run from inside the made-up apps.
The runs cannot reach the real app or service either, and they end when the tests are cut off.
"""
import contextlib, hashlib, http.server, io, json, os, pathlib, platform, plistlib, pty, re, shutil, signal, sqlite3, subprocess, sys, tarfile, tempfile, threading, time, zipfile
from concurrent.futures import ThreadPoolExecutor

HERE = pathlib.Path(__file__).resolve().parent
MAC = platform.system() == "Darwin"
OLD, NEW, STEP = "0.1.17", "26.12.2", 181
PACKAGE = f"TX-{NEW}-arm64.zip" if MAC else f"t3-{NEW}-linux-x64.tar.gz"

# What the tests and all they start may not do on a Mac: open, control or stop anything of the person at it.
BOX = """(version 1) (allow default) (deny appleevent-send) (deny signal) (allow signal (target same-sandbox))
  (deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/bin/launchctl") (literal "/usr/bin/security"))
  (allow process-exec (literal "/bin/ps") (with no-sandbox))
  (deny file-read* file-write* (subpath "HOME/.t3")) (deny file-write* (subpath "/Applications") (subpath "HOME/Applications") (subpath "HOME/Library"))"""


def out_of_reach(env):
    """Without its stand-ins a run would find the real tools. They must not work for it."""
    for tool, *words in (["/usr/bin/osascript", "-e", "1"], ["/usr/bin/open", "-h"]) if MAC else ([shutil.which("systemctl"), "--user", "show", "-p", "Version"],):
        with contextlib.suppress(PermissionError):
            if tool and subprocess.run([tool, *words], env=env, capture_output=True).returncode == 0:
                raise SystemExit(f"These tests could reach the real apps and services of this computer with {tool}.")


def typed(answers, command):
    """A terminal window of its own, with somebody who answers each question."""
    pid, fd = pty.fork()
    if pid == 0:
        os.execvp(command[0], command)
    seen = b""
    while True:
        try:
            data = os.read(fd, 4096)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
        seen += data
        if re.search(rb"Type yes to [a-z ]+: $", seen) and answers:
            os.write(fd, answers.pop(0).encode() + b"\n")
            seen = b""
    raise SystemExit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) if hasattr(os, "waitstatus_to_exitcode") else os.waitpid(pid, 0)[1] >> 8)


def database(file, projects):
    file.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.closing(sqlite3.connect(file)) as c:
        c.execute("pragma journal_mode=wal")  # as the real one
        c.executescript("""create table effect_sql_migrations(migration_id int); insert into effect_sql_migrations values(161);
          create table projection_projects(workspace_root, deleted_at);
          create table orchestration_v2_projection_threads(thread_id, title, deleted_at); insert into orchestration_v2_projection_threads values('a','A',null);
          create table orchestration_v2_projection_messages(x); insert into orchestration_v2_projection_messages values(1),(2);
          create table orchestration_v2_projection_runs(thread_id,status); create table peer_environment_links(x); create table scheduled_tasks(x);
          create table auth_sessions(subject, last_connected_at); insert into auth_sessions values('desktop-bootstrap','2026-01-01T00:00:00.000Z');""")
        c.executemany("insert into projection_projects values(?,null)", [(str(p),) for p in projects])
        c.commit()


def fake_app(folder, name, version, bid):
    contents = folder / name / "Contents"
    (contents / "MacOS").mkdir(parents=True)
    (contents / "MacOS/prog").write_text("not a program")
    (contents / "Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable": "prog", "CFBundleShortVersionString": version, "CFBundleIdentifier": bid}))
    return folder / name


class World:
    """One machine with T3 Code on it, and one GitHub."""

    def __init__(self):
        self.root = pathlib.Path(tempfile.mkdtemp(prefix="txkit-")).resolve()
        # However the tests end, what they started and wrote goes with them: this waits for the pipe to close.
        self.guard = subprocess.Popen(["/bin/sh", "-c", 'read -r _; for i in 1 2 3 4 5; do pkill -9 -f "$0/"; sleep 0.2; done; rm -rf "$0"', self.root], stdin=subprocess.PIPE, start_new_session=True)
        self.home, self.bin, self.files = self.root / "home", self.root / "bin", self.root / "github"
        self.kit, self.data = self.home / ".t3-switch", self.home / ".t3/userdata"
        for d in (self.home, self.bin, self.files):
            d.mkdir()
        self.out, self.asked, self.cut, self.ranges, self.up = "", [], [], True, True
        self.looks, self.pause = 0, None  # TX takes 6 seconds for this one of its answers
        self.board = self.home / "work/board/board.jsonl"
        self.board.parent.mkdir(parents=True)
        self.board.write_text("{}\n")
        database(self.data / "statev2.sqlite", [self.home / "work", self.home / "other"])
        (self.data / "environment-id").write_text("e")
        (self.data / "settings.json").write_text("before")
        self.running = self.root / "running"
        world = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a): pass

            def answer(self, code, body, **headers):
                self.send_response(code)
                for k, v in {"content-length": len(body), **headers}.items():
                    self.send_header(k.replace("_", "-"), str(v))
                self.end_headers()
                return body

            def do_GET(self):
                name = pathlib.Path(self.path).name
                if "well-known" in self.path:
                    world.looks += NEW in (world.running.read_text() if world.running.exists() else "")
                    if world.looks == world.pause:
                        time.sleep(6)
                    text = world.running.read_bytes() if world.running.exists() else b""
                    self.wfile.write(self.answer(200 if text else 503, text))
                elif not world.up:
                    self.answer(503, b"")
                elif self.path == "/releases":
                    self.wfile.write(self.answer(200, json.dumps(world.releases).encode()))
                elif not (world.files / name).is_file():
                    self.answer(404, b"")
                else:
                    data = (world.files / name).read_bytes()
                    start = int((re.match(r"bytes=(\d+)-", self.headers.get("range", "")) or [0, 0])[1])
                    world.asked.append((name, start))
                    if start and start >= len(data):
                        return self.answer(416, b"")
                    if start and world.ranges:
                        data = self.answer(206, data[start:], content_range=f"bytes {start}-{len(data) - 1}/{len(data)}")
                    else:
                        data = self.answer(200, data)
                    if name == PACKAGE and world.cut:
                        data = data[:world.cut.pop(0)]
                        self.close_connection = True
                    self.wfile.write(data)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.handle_error = lambda *a: None  # curl hangs up on purpose in some tests
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.stub("python3", f'exec "{sys.executable}" "$@"')  # the Python that runs the tests
        self.machine()
        self.release(NEW)
        # The fork's release from before TX is newer on the page, but no TX release.
        self.releases = [self.entry("0.1.18", [f"t3-0.1.18-linux-x64.tar.gz", "SHA256SUMS"], "2026-12-30"), self.entry(NEW, [f.name for f in self.files.iterdir()], "2026-12-23")]
        self.env = {**os.environ, "HOME": str(self.home), "PATH": f"{self.bin}:{os.environ['PATH']}", "TX_API": f"{self.url}/releases", "TX_PAUSE": "0", "TX_APPS": str(self.root / "Applications"),
                    "TX_SWITCH_TEST": json.dumps({"settle": 1, "patience": 6, "quit_patience": 3, "window_patience": 3, "last_patience": 15, "closing": 2, "test_backup": False, "reserve": 2_000_000})}
        if not MAC:
            # No way to the real services; the stand-in also has a name that no real service has.
            nowhere = self.root / "no-systemd"
            self.env.update(XDG_RUNTIME_DIR=str(nowhere), DBUS_SESSION_BUS_ADDRESS=f"unix:path={nowhere}")
        out_of_reach(self.env)
        self.start()

    def entry(self, version, names, day):
        size = lambda n: (self.files / n).stat().st_size if (self.files / n).exists() else 1
        return {"tag_name": f"v{version}", "draft": False, "prerelease": True, "published_at": f"{day}T00:00:00Z",
                "assets": [{"name": n, "size": size(n), "state": "uploaded", "browser_download_url": f"{self.url}/f/{n}"} for n in names]}

    def stub(self, name, body):
        (self.bin / name).write_text("#!/bin/bash\n" + body + "\n")
        (self.bin / name).chmod(0o755)

    def answers(self):
        """Shell lines: the version in $v now answers, and TX has upgraded the database. A file named
        silent-<version> keeps it from answering, one named no-window keeps the app's window away."""
        return f"""[ -f "{self.root}/silent-$v" ] && exit 0; s=161; [ $v = {NEW} ] && s={STEP}
          "{sys.executable}" -c "import os,sqlite3;c=sqlite3.connect('{self.data}/statev2.sqlite');c.execute('update effect_sql_migrations set migration_id=$s');os.path.exists('{self.root}/no-window') or c.execute(\\"insert into auth_sessions values('desktop-bootstrap',strftime('%Y-%m-%dT%H:%M:%fZ','now'))\\");c.commit()"
          echo '{{"origin":"{self.url}"}}' > "{self.data}/server-runtime.json"; echo "{{\\"environmentId\\":\\"e\\",\\"serverVersion\\":\\"$v\\",\\"databaseMigration\\":$s}}" > "{self.running}" """

    def machine(self):
        if MAC:
            self.old_app = fake_app(self.root / "Applications", "T3 Code (Beta).app", OLD, "old.id")
            self.stub("open", f"""a="$1"; (exec -a "$a/Contents/MacOS/prog" /bin/sleep 999) >/dev/null 2>&1 & echo $! > "{self.root}/pid"; v=$(sed -n 's#.*<string>\\([0-9][0-9.]*\\)</string>.*#\\1#p' "$a/Contents/Info.plist")\n{self.answers()}""")
            self.stub("osascript", f"""rm -f "{self.running}"; kill -9 $(cat "{self.root}/pid")""")
            command = self.home / ".local/bin/t3"
            command.parent.mkdir(parents=True)
            (self.home / ".t3/bin").mkdir(parents=True, exist_ok=True)
            command.symlink_to(self.home / ".t3/bin/t3")
            for name in ("codesign", "security", "xattr"):
                self.stub(name, "exit 0")
            self.stub("pgrep", "exit 1")  # a real password window of macOS is not the business of the tests
        else:
            versions = self.home / ".t3/runtime/versions"
            (versions / OLD).mkdir(parents=True)
            (versions / OLD / "t3").write_text("old program")
            (self.home / ".t3/runtime/service-state.json").write_text(json.dumps({"protocol": 4, "activeVersion": OLD}))
            self.unit = self.home / ".config/systemd/user/txkit-stand-in.service"
            self.unit.parent.mkdir(parents=True)
            self.unit.write_text(f"[Unit]\nDescription=T3 Code server\n[Service]\nEnvironment=T3CODE_HOME={self.home}/.t3\nExecStart={versions}/{OLD}/t3 __service-launcher\n")
            self.launcher = self.home / ".local/bin/t3"
            self.launcher.parent.mkdir(parents=True)
            self.launcher.write_text(f"#!/bin/sh\nexec '{versions}/{OLD}/t3' \"$@\"\n")
            self.stub("systemctl", f"""case "$2" in start) v=$(sed -n 's#^ExecStart=.*/versions/\\([^/]*\\)/t3.*#\\1#p' "{self.unit}")\n{self.answers()};;
              stop) rm -f "{self.running}";; show) [ -f "{self.running}" ] && echo 77 || echo 0;; esac""")
            self.stub("fuser", "exit 1")

    def stop(self):
        subprocess.run(["osascript"] if MAC else ["systemctl", "--user", "stop", "x"], env=self.env, capture_output=True)

    def by_hand(self, version):
        """The owner installs this T3 Code over TX, without the way back."""
        self.stop()
        if MAC:
            if (self.root / "Applications/TX.app").exists():
                os.rename(self.root / "Applications/TX.app", self.root / "trash.app")
            fake_app(self.root / "Applications", "T3 Code (Beta).app", version, "old.id")
        else:
            folder = self.home / ".t3/runtime/versions" / version
            folder.mkdir()
            (folder / "t3").write_text("old program")
            for f in (self.unit, self.launcher, self.home / ".t3/runtime/service-state.json"):
                f.write_text(f.read_text().replace(NEW, version))

    def start(self):
        subprocess.run(["open", self.old_app] if MAC else ["systemctl", "--user", "start", "x"], env=self.env, check=True)

    def release(self, version, filler=6_000_000):
        noise = os.urandom(filler)  # large enough to be downloaded as a package
        if MAC:
            tree = fake_app(self.root / "made", "TX.app", version, "new.id")
            (tree / "Contents/noise").write_bytes(noise)
            subprocess.run(["ditto", "-c", "-k", "--keepParent", tree, self.files / PACKAGE], check=True)
            shutil.rmtree(self.root / "made")
        else:
            with tarfile.open(self.files / PACKAGE, "w:gz") as t:
                for name, data in (("t3", f"#!/bin/sh\necho {version}\n".encode()), ("noise", noise)):
                    item = tarfile.TarInfo(f"t3-{version}/{name}")
                    item.size, item.mode = len(data), 0o755
                    t.addfile(item, io.BytesIO(data))
        for name in ("switch-to-tx.sh", "tx_switch.py"):
            shutil.copy(HERE / name, self.files)
        (self.files / "tx-release.json").write_text(json.dumps({"version": version, "step": STEP, "unpacked": {PACKAGE: filler}}))
        self.sums()

    def sums(self, leave_out=()):
        (self.files / "SHA256SUMS").write_text("".join(f"{hashlib.sha256(f.read_bytes()).hexdigest()}  {f.name}\n" for f in sorted(self.files.iterdir()) if f.name not in ("SHA256SUMS", *leave_out)))

    def run(self, *words, answers=("yes",), wrap=None, saved=False, terminal=True, **env):
        """The command as the owner pastes it: through a pipe. Returns the exit code, keeps the text in self.last."""
        line = f'/bin/bash "{self.kit}/switch-to-tx.sh" "$@"' if saved else f'set -o pipefail; cat "{HERE}/switch-to-tx.sh" | (exec -a "$0" /bin/bash -s -- "$@")'
        command = [*(wrap or []), "/bin/bash", "-c", line, f"{self.root}/run", *words]
        if terminal:
            command = [sys.executable, __file__, "--typed", json.dumps(list(answers)), *command]
        p = subprocess.run(command, env={**self.env, **env}, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=90, start_new_session=True)
        self.last = p.stdout.replace("\r\n", "\n")
        self.out += f"\n$ {' '.join(words) or '(no words)'} -> {p.returncode}\n{self.last}"
        return p.returncode

    def now(self):
        """Which app answers, which one is installed, at which database step."""
        text = json.loads(self.running.read_text())["serverVersion"] if self.running.exists() else None
        with contextlib.closing(sqlite3.connect(self.data / "statev2.sqlite")) as c:
            step = c.execute("select migration_id from effect_sql_migrations").fetchone()[0]
        if MAC:
            place = "+".join(sorted(p.name for p in (self.root / "Applications").iterdir()))
        else:
            place = "+".join(sorted({re.search(r"versions/([^/]+)/", f.read_text())[1] for f in (self.unit, self.launcher)}))
        return text, place, step

    def note(self, **changes):
        """The newest note of a switch; None takes a word out."""
        file = sorted(self.kit.glob("tx-switch-*/before.json"))[-1]
        file.write_text(json.dumps({k: v for k, v in {**json.loads(file.read_text()), **changes}.items() if v is not None}))
        return file

    def write(self, sql):
        with contextlib.closing(sqlite3.connect(self.data / "statev2.sqlite")) as c:
            rows = c.execute(sql).fetchall()
            c.commit()
        return rows

    messages = property(lambda self: self.write("select count(*) from orchestration_v2_projection_messages")[0][0])
    old = property(lambda self: self.now() == (OLD, "T3 Code (Beta).app" if MAC else OLD, 161))
    new = property(lambda self: self.now() == (NEW, "TX.app" if MAC else NEW, STEP))
    backups = property(lambda self: len(list(self.kit.glob("tx-switch-*"))))
    got = property(lambda self: [a for a in self.asked if a[0] == PACKAGE])

    def close(self):
        self.server.shutdown()
        self.guard.communicate()
        for pid in subprocess.run(["pgrep", "-f", str(self.root)], capture_output=True, text=True).stdout.split():
            with contextlib.suppress(OSError):
                os.kill(int(pid), signal.SIGKILL)


TESTS = {}
def test(f): TESTS[f.__name__.replace("_", " ")] = f; return f


@test
def switches_with_one_yes(w):
    assert w.run() == 0 and w.new and w.backups == 1
    assert (w.data / "board/location").read_text() == f"{w.board}\n", "the shared board was not found"
    assert w.last.count("Type yes") == 1 and "now runs TX" in w.last

@test
def a_bad_checksum_is_refused_then_works_once_it_is_right(w):
    good = (w.files / PACKAGE).read_bytes()
    (w.files / PACKAGE).write_bytes(good[:-9] + b"tampered!")
    assert w.run() == 1 and w.old and not w.backups and "does not match its checksum" in w.last and "Type yes" not in w.last
    assert not list(w.kit.glob("release/*.part")) and not (w.kit / "release" / PACKAGE).exists()
    (w.files / PACKAGE).write_bytes(good)
    assert w.run() == 0 and w.new

@test
def a_changed_script_in_the_release_is_refused(w):
    (w.files / "tx_switch.py").write_text("print('something else')")
    assert w.run() == 1 and w.old and "tx_switch.py does not match its checksum" in w.last and not (w.kit / "tx_switch.py").exists()

@test
def a_missing_file_in_the_release_is_refused(w):
    for name in (PACKAGE, "tx_switch.py", "SHA256SUMS", "tx-release.json"):
        kept, w.releases[1]["assets"] = w.releases[1]["assets"], [a for a in w.releases[1]["assets"] if a["name"] != name]
        assert w.run() == 1 and w.old and f"missing: {name}" in w.last, name
        w.releases[1]["assets"] = kept

@test
def a_file_without_a_checksum_is_refused(w):
    w.sums(leave_out=[PACKAGE])
    assert w.run() == 1 and w.old and "no checksum" in w.last and not w.got

@test
def no_TX_release_yet(w):
    w.releases.pop()
    assert w.run() == 1 and w.old and "There is no TX release yet" in w.last
    w.releases.clear()
    assert w.run() == 1 and w.old and "There is no TX release yet" in w.last

@test
def GitHub_does_not_answer(w):
    w.up = False
    assert w.run() == 1 and w.old and "GitHub does not answer" in w.last
    w.up = True
    assert w.run(TX_API=f"{w.url}/f/nothing") == 1 and w.old and "knows no releases" in w.last

@test
def the_newest_or_the_named_release(w):
    names = [a["name"] for a in w.releases[1]["assets"]]
    w.releases.append(w.entry("26.12.1", [n.replace(NEW, "26.12.1") for n in names], "2026-12-22"))
    w.releases.append({**w.entry("26.12.9", names, "2026-12-31"), "draft": True})
    assert w.run("check", "--version", "26.11.1") == 1 and "no TX release 26.11.1" in w.last
    assert w.run("check", "--version", "26.12.1") == 1 and f"no checksum for {PACKAGE.replace(NEW, '26.12.1')}" in w.last
    assert w.run("--version", "v" + NEW) == 0 and w.new

@test
def too_little_disk_stops_before_the_download(w):
    assert w.run(TX_SWITCH_TEST='{"unpacked": 1000000000000000}') == 1 and w.old and not w.got and not w.backups
    assert "GB free" in w.last and "GB needed. Nothing was changed" in w.last

@test
def a_disk_that_fills_up_meanwhile_stops_before_any_change(w):
    # The first looks find room. While the package is unpacked, the chats grow beyond any disk, on paper.
    tool, chats = "ditto" if MAC else "tar", w.data / "statev2.sqlite"
    size = chats.stat().st_size
    w.stub(tool, f"""{shutil.which(tool)} "$@" || exit 1; "{sys.executable}" -c "import os; os.truncate('{chats}', 8 * 10**12)" """)
    assert w.run() == 1 and "GB needed. Nothing was changed" in w.last, w.last
    os.truncate(chats, size)
    assert w.old and not list(w.kit.glob("*/reserve")) and not list(w.kit.glob("*/new"))

@test
def inside_T3_it_refuses(w):
    if MAC:
        line = f'cat "{HERE}/switch-to-tx.sh" | /bin/bash -s -- "$@"; exit ${{PIPESTATUS[1]}}'
        wrap = ["/bin/bash", "-c", f'exec -a "{w.old_app}/Contents/MacOS/prog" /bin/bash -c \'"$@"; exit $?\' x "$@"', "x"]
    else:
        # Only systemd-run itself talks to the user's own manager, not what it starts.
        bus = lambda env: ["env", *(f"{k}={env.get(k, '')}" for k in ("XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"))]
        scope = lambda end: ["systemd-run", "--user", "--scope", "--quiet", "--collect", f"--unit=t3code-kit-test-{os.getpid()}-{time.time_ns()}{end}"]
        if subprocess.run([*scope("a"), "true"], capture_output=True).returncode:
            return "SKIP  no user systemd here"
        wrap = [*bus(os.environ), *scope("b"), *bus(w.env)]
    assert w.run(wrap=wrap) == 1 and w.old and not w.got and "belongs to T3" in w.last
    assert w.run("check", wrap=wrap) == 0 and w.old and "belongs to T3" in w.last
    assert w.run() == 0 and w.new
    assert w.run("back", wrap=wrap) == 1 and w.new and "plain terminal" in w.last

@test
def answering_no_changes_nothing(w):
    for word in ("no", "", "yess"):
        assert w.run(answers=[word]) == 0 and w.old and not w.backups and "Nothing was changed" in w.last
    assert len(w.got) == 1, "the package was downloaded again"

@test
def running_it_twice_is_safe(w):
    assert w.run() == 0 and w.new
    settings = (w.kit / "switch.json").read_text()
    assert w.run() == 0 and w.new and w.backups == 1 and "already on this machine" in w.last and "Type yes" not in w.last
    assert (w.kit / "switch.json").read_text() == settings

@test
def back_and_forth(w):
    assert w.run("back") == 1 and "no switch to undo" in w.last
    assert w.run() == 0 and w.new
    (w.data / "settings.json").write_text("changed in TX")
    assert w.run("back", answers=["no"]) == 1 and w.new
    assert w.run("back") == 0 and w.old and (w.data / "settings.json").read_text() == "before"
    assert w.run("back") == 1 and w.old and "no switch to undo" in w.last
    assert w.run() == 0 and w.new and w.backups == 2

@test
def the_command_tx_comes_and_goes_with_TX(w):
    tx = w.home / ".local/bin/tx"
    assert w.run() == 0 and w.new and os.readlink(tx) == "t3"
    assert w.run("back") == 0 and w.old and not os.path.lexists(tx)
    tx.write_text("somebody else's")
    assert w.run() == 0 and w.new and w.run("back") == 0 and w.old and tx.read_text() == "somebody else's"

@test
def a_folder_of_commands_that_cannot_change_costs_only_the_short_name(w):
    if not MAC:
        return "SKIP  the service has its launcher in it"
    folder = w.home / ".local/bin"
    folder.chmod(0o555)
    try:
        assert w.run() == 0 and w.new and "tx could not be made" in w.last and w.run("back") == 0 and w.old
        folder.chmod(0o755)
        assert w.run() == 0 and w.new and (folder / "tx").is_symlink()
        folder.chmod(0o555)
        assert w.run("back") == 0 and w.old and "tx could not be removed" in w.last and w.run() == 0 and w.new
    finally:
        folder.chmod(0o755)

@test
def back_without_the_internet(w):
    assert w.run() == 0 and w.new
    w.up = False
    assert w.run("back", saved=True) == 0 and w.old and "runs T3 Code again" in w.last

@test
def back_after_TX_updated_itself(w):
    assert w.run() == 0
    if MAC:
        plist = w.root / "Applications/TX.app/Contents/Info.plist"
        plist.write_bytes(plistlib.dumps({**plistlib.loads(plist.read_bytes()), "CFBundleShortVersionString": "26.12.3"}))
    else:
        for f in (w.unit, w.launcher, w.home / ".t3/runtime/service-state.json"):
            f.write_text(f.read_text().replace(NEW, "26.12.3"))
    w.running.write_text(w.running.read_text().replace(NEW, "26.12.3"))
    assert w.run() == 0 and w.backups == 1 and "already on this machine" in w.last
    assert w.run("back") == 0 and w.old

@test
def a_cut_off_download_goes_on(w):
    w.cut = [2_000_000, 1_000_000]
    assert w.run() == 0 and w.new and [at for _, at in w.got] == [0, 2_000_000, 3_000_000], w.got

@test
def a_download_that_keeps_breaking_goes_on_next_time(w):
    w.cut = [1_000_000] * 5
    assert w.run() == 1 and w.old and "goes on from there" in w.last
    assert w.run() == 0 and w.new and w.got[-1][1] == 5_000_000, w.got

@test
def a_server_that_cannot_go_on_starts_again(w):
    w.cut, w.ranges = [2_000_000], False
    assert w.run() == 0 and w.new

@test
def check_only_looks(w):
    assert w.run("check", terminal=False) == 0 and w.old and not w.backups and "This was only a look" in w.last

@test
def without_a_window_to_ask_in_it_refuses(w):
    assert w.run(terminal=False) == 1 and w.old and not w.asked and "terminal window" in w.last

@test
def TX_that_fails_brings_T3_Code_back(w):
    assert w.run(TX_SWITCH_BREAK="prove") == 1 and w.old and "did not go through" in w.last
    assert w.run() == 0 and w.new

@test
def a_switch_cut_off_half_way_has_to_go_back_first(w):
    assert w.run() == 0
    w.note(finished=None)
    w.stop()
    (w.root / f"silent-{NEW}").touch()
    assert w.run() == 1 and "cut off half way: TX does not answer" in w.last and w.backups == 1
    (w.root / f"silent-{NEW}").unlink()
    assert w.run("back") == 0 and w.old and w.run() == 0 and w.new

@test
def cut_off_before_TX_took_its_place_going_back_keeps_newer_chats(w):
    # The state after the backup was noted and nothing was moved yet: T3 Code is still there and works on.
    assert w.run() == 0 and w.run("back") == 0 and w.old
    w.note(finished=None, undone=None)
    w.write("insert into orchestration_v2_projection_messages values(7),(8),(9)")
    (w.data / "settings.json").write_text("changed since")
    assert w.run() == 1 and "cut off half way" in w.last
    assert w.run("back", answers=[]) == 0 and w.old and w.messages == 5 and "in its place and runs" in w.last
    assert (w.data / "settings.json").read_text() == "changed since"
    assert w.run("back") == 1 and w.messages == 5 and w.run() == 0 and w.new and w.messages == 5

@test
def T3_Code_slow_to_answer_on_the_way_back_keeps_its_newer_chats(w):
    (w.root / f"silent-{OLD}").touch()
    assert w.run(TX_SWITCH_BREAK="prove") == 1 and "back in its place" in w.last and "start it: " in w.last
    (w.root / f"silent-{OLD}").unlink()
    if MAC:  # the stand-in for the app cannot be opened twice
        subprocess.run(["osascript"], env=w.env, capture_output=True)
    w.start()
    w.write("insert into orchestration_v2_projection_messages values(7),(8),(9)")
    assert w.run("back") == 1 and "no switch to undo" in w.last and w.old and w.messages == 5
    assert w.run() == 0 and w.new and w.messages == 5

@test
def TX_that_never_answers_brings_T3_Code_back(w):
    (w.root / f"silent-{NEW}").touch()
    assert w.run() == 1 and w.old and "TX did not answer" in w.last and w.messages == 2

@test
def TX_without_a_window_brings_T3_Code_back(w):
    if not MAC:
        return "SKIP  only the Mac has a window"
    (w.root / "no-window").touch()
    assert w.run() == 1 and w.old and "the TX window did not open the chats" in w.last
    (w.root / "no-window").unlink()
    assert w.run() == 0 and w.new

@test
def TX_waits_while_macOS_asks_for_the_password(w):
    if not MAC:
        return "SKIP  only a Mac asks"
    # The window opens the chats after the password, twice as late as TX gets without the question.
    w.stub("pgrep", f"""[ -f "{w.root}/no-window" ]""")
    (w.root / "no-window").touch()
    def answer():
        while not list(w.kit.glob("*/switch.log")) or "answers with" not in max(w.kit.glob("*/switch.log")).read_text():
            time.sleep(0.1)
        time.sleep(6)
        w.write("insert into auth_sessions values('desktop-bootstrap',strftime('%Y-%m-%dT%H:%M:%fZ','now'))")
        (w.root / "no-window").unlink()
    threading.Thread(target=answer, daemon=True).start()
    assert w.run() == 0 and w.new and "click Always Allow. Waiting for that, up to 15 more minutes" in w.last, w.last

@test
def a_question_of_macOS_on_the_way_back_says_what_to_click(w):
    if not MAC:
        return "SKIP  only a Mac asks"
    assert w.run() == 0 and "control T3 Code (Beta), click Allow" in w.last
    subprocess.run(["open", w.root / "Applications/TX.app"], env=w.env, check=True)
    w.stub("pgrep", "exit 0")
    real = (w.bin / "osascript").read_text().split("\n", 1)[1]
    w.stub("osascript", f"{real}\nexit 1")  # macOS does not let the window control TX
    opens = (w.bin / "open").read_text().split("\n", 1)[1]
    w.stub("open", f"(sleep 3\n{opens}\n) >/dev/null 2>&1 &")
    assert w.run("back") == 0 and w.old, w.last
    assert "click Deny: TX closes anyway" in w.last and "press Cmd-Q" not in w.last, w.last
    # TX is gone, its question can still be there. T3 Code opens without that answer.
    assert "With the small TX icon on it, click Deny. With the icon of T3 Code" in w.last.split("closes anyway")[1], w.last
    assert "Safe Storage" not in w.last, w.last

@test
def an_app_that_macOS_does_not_let_the_window_close_is_closed_by_hand(w):
    if not MAC:
        return "SKIP  only a Mac asks"
    assert w.run() == 0
    subprocess.run(["open", w.root / "Applications/TX.app"], env=w.env, check=True)
    real = (w.bin / "osascript").read_text().split("\n", 1)[1]
    w.stub("osascript", f"{real}\nexit 1")
    assert w.run("back") == 0 and w.old and "press Cmd-Q" in w.last and "click Deny" not in w.last, w.last

@test
def a_way_back_that_fails_says_what_to_do(w):
    # The program that copies files refuses its work on the way back, as on a full disk.
    real = shutil.which("cp")
    w.stub("cp", f"""case "$*" in *tx-switch-*statev2.sqlite*.t3/userdata/statev2.sqlite.part) [ -f "{w.root}/full" ] && echo "No space left" >&2 && exit 1;; esac; exec {real} "$@" """)
    (w.root / "full").touch()
    assert w.run(TX_SWITCH_BREAK="prove") == 1 and "T3 Code is not running yet" in w.last and "Then run: " in w.last
    (w.root / "full").unlink()
    assert w.run("back") == 0 and w.old and w.messages == 2 and not list(w.kit.glob("*/reserve"))

@test
def a_damaged_note_is_made_again_from_the_backup(w):
    assert w.run() == 0
    empty = w.kit / "tx-switch-20991231-000000"  # stopped before its backup, so it changed nothing
    empty.mkdir()
    (empty / "before.json").write_text("")
    for text in ("", "[]", '{"changed":true}'):
        sorted(w.kit.glob("tx-switch-2*/before.json"))[0].write_text(text)
        assert w.run() == 0 and w.new and "so it stays" in w.last and "already on this machine" in w.last, text
        sorted(w.kit.glob("tx-switch-2*/before.json"))[0].write_text(text)
        assert w.run("back") == 0 and w.old and w.run() == 0 and w.new, text
        shutil.rmtree(sorted(w.kit.glob("tx-switch-2*"))[0])

@test
def a_switch_cut_off_at_its_end_keeps_a_healthy_TX(w):
    assert w.run() == 0
    w.note(finished=None)
    w.write("insert into orchestration_v2_projection_messages values(7)")
    assert w.run() == 0 and w.new and w.messages == 3 and "so it stays" in w.last
    assert w.run() == 0 and "so it stays" not in w.last

@test
def damaged_chats_in_TX_do_not_stop_the_way_back(w):
    assert w.run() == 0
    (w.data / "statev2.sqlite").write_bytes(b"garbage!" * 2000)
    assert w.run("back") == 0 and w.old and w.messages == 2 and "cannot be read" in w.last

@test
def cut_off_and_then_T3_Code_updated_itself(w):
    assert w.run() == 0 and w.run("back") == 0
    w.note(finished=None, undone=None)
    if MAC:
        plist = w.old_app / "Contents/Info.plist"
        plist.write_bytes(plist.read_bytes().replace(OLD.encode(), b"0.1.18"))
        subprocess.run(["osascript"], env=w.env, capture_output=True)
        w.stub("open", (w.bin / "open").read_text().replace("s=161", "s=165"))
    else:
        subprocess.run(["systemctl", "--user", "stop", "x"], env=w.env, check=True)
        for f in (w.unit, w.launcher, w.home / ".t3/runtime/service-state.json"):
            f.write_text(f.read_text().replace(OLD, "0.1.18"))
        w.stub("systemctl", (w.bin / "systemctl").read_text().replace("s=161", "s=165"))
    w.write("update effect_sql_migrations set migration_id=165")
    w.write("insert into orchestration_v2_projection_messages values(7),(8),(9)")
    assert w.run("back", answers=[]) == 0 and w.messages == 5 and w.now()[0] == "0.1.18" and w.now()[2] == 165

@test
def cut_off_between_two_files_of_the_service(w):
    if MAC:
        return "SKIP  the Mac has no service"
    assert w.run() == 0 and w.run("back") == 0
    w.note(finished=None, undone=None)
    w.write("insert into orchestration_v2_projection_messages values(7),(8),(9)")
    for f in (w.unit, w.launcher):  # the file that decides which version runs was not written yet
        f.write_text(f.read_text().replace(OLD, NEW))
    assert w.run("back", answers=[]) == 0 and w.old and w.messages == 5
    w.launcher.unlink()
    w.note(undone=None)
    assert w.run("back", answers=[]) == 0 and w.old and w.messages == 5

@test
def one_slow_answer_does_not_send_TX_back(w):
    w.pause = 2
    assert w.run() == 0 and w.new

@test
def a_chat_started_while_unpacking_is_waited_for(w):
    name = "ditto" if MAC else "tar"
    (w.root / "add.py").write_text(f"import sqlite3\nc = sqlite3.connect({str(w.data / 'statev2.sqlite')!r})\nc.execute(\"insert into orchestration_v2_projection_runs values('a','running')\")\nc.commit()\n")
    w.stub(name, f"""case "$*" in *-x*) "{sys.executable}" "{w.root}/add.py";; esac; exec {shutil.which(name)} "$@" """)
    env = {"TX_SWITCH_TEST": w.env["TX_SWITCH_TEST"][:-1] + ', "chat_patience": 1}'}
    assert w.run(**env) == 1 and w.old and "started meanwhile" in w.last and "FAILED" not in w.last and not list(w.kit.glob("*/reserve"))

@test
def T3_Code_that_does_not_start_again_is_not_called_running(w):
    w.stub("cp", f"""case "$*" in *tx-switch-*/statev2.sqlite) touch "{w.root}/silent-{OLD}"; exit 1;; esac; exec {shutil.which("cp")} "$@" """)
    assert w.run() == 1 and "runs again" not in w.last and "does not answer" in w.last and "start it: " in w.last

@test
def another_program_on_the_old_address_is_not_T3_Code(w):
    assert w.run() == 0 and w.run("back") == 0
    w.note(finished=None, undone=None)
    subprocess.run(["osascript"] if MAC else ["systemctl", "--user", "stop", "x"], env=w.env, capture_output=True)
    (w.data / "server-runtime.json").write_text(json.dumps({"origin": w.url}))
    w.running.write_text('{"environmentId":"other","serverVersion":"0.1.18","databaseMigration":161}')
    assert w.run("back", answers=[]) == 0 and w.old

@test
def T3_Code_installed_by_hand_over_TX_can_still_get_the_backup(w):
    assert w.run() == 0
    w.write("insert into orchestration_v2_projection_messages values(7)")
    w.by_hand("0.1.19")
    (w.root / "silent-0.1.19").touch()  # it refuses the newer database
    assert w.run("back") == 0 and w.messages == 2 and w.now()[0] == OLD and w.now()[2] == 161, w.last
    assert len(list(w.kit.glob("*/from-tx-*/statev2.sqlite"))) == 1

@test
def T3_Code_installed_by_hand_that_opens_the_chats_keeps_them(w):
    assert w.run() == 0
    w.write("insert into orchestration_v2_projection_messages values(7)")
    w.by_hand("0.1.19")
    w.start()
    assert w.run("back", answers=[]) == 0 and w.messages == 3 and w.now()[0] == "0.1.19", w.last

@test
def a_way_back_that_was_cut_off_is_noticed_and_finished(w):
    assert w.run() == 0
    w.stub("cp", f"""case "$*" in *tx-switch-*/statev2.sqlite\\ *) kill -9 $PPID; exit 1;; esac; exec {shutil.which("cp")} "$@" """)
    assert w.run("back") != 0
    (w.bin / "cp").unlink()
    assert w.run() == 1 and "in the middle" in w.last and "switch-to-tx.sh back" in w.last, w.last
    assert w.run("back") == 0 and w.old and w.messages == 2, w.last
    assert len(list(w.kit.glob("*/from-tx-*/statev2.sqlite"))) == 1 and w.last.count("/from-tx-") == 1

@test
def the_last_edits_in_a_file_of_their_own_come_back(w):
    # A program that is killed leaves its last edits in statev2.sqlite-wal.
    edit = lambda n: subprocess.run([sys.executable, "-c", f"import os, sqlite3\nc = sqlite3.connect({str(w.data / 'statev2.sqlite')!r}, isolation_level=None)\nc.execute('pragma journal_mode=wal')\nc.execute('insert into orchestration_v2_projection_messages values({n})')\nos._exit(0)"], check=True)
    edit(3)
    assert (w.data / "statev2.sqlite-wal").stat().st_size
    assert w.run() == 0 and w.new and w.messages == 3
    folder = next(w.kit.glob("tx-switch-*"))
    # The backup in two files, and TX's chats cut off between their two files.
    with contextlib.closing(sqlite3.connect(folder / "statev2.sqlite")) as c:
        c.execute("delete from orchestration_v2_projection_messages where x = 3")
        c.commit()
    w.stop()
    subprocess.run([sys.executable, "-c", f"import os, sqlite3\nc = sqlite3.connect({str(folder / 'statev2.sqlite')!r}, isolation_level=None)\nc.execute('pragma journal_mode=wal')\nc.execute('insert into orchestration_v2_projection_messages values(3)')\nos._exit(0)"], check=True)
    edit(4)
    first = folder / "from-tx-20260101-000000"
    first.mkdir()
    os.rename(w.data / "statev2.sqlite", first / "statev2.sqlite")
    w.note(finished=False, returning=True, restored=False)
    assert (folder / "statev2.sqlite-wal").stat().st_size and (w.data / "statev2.sqlite-wal").stat().st_size
    assert w.run("back") == 0 and w.old and w.messages == 3, w.last
    with contextlib.closing(sqlite3.connect(first / "statev2.sqlite")) as c:
        assert c.execute("select count(*) from orchestration_v2_projection_messages").fetchone()[0] == 4
    assert len(list(folder.glob("from-tx-*"))) == 1 and not list(w.data.glob("*.part*"))

@test
def cut_off_while_TX_closes_or_T3_Code_starts(w):
    # Killed by the first thing the way back does, and by the last.
    assert w.run() == 0
    if MAC:  # the stand-in ended with the window it was started from
        subprocess.run(["open", w.root / "Applications/TX.app"], env=w.env, check=True)
    tool, word = ("osascript", "") if MAC else ("systemctl", "stop")
    real = (w.bin / tool).read_text().split("\n", 1)[1]
    w.stub(tool, f"""{real if MAC else ''}\ncase "$*" in *{word}*) rm -f "{w.running}"; kill -9 $PPID; exit 1;; esac\n{'' if MAC else real}""")
    assert w.run("back") != 0
    w.stub(tool, real)
    assert w.run() == 1 and "in the middle" in w.last, w.last
    tool, word = ("open", "") if MAC else ("systemctl", "start")
    real = (w.bin / tool).read_text().split("\n", 1)[1]
    w.stub(tool, f"""case "$*" in *{word}*) kill -9 $PPID; exit 1;; esac\n{real}""")
    assert w.run("back") != 0
    w.stub(tool, real)
    assert w.run("back") == 0 and w.old and w.messages == 2, w.last

@test
def T3_Code_used_after_a_way_back_that_was_cut_off_keeps_its_chats(w):
    assert w.run() == 0 and w.run("back") == 0
    w.note(finished=False, undone=None, restored=False)
    w.write("insert into orchestration_v2_projection_messages values(7)")
    assert w.run("back", answers=[]) == 0 and w.old and w.messages == 3 and "stay as they are now" in w.last, w.last
    w.note(finished=False, undone=None, restored=False)
    w.write("delete from orchestration_v2_projection_messages")  # it opened without the chats
    assert w.run("back") == 0 and w.old and w.messages == 2, w.last

@test
def TX_with_the_backup_in_it_is_not_called_complete(w):
    assert w.run() == 0
    w.note(finished=None, restored=True)
    assert w.run() == 1 and "in the middle" in w.last and w.new, w.last

@test
def T3_Code_in_its_place_that_stays_silent_can_get_the_backup(w):
    assert w.run() == 0 and w.run("back") == 0
    w.note(finished=None, undone=None, restored=None, returning=None, started=False)  # cut off before the swap
    w.write("insert into orchestration_v2_projection_messages values(7)")
    w.stop()
    (w.root / f"silent-{OLD}").touch()
    assert w.run("back", answers=[]) == 1 and w.messages == 3
    line = re.search(r"from the backup instead: python3 (.*) (back .*) --backup", w.last)
    (w.root / f"silent-{OLD}").unlink()
    if MAC:
        w.stop()
    p = subprocess.run(["python3", line[1], *line[2].split(), "--backup", "--yes"], env=w.env, capture_output=True, text=True, timeout=60)
    assert p.returncode == 0 and w.old and w.messages == 2, p.stdout + p.stderr

@test
def half_a_program_is_not_taken_for_a_whole_one(w):
    if MAC:
        return "SKIP  the Mac moves its app in one move"
    versions = w.home / ".t3/runtime/versions"
    (versions / OLD / "part").write_text("more of it")
    assert w.run() == 0
    (versions / OLD / "t3").write_text("old")  # what an earlier version of the way back could leave
    (versions / OLD / "part").unlink()
    real = shutil.which("cp")
    w.stub("cp", f"""case "$*" in *tx-switch-*/program/{OLD}*) [ -f "{w.root}/full" ] && for d; do :; done && mkdir -p "$d" && echo ol > "$d/t3" && echo "No space left" >&2 && exit 1;; esac; exec {real} "$@" """)
    (w.root / "full").touch()
    assert w.run("back") == 1 and "Then run: " in w.last
    (w.root / "full").unlink()
    assert w.run("back") == 0 and w.old and (versions / OLD / "t3").read_text() == "old program" and (versions / OLD / "part").exists()
    assert not list(versions.glob(".*.part"))

@test
def after_a_cut_off_TX_stays_also_when_it_was_closed_slow_newer_or_used(w):
    w.write("insert into orchestration_v2_projection_threads values('b','B',null)")
    assert w.run() == 0
    w.write("update orchestration_v2_projection_threads set deleted_at='x' where thread_id='b'")
    w.note(finished=None)
    w.stop()
    assert w.run() == 0 and w.new and "so it stays" in w.last, "closed"
    w.note(finished=None)
    w.looks, w.pause = 0, 1
    assert w.run() == 0 and w.new and "so it stays" in w.last, "slow"
    w.note(finished=None)
    w.running.write_text(w.running.read_text().replace(NEW, "27.1.1"))
    assert w.run() == 0 and "TX 27.1.1 runs with all chats, so it stays" in w.last, "newer"
    w.note(finished=None)
    w.write("delete from orchestration_v2_projection_messages")
    assert w.run() == 1 and "fewer than before" in w.last, "lost"

@test
def T3_Code_that_closes_late_is_started_again(w):
    # It answers for a moment longer although it was asked to close, after the switch gave up on closing it.
    tool = "osascript" if MAC else "systemctl"
    body = (w.bin / tool).read_text().split("\n", 1)[1]
    late = f"""(sleep 4.5; "{w.bin}/{tool}-now" "$@") >/dev/null 2>&1 & exit 0"""
    w.stub(f"{tool}-now", body)
    w.stub(tool, late if MAC else f"""case "$2" in stop) {late};; esac\n{body}""")
    env = {"TX_SWITCH_TEST": w.env["TX_SWITCH_TEST"][:-1] + ', "stop_patience": 3}'}
    assert w.run(**env) == 1 and "runs again" in w.last and w.old, w.last

@test
def a_window_closed_while_waiting_leaves_no_reserve(w):
    name = "ditto" if MAC else "tar"
    (w.root / "add.py").write_text(f"import sqlite3\nc = sqlite3.connect({str(w.data / 'statev2.sqlite')!r})\nc.execute(\"insert into orchestration_v2_projection_runs values('a','running')\")\nc.commit()\n")
    w.stub(name, f"""case "$*" in *-x*) "{sys.executable}" "{w.root}/add.py";; esac; exec {shutil.which(name)} "$@" """)
    def close():
        for _ in range(600):
            time.sleep(0.1)
            for log in w.kit.glob("*/switch.log"):
                if "started meanwhile" in log.read_text():
                    return subprocess.run(["pkill", "-HUP", "-f", f"{w.kit}/tx_switch.py go"])
    t = threading.Thread(target=close)
    t.start()
    assert w.run() == 1 and w.old and "started meanwhile" in w.last
    t.join()
    assert not list(w.kit.glob("*/reserve"))
    folder = w.kit / "tx-switch-20200101-000000"  # one that was killed
    folder.mkdir()
    (folder / "reserve").write_text("x")
    w.write("delete from orchestration_v2_projection_runs")
    w.stub(name, f"""exec {shutil.which(name)} "$@" """)
    assert w.run() == 0 and w.new and not list(w.kit.glob("*/reserve"))

@test
def a_damaged_service_file_stops_before_any_change(w):
    if MAC:
        return "SKIP  the Mac has no service"
    state = w.home / ".t3/runtime/service-state.json"
    good = state.read_text()
    state.write_text("{")
    assert w.run() == 1 and "is damaged" in w.last and "Traceback" not in w.last
    state.write_text(good)
    assert w.run() == 0 and w.new

@test
def the_service_is_never_pointed_at_a_removed_version(w):
    if MAC:
        return "SKIP  the Mac has no service"
    assert w.run() == 0 and w.run("back") == 0
    w.note(finished=None, undone=None, restored=None, returning=None, started=False)
    versions = w.home / ".t3/runtime/versions"
    os.rename(versions / OLD, versions / "0.1.18")
    for f in (w.unit, w.launcher):
        f.write_text(f.read_text().replace(OLD, NEW))
    state = w.home / ".t3/runtime/service-state.json"
    state.write_text(state.read_text().replace(OLD, "0.1.18"))
    w.stop()
    assert w.run("back", answers=[]) == 0 and w.now()[:2] == ("0.1.18", "0.1.18"), w.last

@test
def chats_that_are_not_finished_are_named(w):
    w.write("insert into orchestration_v2_projection_threads values('b','Plan the garden',null)")
    w.write("insert into orchestration_v2_projection_runs values('a','running'),('b','waiting')")
    env = {"TX_SWITCH_TEST": w.env["TX_SWITCH_TEST"][:-1] + ', "chat_patience": 1}'}
    assert w.run("check") == 0 and "2 chats are not finished" in w.last and "- A\n" in w.last
    assert "- Plan the garden (waiting, perhaps for your answer)" in w.last
    assert w.run(**env) == 1 and w.old and "chats are still working" in w.last and not list(w.kit.glob("tx-switch-*"))

@test
def linked_machines_are_counted(w):
    if MAC:
        return "SKIP  the stand-in for the command is the Linux one"
    line = lambda word: f"#!/bin/sh\nprintf 'pc (1)\\n  {word}, access auto\\n  http://x\\n'\n"
    old, new = (w.home / ".t3/runtime/versions" / v / "t3" for v in (OLD, NEW))
    old.write_text(line("reachable"))
    old.chmod(0o755)
    w.launcher.chmod(0o755)
    stub = (w.bin / "systemctl").read_text()
    (w.bin / "systemctl").write_text(stub.replace("in start)", f"in start) [ -d '{new.parent}' ] && cp '{w.root}/tx-cli' '{new}';"))
    (w.root / "tx-cli").write_text(line("unreachable"))
    (w.root / "tx-cli").chmod(0o755)
    assert w.run() == 0 and w.new and "linked machines that answer: 1\n" in w.last
    assert "linked machines that answer: 0, before the switch 1" in w.last and "has to be made again" in w.last

@test
def a_switch_in_another_window(w):
    import fcntl
    w.kit.mkdir()
    with open(w.kit / "lock", "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        assert w.run() == 1 and w.old and "another window" in w.last
    assert w.run() == 0 and w.new

@test
def more_than_one_T3_Code_has_to_be_named(w):
    if MAC:
        fake_app(w.root / "Applications", "T3 Code.app", "0.1.18", "other.id")
        assert w.run() == 1 and "bash -s -- --app '" in w.last and w.now()[0] == OLD
        assert w.run("--app", str(w.old_app)) == 0 and w.now() == (NEW, "T3 Code.app+TX.app", STEP)
    else:
        (w.unit.parent / "second.service").write_text(w.unit.read_text())
        assert w.run() == 1 and "bash -s -- --service '" in w.last and w.old
        assert w.run("--service", "txkit-stand-in") == 0 and w.new

@test
def boards(w):
    second = w.home / "other/board/board.jsonl"
    second.parent.mkdir(parents=True)
    second.write_text("{}\n")
    assert w.run() == 1 and w.old and "bash -s -- --board '" in w.last
    assert w.run("--version", NEW) == 1 and f"bash -s -- --version '{NEW}' --board '" in w.last, "it forgot the other option"
    assert w.run("--board", str(w.home / "nowhere")) == 1 and w.old and "no board file" in w.last
    assert w.run("--board", "none") == 0 and w.new and not (w.data / "board/location").exists()

@test
def half_a_script_does_nothing(w):
    text = (HERE / "switch-to-tx.sh").read_bytes()
    for part in (3, 2, 1.2, 1.01):
        subprocess.run(["/bin/bash", "-s"], input=text[:int(len(text) / part)], env=w.env, capture_output=True, start_new_session=True)
        assert w.old and not w.kit.exists(), part

@test
def tests_that_are_cut_off_leave_nothing_running(w):
    inner = w.root / "inner"
    inner.mkdir()
    running = lambda: subprocess.run(["pgrep", "-f", f"{inner}/"], capture_output=True, text=True).stdout.split()
    for wait in (0, 1, 2.5):
        p = subprocess.Popen([sys.executable, __file__, "a chat started while unpacking"], env={**os.environ, "TMPDIR": str(inner)}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        for _ in range(200):
            if running():
                break
            time.sleep(0.1)
        time.sleep(wait)
        assert running(), "nothing was running"
        p.kill()
        p.wait()
        time.sleep(2)
        assert not running() and not list(inner.iterdir()), f"something is left after {wait} s"

@test
def TX_takes_no_settings_from_an_agents_window(w):
    if not MAC:
        return "SKIP  on Linux the service has its own settings"
    w.stub("open", f"""env > "{w.root}/env-$(basename "$1")"\n{(w.bin / 'open').read_text().split(chr(10), 1)[1]}""")
    agent = {"T3CODE_HOME": "/nowhere", "T3CODE_THREAD_ID": "a", "ELECTRON_RUN_AS_NODE": "1", "VITE_DEV_SERVER_URL": "http://x", "ANTHROPIC_API_KEY": "x", "CLAUDECODE": "1"}
    assert w.run(**agent) == 0 and w.new and w.run("back", **agent) == 0 and w.old, w.last
    for app in ("TX.app", "T3 Code (Beta).app"):
        names = {line.split("=")[0] for line in (w.root / f"env-{app}").read_text().splitlines()}
        assert "HOME" in names and not names & {*agent, "TX_API"}, (app, names)

@test
def nothing_to_switch(w):
    if MAC:
        os.rename(w.old_app, w.root / "away.app")
    else:
        w.unit.unlink()
    assert w.run() == 1 and re.search("not installed|No T3 Code service", w.last)


def attempt(name):
    began = time.time()
    world = World()
    try:
        note = TESTS[name](world) or "PASS"
    except Exception as error:
        line = error.__traceback__.tb_next.tb_lineno if error.__traceback__.tb_next else 0
        try:
            now = world.now()
        except Exception as broken:
            now = f"broken: {broken}"
        note = f"FAIL  line {line}: {type(error).__name__} {error}\n   now {now}, downloads {world.got}\n{world.out}\n  "
    world.close()
    shutil.rmtree(world.root, ignore_errors=True)
    return f"{note}  {name} ({time.time() - began:.0f}s)"


if __name__ == "__main__":
    if sys.argv[1:2] == ["--typed"]:
        typed(json.loads(sys.argv[2]), sys.argv[3:])
    if MAC and "TX_KIT_BOX" not in os.environ:
        profile = BOX.replace("HOME", os.path.expanduser("~"))
        os.execve("/usr/bin/sandbox-exec", ["sandbox-exec", "-p", profile, sys.executable, *sys.argv], {**os.environ, "TX_KIT_BOX": "1"})
    chosen = [n for n in TESTS if all(word in n for word in sys.argv[1:])]
    with ThreadPoolExecutor(8) as pool:
        results = list(pool.map(attempt, chosen))
    print("\n".join(results))
    failed = sum(r.startswith("FAIL") for r in results)
    print(f"{len(results) - failed} of {len(results)} fine on {'a Mac' if MAC else 'Linux'}")
    sys.exit(1 if failed or not results else 0)
