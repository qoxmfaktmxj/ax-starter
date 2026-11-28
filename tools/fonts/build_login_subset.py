"""로그인용 WOFF2 재생성. Python fontTools[woff]가 필요하다."""

from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

root = Path(__file__).resolve().parents[2]
fonts = root / "apps/web/public/fonts"
sources = ["apps/web/app/login/LoginScreen.tsx", "packages/ui/i18n/LanguageProvider.tsx"]
letters = {chr(code) for code in range(32, 127)}
for source in sources:
    letters.update((root / source).read_text(encoding="utf-8"))
options = subset.Options()
options.name_IDs = ["*"]
options.name_languages = ["*"]
font = TTFont(fonts / "PretendardVariable.woff2", recalcTimestamp=False)
subsetter = subset.Subsetter(options=options)
subsetter.populate(text="".join(sorted(letters)))
subsetter.subset(font)
for record in font["name"].names:
    if record.nameID in (1, 3, 4, 6, 16, 25):
        record.string = ("AXEntrySans" if record.nameID in (3, 6, 25) else "AX Entry Sans").encode(record.getEncoding())
font.save(fonts / "ax-entry.woff2")
