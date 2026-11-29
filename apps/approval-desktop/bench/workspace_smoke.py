"""Native workspace acceptance using only the launched window and loopback fixtures.

Run from the repository root. Requires the dependencies of compare.py, Windows OCR
with the requested language, and LOCAL_FIXTURE_PASSWORD. No decisions or mail
submissions are issued by this smoke test.
"""

from __future__ import annotations

import argparse
import ctypes as C
import hashlib
import json
import os
import subprocess
import time
import unicodedata
from ctypes import wintypes as W
from pathlib import Path

import compare as win
import requests

APP = win.ROOT / "output/native-workspace/ISU-Workspace.exe"
ARTIFACTS = win.ROOT / "output/native-workspace/qa"
OCR = Path(__file__).with_name("workspace_ocr.ps1")
PORT = int(os.environ.get("AX_WORKSPACE_TEST_PORT", "3197"))
if PORT not in {3188, 3197}:
    raise ValueError("Choose the local demo 3188 or isolated workspace fixture 3197.")
BASE = f"http://localhost:{PORT}"
SLOT = os.environ.get("AX_WORKSPACE_VAULT_SLOT", "Workspace")
if SLOT not in {"Workspace", "ApprovalDesktop"}:
    raise ValueError("Unknown benchmark vault namespace")
TARGET = f"AXStarter/{SLOT}/benchmark/localhost:{PORT}"
u = win.u
u.GetClassNameW.argtypes = [W.HWND, W.LPWSTR, C.c_int]
u.GetWindowLongW.argtypes = [W.HWND, C.c_int]
u.GetDlgCtrlID.argtypes = [W.HWND]
u.SendMessageW.argtypes = [W.HWND, W.UINT, W.WPARAM, W.LPARAM]
u.EnumChildWindows.argtypes = [W.HWND, win.enum, W.LPARAM]


def normalized(text):
    return "".join(
        c for c in unicodedata.normalize("NFKC", text).lower() if c.isalnum()
    )


def until(fn, label, seconds=12):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = fn()
        if result:
            return result
        time.sleep(0.07)
    raise AssertionError("Timed out: " + label)


def class_name(hwnd):
    name = C.create_unicode_buffer(128)
    u.GetClassNameW(hwnd, name, 128)
    return name.value


def owned_dialog(pid):
    matches = []

    @win.enum
    def each(hwnd, _):
        owner = W.DWORD()
        u.GetWindowThreadProcessId(hwnd, C.byref(owner))
        if (
            owner.value == pid
            and class_name(hwnd) == "#32770"
            and u.IsWindowVisible(hwnd)
        ):
            matches.append(hwnd)
        return True

    u.EnumWindows(each, 0)
    return matches[0] if matches else None


def fill_login(dialog, user, password):
    controls = []

    @win.enum
    def child(hwnd, _):
        if u.IsWindowVisible(hwnd):
            controls.append((hwnd, class_name(hwnd).lower(), u.GetDlgCtrlID(hwnd)))
        return True

    u.EnumChildWindows(dialog, child, 0)
    ids = [hwnd for hwnd, cls, n in controls if cls == "edit" and n == 1003]
    secrets = [
        hwnd
        for hwnd, cls, _ in controls
        if cls == "edit" and u.GetWindowLongW(hwnd, -16) & 0x20
    ]
    buttons = [hwnd for hwnd, cls, n in controls if cls == "button" and n == 1]
    if any(len(matches) != 1 for matches in (ids, secrets, buttons)):
        raise RuntimeError("Unknown controls in the fixture app's credentials dialog")
    for hwnd, value in ((ids[0], user), (secrets[0], password)):
        buf = C.create_unicode_buffer(value)
        u.SendMessageW(hwnd, 0x000C, 0, C.addressof(buf))
    u.PostMessageW(buttons[0], 0x00F5, 0, 0)


