import json
import os
import uuid
from pathlib import Path

import requests

Path("output/gpui-inbox").mkdir(parents=True, exist_ok=True)
base = "http://localhost:3188"
hdr = {"Origin": base}


def account(user):
    s = requests.Session()
    s.trust_env = False
    r = s.post(
        base + "/api/auth/sign-in/username",
        json={"username": user, "password": os.environ["LOCAL_FIXTURE_PASSWORD"]},
        headers=hdr,
        timeout=10,
    )
    r.raise_for_status()
    return s


def get(s, path):
    r = s.get(base + path, timeout=10)
    r.raise_for_status()
    return r.json()


def post(s, path, data):
    r = s.post(base + path, json=data, headers=hdr, timeout=10)
    r.raise_for_status()
    return r.json()


uid = lambda: str(uuid.uuid4())
reader = account("org-manager")
author = None
try:
    rows = get(reader, "/api/approvals?box=pending&page=1")["rows"]
    created = False
    if not rows:
        author = account("hr-admin")
        course = next(
            c for c in get(author, "/api/requests")["courses"] if c["code"] == "ED-002"
        )
        draft = post(
            author,
            "/api/requests",
            {
                "requestId": uid(),
                "courseId": course["id"],
                "reason": "Windows 결재함에서 목록과 문서 열기를 비교하기 위한 가상 교육 신청입니다.",
            },
        )
        path = "/api/requests/" + draft["id"]
        review = get(author, path + "/review")
        submitted = post(
            author,
            path + "/submit",
            {
                "requestId": uid(),
                "rowVersion": review["rowVersion"],
                "reviewToken": review["reviewToken"],
            },
        )
        rows = get(reader, "/api/approvals?box=pending&page=1")["rows"]
        assert rows[0]["id"] == submitted["id"]
        created = True
    detail = get(reader, "/api/approvals/" + rows[0]["id"])
    data = {
        "account": "org-manager",
        "id": detail["id"],
        "receipt": detail["receipt"],
        "kind": detail["kind"],
        "createdFixture": created,
        "rowCountOnPage": len(rows),
    }
    Path("output/gpui-inbox/fixture.json").write_text(
        json.dumps(data, indent=2), encoding="utf8"
    )
    print(data)
finally:
    for s in [author, reader]:
        if s:
            s.post(base + "/api/auth/sign-out", json={}, headers=hdr, timeout=10)
