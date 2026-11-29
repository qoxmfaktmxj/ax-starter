"""Windows-only comparison. Run from repo root. Uses a dedicated browser profile and app credential."""

import argparse
import ctypes as C
import json
import os
import subprocess
import tempfile
import time
from ctypes import wintypes as W
from pathlib import Path

import numpy as np
import psutil
import requests
from PIL import Image
from windows_capture import WindowsCapture

BASE = "http://localhost:3188"
TARGET = "AXStarter/ApprovalDesktop/benchmark/localhost:3188"
ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / "output/gpui-inbox"
CHROME = Path(os.environ["ProgramFiles"]) / "Google/Chrome/Application/chrome.exe"
EXE = OUT / "ISU-Approvals.exe"
START_PAGE = "/approvals?box=pending"
u = C.windll.user32
u.SetProcessDpiAwarenessContext(C.c_void_p(-4))
u.PostMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
u.GetClientRect.argtypes = [W.HWND, C.POINTER(W.RECT)]
u.ClientToScreen.argtypes = [W.HWND, C.POINTER(W.POINT)]
u.GetWindowRect.argtypes = [W.HWND, C.POINTER(W.RECT)]
u.GetWindowThreadProcessId.argtypes = [W.HWND, C.POINTER(W.DWORD)]
u.IsWindowVisible.argtypes = [W.HWND]
enum = C.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)
u.EnumWindows.argtypes = [enum, W.LPARAM]


class Cred(C.Structure):
    _fields_ = [
        ("Flags", W.DWORD),
        ("Type", W.DWORD),
        ("TargetName", W.LPWSTR),
        ("Comment", W.LPWSTR),
        ("LastWritten", W.FILETIME),
        ("Size", W.DWORD),
        ("Blob", C.c_void_p),
        ("Persist", W.DWORD),
        ("AttributeCount", W.DWORD),
        ("Attributes", C.c_void_p),
        ("Alias", W.LPWSTR),
        ("User", W.LPWSTR),
    ]


def vault_save(cookie):
    ptr = C.POINTER(Cred)()
    if C.windll.advapi32.CredReadW(TARGET, 1, 0, C.byref(ptr)):
        C.windll.advapi32.CredFree(ptr)
        raise RuntimeError(
            "A benchmark credential already exists. Finish the previous benchmark first."
        )
    payload = json.dumps({"username": "org-manager", "cookie": cookie}).encode()
    blob = C.create_string_buffer(payload)
    entry = Cred(
        Type=1,
        TargetName=TARGET,
        Size=len(payload),
        Blob=C.cast(blob, C.c_void_p),
        Persist=1,
        User="org-manager",
    )
    if not C.windll.advapi32.CredWriteW(C.byref(entry), 0):
        raise C.WinError()


def window_for(pid):
    found = []

    @enum
    def see(hwnd, _):
        who = W.DWORD()
        u.GetWindowThreadProcessId(hwnd, C.byref(who))
        if who.value == pid and u.IsWindowVisible(hwnd):
            rect = W.RECT()
            u.GetClientRect(hwnd, C.byref(rect))
            if rect.right > 400 and rect.bottom > 200:
                found.append(hwnd)
        return True

    u.EnumWindows(see, 0)
    return found[0] if found else None


class Frames:
    def __init__(self, hwnd):
        self.latest = None
        capture = WindowsCapture(
            window_hwnd=hwnd,
            cursor_capture=False,
            draw_border=False,
            secondary_window=False,
            minimum_update_interval=16,
        )

        @capture.event
        def on_frame_arrived(frame, control):
            self.latest = (time.perf_counter_ns(), frame.frame_buffer.copy())

        @capture.event
        def on_closed():
            pass

        self.control = capture.start_free_threaded()

    def image(self, box=None):
        current = self.latest
        if current is None:
            return None
        stamp, data = current
        if box:
            l, t, r, b = box
            data = data[t:b, l:r]
        return stamp, Image.fromarray(data[:, :, 2::-1].copy())

    def stop(self):
        self.control.stop()