def own_test_credential():
    ptr = C.POINTER(win.Cred)()
    if not C.windll.advapi32.CredReadW(TARGET, 1, 0, C.byref(ptr)):
        return None
    try:
        return json.loads(C.string_at(ptr.contents.Blob, ptr.contents.Size))
    finally:
        C.windll.advapi32.CredFree(ptr)


class Workspace:
    def __init__(self, exe, account, artifacts):
        self.exe = exe
        self.account = account
        self.artifacts = artifacts
        self.language = "ko"
        self.proc = None
        self.hwnd = None
        self.frames = None
        self.session = requests.Session()
        self.session.trust_env = False
        self.evidence = []
        self.claimed = False
        self.original_prefs = None

    def start_window(self):
        self.proc = subprocess.Popen(
            [str(self.exe)],
            cwd=win.ROOT,
            env={
                **os.environ,
                "AX_APPROVALS_PROFILE": "benchmark",
                "AX_WORKSPACE_TEST_PORT": str(PORT),
            },
        )
        self.hwnd = until(lambda: win.window_for(self.proc.pid), "native window")
        self.frames = win.Frames(self.hwnd)
        # Keep our test window's render surface active while observing only this HWND.
        u.SetWindowPos.argtypes = [
            W.HWND,
            W.HWND,
            C.c_int,
            C.c_int,
            C.c_int,
            C.c_int,
            C.c_uint,
        ]
        u.ShowWindow(self.hwnd, 9)
        u.SetWindowPos(self.hwnd, C.c_void_p(-1), 0, 0, 0, 0, 3 | 0x40)

    def __enter__(self):
        if own_test_credential() is not None:
            raise RuntimeError(
                "Benchmark slot is in use; the existing login was preserved"
            )
        self.artifacts.mkdir(parents=True, exist_ok=True)
        self.claimed = True
        try:
            prefs = self.prefs()
            self.original_prefs = prefs.read_bytes() if prefs.exists() else None
            prefs.parent.mkdir(parents=True, exist_ok=True)
            prefs.write_text('{"dark":false,"english":false}', encoding="utf8")
            self.start_window()
            self.sign_in()
            credential = until(own_test_credential, "app session stored")
            if credential["username"] != self.account:
                raise RuntimeError("Unexpected authenticated user")
            self.session.headers.update(
                {"Cookie": credential["cookie"], "Origin": BASE}
            )
            self.me = self.get("/api/me")
            self.evidence.append(
                {
                    "check": "native-login-server-session",
                    "result": "pass",
                    "scope": self.me["dataScope"],
                }
            )
            return self
        except BaseException as error:
            self.__exit__(type(error), error, error.__traceback__)
            raise

    def sign_in(self):
        if SLOT == "ApprovalDesktop":
            self.click("로그인", stage="sign-in")
            dialog = until(lambda: owned_dialog(self.proc.pid), "credentials dialog")
            fill_login(dialog, self.account, os.environ["LOCAL_FIXTURE_PASSWORD"])
            return
        id_point = self.login_field("아이디", "sign-in")
        secret_point = self.login_field("비밀번호", "sign-in")
        self.enter_at(id_point, self.account)
        self.enter_at(secret_point, os.environ["LOCAL_FIXTURE_PASSWORD"])
        self.press_enter()

    def login_field(self, label, stage):
        labels = ("비밀번호", "비일번호") if label == "비밀번호" else label
        point, _ = self.locate(labels, stage, exact=True)
        dpi = u.GetDpiForWindow(W.HWND(self.hwnd)) / 96
        return (point[0], round(point[1] + 25 * dpi))

    def enter_at(self, point, value):
        win.click(self.hwnd, point)
        time.sleep(0.2)
        for char in value:
            u.PostMessageW(self.hwnd, 0x0102, ord(char), 1)
        time.sleep(0.2)

    def press_enter(self):
        u.PostMessageW(self.hwnd, 0x0100, 0x0D, 0x001C0001)
        u.PostMessageW(self.hwnd, 0x0101, 0x0D, 0xC01C0001)
        time.sleep(0.3)

    def __exit__(self, exc_type, error, traceback):
        try:
            if self.frames:
                self.frames.stop()
        finally:
            try:
                if self.proc and self.proc.poll() is None:
                    dialog = owned_dialog(self.proc.pid)
                    if dialog:
                        u.PostMessageW(dialog, 0x0010, 0, 0)
                    win.close(self.proc, self.hwnd)
            finally:
                cred = own_test_credential() if self.claimed else None
                if cred and cred.get("username") == self.account:
                    try:
                        response = self.session.post(
                            BASE + "/api/auth/sign-out",
                            headers={"Cookie": cred["cookie"], "Origin": BASE},
                            json={},
                            timeout=10,
                        )
                        if response.status_code not in (200, 401):
                            response.raise_for_status()
                    finally:
                        C.windll.advapi32.CredDeleteW(TARGET, 1, 0)
                self.session.close()
                if self.claimed:
                    if self.original_prefs is None:
                        self.prefs().unlink(missing_ok=True)
                    else:
                        self.prefs().write_bytes(self.original_prefs)
                (self.artifacts / "evidence.json").write_text(
                    json.dumps(
                        {
                            "account": self.account,
                            "origin": BASE,
                            "executableSha256": hashlib.sha256(
                                self.exe.read_bytes()
                            ).hexdigest(),
                            "status": "passed" if exc_type is None else "incomplete",
                            "checks": self.evidence,
                        },
                        ensure_ascii=False,
                        indent=2,
                    ),
                    encoding="utf8",
                )

    def get(self, path):
        response = self.session.get(BASE + path, timeout=10)
        response.raise_for_status()
        return response.json()

    def read(self, stage):
        image = until(lambda: self.frames.image(), "render frame")[1]
        path = self.artifacts / (stage + ".png")
        image.save(path)
        result = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-File",
                str(OCR),
                "-ImagePath",
                str(path),
                "-Language",
                self.language,
            ],
            capture_output=True,
            encoding="utf8",
            check=True,
        )
        lines = json.loads(result.stdout)
        return image, lines

    @staticmethod
    def match(lines, options, region, size, exact=False):
        expected = [normalized(s) for s in options]
        options = []
        for line in lines:
            words = line["words"]
            for i in range(len(words)):
                for j in range(i + 1, len(words) + 1):
                    parts = words[i:j]
                    candidate = normalized(" ".join(w["text"] for w in parts))
                    if not candidate:
                        continue
                    is_exact = candidate in expected
                    if not is_exact and (
                        exact or not any(t in candidate for t in expected)
                    ):
                        continue
                    x0 = min(w["x"] for w in parts)
                    x1 = max(w["x"] + w["w"] for w in parts)
                    y0 = min(w["y"] for w in parts)
                    y1 = max(w["y"] + w["h"] for w in parts)
                    x, y = (x0 + x1) / 2, (y0 + y1) / 2
                    l, t, r, b = region
                    if (
                        l * size[0] <= x <= r * size[0]
                        and t * size[1] <= y <= b * size[1]
                    ):
                        options.append(
                            ((not is_exact, len(candidate), x, y), (round(x), round(y)))
                        )
        return min(options)[1] if options else None

    def locate(self, labels, stage, region=(0, 0, 1, 1), exact=False):
        labels = (labels,) if isinstance(labels, str) else labels
        deadline = time.monotonic() + 12
        last = []
        while time.monotonic() < deadline:
            image, last = self.read(stage)
            point = self.match(last, labels, region, image.size, exact)
            if point:
                return point, image
            time.sleep(0.1)
        # All strings come from the app render following synthetic test login.
        (self.artifacts / (stage + "-observed.json")).write_text(
            json.dumps([line["text"] for line in last], ensure_ascii=False, indent=2),
            encoding="utf8",
        )
        raise AssertionError(f"{stage}: expected {labels}")

    def click(self, labels, stage, **kwargs):
        point, _ = self.locate(labels, stage, **kwargs)
        win.click(self.hwnd, point)
        time.sleep(0.22)

    def require(self, labels, stage, **kwargs):
        _, image = self.locate(labels, stage, **kwargs)
        self.evidence.append(
            {"check": stage, "result": "pass", "image": stage + ".png"}
        )
        return image

    def absent(self, labels, stage, region=(0, 0, 1, 1)):
        image, lines = self.read(stage)
        for label in labels:
            assert not self.match(lines, (label,), region, image.size, True), (
                stage,
                label,
            )
        self.evidence.append(
            {"check": stage, "result": "no-matching-rendered-label", "labels": labels}
        )

    def area(self, label, stage):
        grants = set(self.me["permissions"])
        areas = ["홈"]
        for name, permissions in [
            ("HR", {"emp.read", "education.draft"}),
            ("ERP", {"purchase.request", "purchase.order.create"}),
            ("결재", {"approval.decide", "purchase.request", "education.draft"}),
            ("채팅", {"chat.use"}),
            ("메일", {"mail.use"}),
            ("관리", {"org.manage", "audit.read", "approval.policy.manage"}),
        ]:
            if permissions & grants:
                areas.append(name)
        areas.append("설정")
        # Rail uses 12px top inset, 48px logo, then 55px buttons with 4px gaps.
        # Each click is verified independently against the destination's content.
        idx = areas.index(label)
        dpi = u.GetDpiForWindow(W.HWND(self.hwnd)) / 96
        origin = W.POINT()
        u.ClientToScreen(self.hwnd, C.byref(origin))
        frame = W.RECT()
        C.windll.dwmapi.DwmGetWindowAttribute(
            W.HWND(self.hwnd), 9, C.byref(frame), C.sizeof(frame)
        )
        pos = (
            round(origin.x - frame.left + 38 * dpi),
            round(origin.y - frame.top + (12 + 48 + 4 + 27.5 + idx * 59) * dpi),
        )
        image = until(lambda: self.frames.image(), "rail frame")[1]
        image.save(self.artifacts / (stage + ".png"))
        win.click(self.hwnd, pos)
        time.sleep(0.4)

    def entry(self, index, stage):
        image = until(lambda: self.frames.image(), "submenu frame")[1]
        image.save(self.artifacts / (stage + ".png"))
        dpi = u.GetDpiForWindow(W.HWND(self.hwnd)) / 96
        if image.width / dpi < 940:
            raise RuntimeError(
                "Desktop navigation requires at least 940 logical pixels"
            )
        origin = W.POINT()
        u.ClientToScreen(self.hwnd, C.byref(origin))
        frame = W.RECT()
        C.windll.dwmapi.DwmGetWindowAttribute(
            W.HWND(self.hwnd), 9, C.byref(frame), C.sizeof(frame)
        )
        # Verified desktop first menu item at client y=80, followed by 43px rows.
        point = (
            round(origin.x - frame.left + 144 * dpi),
            round(origin.y - frame.top + (80 + index * 43) * dpi),
        )
        win.click(self.hwnd, point)
        time.sleep(0.35)

    def type_at_label(self, label, value, stage):
        point, _ = self.locate(label, stage, region=(0.18, 0.08, 1, 1), exact=True)
        # Native compose fields are stacked label then input, with padding in logical px.
        dpi = u.GetDpiForWindow(W.HWND(self.hwnd)) / 96.0
        win.click(self.hwnd, (point[0], round(point[1] + 31 * dpi)))
        # GPUI installs the input handler when it renders the focused field.
        time.sleep(0.28)
        for char in value:
            u.PostMessageW(self.hwnd, 0x0102, ord(char), 1)
        self.require(value, stage + "-typed", region=(0.18, 0.08, 1, 1))

    def prefs(self):
        return Path(os.environ["LOCALAPPDATA"]) / "ISU/Workspace/benchmark-display.json"

    def display_checks(self):
        self.area("설정", "open-settings")
        self.click(("다크", "어둡게", "다크 모드"), "dark-choice", exact=True)
        until(
            lambda: (
                self.prefs().exists()
                and json.loads(self.prefs().read_text(encoding="utf8")).get("dark")
            ),
            "dark preference persisted",
        )
        screenshot, _ = self.read("dark-settings")
        # Test actual rendered luminance in the central content area.
        sample = screenshot.crop(
            (
                screenshot.width // 2,
                screenshot.height // 3,
                screenshot.width * 9 // 10,
                screenshot.height * 2 // 3,
            )
        ).convert("L")
        assert (
            sample.getextrema()[0] < 65
            and sum(sample.histogram()[:98]) / sample.width / sample.height > 0.5
        )
        self.click("English", "choose-english", exact=True)
        self.language = "en-US"
        self.require("Settings", "english-settings")
        self.click("Compact", "compact-rows", exact=True)
        self.click("ISU", "isu-accent", region=(0.25, 0.12, 1, 1), exact=True)
        until(
            lambda: all(json.loads(self.prefs().read_text(encoding="utf8")).get(key) for key in ("compact", "isu", "dark", "english")),
            "complete display preferences persisted",
        )
        until(
            lambda: json.loads(self.prefs().read_text(encoding="utf8")).get("english"),
            "English preference persisted",
        )
        self.evidence.append(
            {"check": "native-dark-and-language-preferences", "result": "pass"}
        )
        self.language = "ko"
        self.click("한국어", "restore-korean", exact=True)
        self.click(("라이트", "밝게", "라이트 모드"), "restore-light", exact=True)
        until(
            lambda: not json.loads(self.prefs().read_text(encoding="utf8")).get("dark"),
            "light preference persisted",
        )
        self.require("설정", "restored-settings")


