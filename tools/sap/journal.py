"""가상 원화 일반전표의 SAP SOAP 파일 생성과 로컬 수신 검증."""

import argparse
import json
import re
import sqlite3
import sys
from contextlib import closing
from datetime import date, datetime
from pathlib import Path
from xml.etree import ElementTree as ET

SOAP = "http://schemas.xmlsoap.org/soap/envelope/"
SFIN = "http://sap.com/xi/SAPSCORE/SFIN"
ET.register_namespace("soapenv", SOAP)
ET.register_namespace("sfin", SFIN)


def checked(value, pattern, field):
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        raise ValueError(f"{field} 값을 확인하세요.")
    return value


def envelope(data):
    if not isinstance(data, dict) or set(data) != {
        "reference",
        "company",
        "postingDate",
        "createdAt",
        "items",
    }:
        raise ValueError("지원하는 일반전표 입력 필드를 확인하세요.")
    reference = checked(data["reference"], r"[A-Z0-9-]{1,16}", "전표 참조번호")
    company = checked(data["company"], r"[A-Z0-9]{4}", "회사 코드")
    posting = checked(data["postingDate"], r"[0-9]{4}-[0-9]{2}-[0-9]{2}", "전기일")
    date.fromisoformat(posting)
    created = checked(data["createdAt"], r"[0-9T:-]{19}Z", "생성 시각")
    datetime.strptime(created, "%Y-%m-%dT%H:%M:%SZ")
    if not isinstance(data["items"], list) or not 2 <= len(data["items"]) <= 999:
        raise ValueError("전표에는 2~999개 행이 필요합니다.")

    root = ET.Element(f"{{{SOAP}}}Envelope")
    body = ET.SubElement(root, f"{{{SOAP}}}Body")
    bulk = ET.SubElement(body, f"{{{SFIN}}}JournalEntryBulkCreateRequest")
    request = ET.SubElement(bulk, "JournalEntryCreateRequest")
    for node, prefix in ((bulk, "AX"), (request, "JE")):
        header = ET.Element("MessageHeader")
        node.insert(0, header)
        ET.SubElement(header, "ID").text = f"{prefix}-{company}-{reference}"
        ET.SubElement(header, "CreationDateTime").text = created
        if node is bulk:
            ET.SubElement(header, "TestDataIndicator").text = "true"
    journal = ET.SubElement(request, "JournalEntry")
    for tag, value in (
        ("OriginalReferenceDocumentType", "BKPFF"),
        ("OriginalReferenceDocument", reference),
        ("OriginalReferenceDocumentLogicalSystem", "AXDEMO"),
        ("BusinessTransactionType", "RFBU"),
        ("AccountingDocumentType", "SA"),
        ("CreatedByUser", "AXDEMO"),
        ("CompanyCode", company),
        ("DocumentDate", posting),
        ("PostingDate", posting),
        ("DocumentReferenceID", reference),
    ):
        ET.SubElement(journal, tag).text = value
    total = 0
    for row in data["items"]:
        if set(row) != {"account", "amountKRW"}:
            raise ValueError("각 행에 account와 amountKRW를 지정하세요.")
        account = checked(row["account"], r"[0-9]{10}", "G/L 계정")
        amount = row["amountKRW"]
        if type(amount) is not int or not 0 < abs(amount) <= 9999999999999:
            raise ValueError("원화 금액에는 0이 아닌 13자리 이내 정수를 입력하세요.")
        total += amount
        item = ET.SubElement(journal, "Item")
        ET.SubElement(item, "GLAccount").text = account
        ET.SubElement(
            item, "AmountInTransactionCurrency", currencyCode="KRW"
        ).text = str(amount)
        ET.SubElement(item, "DebitCreditCode").text = "S" if amount > 0 else "H"
    if total:
        raise ValueError("차변 합계와 대변 합계가 다릅니다.")
    return root


def receive(xml, database):
    root = ET.fromstring(xml)
    request = root.find(
        f"{{{SOAP}}}Body/{{{SFIN}}}JournalEntryBulkCreateRequest/JournalEntryCreateRequest"
    )
    journal = request.find("JournalEntry") if request is not None else None
    if journal is None:
        raise ValueError("SAP 전표 요청을 찾을 수 없습니다.")
    items = [
        {
            "account": row.findtext("GLAccount"),
            "amountKRW": int(row.findtext("AmountInTransactionCurrency") or "0"),
        }
        for row in journal.findall("Item")
    ]
    data = {
        "company": journal.findtext("CompanyCode"),
        "reference": journal.findtext("OriginalReferenceDocument"),
        "postingDate": journal.findtext("PostingDate"),
        "createdAt": request.findtext("MessageHeader/CreationDateTime"),
        "items": items,
    }
    expected = envelope(data)

    def canonical(node):
        return ET.canonicalize(ET.tostring(node, encoding="unicode"), strip_text=True)

    if canonical(root) != canonical(expected):
        raise ValueError("일반전표의 통화, 차대 구분 또는 XML 구조가 다릅니다.")

    # 같은 회사/원전표는 생성 시각이 바뀌어도 한 번만 접수한다.
    key = data["company"], data["reference"]
    content = canonical(journal)
    with closing(sqlite3.connect(database)) as db, db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS receipts (company TEXT, reference TEXT, content TEXT NOT NULL, PRIMARY KEY(company, reference))"
        )
        inserted = db.execute(
            "INSERT INTO receipts VALUES (?, ?, ?) ON CONFLICT(company, reference) DO NOTHING",
            (*key, content),
        )
        if inserted.rowcount:
            return "접수"
        (previous,) = db.execute(
            "SELECT content FROM receipts WHERE company = ? AND reference = ?", key
        ).fetchone()
        if previous != content:
            raise ValueError("같은 참조번호에 다른 전표 내용이 이미 접수됐습니다.")
        return "기접수"


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command", required=True)
    export = commands.add_parser("export", help="가상 전표 JSON을 SOAP XML로 변환")
    export.add_argument("journal", type=Path)
    export.add_argument("xml", type=Path)
    mock = commands.add_parser("receive", help="로컬 가상 수신기에 XML 접수")
    mock.add_argument("xml", type=Path)
    mock.add_argument("database", type=Path)
    args = cli.parse_args()
    if args.command == "export":
        root = envelope(json.loads(args.journal.read_text(encoding="utf-8")))
        ET.indent(root)
        with args.xml.open("xb") as output:
            ET.ElementTree(root).write(output, encoding="utf-8", xml_declaration=True)
    else:
        print(receive(args.xml.read_bytes(), args.database))


if __name__ == "__main__":
    try:
        main()
    except (
        ValueError,
        TypeError,
        KeyError,
        OSError,
        ET.ParseError,
        sqlite3.Error,
    ) as error:
        sys.exit(str(error))