def click(hwnd, xy):
    # Convert captured window pixels to the coordinates of the app input surface.
    rect = W.RECT()
    origin = W.POINT()
    u.ClientToScreen(hwnd, C.byref(origin))
    # Windows Graphics Capture includes the visible non-client frame.
    C.windll.dwmapi.DwmGetWindowAttribute(
        W.HWND(hwnd), 9, C.byref(rect), C.sizeof(rect)
    )
    x = xy[0] + rect.left - origin.x
    y = xy[1] + rect.top - origin.y
    # Chrome dispatches content input through its render-widget child.
    pt = W.POINT(x, y)
    u.ChildWindowFromPointEx.argtypes = [W.HWND, W.POINT, W.UINT]
    u.ChildWindowFromPointEx.restype = W.HWND
    target = u.ChildWindowFromPointEx(hwnd, pt, 7) or hwnd
    if target != hwnd:
        u.MapWindowPoints.argtypes = [W.HWND, W.HWND, C.POINTER(W.POINT), W.UINT]
        u.MapWindowPoints(hwnd, target, C.byref(pt), 1)
    lp = (pt.x & 65535) | ((pt.y & 65535) << 16)
    for msg, wp in [(0x200, 0), (0x201, 1), (0x202, 0)]:
        u.PostMessageW(target, msg, wp, lp)


def memory(pid):
    root = psutil.Process(pid)
    rows = []
    for p in [root, *root.children(recursive=True)]:
        try:
            m = p.memory_info()
            rows.append({"name": p.name(), "rss": m.rss, "private": m.private})
        except psutil.NoSuchProcess:
            continue
    return {
        "processes": len(rows),
        "workingSet": sum(x["rss"] for x in rows),
        "privateBytes": sum(x["private"] for x in rows),
        "breakdown": rows,
    }


def launch(kind, profile):
    args = (
        [str(EXE)]
        if kind == "native"
        else [
            str(CHROME),
            "--user-data-dir=" + str(profile),
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-mode",
            "--window-position=40,40",
            "--window-size=1100,850",
            BASE + START_PAGE,
        ]
    )
    return subprocess.Popen(
        args, env={**os.environ, "AX_APPROVALS_PROFILE": "benchmark"}, cwd=ROOT
    )


def close(proc, hwnd):
    if hwnd:
        u.PostMessageW(hwnd, 0x10, 0, 0)
    try:
        proc.wait(timeout=6)
    except subprocess.TimeoutExpired:
        root = psutil.Process(proc.pid)
        children = root.children(recursive=True)
        for p in [*children, root]:
            try:
                p.terminate()
            except psutil.NoSuchProcess:
                pass
        proc.wait(timeout=5)


def run(kind, profile, config, mode):
    started = time.perf_counter_ns()
    proc = launch(kind, profile)
    hwnd = None
    frames = None
    try:
        deadline = time.monotonic() + 30
        while not hwnd and time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"{kind} exited with {proc.returncode}")
            hwnd = window_for(proc.pid)
            if not hwnd:
                time.sleep(0.01)
        if not hwnd:
            raise RuntimeError("No visible app window")
        u.SetWindowPos.argtypes = [
            W.HWND,
            W.HWND,
            C.c_int,
            C.c_int,
            C.c_int,
            C.c_int,
            C.c_uint,
        ]
        u.ShowWindow(W.HWND(hwnd), 9)
        u.SetWindowPos(hwnd, C.c_void_p(-1), 0, 0, 0, 0, 3 | 0x40)
        u.SetForegroundWindow(W.HWND(hwnd))
        frames = Frames(hwnd)
        if mode == "capture-list":
            time.sleep(6)
            frame = frames.image()
            if not frame:
                raise RuntimeError("No window frame captured")
            img = frame[1]
            img.save(OUT / (kind + "-list.png"))
            print(kind, img.size, flush=True)
            return
        settings = config[kind]

        def seen(stage):
            from PIL import Image

            box = tuple(settings[stage])
            ref = np.asarray(
                Image.open(OUT / (kind + "-" + stage + ".png"))
                .convert("RGB")
                .crop(box),
                dtype=np.int16,
            )
            assert ref.std() > 12, "reference patch has too little information"
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                frame = frames.image(box)
                if not frame:
                    time.sleep(0.005)
                    continue
                now, img = frame
                observed = np.asarray(img, dtype=np.int16)
                if np.abs(ref - observed).mean() < 1.5:
                    return now
                time.sleep(0.01)
            if frames.latest:
                frames.image()[1].save(OUT / (kind + "-failure.png"))
            raise RuntimeError(f"{kind} {stage} not visibly rendered")

        listed = seen("list")
        if mode == "capture-detail":
            time.sleep(0.25)
        click(hwnd, settings["click"])
        if mode == "capture-detail":
            time.sleep(2)
            img = frames.image()[1]
            img.save(OUT / (kind + "-detail.png"))
            print(kind, "detail captured", flush=True)
            return
        opened = seen("detail")
        opening_mem = memory(proc.pid)
        time.sleep(2)
        steady_mem = memory(proc.pid)
        return {
            "kind": kind,
            "listMs": round((listed - started) / 1e6, 1),
            "openMs": round((opened - started) / 1e6, 1),
            "atOpen": opening_mem,
            "steady": steady_mem,
        }
    finally:
        try:
            if frames:
                frames.stop()
        finally:
            close(proc, hwnd)