def manager(app):
    app.require("내 업무", "home")
    app.absent(["ERP", "관리"], "manager-rail-scope", region=(0, 0, 0.2, 1))
    app.area("HR", "hr")
    app.click("내 인사정보", "open-profile")
    profile = app.get("/api/organization")["self"]
    app.require(
        profile["employee"]["employeeNo"], "own-profile", region=(0.2, 0.08, 1, 1)
    )
    app.area("결재", "approvals")
    app.click("내 결재함", "open-pending")
    pending = app.get("/api/approvals?box=pending&page=1")["rows"]
    fixture_path = win.ROOT / "output/native-workspace/qa-fixture.json"
    if PORT == 3197:
        fixture = json.loads(fixture_path.read_text(encoding="utf8"))
        if fixture["origin"] != BASE:
            raise RuntimeError("Wrong fixture origin")
        row = next((r for r in pending if r["id"] == fixture["id"]), None)
        if not row:
            raise AssertionError(
                "Prepare the pending QA document with workspace_fixture.py"
            )
    else:
        row = next((r for r in pending if r["kind"] == "education"), None)
        if not row:
            raise AssertionError("The demo account needs a pending education record")
    details = app.get("/api/approvals/" + row["id"])
    course = details["education"]["courseCode"]
    app.click(course, "pending-first", region=(0.18, 0.08, 1, 1))
    app.require(course, "open-education", region=(0.2, 0.08, 1, 1))
    app.require(
        ("결재 이력", "기존 결재선"), "approval-history", region=(0.2, 0.08, 1, 1)
    )
    if PORT == 3197:
        app.require(fixture["marker"], "server-document-body", region=(0.2, 0.08, 1, 1))
    app.area("메일", "mail")
    app.require("받은편지함", "inbox")
    mailbox = app.get("/api/mail?box=inbox&page=1")
    if not mailbox["rows"]:
        app.require(
            ("받은 메일이 없습니다", "받은편지함이 비어", "메일이 없습니다"),
            "empty-inbox",
        )
    else:
        app.require(mailbox["rows"][0]["subject"], "mail-subject")

    app.click("메일 쓰기", "compose-mail")
    app.type_at_label("제목", "TEST-AX-DRAFT", "unsent-subject")
    app.area("HR", "leave-compose")
    app.area("메일", "return-mail")
    app.require("TEST-AX-DRAFT", "retained-unsent-draft", region=(0.18, 0.08, 1, 1))
    app.display_checks()
    dpi = u.GetDpiForWindow(W.HWND(app.hwnd)) / 96
    u.SetWindowPos(app.hwnd, None, 0, 0, round(825 * dpi), round(700 * dpi), 0x16)
    app.area("메일", "narrow-return")
    frame = app.require("TEST-AX-DRAFT", "narrow-retained-draft")
    assert frame.width / dpi < 940
    app.area("설정", "narrow-settings")
    app.click("로그아웃", "dirty-signout")
    app.require("저장하지 않은 입력", "confirm-dirty")
    app.click("계속 편집", "cancel-signout")
    app.area("메일", "resume-after-cancel")
    app.require("TEST-AX-DRAFT", "resumed-input")
    app.session.post(BASE + "/api/auth/sign-out", json={}, timeout=10).raise_for_status()
    app.area("HR", "expired-navigation")
    app.require("세션이 만료되었습니다", "expired-session")
    app.require("TEST-AX-DRAFT", "expired-recovery")
    app.click("로그인으로", "finish-recovery")
    app.require("SSO로 로그인", "signed-out")
    assert own_test_credential() is None


