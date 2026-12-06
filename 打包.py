"""Build a minimal zero-dependency CloudBase deployment ZIP."""

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parent
FUNCTION = ROOT / "function"
FILES = ("index.js", "miaoying.js", "workflow.js", "notify.js", "plan.json", "black.jpg", "package.json")
OUTPUT = ROOT / "秒应-CloudBase云函数.zip"


def main():
    missing = [name for name in FILES if not (FUNCTION / name).is_file()]
    if missing:
        raise SystemExit(f"缺少必要文件，请先编译课表生成 plan.json：{', '.join(missing)}")
    with ZipFile(OUTPUT, "w", ZIP_DEFLATED, compresslevel=9) as archive:
        for name in FILES:
            archive.write(FUNCTION / name, name)
        license_path = ROOT / "LICENSE"
        if license_path.is_file():
            archive.write(license_path, "LICENSE")
    print(json.dumps({"bytes": OUTPUT.stat().st_size, "file": OUTPUT.name}, ensure_ascii=False))


if __name__ == "__main__":
    main()
