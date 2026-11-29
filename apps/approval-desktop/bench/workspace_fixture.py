"""Prepare one pending education document for the disposable Windows UI fixture on port 3197."""

from __future__ import annotations

import json
import os
import uuid
from contextlib import contextmanager
from pathlib import Path

import requests

BASE = "http://localhost:3197"
ROOT = Path(__file__).resolve().parents[3]
DEST = ROOT / "output/native-workspace/qa-fixture.json"
COURSE = "ED-023"
REASON = "Windows 앱 검증 요청 158742"


@contextmanager
def login(name):
    session = requests.Session()
    session.trust_env = False
    session.headers.update({"Origin": BASE})
    try:
        signed = session.post(
            BASE + "/api/auth/sign-in/username",
            json={"username": name, "password": os.environ["LOCAL_FIXTURE_PASSWORD"]},
            timeout=10,
        )
        signed.raise_for_status()
        yield session
    finally:
        if session.cookies:
            session.post(
                BASE + "/api/auth/sign-out", json={}, timeout=10
            ).raise_for_status()
        session.close()


def read(session, path):
    response = session.get(BASE + path, timeout=10)
    response.raise_for_status()
    return response.json()


def command(session, path, body):
    response = session.post(
        BASE + path, json={"requestId": str(uuid.uuid4()), **body}, timeout=10
    )
    response.raise_for_status()
    return response.json()


def main():
    with login("org-manager") as manager:
        found = None
        for page in range(1, 21):
            pending = read(manager, f"/api/approvals?box=pending&page={page}")
            for row in pending["rows"]:
                if COURSE not in row["title"]:
                    continue
                detail = read(manager, "/api/approvals/" + row["id"])
                if detail.get("education", {}).get("reason") == REASON:
                    found = detail
                    break
            if found or not pending["hasNext"]:
                break
        if not found:
            with login("hr-admin") as writer:
                courses = read(writer, "/api/requests")["courses"]
                course = next(row for row in courses if row["code"] == COURSE)
                draft = command(
                    writer,
                    "/api/requests",
                    {"courseId": course["id"], "reason": REASON},
                )
                path = "/api/requests/" + draft["id"]
                review = read(writer, path + "/review")
                submitted = command(
                    writer,
                    path + "/submit",
                    {
                        "rowVersion": review["rowVersion"],
                        "reviewToken": review["reviewToken"],
                    },
                )
                found = read(manager, "/api/approvals/" + submitted["id"])
        assert found["status"] == "PENDING" and found["education"]["reason"] == REASON
        evidence = {
            "origin": BASE,
            "id": found["id"],
            "receipt": found["receipt"],
            "course": COURSE,
            "marker": "158742",
        }
        DEST.parent.mkdir(parents=True, exist_ok=True)
        DEST.write_text(json.dumps(evidence, indent=2), encoding="utf8")
        print("Pending fixture verified:", found["receipt"], COURSE)


if __name__ == "__main__":
    main()