def buyer(app):
    app.require("내 업무", "home")
    app.absent(["HR", "결재", "관리"], "buyer-rail-scope", region=(0, 0, 0.2, 1))
    app.area("ERP", "erp")
    app.entry(1, "select-receipt-register")
    result = app.get("/api/purchase-receipts?page=1")
    if result["rows"]:
        receipt = next(
            (row for row in result["rows"] if row["location"].startswith("ERP-GUI")),
            result["rows"][0],
        )
        number = receipt["number"]
        app.require(
            (number, number.replace("O", "0")),
            "receipt-from-server",
            region=(0.20, 0.08, 1, 1),
        )
        app.require(receipt["location"], "receipt-location", region=(0.20, 0.08, 1, 1))
        app.evidence.append(
            {
                "check": "receipt-record",
                "number": number,
                "location": receipt["location"],
                "quantity": receipt["quantity"],
                "result": "api-record-wgc-matched",
            }
        )
    else:
        app.require(("입고 내역이 없습니다", "입고 기록이 없습니다"), "empty-receipts")
    for path in ("/api/audit", "/api/organization"):
        response = app.session.get(BASE + path, timeout=10)
        if response.status_code != 403:
            raise AssertionError(path + " did not return HTTP 403")
        app.evidence.append({"check": path, "result": "http-403"})


