"""Windows UI regression checks. Run with the local synthetic fixtures and workspace_smoke dependencies."""

import argparse
import ctypes as C
from ctypes import wintypes as W
import json
from pathlib import Path
import subprocess
import time

from PIL import ImageOps
import workspace_smoke as smoke


# Windows Korean OCR occasionally reads the first character of 취소 as 쥐.
CANCEL = ("작성 취소", "작성 쥐소")


def footer_position(app, stage):
    cancel, image = app.locate(CANCEL, stage, region=(0.12, 0.65, 0.85, 1), exact=True)
    dpi = smoke.u.GetDpiForWindow(W.HWND(app.hwnd)) / 96
    # Isolate the light caption on the dark primary button beside the cancel action.
    top = cancel[1] - round(9 * dpi)
    left = next(
        x
        for x in range(round(79 * dpi), cancel[0])
        if max(image.getpixel((x, top))[:3]) < 40
    )
    bottom = cancel[1] + round(10 * dpi)
    right = left
    while right < cancel[0] and max(image.getpixel((right, top))[:3]) < 40:
        right += 1
    caption = ImageOps.invert(
        image.convert("L").crop((left + 2, top, right - 2, bottom))
    )
    path = app.artifacts / (stage + "-caption.png")
    ImageOps.expand(caption, border=20, fill=255).save(path)
    output = subprocess.check_output(
        [
            "powershell",
            "-NoProfile",
            "-File",
            str(smoke.OCR),
            "-ImagePath",
            str(path),
            "-Language",
            "ko",
        ],
        encoding="utf8",
    )
    assert any(smoke.normalized(row["text"]) == "보내기" for row in json.loads(output))
    return cancel[1]


def key(app, code, scan):
    down = (scan << 16) | 1
    smoke.u.PostMessageW(app.hwnd, 0x100, code, down)
    smoke.u.PostMessageW(app.hwnd, 0x101, code, down | 0xC0000000)
    time.sleep(0.3)


def scroll(app, point, notches):
    origin = W.RECT()
    C.windll.dwmapi.DwmGetWindowAttribute(
        W.HWND(app.hwnd), 9, C.byref(origin), C.sizeof(origin)
    )
    pos = ((point[1] + origin.top) & 65535) << 16 | ((point[0] + origin.left) & 65535)
    for _ in range(abs(notches)):
        delta = 120 if notches > 0 else -120
        smoke.u.PostMessageW(app.hwnd, 0x20A, (delta & 65535) << 16, pos)
        time.sleep(0.05)
    time.sleep(0.25)


