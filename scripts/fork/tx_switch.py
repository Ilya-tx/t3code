#!/usr/bin/env python3
"""Put TX in place of T3 Code on this machine, with a way back.

  tx_switch.py check            read only: is everything ready, is any chat busy
  tx_switch.py room <bytes>     read only: is there room, with this much still to download
  tx_switch.py go               back up, stop T3, start TX, prove it, or go back by itself
  tx_switch.py back <folder>    undo a finished switch from its backup folder; "last" finds it
                                (--backup: the chats from the backup, also when T3 Code is in its place)
  tx_switch.py accept           keep a TX that runs well although its switch was cut off at the end
  tx_switch.py which            wait for a running switch, then say TX, old or nothing

Run from a plain terminal, never from a chat: stopping T3 ends every chat.
switch-to-tx.sh runs it and writes its settings, switch.json, beside this file. TX_SWITCH_CONFIG
names another settings file (rehearsals).
"""
import contextlib, fcntl, hashlib, json, math, os, pathlib, platform, plistlib, re, shutil, signal, sqlite3, subprocess, sys, time, urllib.request

HERE = pathlib.Path(__file__).resolve().parent
MAC = platform.system() == "Darwin"
CFG = json.loads(pathlib.Path(os.environ.get("TX_SWITCH_CONFIG", HERE / "switch.json")).read_text())["mac" if MAC else "pc"]
path = lambda key: pathlib.Path(os.path.expanduser(CFG[key]))
HOME = path("home")                       # the T3 data folder
DATA = HOME / "userdata"
DB = DATA / "statev2.sqlite"
NEW = CFG["version"]
BUSY = ("preparing", "starting", "running", "waiting")
GROWTH = 0.25  # of the database, see room()
MARGIN = 3_000_000_000 if MAC else 1_000_000_000  # a Mac short of memory puts 1 to 2 GB of it on the same disk within minutes
RESERVE = CFG.get("reserve", 200_000_000)  # part of MARGIN, kept for the way back in case the disk fills up meanwhile
LOG = None


def say(text):
    line = f"[{time.strftime('%H:%M:%S')}] {text}"
    with contextlib.suppress(OSError):
        print(line, flush=True)
    if LOG:
        with contextlib.suppress(OSError), open(LOG, "a") as f:
            f.write(line + "\n")


class Stop(Exception):
    pass


def why(error):
    return str(error) or ("Ctrl-C" if isinstance(error, KeyboardInterrupt) else type(error).__name__)


def read_note(folder):
    """What the switch wrote down before it changed anything. A damaged note is made again from the backup."""
    try:
        was = json.loads((folder / "before.json").read_text())
        was["version"], was["step"], was["counts"]["chats"]
        return was
    except (OSError, ValueError, KeyError, TypeError):
        try:
            backup = folder / DB.name
            return {"version": BOX.kept(folder), "step": step(backup), "counts": counts(backup), "changed": True}
        except (OSError, LookupError, StopIteration, ValueError, sqlite3.Error):
            raise Stop(f"the switch in {folder} left neither a readable note nor a whole backup, so nothing was changed") from None


