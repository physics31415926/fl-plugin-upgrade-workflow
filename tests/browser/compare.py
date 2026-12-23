"""Compare capture.py output (same browser, viewport, locale and fixtures)."""
import argparse
import json
from pathlib import Path
from PIL import Image, ImageChops


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('before', type=Path)
    parser.add_argument('after', type=Path)
    opts = parser.parse_args()
    reports = [json.loads((d / 'report.json').read_text(encoding='utf-8')) for d in (opts.before, opts.after)]
    print('page              changed pixels   visible text   title   errors (before → after)')
    for name in sorted(set(reports[0]) | set(reports[1])):
        a, b = [r.get(name, {}) for r in reports]
        files = [d / (name + '.png') for d in (opts.before, opts.after)]
        pixel = 'missing image'
        if all(p.exists() for p in files):
            with Image.open(files[0]) as x, Image.open(files[1]) as y:
                if x.size == y.size:
                    diff = ImageChops.difference(x.convert('RGB'), y.convert('RGB'))
                    mask = ImageChops.lighter(ImageChops.lighter(*diff.split()[:2]), diff.split()[2])
                    pixel = f'{1-mask.histogram()[0]/(x.width*x.height):.2%}'
                else:
                    pixel = 'size changed'
        compare = lambda key: 'same' if key in a and a[key] == b.get(key) else 'changed'
        print(f"{name:17} {pixel:16} {compare('text'):14} {compare('title'):7} {len(a.get('errors', []))} → {len(b.get('errors', []))}")


if __name__ == '__main__':
    main()