def main():
    global EXE, OUT, TARGET, START_PAGE
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["capture-list", "capture-detail", "measure"])
    parser.add_argument("--pairs", type=int, default=8)
    parser.add_argument("--workspace", action="store_true", help="Compare both full groupware clients from home.")
    a = parser.parse_args()
    if a.workspace:
        EXE = ROOT / "output/native-workspace/ISU-Workspace.exe"
        OUT = EXE.parent / "benchmark"
        OUT.mkdir(exist_ok=True)
        TARGET = "AXStarter/Workspace/benchmark/localhost:3188"
        START_PAGE = "/"
    s = requests.Session()
    s.trust_env = False
    auth = s.post(
        BASE + "/api/auth/sign-in/username",
        json={
            "username": "org-manager",
            "password": os.environ["LOCAL_FIXTURE_PASSWORD"],
        },
        headers={"Origin": BASE},
        timeout=10,
    )
    auth.raise_for_status()
    stored = False
    try:
        actual = s.get(BASE + "/api/approvals?box=pending&page=1", timeout=10)
        actual.raise_for_status()
        first = actual.json()["rows"][0]
        fixture = json.loads((ROOT / "output/gpui-inbox/fixture.json").read_text("utf8"))
        if first["id"] != fixture["id"]:
            raise RuntimeError("First pending document differs from benchmark fixture")
        ck = next(c for c in s.cookies if c.name == "better-auth.session_token")
        vault_save(ck.name + "=" + ck.value)
        stored = True
        with tempfile.TemporaryDirectory(prefix="ax-gpui-chrome-", dir=OUT) as profile:
            assert Path(profile).resolve().parent == OUT.resolve()
            prepare = {
                "profile": profile,
                "origin": BASE,
                "name": ck.name,
                "value": ck.value,
                "expires": ck.expires or time.time() + 1200,
                "chrome": str(CHROME),
                "page": START_PAGE,
                "documentId": first["id"],
            }
            subprocess.run(
                ["node", str(Path(__file__).with_name("prepare-browser.mjs"))],
                cwd=ROOT,
                input=json.dumps(prepare).encode(),
                check=True,
            )
            config = (
                {}
                if a.mode == "capture-list"
                else json.loads((OUT / "regions.json").read_text("utf8"))
            )
            if a.mode != "measure":
                for kind in ["native", "web"]:
                    run(kind, profile, config, a.mode)
                return
            for kind in ["native", "web"]:
                run(kind, profile, config, "measure")
            samples = []
            for i in range(a.pairs):
                for kind in ["native", "web"] if i % 2 == 0 else ["web", "native"]:
                    row = run(kind, profile, config, "measure")
                    row["pair"] = i + 1
                    samples.append(row)
                    print(
                        i + 1,
                        kind,
                        row["openMs"],
                        round(row["steady"]["privateBytes"] / 1048576, 1),
                        flush=True,
                    )
            (OUT / "measurements.json").write_text(
                json.dumps({"fixture": fixture, "samples": samples}, indent=2),
                encoding="utf8",
            )
    finally:
        if stored:
            C.windll.advapi32.CredDeleteW(TARGET, 1, 0)
        s.post(
            BASE + "/api/auth/sign-out", json={}, headers={"Origin": BASE}, timeout=10
        )


if __name__ == "__main__":
    main()
