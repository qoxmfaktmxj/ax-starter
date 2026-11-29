"""Exercise the Windows chat UI with employee accounts on the isolated 3197 fixture."""

import argparse
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import time
from uuid import uuid4
import requests
import numpy as np

import workspace_smoke as smoke
from workspace_layout import key


@contextmanager
def actor(username):
    with requests.Session() as session:
        session.trust_env = False
        session.headers.update({"Origin": smoke.BASE})
        session.post(
            smoke.BASE + "/api/auth/sign-in/username",
            json={
                "username": username,
                "password": os.environ["LOCAL_FIXTURE_PASSWORD"],
            },
            timeout=8,
        ).raise_for_status()
        try:
            yield session
        finally:
            session.post(
                smoke.BASE + "/api/auth/sign-out", json={}, timeout=8
            ).raise_for_status()


def get(session, **params):
    response = session.get(smoke.BASE + "/api/chat", params=params, timeout=8)
    response.raise_for_status()
    return response.json()


def write(session, **cmd):
    response = session.post(
        smoke.BASE + "/api/chat", json={**cmd, "requestId": str(uuid4())}, timeout=8
    )
    response.raise_for_status()
    return response.json()


def field(app, label, value, stage, region=(0.2, 0.1, 1, 1)):
    point, _ = app.locate(label, stage, region=region)
    dpi = smoke.u.GetDpiForWindow(app.hwnd) / 96
    smoke.win.click(app.hwnd, (point[0], round(point[1] + 30 * dpi)))
    time.sleep(0.3)
    for char in value:
        smoke.u.PostMessageW(app.hwnd, 0x0102, ord(char), 1)


def search(app, query, stage):
    field(app, ("사번 또는 이메일", "이름, 사번"), query, stage + "-input")
    key(app, 0x09, 15)
    key(app, 0x0D, 28)


def primary(app, stage):
    image, _ = app.read(stage)
    mask = np.asarray(image.convert("RGB")).max(axis=2) < 45
    dpi = smoke.u.GetDpiForWindow(app.hwnd) / 96
    left = round(image.width * 0.16)
    for y in range(image.height - round(6 * dpi), round(0.8 * image.height), -1):
        points = np.flatnonzero(
            np.diff(np.r_[False, mask[y, left:-20], False])
        ).reshape(-1, 2)
        for start, end in points:
            if 40 * dpi < end - start < 280 * dpi:
                smoke.win.click(
                    app.hwnd, (left + int((start + end) / 2), y - round(10 * dpi))
                )
                time.sleep(0.3)
                return
    raise AssertionError("No primary action in the window footer")


