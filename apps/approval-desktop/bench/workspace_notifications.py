"""Verify native toasts, activation and read receipts on the isolated Windows fixture."""

import argparse
import ctypes
import json
import subprocess
import time
from ctypes import wintypes as W
from pathlib import Path
from uuid import uuid4

import numpy as np
import workspace_smoke as smoke
from PIL import Image
from workspace_chat import actor, get, write


def shell(action, title=""):
    return subprocess.check_output(
        [
            "powershell",
            "-NoProfile",
            "-File",
            str(Path(__file__).with_name("workspace_toast.ps1")),
            action,
            title,
        ],
        encoding="utf8",
        timeout=12,
    ).strip()


def present(title):
    return title in json.loads(shell("history"))


def open_center():
    for key, flags in ((0x5B, 0), (0x4E, 0), (0x4E, 2), (0x5B, 2)):
        smoke.u.keybd_event(key, 0, flags, 0)
    time.sleep(0.6)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--exe", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    args = p.parse_args()
    assert smoke.PORT == 3197
    token = uuid4().hex[:6].upper()
    with (
        actor("hr-admin") as peer,
        smoke.Workspace(args.exe.resolve(), "org-manager", args.out.resolve()) as app,
    ):
        smoke.u.SetWindowPos(app.hwnd, ctypes.c_void_p(-2), 0, 0, 0, 0, 3)
        for row in get(app.session, view="rooms")["rooms"]:
            if row["unread"]:
                app.session.put(
                    smoke.BASE + "/api/chat",
                    json={"roomId": row["id"], "through": 2147483647},
                    timeout=8,
                ).raise_for_status()
        employee = get(peer, view="people", q="E002")["people"][0]["id"]
        titles = ["Desk-" + token, "Room-" + token]
        rooms = [
            write(peer, action="create", title=t, employeeIds=[employee])["roomId"]
            for t in titles
        ]

        def send(index, body):
            write(peer, action="send", roomId=rooms[index], body=body)

        def count(index):
            return next(
                r["unread"]
                for r in get(app.session, view="rooms")["rooms"]
                if r["id"] == rooms[index]
            )

        def check(name):
            app.evidence.append({"check": name, "result": "pass"})

        def badge(expected, stage):
            # The badge is at the upper right of the Chat item in the left rail.
            perms = set(app.me["permissions"])
            idx = 1 + sum(
                bool(perms & group)
                for group in (
                    {"emp.read", "education.draft"},
                    {"purchase.request", "purchase.order.create"},
                    {"approval.decide", "purchase.request", "education.draft"},
                )
            )
            dpi = smoke.u.GetDpiForWindow(app.hwnd) / 96
            origin, frame = W.POINT(), W.RECT()
            smoke.u.ClientToScreen(app.hwnd, ctypes.byref(origin))
            ctypes.windll.dwmapi.DwmGetWindowAttribute(
                W.HWND(app.hwnd), 9, ctypes.byref(frame), ctypes.sizeof(frame)
            )
            x = origin.x - frame.left
            y = origin.y - frame.top + (64 + idx * 59) * dpi
            box = tuple(round(v) for v in (x + 54 * dpi, y, x + 71 * dpi, y + 21 * dpi))
            first = (
                np.asarray(
                    Image.open(app.artifacts / "unread-in-rail.png")
                    .crop(box)
                    .convert("RGB")
                )
                if expected == 2
                else None
            )

            def capture():
                sample = app.frames.image()
                if not sample:
                    return None
                image = sample[1]
                pixels = np.asarray(image.crop(box).convert("RGB"))
                filled = (pixels.max(axis=2) < 45).sum() > 18 * dpi * dpi
                if first is not None and np.array_equal(first, pixels):
                    return None
                return image if filled == bool(expected) else None

            image = smoke.until(capture, stage)
            image.save(app.artifacts / (stage + ".png"))
            total = sum(
                row["unread"] for row in get(app.session, view="rooms")["rooms"]
            )
            assert total == expected, (total, expected)
            check(stage)

        app.area("HR", "other-work")
        send(0, "FROM-HR")
        smoke.until(lambda: present(titles[0]), "system notification while working")
        assert count(0) == 1
        badge(1, "unread-in-rail")
        send(0, "SECOND-FROM-HR")
        smoke.until(lambda: count(0) == 2, "second unread")
        badge(2, "two-unread-in-rail")
        check("toast-while-in-hr")
        smoke.u.ShowWindow(app.hwnd, 6)
        smoke.until(lambda: smoke.u.IsIconic(app.hwnd), "minimize workspace")
        send(1, "MINIMIZED-MESSAGE")
        smoke.until(lambda: present(titles[1]), "system notification while minimized")
        assert count(1) == 1 and smoke.u.IsIconic(app.hwnd)
        check("received-without-restoring-or-reading")
        if shell("click", titles[1]) != "uia":
            open_center()
            smoke.until(
                lambda: shell("click", titles[1]) == "uia",
                "invoke Windows notification",
            )
        check("windows-shell-invoke")
        smoke.until(
            lambda: not smoke.u.IsIconic(app.hwnd), "restore from shell notification"
        )
        app.require("MINIMIZED-MESSAGE", "toast-opened-specific-room")
        smoke.until(lambda: count(1) == 0, "opened room read")
        assert count(0) == 2
        send(1, "IN-FOCUS")
        app.require("IN-FOCUS", "foreground-delivery")
        smoke.until(
            lambda: count(1) == 0 and not present(titles[1]), "no foreground toast"
        )
        check("no-toast-for-current-active-room")
        smoke.u.ShowWindow(app.hwnd, 6)
        send(1, "SAME-ROOM-MINIMIZED")
        smoke.until(lambda: present(titles[1]), "toast for minimized selected room")
        assert count(1) == 1
        check("minimized-selected-room-stays-unread")
        app.session.put(
            smoke.BASE + "/api/chat", json={"roomId": rooms[0], "through": 2}, timeout=8
        ).raise_for_status()
        smoke.until(
            lambda: not present(titles[0]),
            "other device receipt clears old notification",
        )
        smoke.u.ShowWindow(app.hwnd, 9)
        smoke.u.SetForegroundWindow(app.hwnd)
        smoke.until(lambda: count(1) == 0, "read latest on restore")
        badge(0, "restored-rail")
        write(app.session, action="send", roomId=rooms[0], body="MY-MESSAGE")
        time.sleep(0.5)
        assert count(0) == 0 and not present(titles[0])
        check("own-message-and-cross-device-receipt")
        check("other-room-remained-unread-until-explicit-receipt")


if __name__ == "__main__":
    main()