def manager(app):
    home = app.get("/api/home")
    assert (
        home["initialMode"] == "work"
        and not home["latestDraft"]
        and home["pendingApprovals"]
    )
    first = home["pendingApprovals"][0]
    detail = app.get("/api/approvals/" + first["id"])
    course = detail["education"]["courseCode"]
    left, _ = app.locate(
        "내 결재함", "home-pending", region=(0.23, 0.2, 0.66, 0.46), exact=True
    )
    right, _ = app.locate(
        "교육 신청", "home-training", region=(0.55, 0.2, 1, 0.46), exact=True
    )
    assert left[0] < right[0]
    app.click(course, "open-document", region=(0.23, 0.1, 1, 1))
    app.require("결재 이력", "document-opened")
    app.type_at_label("반려 사유 (반려 시 필수)", "QA-716", "decision-draft")
    app.click("새로고침", "refresh", exact=True)
    app.require(course, "refreshed-course", region=(0.23, 0.08, 1, 1))
    app.require(first["receipt"].split("-")[-1], "refreshed-receipt")
    app.require("QA-716", "refreshed-draft")
    app.absent(["상세 다시 조회"], "one-refresh")
    app.click(("목록으로", "모 록 으로"), "back-to-list", exact=True)
    app.absent(["결재 이력"], "list-restored")
    app.area("메일", "enter-mail")
    app.click("메일 쓰기", "compose")
    app.type_at_label("제목", "QA-841", "mail-subject")
    key(app, 0x09, 15)
    for char in "QA-842":
        smoke.u.PostMessageW(app.hwnd, 0x0102, ord(char), 1)
    app.require("QA-842", "mail-body-typed")
    dpi = smoke.u.GetDpiForWindow(W.HWND(app.hwnd)) / 96
    smoke.u.SetWindowPos(app.hwnd, None, 0, 0, round(720 * dpi), round(500 * dpi), 0x16)
    smoke.until(
        lambda: app.frames.image() and app.frames.image()[1].width / dpi < 750,
        "small window",
    )
    bounds = W.RECT()
    smoke.u.GetClientRect(app.hwnd, C.byref(bounds))
    assert (round(bounds.right / dpi), round(bounds.bottom / dpi)) == (720, 500)
    before = footer_position(app, "footer-initial")
    field, _ = app.locate("받는 사람", "form-start", exact=True)
    scroll(app, field, -10)
    after = footer_position(app, "footer-scrolled")
    assert abs(before - after) <= 1
    app.evidence.append({
        "check": "footer-stays-visible",
        "clientDips": [720, 500],
        "buttonYBefore": before,
        "buttonYAfter": after,
    })
    app.require("QA-842", "scrolled-body")
    app.click(CANCEL, "request-discard")
    app.require("계속 편집", "mail-confirmation")
    key(app, 0x1B, 1)
    app.require(CANCEL, "escape-mail")
    app.absent(["계속 편집"], "mail-confirmation-dismissed")
    app.require("QA-842", "escape-body")
    app.click(CANCEL, "reopen-confirmation")
    app.require("계속 편집", "before-safe-enter")
    key(app, 0x09, 15)
    key(app, 0x09, 15)
    key(app, 0x0D, 28)
    app.require(CANCEL, "safe-enter-restored")
    app.area("설정", "settings")
    app.click("로그아웃", "signout")
    app.require("버리고 로그아웃", "signout-confirmation")
    key(app, 0x1B, 1)
    app.require("로그아웃", "escape-signout")
    app.absent(["버리고 로그아웃"], "signout-dismissed")
    key(app, 0x0D, 28)
    app.require("버리고 로그아웃", "signout-focus-returned")
    key(app, 0x1B, 1)
    app.area("메일", "back-to-mail")
    smoke.u.PostMessageW(app.hwnd, 0x10, 0, 0)
    app.require("버리고 닫기", "window-close-confirmation")
    key(app, 0x1B, 1)
    app.require(CANCEL, "escape-close")
    app.absent(["버리고 닫기"], "close-confirmation-dismissed")
    scroll(app, field, 10)
    app.require("QA-841", "original-subject")
    scroll(app, field, -10)
    app.require("QA-842", "original-body")
    assert app.session.get(smoke.BASE + "/api/me", timeout=8).status_code == 200
    app.click(CANCEL, "final-mail-cancel")
    app.click("버리기", "discard-test-draft", exact=True)
    app.require("메일 쓰기", "mailbox-after-discard")
    app.absent(["QA-841", "QA-842"], "draft-discarded")


def employees(app):
    app.area("HR", "hr")
    app.entry(1, "employees")
    first, image = app.locate("E001", "directory")
    second, _ = app.locate("E002", "second-employee")
    assert abs(first[0] - second[0]) < 5
    header, _ = app.locate(
        "선택",
        "column-headers",
        region=(0.22, 0.3, 0.32, first[1] / image.height),
        exact=True,
    )
    smoke.win.click(app.hwnd, (header[0], first[1]))
    app.require("선택 1", "checkbox-selection")
    app.click("E002", "open-another-employee", exact=True)
    app.require("E002", "opened-employee", region=(0.22, 0.1, 1, 1))
    app.require(
        "employee2@example.invalid", "employee-detail", region=(0.22, 0.1, 1, 1)
    )
    app.click(("사원 목록으로", "사원 모 록 으로"), "back-to-directory")
    app.require("선택 1", "selection-independent")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", type=Path, default=smoke.APP)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--role", choices=["org-manager", "hr-admin"], required=True)
    args = parser.parse_args()
    with smoke.Workspace(
        args.exe.resolve(strict=True), args.role, args.out.resolve() / args.role
    ) as app:
        (manager if args.role == "org-manager" else employees)(app)