def check(app):
    title = "AX-" + uuid4().hex[:7].translate(
        str.maketrans("0123456789abcdef", "ACDEFHKMNPRSTUVW")
    )
    app.area("채팅", "chat-rail")
    app.click("새 대화방", "create")
    field(app, "대화방 이름", title, "title")
    search(app, "E00", "first-guests")
    app.click("E001", "pick-first", exact=True)
    app.click("E007", "pick-second", exact=True)
    primary(app, "commit-room")
    app.require("직원 초대", "room-open")
    room = next(
        r for r in get(app.session, view="rooms")["rooms"] if r["title"] == title
    )["id"]
    with ExitStack() as resources:
        member = resources.enter_context(actor("hr-admin"))
        later = resources.enter_context(actor("purchase-buyer"))
        all_history = resources.enter_context(actor("purchase-manager"))
        member_send = resources.enter_context(actor("purchase-user"))
        field(app, "메시지", "CHAT-RED", "first-message", region=(0.22, 0.57, 1, 0.98))
        app.require("CHAT-RED", "typed-message", region=(0.22, 0.57, 1, 0.98))
        primary(app, "send-native")

        def bodies(session):
            return [
                m["body"] for m in get(session, view="room", roomId=room)["messages"]
            ]

        smoke.until(
            lambda: "CHAT-RED" in bodies(member), "the first native message arrived"
        )
        write(member_send, action="send", roomId=room, body="CHAT-BLUE")
        app.require("CHAT-BLUE", "automatic-receive")
        app.click("직원 초대", "invite-later")
        search(app, "employee8@example.invalid", "search-by-email")
        app.click("E008", "pick-later", exact=True)
        app.click("초대 이후만", "only-future")
        primary(app, "invite-new")
        app.require("직원 초대", "first-invite-returned")
        assert bodies(later) == []
        app.click("직원 초대", "invite-with-history")
        search(app, "가상사원06", "search-by-name")
        app.click("E006", "pick-all", exact=True)
        app.click("이전 대화도 공유", "include-history")
        primary(app, "invite-all")
        app.require("직원 초대", "second-invite-returned")
        assert bodies(all_history) == ["CHAT-RED", "CHAT-BLUE"]
        write(later, action="send", roomId=room, body="CHAT-GREEN")
        app.require("CHAT-GREEN", "five-person-room")
        assert bodies(later) == ["CHAT-GREEN"]
        assert bodies(all_history) == ["CHAT-RED", "CHAT-BLUE", "CHAT-GREEN"]
        app.click("참여자 5", "participants")
        app.require("E008", "member-list")
        app.frames.stop()
        smoke.win.close(app.proc, app.hwnd)
        app.start_window()
        app.require("내 업무", "restarted")
        app.area("채팅", "reopen-chat")
        app.click(title, "reopen-room")
        app.require("CHAT-RED", "persisted-history")
        app.require("CHAT-GREEN", "persisted-latest")
        app.evidence.append(
            {
                "check": "per-invitation-history",
                "participants": 5,
                "sinceInvite": bodies(later),
                "all": bodies(all_history),
                "room": room,
                "result": "passed",
            }
        )


def check_policy(app):
    assert get(app.session, view="retention")["days"] == 0
    app.area("채팅", "chat-admin")
    app.entry(1, "retention-panel")
    app.require("현재 무기한 보관", "default-policy")
    app.click("30일로 변경", "choose-30")
    app.require("복구할 수 없습니다", "confirm-policy")
    app.click("취소", "cancel-policy", exact=True, region=(0.2, 0.12, 1, 1))
    assert get(app.session, view="retention")["days"] == 0

    app.click("30일로 변경", "choose-again")
    app.click("30일 보관 적용", "apply-30")
    app.require("현재 30일 보관", "saved-30")
    assert get(app.session, view="retention")["days"] == 30
    app.click("무기한으로 변경", "choose-forever")
    app.click("무기한 보관 적용", "apply-forever")
    app.require("현재 무기한 보관", "restored-policy")
    assert get(app.session, view="retention")["days"] == 0


def guest_history(app, evidence):
    checks = json.loads(evidence.read_text(encoding="utf8"))["checks"]
    room = next(
        item["room"] for item in checks if item["check"] == "per-invitation-history"
    )
    title = get(app.session, view="room", roomId=room)["title"]
    app.area("채팅", "guest-chat")
    app.click(title, "guest-room")
    app.require("CHAT-GREEN", "message-since-joining")
    if app.account == "purchase-buyer":
        app.absent(["CHAT-RED", "CHAT-BLUE"], "earlier-history-hidden")
    else:
        app.require("CHAT-RED", "earlier-message-one")
        app.require("CHAT-BLUE", "earlier-message-two")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--policy", action="store_true")
    parser.add_argument("--guest", choices=["purchase-buyer", "purchase-manager"])
    parser.add_argument("--group-evidence", type=Path)
    args = parser.parse_args()
    if smoke.PORT != 3197:
        raise SystemExit(
            "This acceptance test requires the isolated chat fixture on port 3197."
        )
    with smoke.Workspace(
        args.exe.resolve(),
        args.guest or ("hr-admin" if args.policy else "org-manager"),
        args.out.resolve(),
    ) as app:
        if args.guest:
            guest_history(app, args.group_evidence)
        elif args.policy:
            check_policy(app)
        else:
            check(app)
