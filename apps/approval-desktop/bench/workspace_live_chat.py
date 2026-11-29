"""Drive the actual GPUI app against a dedicated local test server exposed at 3198."""

import argparse
import json
from pathlib import Path
import subprocess
import time
from uuid import uuid4

import workspace_smoke as smoke
from workspace_chat import actor, field, get, write


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if smoke.PORT != 3197:
        raise SystemExit("Use the isolated local chat fixture.")
    relay = subprocess.Popen(
        ["node", str(Path(__file__).with_name("chat_relay.mjs"))],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )

    def control(cmd):
        relay.stdin.write(cmd + "\n")
        relay.stdin.flush()
        return json.loads(relay.stdout.readline())

    try:
        assert json.loads(relay.stdout.readline())["connections"] == 0
        with actor("hr-admin") as author:
            title = "WS-" + uuid4().hex[:6].translate(
                str.maketrans("0123456789abcdef", "ACDEFHKMNPRSTUVW")
            )
            employee = get(author, view="people", q="E002")["people"][0]["id"]
            room = write(author, action="create", title=title, employeeIds=[employee])[
                "roomId"
            ]
            write(author, action="send", roomId=room, body="WS-BASE")
            with smoke.Workspace(
                args.exe.resolve(), "org-manager", args.out.resolve()
            ) as app:
                app.area("채팅", "open-chat")
                app.click(title, "enter-room")
                app.require("WS-BASE", "initial-history")
                field(
                    app, "메시지", "KEEP-DRAFT", "draft", region=(0.22, 0.57, 1, 0.98)
                )
                app.require("KEEP-DRAFT", "typed-draft")
                before = control("stats")
                assert before["connections"] == 1
                time.sleep(45)
                idle = control("stats")
                assert (idle["queries"], idle["upgrades"], idle["connections"]) == (
                    before["queries"],
                    before["upgrades"],
                    1,
                )
                write(author, action="send", roomId=room, body="WS-PUSH")
                app.require(
                    "WS-PUSH", "pushed-without-query", region=(0.2, 0.08, 1, 0.75)
                )
                assert control("stats")["queries"] == idle["queries"]
                control("pause")
                app.require("실시간 연결", "reconnecting")
                write(author, action="send", roomId=room, body="WS-GAP-A")
                write(author, action="send", roomId=room, body="WS-GAP-B")
                control("resume")
                app.require("WS-GAP-A", "recovered-first")
                app.require("WS-GAP-B", "recovered-second")
                app.require("KEEP-DRAFT", "draft-preserved")
                recovered = control("stats")
                assert (
                    recovered["upgrades"] > idle["upgrades"]
                    and recovered["queries"] > idle["queries"]
                )
                write(author, action="send", roomId=room, body="WS-AFTER")
                app.require("WS-AFTER", "live-after-recovery")
                assert control("stats")["queries"] == recovered["queries"]
                app.evidence.append(
                    {
                        "check": "idle-push-reconnect",
                        "idleSeconds": 45,
                        "idleHistoryQueries": idle["queries"] - before["queries"],
                        "pushHistoryQueries": 0,
                        "recoveryQueries": recovered["queries"] - idle["queries"],
                        "before": before,
                        "after": recovered,
                        "result": "passed",
                    }
                )
    finally:
        relay.stdin.close()
        try:
            relay.wait(timeout=5)
        except subprocess.TimeoutExpired:
            relay.terminate()
            relay.wait(timeout=5)


if __name__ == "__main__":
    main()
