#!/usr/bin/env python3
"""Official trail maps -> compressed JPEG pages bundled with each area download.

Reads build/trailmaps.json and the original files in trailmaps-src/ (not served by the site), writes
app/data/trailmaps/<resort>-<n>.jpg and app/data/trailmaps.json (the app's list, with credits).
For each map entry the first listed file that exists is used, so put the newest first: dropping a newer
file into trailmaps-src/ and re-running swaps it in. Prints the web addresses found in each PDF, to check credits.
"""
import hashlib, json, os, re, subprocess, sys, tempfile
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'trailmaps-src')
OUT = os.path.join(ROOT, 'app', 'data', 'trailmaps')
LONG = 4096            # px on the long side: run names stay legible at full zoom on a phone
MAX_PX = 16_000_000    # iPhone's canvas/decode comfort limit
QUALITY = 78
MAX_PAGES = 2
Image.MAX_IMAGE_PIXELS = None

def fit(w, h):
    k = min(1.0, LONG / max(w, h), (MAX_PX / (w * h)) ** 0.5)
    return max(1, round(w * k)), max(1, round(h * k))

def pdf_pages(path, tmp):
    info = subprocess.run(['pdfinfo', path], capture_output=True, text=True).stdout
    n = int(re.search(r'Pages:\s+(\d+)', info).group(1))
    w, h = map(float, re.search(r'Page size:\s+([\d.]+) x ([\d.]+)', info).groups())
    dpi = min(600, int(72 * LONG / max(w, h)) + 1)
    pages = []
    for i in range(1, min(n, MAX_PAGES) + 1):
        base = os.path.join(tmp, f'p{i}')
        subprocess.run(['pdftoppm', '-r', str(dpi), '-f', str(i), '-l', str(i), '-png', '-singlefile', path, base], check=True)
        pages.append(Image.open(base + '.png'))
    try:
        txt = subprocess.run(['pdftotext', '-l', '2', path, '-'], capture_output=True, text=True).stdout
    except FileNotFoundError:
        txt = ''
    urls = sorted(set(re.findall(r'(?:https?://)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:jp|com|net|org|tv))', txt, re.I)))
    return pages, n, urls

def save(img, dest):
    img = img.convert('RGB')
    w, h = fit(*img.size)
    if (w, h) != img.size:
        img = img.resize((w, h), Image.LANCZOS)
    img.save(dest, 'JPEG', quality=QUALITY, optimize=True, progressive=True)
    return w, h, os.path.getsize(dest)

def main():
    cfg = json.load(open(os.path.join(ROOT, 'build', 'trailmaps.json')))
    os.makedirs(OUT, exist_ok=True)
    for f in os.listdir(OUT):
        if f.endswith('.jpg'): os.remove(os.path.join(OUT, f))
    manifest, report, total, done = {}, [], 0, {}   # done: source file -> pages, so a shared map is stored once
    have = set(os.listdir(SRC)) if os.path.isdir(SRC) else set()
    for rid, entries in cfg.items():
        if rid.startswith('_'): continue
        for e in entries:
            f = next((x for x in e['files'] if x in have), None)
            if not f:
                report.append(f'{rid}: waiting for {" or ".join(e["files"])}'); continue
            pick = lambda k: e.get(k + '_by_file', {}).get(f, e.get(k))
            path = os.path.join(SRC, f)
            if f in done:
                pages, npages, urls = done[f]
            else:
                stem = re.sub(r'\.[a-z]+$', '', f.lower())
                with tempfile.TemporaryDirectory() as tmp:
                    if f.lower().endswith('.pdf'):
                        imgs, npages, urls = pdf_pages(path, tmp)
                    else:
                        imgs, npages, urls = [Image.open(path)], 1, []
                    pages = []
                    for k, img in enumerate(imgs, 1):
                        name = f'{stem}-{k}.jpg'
                        w, h, b = save(img, os.path.join(OUT, name)); total += b
                        v = hashlib.sha1(open(os.path.join(OUT, name), 'rb').read()).hexdigest()[:8]   # new file -> new address -> re-downloaded
                        pages.append({'url': f'data/trailmaps/{name}?v={v}', 'w': w, 'h': h, 'bytes': b})
                done[f] = (pages, npages, urls)
            m = {'pages': pages, 'season': pick('season'), 'holder': pick('holder'), 'domain': pick('domain'), 'file': f,
                 'official': e.get('official', True)}
            for k in ('label', 'note'):
                if pick(k): m[k] = pick(k)
            manifest.setdefault(rid, []).append(m)
            report.append(f'{rid}: {f} -> {len(pages)} page(s) of {npages}, {sum(p["bytes"] for p in pages)/1e6:.2f} MB, '
                          f'{pages[0]["w"]}x{pages[0]["h"]}' + (f'; addresses in file: {", ".join(urls[:6])}' if urls else ''))
    json.dump(manifest, open(os.path.join(ROOT, 'app', 'data', 'trailmaps.json'), 'w'), ensure_ascii=False, indent=1)
    print('\n'.join(report)); print(f'total {total/1e6:.1f} MB')

if __name__ == '__main__':
    main()
