"""Check the built-in sign-in form using a synthetic account and the benchmark vault."""

import argparse
import os
import time
from ctypes import wintypes as W
from pathlib import Path

import workspace_smoke as smoke
from workspace_layout import key


class PasswordCheck(smoke.Workspace):
    def sign_in(self):
        password = self.login_field("비밀번호", "login-form")
        self.enter_at(password, "")
        self.press_enter()
        self.require("아이디를 입력하세요", "empty-id")
        username = self.login_field("아이디", "id-field")
        self.enter_at(username, self.account)
        self.require(self.account, "typed-id")
        key(self, 0x09, 15)
        self.press_enter()
        self.require("비밀번호를 입력하세요", "empty-password")
        password = self.login_field("비밀번호", "password-field")
        self.enter_at(password, "TEST-WRONG")
        time.sleep(0.3)
        self.absent(["TEST-WRONG"], "masked-test-input")
        frame = self.frames.image()[1].convert("RGB")
        dpi = smoke.u.GetDpiForWindow(W.HWND(self.hwnd)) / 96
        center = frame.width // 2
        # Find the wide, dark sign-in button below the masked field.
        for y in range(password[1] + round(18 * dpi), frame.height):
            if all(max(frame.getpixel((center + x, y))) < 50 for x in (-70, 70)):
                smoke.win.click(self.hwnd, (center, y + round(12 * dpi)))
                break
        else:
            raise AssertionError("No primary sign-in button below password")
        self.require("확인하세요", "wrong-password")
        assert smoke.own_test_credential() is None
        assert smoke.owned_dialog(self.proc.pid) is None
        self.require(self.account, "id-retained")
        # A failed request leaves focus in a fresh password field.
        for char in os.environ["LOCAL_FIXTURE_PASSWORD"]:
            smoke.u.PostMessageW(self.hwnd, 0x0102, ord(char), 1)
        self.press_enter()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    with PasswordCheck(args.exe.resolve(), "org-manager", args.out.resolve()) as app:
        app.require("내 업무", "home-after-retry")
        assert set(smoke.own_test_credential()) == {"username", "cookie"}
        assert smoke.owned_dialog(app.proc.pid) is None
        app.frames.stop()
        smoke.win.close(app.proc, app.hwnd)
        app.start_window()
        app.require("내 업무", "restored-session")
        app.area("설정", "settings")
        app.click("로그아웃", "sign-out")
        app.require(("비밀번호", "비일번호"), "signed-out-form")
        assert smoke.own_test_credential() is None
        assert app.session.get(smoke.BASE + "/api/me", timeout=8).status_code == 401
        dpi = smoke.u.GetDpiForWindow(W.HWND(app.hwnd)) / 96
        smoke.u.SetWindowPos(
            app.hwnd, None, 0, 0, round(720 * dpi), round(500 * dpi), 0x16
        )
        smoke.until(
            lambda: app.frames.image() and app.frames.image()[1].width / dpi < 750,
            "small window",
        )
        app.require(("비밀번호", "비일번호"), "small-form")
        app.click("English", "language", exact=True)
        app.language = "en-US"
        app.require("Username", "english-username")
        app.require("Password", "english-password")
        app.require("Sign in with SSO", "english-sso")


if __name__ == "__main__":
    main()