def write_note(folder, was, **more):
    """In one move, so neither a full disk nor a cut-off leaves half a note."""
    part = folder / "before.json.part"
    with open(part, "w") as f:
        f.write(json.dumps({**was, **more}, indent=2) + "\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(part, folder / "before.json")


@contextlib.contextmanager
def alone(seconds=0):
    """One switch at a time on this machine; the lock goes away with the program."""
    path("backups").mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(path("backups") / "lock", "w") as f:
        end = time.time() + seconds
        while True:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.time() >= end:
                    raise Stop("a switch is still running on this machine")
                time.sleep(1)
        yield


def last_switch():
    """The newest backup taken from the old app; a second try never hides it."""
    for note in sorted(path("backups").glob("tx-switch-*/before.json"), reverse=True):
        if not (note.parent / DB.name).exists():
            continue  # it stopped before the backup, so before any change
        was = read_note(note.parent)
        if was.get("changed") and not was.get("undone") and was["version"] != NEW:
            return note.parent
    raise Stop("there is no switch to undo here" + ("" if served() else f". If T3 Code is not running, start it: {BOX.start_by_hand}"))


def run(*command, check=True, **kw):
    p = subprocess.run([str(c) for c in command], capture_output=True, text=True, **kw)
    if check and p.returncode:
        raise Stop(f"{pathlib.Path(str(command[0])).name} failed: {(p.stderr or p.stdout).strip()[-400:]}")
    return p.stdout.strip()


def query(sql, db=DB, args=()):
    # A closed database without its -shm file cannot be opened read-only on a Mac.
    mode = "ro" if pathlib.Path(f"{db}-shm").exists() else "rw"
    with contextlib.closing(sqlite3.connect(f"file:{db}?mode={mode}", uri=True, timeout=20)) as c:
        c.execute("pragma query_only=on")
        return c.execute(sql, args).fetchall()


step = lambda db=DB: query("select max(migration_id) from effect_sql_migrations", db)[0][0]
WINDOW = "select 1 from auth_sessions where subject = 'desktop-bootstrap' and last_connected_at >= ? limit 1"
COUNTS = {
    "projects": "select count(*) from projection_projects where deleted_at is null",
    "chats": "select count(*) from orchestration_v2_projection_threads where deleted_at is null",
    "messages": "select count(*) from orchestration_v2_projection_messages",
    "links": "select count(*) from peer_environment_links",
    "scheduled tasks": "select count(*) from scheduled_tasks",
}


def counts(db=DB):
    out = {}
    for name, sql in COUNTS.items():
        try:
            out[name] = query(sql, db)[0][0]
        except sqlite3.OperationalError as error:
            if "no such" not in str(error):
                raise  # in use by another program: that is no count
            out[name] = None
    return out


def fewer(before, after):
    """What went missing. Not the scheduled tasks: one that runs once is gone after it ran."""
    return {k: (v, after[k]) for k, v in before.items() if k != "scheduled tasks" and v is not None and (after[k] is None or after[k] < v)}


def gone(backup):
    """What a TX in use for a while has lost since the backup. What is deleted in it stays in these tables."""
    tables = {"projects": "projection_projects", "chats": "orchestration_v2_projection_threads", "messages": "orchestration_v2_projection_messages"}
    rows = lambda db: {k: query(f"select count(*) from {t}", db)[0][0] for k, t in tables.items()}
    return fewer(rows(backup / DB.name), rows(DB))


def is_tx(version):
    """TX versions begin with the year, those of T3 Code with 0."""
    year = re.match(r"\d+", version)
    return bool(year) and int(year[0]) >= 26


def busy():
    """The chats that have not finished: (title, status)."""
    marks = ",".join("?" * len(BUSY))
    return query(
        f"""select t.title, r.status from orchestration_v2_projection_runs r
            join orchestration_v2_projection_threads t using (thread_id)
            where r.status in ({marks}) and t.deleted_at is null""", args=BUSY)


def named(chats):
    """Their titles, so the owner can finish or stop the right ones."""
    lines = [f"  - {' '.join(str(title or 'no title').split())[:70]}" + (" (waiting, perhaps for your answer)" if status == "waiting" else "")
             for title, status in chats]
    return "\n".join([*lines[:15], *([f"  and {len(lines) - 15} more"] if len(lines) > 15 else [])])


def served():
    """(version, database step) of the app that serves this home, or None."""
    try:
        origin = json.loads((DATA / "server-runtime.json").read_text())["origin"]
        with urllib.request.urlopen(f"{origin}/.well-known/t3/environment", timeout=5) as r:
            text = r.read().decode()
        if f'"{(DATA / "environment-id").read_text().strip()}"' not in text:
            return None  # another program on that address
        return re.search(r'"serverVersion":"([^"]+)"', text)[1], int(re.search(r'"databaseMigration":(\d+)', text)[1])
    except Exception:
        return None


def links():
    """How many linked machines answer, or None when this version cannot say."""
    if not CFG.get("cli"):
        return None
    try:
        p = subprocess.run([os.path.expanduser(CFG["cli"]), "environment", "list", "--base-dir", str(HOME)],
                           capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return None if p.returncode else len(re.findall(r"^\s+reachable\b", p.stdout, re.M))


def held():
    tool = ["lsof", "-t", "--", DB] if MAC else ["fuser", DB]
    return bool(run(*tool, check=False))


def only_readers():
    """On the way back, a tool that merely has the file open must not keep the old app away."""
    time.sleep(5)
    if held():
        say("another program still has the old database file open; going on, it keeps its own copy")
    return True


def clone(src, dst):
    """An instant copy where the disk can share blocks until one side changes, else a full one."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    run("cp", "-Rpc" if MAC else "-a", *([] if MAC else ["--reflink=auto"]), src, dst)


def shares_blocks():
    """Whether a backup is an instant copy here. Every Mac disk in use can; on Linux it depends."""
    if MAC:
        return True
    probe = path("backups") / f".probe-{os.getpid()}"
    probe.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        run("cp", "--reflink=always", DATA / "environment-id", probe)
        return True
    except Stop:
        return False
    finally:
        probe.unlink(missing_ok=True)


def copy_database(src, dst):
    for tail in ("", "-wal", "-shm"):
        if pathlib.Path(f"{src}{tail}").exists():
            clone(pathlib.Path(f"{src}{tail}"), pathlib.Path(f"{dst}{tail}"))


def put_database(src, dst):
    """The backup in its place, in one step: after a cut there is all of it or nothing."""
    part = dst.with_name(f"{dst.name}.part")
    for tail in ("", "-wal", "-shm"):
        pathlib.Path(f"{part}{tail}").unlink(missing_ok=True)
    copy_database(src, part)
    if pathlib.Path(f"{part}-wal").exists():  # the last edits are in a file of their own; take them in
        with contextlib.closing(sqlite3.connect(part, timeout=20)) as c:
            c.execute("pragma wal_checkpoint(truncate)")
    for tail in ("-wal", "-shm"):  # the SQLite of macOS leaves both behind, the first one empty
        left = pathlib.Path(f"{part}{tail}")
        if tail == "-wal" and left.exists() and left.stat().st_size:
            raise Stop("the last edits of the backup could not be taken in")
        left.unlink(missing_ok=True)
    os.replace(part, dst)


def move_database(src, dst):
    dst.parent.mkdir(parents=True, exist_ok=True)
    for tail in ("", "-wal", "-shm"):
        if pathlib.Path(f"{src}{tail}").exists():
            os.replace(f"{src}{tail}", f"{dst}{tail}")


SMALL = [p for p in ("settings.json", "client-settings.json", "desktop-settings.json", "connection-catalog.json",
                     "keybindings.json", "server-runtime.json", "environment-id", "themes", "secrets")]


def asked():
    """macOS shows a password window, and the app waits for the answer."""
    return MAC and subprocess.run(["pgrep", "-x", "SecurityAgent"], capture_output=True).returncode == 0


def answer():
    """What to click. On the way back the window can still be the one that TX opened."""
    shows = "macOS shows a password window, perhaps behind another question. "
    if BOX.new_app.exists():
        return shows + 'If it says "t3code Safe Storage", type your Mac password there and click Always Allow'
    return shows + "With the small TX icon on it, click Deny. With the icon of T3 Code, type your Mac password and click Always Allow"


def wait(what, test, seconds, asking=0):
    """Until test gives something. With a password window open it waits up to `asking` seconds instead.
    Says every minute what it waits for."""
    began, told, question = time.time(), 0, False
    while (spent := time.time() - began) < seconds:
        got = test()
        if got:
            return got
        first = bool(asking) and not question and asked()
        if first:
            question, seconds = True, max(seconds, asking)
        if first or spent - told >= 60:
            told, left = spent, math.ceil((seconds - spent) / 60)
            left = f"up to {left} more minute{'s' if left > 1 else ''}"
            say(f"{answer()}. Waiting for that, {left}" if first or question and asked() else f"still waiting, {left}: {what}")
        time.sleep(1)
    raise Stop(f"{what}: nothing after {time.time() - began:.0f}s")


def replace_file(src, dst, text=None):
    """In one move, so a cut-off leaves the old file or the new one. `text` goes in instead of what src says."""
    dst = dst.resolve()  # a link stays a link
    part = dst.with_name(dst.name + ".part")
    shutil.copy2(src, part)  # keeps the permissions
    if text is not None:
        part.write_text(text)
    os.replace(part, dst)


def rewrite(file, text):
    replace_file(file, file, text)


def files_in(folder):
    return {str(p.relative_to(folder)): p.lstat().st_size for p in folder.rglob("*") if p.is_symlink() or not p.is_dir()}


# --- the two machines -------------------------------------------------------------------------------

def add_command(t3):
    """`tx` beside `t3`: the same program under its own name. Another `tx` stays as it is. A folder
    that cannot be changed costs the short name, never the switch or the way back."""
    try:
        tx = t3.with_name("tx")
        if os.path.lexists(t3) and not os.path.lexists(tx):
            tx.symlink_to(t3.name)
    except OSError as error:
        say(f"the short command tx could not be made ({why(error)}); t3 starts the same program")


def drop_command(t3):
    try:
        tx = t3.with_name("tx")
        if tx.is_symlink() and os.readlink(tx) == t3.name:
            tx.unlink()
    except OSError as error:
        say(f"the command tx could not be removed ({why(error)}); it starts what t3 starts")


class Linux:
    unit = CFG.get("unit")
    unit_file = pathlib.Path(os.path.expanduser(CFG.get("unit_file", "/nonexistent")))
    state = HOME / "runtime/service-state.json"
    versions = HOME / "runtime/versions"
    launcher = pathlib.Path(os.path.expanduser(CFG.get("launcher", "/nonexistent")))
    archive = pathlib.Path(os.path.expanduser(CFG.get("archive", "/nonexistent")))

    def ctl(self, *a, check=True):
        return run("systemctl", "--user", *a, check=check)

    def old(self):
        try:
            return json.loads(self.state.read_text())["activeVersion"]
        except (ValueError, LookupError, TypeError):
            raise Stop(f"{self.state} is damaged") from None

    def placed(self):
        return self.old() == NEW

    def tx_here(self):
        """Whether TX is what starts here. The service and the command only read the state file, so it alone decides."""
        try:
            return is_tx(self.old())
        except (OSError, ValueError, Stop):
            return True  # nothing that starts: only the backup can say what belongs here

    def kept(self, backup):
        return next((backup / "program").iterdir()).name

    def mend(self, backup):
        """T3 Code is what starts, but a cut-off may have left TX in the files around it."""
        kept, now = self.kept(backup), self.old()  # not the same when T3 Code has updated itself since
        for f in (self.unit_file, self.launcher):
            if not f.exists() or f"versions/{NEW}/" in f.read_text():
                replace_file(backup / f.name, f, (backup / f.name).read_text().replace(f"versions/{kept}/", f"versions/{now}/"))
        drop_command(self.launcher)
        self.ctl("daemon-reload", check=False)

    @property
    def start_by_hand(self):
        return f"systemctl --user restart {self.unit}"

    def ready(self):
        sums = (self.archive.parent / "SHA256SUMS").read_text()
        digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        if f"{digest}  {self.archive.name}" not in sums:
            raise Stop("the TX archive is damaged")
        if f"versions/{self.old()}/t3" not in self.unit_file.read_text():
            raise Stop("the service does not run the version it says it does")

    def inside(self):
        group = pathlib.Path("/proc/self/cgroup").read_text()
        return "t3code" in group or f"/{self.unit}" in group

    def prepare(self, backup):
        target, part = self.versions / NEW, self.versions / f".{NEW}.part"
        shutil.rmtree(part, ignore_errors=True)
        part.mkdir(parents=True, mode=0o700)
        run("tar", "-xzf", self.archive, "-C", part, "--strip-components=1")
        (part / ".install-complete").write_text(NEW + "\n")
        got = run(part / "t3", "--version", env={**os.environ, "NO_COLOR": "1", "FORCE_COLOR": ""})
        if not re.search(rf"(?:^|[\sv]){re.escape(NEW)}$", got):
            raise Stop(f"the unpacked program says {got}")
        if target.exists():  # left by an earlier try, so perhaps not from this archive
            os.rename(target, backup / f"earlier-{NEW}")
        part.rename(target)
        for f in (self.unit_file, self.state, self.launcher):
            shutil.copy2(f, backup / f.name)
        # TX removes older versions once it runs, so the way back needs its own copy.
        clone(self.versions / self.old(), backup / "program" / self.old())

    def stop(self, force=False):  # systemd ends a program that does not close
        self.ctl("stop", self.unit, check=False)
        wait("T3 did not close its chats", lambda: self.ctl("show", "-p", "MainPID", "--value", self.unit) == "0" and (not held() or (force and only_readers())), CFG.get("stop_patience", 90))

    def place(self, backup):
        old = self.old()
        rewrite(self.unit_file, self.unit_file.read_text().replace(f"versions/{old}/", f"versions/{NEW}/").replace("Description=T3 Code server", "Description=TX server"))
        rewrite(self.launcher, self.launcher.read_text().replace(f"versions/{old}/", f"versions/{NEW}/"))
        add_command(self.launcher)
        # Last, because it decides which version runs.
        rewrite(self.state, json.dumps({"protocol": json.loads(self.state.read_text())["protocol"], "activeVersion": NEW}, indent=2) + "\n")

    def start(self):
        self.ctl("daemon-reload")
        self.ctl("reset-failed", self.unit, check=False)
        self.ctl("start", self.unit)

    def unplace(self, backup):
        kept = next((backup / "program").iterdir())
        there, part = self.versions / kept.name, self.versions / f".{kept.name}.part"
        if files_in(there) != files_in(kept):  # TX removed it, or an earlier way back stopped in the middle
            shutil.rmtree(part, ignore_errors=True)
            clone(kept, part)
            shutil.rmtree(there, ignore_errors=True)
            os.rename(part, there)
        for f in (self.unit_file, self.launcher, self.state):  # the one that decides comes last
            replace_file(backup / f.name, f)
        drop_command(self.launcher)

    def tidy(self, backup):
        pass


class Mac:
    command = pathlib.Path(os.path.expanduser("~/.local/bin/t3"))  # the app makes it, for a terminal
    old_app = pathlib.Path(CFG.get("old_app", "/nonexistent"))
    new_app = pathlib.Path(CFG.get("new_app", "/nonexistent"))
    archive = pathlib.Path(os.path.expanduser(CFG.get("archive", "/nonexistent")))
    identity = "TX Local Signing"

    def info(self, app):
        return plistlib.loads((app / "Contents/Info.plist").read_bytes())

    def program(self, app):
        return str(app / "Contents/MacOS" / self.info(app)["CFBundleExecutable"])

    def pids(self, app):
        name = self.program(app)
        rows = [l.strip().split(None, 1) for l in run("ps", "-axww", "-o", "pid=,comm=").splitlines()]
        return [pid for pid, comm in rows if comm == name]

    def old(self):
        return self.info(self.old_app)["CFBundleShortVersionString"]

    def placed(self):
        return self.new_app.exists() and not self.old_app.exists()

    def tx_here(self):
        return self.new_app.exists() or not self.old_app.exists()

    def kept(self, backup):
        there = backup / self.old_app.name
        return self.info(there if there.exists() else self.old_app)["CFBundleShortVersionString"]

    def mend(self, backup):
        drop_command(self.command)

    @property
    def start_by_hand(self):
        return f'open "{self.old_app}"'

    def ready(self):
        sums = (self.archive.parent / "SHA256SUMS").read_text()
        digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        if f"{digest}  {self.archive.name}" not in sums:
            raise Stop("the TX app is damaged")
        if self.new_app.exists():
            raise Stop(f"{self.new_app} is already there")

    def inside(self):
        pid, inside = os.getpid(), False
        while pid > 1:
            row = run("ps", "-o", "ppid=,comm=", "-p", pid, check=False).split(None, 1)
            if not row:
                break
            inside |= str(self.old_app) in row[1] or str(self.new_app) in row[1]
            pid = int(row[0])
        return inside

    def prepare(self, backup):
        self.staged = backup / "new"
        self.staged.mkdir()
        run("ditto", "-x", "-k", self.archive, self.staged)
        app = next(self.staged.glob("*.app"))
        run("xattr", "-dr", "com.apple.quarantine", app, check=False)
        if self.identity in run("security", "find-identity", "-p", "codesigning", check=False):
            run("codesign", "--force", "--deep", "--preserve-metadata=entitlements,flags", "--sign", self.identity, app)
        run("codesign", "--verify", "--deep", app)
        if self.info(app)["CFBundleShortVersionString"] != NEW:
            raise Stop("the unpacked app is another version")

    def stop(self, force=False):
        # A switch cut off half way can leave either app, both or none in its place.
        apps = [a for a in (self.old_app, self.new_app) if (a / "Contents/Info.plist").exists()]
        for app in apps:
            if self.pids(app):
                say(f"closing {app.stem}. If macOS asks whether this window may control {app.stem}, click Allow")
                if force and asked():
                    say(f"macOS shows a password window, perhaps behind another question, and {app.stem} waits for it. With the small {app.stem} icon on it, click Deny: {app.stem} closes anyway. Without a click this goes on by itself, in up to 5 minutes")
                try:
                    run("osascript", "-e", f'tell application id "{self.info(app)["CFBundleIdentifier"]}" to quit', timeout=120)
                except (Stop, subprocess.TimeoutExpired):
                    if not (force and asked()):
                        say(f"{app.stem} has not closed yet. You can close it yourself: click it and press Cmd-Q")
        gone = lambda: not any(self.pids(a) for a in apps)
        closed = lambda: gone() and (not held() or (force and only_readers()))
        try:
            wait("the app did not close", closed, CFG.get("quit_patience", 120))
        except Stop:
            if not force or not self.new_app.exists():
                raise
            for sig in (signal.SIGTERM, signal.SIGKILL):
                for pid in self.pids(self.new_app):  # matched by the full path of TX's own program
                    say(f"TX did not close by itself; ending it (process {pid})")
                    with contextlib.suppress(ProcessLookupError):
                        os.kill(int(pid), sig)
                with contextlib.suppress(Stop):
                    wait("TX", closed, 15)
                    return
            wait("the app did not close", closed, 5)

    def place(self, backup):
        try:
            os.rename(self.old_app, backup / self.old_app.name)
        except PermissionError:
            raise Stop("macOS does not let this window move apps. Allow it in System Settings > Privacy & Security > App Management, then run this again") from None
        os.rename(next(self.staged.glob("*.app")), self.new_app)
        waiting = pathlib.Path(os.path.expanduser(CFG["updater_cache"]))
        if waiting.exists():
            os.rename(waiting, backup / "official-update-that-was-waiting")
        if os.path.realpath(self.command) == os.path.realpath(HOME / "bin/t3"):
            add_command(self.command)

    def start(self):
        app = self.new_app if self.new_app.exists() else self.old_app
        # An app takes over the settings of the window it is opened from. An agent's window has some that send
        # TX to another home, or keep its window from opening. It gets what it would have from the Dock.
        basics = ("HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG", "SSH_AUTH_SOCK")
        own = {k: v for k, v in os.environ.items() if k in basics}
        run("open", app, *CFG.get("open_args", []), env=own)

    def window(self, since):
        """A server that answers is not enough: the window has to reach the chats, which the server notes."""
        wait("the TX window did not open the chats", lambda: query(WINDOW, args=(since,)), CFG.get("window_patience", 120), asking=900)
        say("the TX window has opened the chats")

    def unplace(self, backup):
        if self.new_app.exists():
            os.rename(self.new_app, backup / f"TX-taken-out-{int(time.time())}.app")
        kept = backup / self.old_app.name
        if kept.exists():
            if self.old_app.exists():  # installed again by hand since
                os.rename(self.old_app, backup / f"T3-Code-taken-out-{int(time.time())}.app")
            os.rename(kept, self.old_app)
        drop_command(self.command)

    def tidy(self, backup):
        shutil.rmtree(backup / "new", ignore_errors=True)


BOX = Mac() if MAC else Linux()

# --- steps ------------------------------------------------------------------------------------------


def done():
    """TX is in place already and answers."""
    return BOX.placed() and (s := served()) is not None and s[0] == NEW


def which():
    with alone(900):
        s = served()
    print("TX" if s and s[0] == NEW else "old" if s else "nothing")


def room(left=0, unpacked=False):
    """The free disk, or a stop when the busiest moment of a switch would not fit.

    That is the package, the unpacked program and what TX writes again in the database. Measured on
    copies of real chats, from step 161 to 178: 115 MB for a database of 1.3 GB and 262 MB for one of
    5.2 GB; to step 182, 150 MB for 1.9 GB; so 9% at most. The backup shares its blocks with the
    original and adds nothing at first; on a disk that cannot do that, it counts in full with the old
    program beside it, and once more for the way back.
    `unpacked` is the last look, with the program on the disk already and nothing changed yet.
    """
    free = shutil.disk_usage(HOME).free
    database = sum(pathlib.Path(f"{DB}{tail}").stat().st_size for tail in ("", "-wal") if pathlib.Path(f"{DB}{tail}").exists())
    program = CFG.get("unpacked", 1_000_000_000)
    need = left + int(database * GROWTH) + MARGIN + (-RESERVE if unpacked else program)
    if not shares_blocks():
        need += 2 * database + (1 if unpacked else 2) * program
    if free < need:
        raise Stop(f"only {free / 1e9:.1f} GB free, {need / 1e9:.1f} GB needed. Nothing was changed"
                   + (". Closing large programs or restarting the Mac also frees some" if MAC else ""))
    return free


def check():
    if done():
        say(f"TX {NEW} is already running here; nothing to do")
        return []
    for f in (DB, DATA / "environment-id"):
        if not f.exists():
            raise Stop(f"{f} is missing")
    BOX.ready()
    free = room()
    now, names = counts(), busy()
    say(f"now: {BOX.old()}, database step {step()}, " + ", ".join(f"{v} {k}" for k, v in now.items()))
    say(f"next: TX {NEW}, database step {CFG['step']}; {free / 1e9:.1f} GB free")
    if (answering := links()) is not None:
        say(f"linked machines that answer: {answering}")
    say("no chat is working" if not names else f"{len(names)} {'chats are' if len(names) > 1 else 'chat is'} not finished:\n{named(names)}")
    if BOX.inside():
        say("NOTE: this window belongs to T3; 'go' will refuse to run here")
    return names


def undo(backup):
    return f"python3 {pathlib.Path(__file__).resolve()} back {backup}"


def hold_reserve(backup):
    """Random, because some disks store zeros for nothing."""
    block = os.urandom(1_000_000)
    with open(backup / "reserve", "wb") as f:
        for _ in range(RESERVE // len(block)):
            f.write(block)
        f.flush()
        os.fsync(f.fileno())


def free_reserve(backup):
    with contextlib.suppress(OSError):
        (backup / "reserve").unlink()


def never_left(backup, was):
    """After a cut-off switch T3 Code can still be in its place, by now with newer chats than the backup.
    Once TX has had the chats, T3 Code may refuse them, and only the backup is sure to open in it."""
    if "--backup" in sys.argv or BOX.tx_here():
        return False
    halfway = was.get("returning") and not was.get("restored")  # the chats may be in neither place
    if (s := served()) and not is_tx(s[0]):
        with contextlib.suppress(sqlite3.Error):
            return not halfway or not gone(backup)  # it runs with them, so the chats it has are the ones in use
    if halfway:
        return False
    try:
        now = step()
    except sqlite3.DatabaseError:
        return False
    if "started" in was:
        return bool(was.get("restored")) or not was["started"]
    return now < CFG["step"]  # the note was made again from the backup


def start_old(backup=None):
    """T3 Code again, with everything as it is. Says so only when it answers and goes on answering."""
    failed = None
    try:
        for _ in range(3):
            if not served():
                try:
                    BOX.start()
                except Stop as error:
                    failed = error
                    time.sleep(CFG.get("closing", 10))
                    continue
            wait("it does not answer", lambda: (s := served()) and not is_tx(s[0]), CFG.get("patience", 300), asking=900)
            time.sleep(CFG.get("closing", 10))  # one that was asked to close can still answer for a moment
            if (s := served()) and not is_tx(s[0]):
                return True
        raise failed or Stop("it closes again")
    except Exception as error:
        say(f"T3 Code is in its place with its chats, but {why(error)}. Wait a few minutes, or start it: {BOX.start_by_hand}")
        if backup:
            say(f"If it stays away, this gives it the chats from the backup instead: {undo(backup)} --backup")
        return False


def go_back(backup, agreed=True):
    """The way back. If it fails too, the last line says what runs and what is left to do."""
    try:
        put_back(backup, agreed)
    except Exception as error:
        say(f"STOPPED: {why(error)}")
        if read_note(backup).get("undone"):
            say(f"T3 Code is back in its place with its chats, but it does not answer yet. Wait a few minutes, or start it: {BOX.start_by_hand}")
        else:
            if (s := served()) and is_tx(s[0]):
                say("TX is still open. Close it yourself")
            say(f"T3 Code is not running yet. If the disk is full, free some space. Then run: {undo(backup)}")
        raise SystemExit(1) from None


def put_back(backup, agreed=True):
    # Nothing may cut this short: half a way back is the one state without a working app.
    for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, signal.SIG_IGN)
    free_reserve(backup)
    was = read_note(backup)
    if never_left(backup, was):
        BOX.mend(backup)
        if not start_old(backup):
            raise SystemExit(1)
        with contextlib.suppress(OSError):  # without the note the next run only looks again
            write_note(backup, was, undone=True)
        say("the old app is in its place and runs; its chats and settings stay as they are now")
        return
    if not agreed:
        raise Stop("T3 Code answered a moment ago and does not now. Nothing was changed")
    say("going back to the old app")
    was.update(returning=True, restored=False, finished=False)
    write_note(backup, was)  # first, because from here nothing may be running
    BOX.stop(force=True)
    aside = max(backup.glob("from-tx-*"), default=None)
    if not aside or DB.exists() or not pathlib.Path(f"{DB}-wal").exists() or (aside / f"{DB.name}-wal").exists():  # else a cut left the second file of its chats here
        while (aside := backup / f"from-tx-{time.strftime('%Y%m%d-%H%M%S')}").exists():
            time.sleep(0.2)
    move_database(DB, aside / DB.name)
    # The search list belongs to the database it was read from; the next TX builds its own.
    move_database(DB.with_name("search-v3.sqlite"), aside / "search-v3.sqlite")
    for name in SMALL:
        saved = backup / "settings" / name
        if saved.is_file():
            if (DATA / name).exists():
                clone(DATA / name, aside / "settings" / name)
            shutil.copy2(saved, DATA / name)
        elif name == "secrets" and saved.is_dir() and (DATA / name).is_dir():
            # TX forgets the sign-in to the makers' servers, which the old app still needs. The other
            # sign-ins stay as they are: a provider refuses a key that TX has since renewed.
            for f in saved.iterdir():
                if not (DATA / name / f.name).exists():
                    clone(f, DATA / name / f.name)
        elif saved.is_dir():
            if (DATA / name).exists():
                (aside / "settings").mkdir(parents=True, exist_ok=True)
                os.rename(DATA / name, aside / "settings" / name)
            clone(saved, DATA / name)
    put_database(backup / DB.name, DB)
    os.sync()
    # Chats made from here on belong to the old app, so this backup never goes back again.
    was["restored"] = True
    write_note(backup, was)
    BOX.unplace(backup)
    os.sync()
    BOX.start()
    write_note(backup, was, undone=True)
    got = wait("the old app did not answer", lambda: (s := served()) and s[0] == was["version"] and s, CFG.get("patience", 300), asking=900)
    lost = fewer(was["counts"], counts())
    if got[1] != was["step"] or lost:
        say(f"WARNING: the old app runs at database step {got[1]}, but something is missing: {lost}")
    say(f"the old app {got[0]} is running again, with the chats and settings from before the switch")
    if kept := sorted(str(f.parent) for f in backup.glob(f"from-tx-*/{DB.name}")):  # one for each try
        say(f"what was done in TX is kept in {' and '.join(kept)}")


def ask_back(backup):
    """Say what going back costs, and get a yes."""
    was = read_note(backup)
    if was.get("undone"):
        raise Stop(f"this switch was already undone. If T3 Code is not running, start it: {BOX.start_by_hand}")
    if not was.get("changed"):
        raise Stop("that switch stopped before it changed anything, so there is nothing to undo")
    if never_left(backup, was):
        return False  # nothing is taken back, so there is nothing to ask
    try:
        now = counts() if DB.exists() else {}
    except sqlite3.DatabaseError as error:
        if "locked" in str(error):
            raise Stop("another program is using the chats right now. Nothing was changed. Try again in a minute") from None
        now = {}
        say("The chats that are in place now cannot be read. Going back puts the backup from the switch there instead.")
    if now:
        more = {k: now[k] - v for k, v in was["counts"].items() if v is not None and now.get(k) is not None and now[k] > v}
        say("Going back restores everything as it was at the switch.")
        say("Set aside, not deleted, but the old app cannot open it: " + (", ".join(f"{v} new {k}" for k, v in more.items()) or "nothing new") + ", and settings changed in TX.")
    if "--yes" not in sys.argv:
        with contextlib.suppress(EOFError):
            if input("Type yes to go back: ").strip().lower() == "yes":
                return True
        raise Stop("nothing was changed")
    return True


def idle():
    wait("chats are still working", lambda: not busy(), CFG.get("chat_patience", 1800))


def accept():
    """A switch that was cut off after TX had taken its place: TX stays when everything the switch checks is right."""
    folder = last_switch()
    was = read_note(folder)
    try:
        if not BOX.tx_here() or (MAC and BOX.old_app.exists()):
            raise Stop("TX is not in its place")
        if was.get("returning") or was.get("restored"):
            raise Stop("the way back stopped in the middle")
        if not served():
            say("the last switch was cut off; starting TX to see whether it is complete")
            BOX.start()
        s = wait("TX does not answer", served, CFG.get("patience", 300), asking=900)
        if not is_tx(s[0]) or s[1] < CFG["step"]:
            raise Stop(f"{s[0]} answers with the database at step {s[1]}")
        if lost := gone(folder):
            raise Stop(f"fewer than before: {lost}")
        if MAC:
            closed = (folder / "settings").stat().st_mtime  # copied between closing T3 Code and starting TX
            BOX.window(time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(closed)))
    except (Stop, OSError, sqlite3.Error) as error:
        raise Stop(f"the last switch was cut off half way: {why(error)}. Put T3 Code back first: bash ~/.t3-switch/switch-to-tx.sh back") from None
    write_note(folder, was, changed=True, started=True, finished=True)
    free_reserve(folder)
    say(f"the last switch was cut off, but TX {s[0]} runs with all chats, so it stays")


def go():
    global LOG
    if done():
        say(f"TX {NEW} is already running here; nothing to do")
        return
    names = check()
    linked = links()
    if BOX.inside():
        raise Stop("run this from a plain terminal window")
    if names:
        say("waiting for them to finish (up to 30 minutes; Ctrl-C stops here, nothing has changed)")
        say("a chat that waits for your answer counts too: answer it or stop it in T3 Code")
        idle()
    while (backup := path("backups") / f"tx-switch-{time.strftime('%Y%m%d-%H%M%S')}").exists():
        time.sleep(0.2)
    for earlier in path("backups").glob("tx-switch-*"):  # one that was killed left its reserve
        free_reserve(earlier)
    backup.mkdir(parents=True, mode=0o700)
    LOG = backup / "switch.log"

    def cut_off(number, frame):
        raise Stop("the window was closed or the script was told to stop")

    signal.signal(signal.SIGHUP, cut_off)
    signal.signal(signal.SIGTERM, cut_off)
    say(f"backup folder: {backup}")
    say(f"to undo at any time: {undo(backup)}")
    try:
        BOX.prepare(backup)
        hold_reserve(backup)
        if names := busy():
            say(f"started meanwhile, so this waits again:\n{named(names)}")
            idle()
        room(unpacked=True)  # the disk may have filled up during the wait
    except BaseException:
        free_reserve(backup)
        BOX.tidy(backup)
        raise
    # Everything slow is done. From here T3 is away.
    if MAC:
        say("If macOS asks about \"t3code Safe Storage\": type your Mac password and choose Always Allow. It holds your saved connections.")
    was = {"version": BOX.old(), "step": step(), "counts": counts()}
    write_note(backup, was, changed=False)
    began = time.time()
    changed = False
    try:
        BOX.stop()
        # The last writes land when it closes, so the counts to compare are taken now.
        copy_database(DB, backup / DB.name)
        (backup / "settings").mkdir()
        for name in SMALL:
            if (DATA / name).exists():
                clone(DATA / name, backup / "settings" / name)
        was = {"version": BOX.old(), "step": step(backup / DB.name), "counts": counts(backup / DB.name)}
        if None in (was["counts"]["chats"], was["counts"]["projects"]):
            raise Stop("the backup cannot be read")
        os.sync()  # the backup has to outlive a power cut before anything is changed
        was.update(changed=True, started=False)
        write_note(backup, was)
        changed = True
        if CFG.get("board"):
            # The old version knew this shared board file by heart; TX reads where it is.
            (DATA / "board").mkdir(exist_ok=True)
            (DATA / "board/location").write_text(os.path.expanduser(CFG["board"]) + "\n")
        BOX.place(backup)
        if os.environ.get("TX_SWITCH_BREAK") == "place":
            raise Stop("rehearsed failure")
        # An old address must not answer for the new app.
        (DATA / "server-runtime.json").unlink(missing_ok=True)
        opened = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())
        os.sync()
        was["started"] = True  # from here the chats are TX's
        write_note(backup, was)
        BOX.start()
        got = wait("TX did not answer", lambda: (s := served()) and s[0] == NEW and s, CFG.get("patience", 300), asking=900)
        if os.environ.get("TX_SWITCH_BREAK") == "prove":
            raise Stop("rehearsed failure")
        if got[1] != CFG["step"]:
            raise Stop(f"the database is at step {got[1]}, not {CFG['step']}")
        after = counts()
        if lost := fewer(was["counts"], after):
            raise Stop(f"fewer than before: {lost}")
        say(f"TX {NEW} answers with " + ", ".join(f"{v} {k}" for k, v in after.items()))
        if MAC:
            BOX.window(opened)
        time.sleep(CFG.get("settle", 20))
        wait("TX stopped answering", lambda: (s := served()) and s[0] == NEW, CFG.get("last_patience", 60))
        # From here TX stays, whatever happens to this window.
        for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
            signal.signal(sig, signal.SIG_IGN)
        try:
            write_note(backup, was, finished=True)
        except OSError:  # a full disk is no reason to leave a TX that works
            free_reserve(backup)
            with contextlib.suppress(OSError):
                write_note(backup, was, finished=True)
        free_reserve(backup)
    except BaseException as error:
        for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
            signal.signal(sig, signal.SIG_IGN)
        say(f"FAILED: {why(error)}")
        if changed:
            go_back(backup)
        else:
            free_reserve(backup)
            if start_old():
                say("nothing had been changed; the old app runs again")
        raise SystemExit(1)
    say(f"away for {time.time() - began - CFG.get('settle', 20):.0f} seconds")
    try:
        finish(backup, linked)
    except Exception as error:
        say(f"WARNING: TX runs, but a check afterwards failed: {why(error)}")
    say(f"DONE. To undo: {undo(backup)}")


def finish(backup, linked):
    # The other machine may be restarting too, so a missing link is a warning, not a reason to go back.
    if linked and (answering := links()) is not None:
        say(f"linked machines that answer: {answering}, before the switch {linked}")
        if answering < linked:
            say("A machine that is restarting answers again by itself. TX does not use T3 Connect: a link that went through it has to be made again, once both machines run TX")
    if CFG.get("test_backup", True):
        say("testing the backup (about two minutes; TX is already usable)")
        if (result := query("pragma quick_check", backup / DB.name)[0][0]) != "ok":
            raise Stop(f"the backup is damaged ({result[:80]}); do not go back to it")
        say("backup test: ok")
    if os.environ.get("TX_SWITCH_BREAK") == "after":
        raise Stop("rehearsed failure")
    BOX.tidy(backup)


if __name__ == "__main__":
    try:
        mode = sys.argv[1] if len(sys.argv) > 1 else "check"
        if mode == "check":
            check()
        elif mode == "room":
            if BOX.inside() and sys.argv[3:] != ["check"]:
                raise Stop("this window belongs to T3, which has to close. Open a plain terminal window and run it there")
            room(int(sys.argv[2]))
        elif mode == "accept":
            with alone():
                accept()
        elif mode == "which":
            which()
        elif mode == "go":
            with alone():
                go()
        elif mode == "back" and len(sys.argv) >= 3:
            folder = last_switch() if sys.argv[2] == "last" else pathlib.Path(sys.argv[2]).resolve()
            LOG = folder / "switch.log"
            if BOX.inside():
                raise Stop("run this from a plain terminal window")
            with alone():
                go_back(folder, ask_back(folder))
        else:
            print(__doc__)
            raise SystemExit(2)
    except (Stop, OSError, sqlite3.Error, KeyboardInterrupt) as error:
        say(f"STOPPED: {str(error) or 'Ctrl-C; nothing was changed'}")
        raise SystemExit(1)
