import json
import sqlite3
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET

from journal import envelope, receive


class JournalTest(unittest.TestCase):
    def setUp(self):
        fixture = (
            Path(__file__).resolve().parents[2] / "tests/fixtures/sap-journal.json"
        )
        self.data = json.loads(fixture.read_text(encoding="utf-8"))
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = Path(self.tmp.name) / "receipts.db"

    def test_parallel_replay_and_changed_content(self):
        xml = ET.tostring(envelope(self.data))
        with ThreadPoolExecutor(max_workers=4) as pool:
            receipts = list(pool.map(lambda _: receive(xml, self.db), range(4)))
        self.assertCountEqual(receipts, ["접수", "기접수", "기접수", "기접수"])
        self.data["createdAt"] = "2026-11-29T14:00:00Z"
        self.assertEqual(receive(ET.tostring(envelope(self.data)), self.db), "기접수")
        self.data["items"][0]["account"] = "0061000002"
        with self.assertRaisesRegex(ValueError, "다른 전표"):
            receive(ET.tostring(envelope(self.data)), self.db)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(
                db.execute("SELECT count(*) FROM receipts").fetchone()[0], 1
            )

    def test_unbalanced_fractional_and_unsupported_input(self):
        for value in (125001, 125000.5, True, 0):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.data["items"][0]["amountKRW"] = value
                envelope(self.data)
        self.data["items"][0]["amountKRW"] = 125000
        self.data["currency"] = "USD"
        with self.assertRaises(ValueError):
            envelope(self.data)

    def test_receiver_validates_amount_currency_direction_and_structure(self):
        xml = ET.tostring(envelope(self.data))
        for before, after in (
            (b"125000<", b"150000<"),
            (b"KRW", b"USD"),
            (b">H<", b">S<"),
            (b"GLAccount", b"OtherAccount"),
        ):
            with self.subTest(before=before), self.assertRaises(ValueError):
                receive(
                    xml.replace(before, after, -1 if before == b"GLAccount" else 1),
                    self.db,
                )
        self.assertFalse(self.db.exists())


if __name__ == "__main__":
    unittest.main()