def admin(app):
    app.require("내 업무", "home")
    app.area("관리", "admin")
    app.entry(1, "open-audit")
    events = app.get("/api/audit?limit=100")["rows"]
    if events:
        app.require(events[0]["action"], "audit-record", region=(0.2, 0.08, 1, 1))
    else:
        app.require("감사 기록이 없습니다", "empty-audit", region=(0.2, 0.08, 1, 1))
    app.entry(0, "open-policies")
    app.require(("구매요청", "교육 신청"), "policy-kinds", region=(0.2, 0.08, 1, 1))
    app.area("HR", "hr")
    app.entry(1, "open-employees")
    app.require("E001", "employee-list", region=(0.2, 0.08, 1, 1))
    app.area("설정", "open-settings")
    app.entry(1, "open-catalog")
    app.require("예시 메뉴 배치", "design-catalog", region=(0.2, 0.08, 1, 1))
    app.entry(0, "return-settings")
    app.click("다크", "dark-before-restart", exact=True)
    app.click("English", "english-before-restart", exact=True)
    app.language = "en-US"
    app.click("Compact", "compact-before-restart", exact=True)
    app.click("ISU", "isu-before-restart", region=(0.25, 0.12, 1, 1), exact=True)
    app.frames.stop()
    win.close(app.proc, app.hwnd)
    app.start_window()
    app.require("My work", "reopened-home")
    app.area("설정", "reopened-settings")
    frame = app.require("Display settings", "reopened-english")
    prefs = json.loads(app.prefs().read_text(encoding="utf8"))
    assert all(prefs.get(key) for key in ("dark", "compact", "isu", "english"))
    assert max(frame.getpixel((frame.width - 36, frame.height - 80))[:3]) < 95
    app.click("Sign out", "explicit-signout", exact=True)
    app.require("Sign in with SSO", "signed-out")
    assert own_test_credential() is None and app.session.get(BASE + "/api/me", timeout=10).status_code == 401


