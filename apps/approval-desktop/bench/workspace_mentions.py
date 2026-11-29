"""Exercise mention completion and native Windows notifications on the isolated fixture."""

import argparse
import json
import time
from pathlib import Path
from uuid import uuid4

import workspace_smoke as smoke
from workspace_chat import actor, field, get, write
from workspace_layout import key
from workspace_notifications import shell


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    assert smoke.PORT == 3197
    tag = (
        uuid4().hex[:6].translate(str.maketrans("0123456789abcdef", "ACDEFHKMNPRSTUVW"))
    )
    titles = [prefix + tag for prefix in ("ALL", "MENT", "MUTE")]
    with (
        actor("hr-admin") as peer,
        smoke.Workspace(args.exe.resolve(), "org-manager", args.out.resolve()) as app,
    ):
        me = get(peer, view="people", q="E002")["people"][0]
        sender = get(app.session, view="people", q="E001")["people"][0]
        rooms = [
            write(peer, action="create", title=t, employeeIds=[me["id"]])["roomId"]
            for t in titles
        ]

        def summary(index, session=None):
            return next(
                r
                for r in get(session or app.session, view="rooms")["rooms"]
                if r["id"] == rooms[index]
            )

        def mark(stage):
            app.evidence.append({"check": stage, "result": "pass"})

        def select(index, mode, label):
            app.click(titles[index], "open-" + mode)
            app.click(("전체 알림", "전제 알림"), "settings-" + mode)
            app.click(label, "choose-" + mode)
            smoke.until(
                lambda: summary(index)["notificationMode"] == mode, "saved " + mode
            )
            assert summary(index, peer)["notificationMode"] == "all"
            mark("member-setting-" + mode)

        app.area("채팅", "chat-rail")
        select(1, "mentions", ("멘션만", "멘선만"))
        # Search by name, cancel without inserting, then choose by employee number.
        field(
            app,
            "메시지",
            "@" + sender["name"],
            "name-query",
            region=(0.2, 0.57, 1, 0.98),
        )
        app.require(
            (sender["employeeNo"], "EOOI", "EOO1", "E00I"), "name-suggests-member"
        )
        key(app, 0x1B, 1)
        time.sleep(0.25)
        for _ in range(len(sender["name"]) + 1):
            smoke.u.PostMessageW(app.hwnd, 0x0100, 8, 0x000E0001)
            smoke.u.PostMessageW(app.hwnd, 0x0101, 8, 0xC00E0001)
        time.sleep(0.2)
        field(app, "메시지", "@E00", "number-query", region=(0.2, 0.57, 1, 0.98))
        app.require(sender["name"], "number-suggests-member")
        app.press_enter()
        app.click("보내기", "send-completed-mention", exact=True)
        sent = "@" + sender["name"] + "[" + sender["employeeNo"] + "]"
        smoke.until(
            lambda: any(
                m["body"] == sent
                for m in get(peer, view="room", roomId=rooms[1])["messages"]
            ),
            "selected mention in saved text",
        )
        mark("completion-sent")
        app.click("대화방 목록", "back-to-rooms")
        select(2, "off", "알림 끄기")
        app.click("알림 끄기", "reopen-muted-settings")
        app.click(("전체 알림", "전제 알림"), "choose-all")
        smoke.until(
            lambda: summary(2)["notificationMode"] == "all",
            "re-enabled all notifications",
        )
        app.click(("전체 알림", "전제 알림"), "reopen-all-settings")
        app.click("알림 끄기", "restore-muted-setting")
        smoke.until(lambda: summary(2)["notificationMode"] == "off", "restored mute")
        with actor("org-manager") as next_login:
            assert [summary(i, next_login)["notificationMode"] for i in range(3)] == [
                "all",
                "mentions",
                "off",
            ]
        mark("all-three-options-and-new-login")
        app.area("홈", "home")
        smoke.u.ShowWindow(app.hwnd, 6)
        smoke.until(lambda: smoke.u.IsIconic(app.hwnd), "minimized")
        my_token = "@" + me["name"] + "[" + me["employeeNo"] + "]"

        def send(i, body):
            write(peer, action="send", roomId=rooms[i], body=body)

        def visible():
            return set(json.loads(shell("history"))).intersection(titles)

        def clear(i):
            app.session.put(
                smoke.BASE + "/api/chat",
                json={"roomId": rooms[i], "through": 2147483647},
                timeout=8,
            ).raise_for_status()
            smoke.until(lambda: titles[i] not in visible(), "toast cleared")

        def check(label, expected, counts):
            smoke.until(lambda: visible() == set(expected), label)
            assert [summary(i)["unread"] for i in range(3)] == counts
            assert smoke.u.IsIconic(app.hwnd)
            app.evidence.append(
                {
                    "check": label,
                    "visibleRooms": sorted(expected),
                    "unread": counts,
                    "windowMinimized": True,
                    "result": "pass",
                }
            )

        send(2, "normal muted")
        send(1, "normal mentions")
        send(1, sent)
        send(0, "normal all")
        check("ordinary-and-other-person-mention", [titles[0]], [1, 2, 1])
        clear(0)
        send(2, my_token)
        send(1, my_token)
        send(0, my_token)
        check("direct-mention-in-all-three-modes", titles[:2], [1, 3, 2])
        clear(0)
        clear(1)
        assert summary(2)["unread"] == 2


if __name__ == "__main__":
    main()
