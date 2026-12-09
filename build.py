"""把 src/ 重建为 dist/（可直接 `python build.py` 重复运行）。

发布版由 dist/ 提供；dist/ 是生成产物，任何修改都应落在 src/ 后重新构建。
"""
from pathlib import Path
from shutil import copy2

root = Path(__file__).resolve().parent
src = root / 'src'
dst = root / 'dist'
dst.mkdir(exist_ok=True)
for item in src.rglob('*'):
    if item.is_file():
        target = dst / item.relative_to(src)
        target.parent.mkdir(parents=True, exist_ok=True)
        copy2(item, target)