def training(app):
    if PORT != 3197:
        raise RuntimeError(
            "Training submission is restricted to the isolated fixture server"
        )
    app.area("HR", "training-hr")
    app.entry(3, "training-inbox")
    docs = app.get("/api/requests")["drafts"]
    old_ids = {x["id"] for x in docs}
    stamp = str(int(time.time()))[-7:]
    reason = "QA " + stamp
    app.click("새 교육 신청", "training-new", region=(0.18, 0.08, 1, 1))
    app.click("과정 찾기", "training-find")
    app.click("ED-001", "training-course", region=(0.18, 0.08, 1, 1))
    app.type_at_label("신청 사유", reason, "training-reason")
    app.click("임시저장", "training-save", exact=True)

    def stored_draft():
        records = app.get("/api/requests")["drafts"]
        for row in records:
            if row["id"] in old_ids:
                continue
            details = app.get("/api/requests/" + row["id"])
            if details["reason"] == reason:
                return details
        return None

    draft = until(stored_draft, "new draft committed once with the entered text")
    assert draft["course"]["code"] == "ED-001"
    app.evidence.append(
        {"check": "native-draft-api-readback", "result": "pass", "draftId": draft["id"]}
    )
    app.click("검토하기", "training-review")
    app.require("상신 결재선", "training-preview", region=(0.18, 0.08, 1, 1))
    app.click("상신하기", "training-submit", exact=True)

    def submitted():
        for row in app.get("/api/approvals?box=mine&page=1")["rows"]:
            if "ED-001" not in row["title"]:
                continue
            details = app.get("/api/approvals/" + row["id"])
            if details.get("education", {}).get("reason") == reason:
                return details
        return None

    details = until(submitted, "submitted document with original reason")
    assert details["status"] == "PENDING"
    app.require(stamp, "native-submitted-document", region=(0.18, 0.08, 1, 1))
    app.evidence.append(
        {
            "check": "native-submission-api-readback",
            "result": "pass",
            "receipt": details["receipt"],
        }
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, default=APP)
    parser.add_argument(
        "--role", choices=["org-manager", "purchase-buyer", "hr-admin"], required=True
    )
    parser.add_argument("--out", type=Path, default=ARTIFACTS)
    parser.add_argument(
        "--training",
        action="store_true",
        help="Submit one synthetic request on port 3197 after route checks.",
    )
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    if not os.environ.get("LOCAL_FIXTURE_PASSWORD"):
        parser.error("Set LOCAL_FIXTURE_PASSWORD for the demo account.")
    if args.training and (PORT != 3197 or args.role != "hr-admin"):
        parser.error("--training requires the hr-admin fixture on isolated port 3197")
    out = args.out.resolve() / (args.role + "-training" if args.training else args.role)
    with Workspace(exe, args.role, out) as app:
        if args.training:
            training(app)
        else:
            {"org-manager": manager, "purchase-buyer": buyer, "hr-admin": admin}[
                args.role
            ](app)
    print(
        json.dumps(
            {
                "role": args.role,
                "checks": len(app.evidence),
                "executableSha256": hashlib.sha256(exe.read_bytes()).hexdigest(),
            },
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
