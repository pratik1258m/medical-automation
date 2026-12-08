#!/usr/bin/env python3
"""EXIF-orient, smart-crop promo banners on tall mobile Rx screenshots, enhance clarity, and run fast local OCR."""
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
from io import BytesIO
from PIL import Image, ImageEnhance, ImageOps

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OCR_BIN = os.path.join(ROOT_DIR, "bin", "apple-ocr")


def extract_ocr(image_path: str):
    tess_text = ""
    anchors = []
    try:
        r = subprocess.run(["tesseract", image_path, "stdout"], capture_output=True, text=True, timeout=6)
        if r.returncode == 0:
            tess_text = r.stdout.strip()
    except Exception:
        pass

    if os.path.exists(OCR_BIN):
        try:
            r = subprocess.run([OCR_BIN, image_path], capture_output=True, text=True, timeout=6)
            for raw in r.stdout.splitlines():
                m = re.match(r"^\[y=([\d.]+),x=([\d.]+),c=([\d.]+)\]\s*(.+)$", raw.strip())
                if m:
                    anchors.append({
                        "y": float(m.group(1)),
                        "x": float(m.group(2)),
                        "c": float(m.group(3)),
                        "text": m.group(4).strip(),
                    })
        except Exception:
            pass
    return tess_text, anchors


def prepare(image_path: str):
    img = ImageOps.exif_transpose(Image.open(image_path)).convert("RGB")
    orig_w, orig_h = img.size

    # Upscale tiny images cleanly so Vision models never fail with "invalid image data"
    if min(orig_w, orig_h) < 256:
        scale = 384.0 / max(1, min(orig_w, orig_h))
        nw = min(960, max(384, int(round(orig_w * scale))))
        nh = min(960, max(384, int(round(orig_h * scale))))
        img = img.resize((nw, nh), Image.Resampling.LANCZOS)

    w, h = img.size
    with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as tf:
        tmp_path = tf.name
    try:
        img.save(tmp_path, format="JPEG", quality=95)
        tess_text, anchors = extract_ocr(tmp_path)
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)

    crop = img
    was_cropped = False
    # Only crop tall portrait mobile screenshots when Rx/clinic medical anchors frame the sheet
    if h > w * 1.35 and anchors:
        med_ys = [
            a["y"]
            for a in anchors
            if re.search(r"(rx|clinic|hospital|care|dr\.|regd|name\s*:|age\s*:|history|patient|treatment)", a["text"], re.I)
        ]
        if med_ys:
            y0 = max(0.0, min(med_ys) - 0.05)
            y1 = min(1.0, max(med_ys) + 0.14)
            if 0.22 <= (y1 - y0) <= 0.85:
                crop = img.crop((0, int(h * y0), w, int(h * y1)))
                was_cropped = True

    cw, ch = crop.size
    max_edge = 880 if was_cropped else 960
    if max(cw, ch) > max_edge:
        crop.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)

    crop = ImageEnhance.Sharpness(ImageEnhance.Contrast(crop).enhance(1.15)).enhance(1.3)
    if was_cropped:
        with tempfile.NamedTemporaryFile(suffix=".jpg", delete=False) as tf2:
            tmp_crop = tf2.name
        try:
            crop.save(tmp_crop, format="JPEG", quality=92)
            crop_tess, _ = extract_ocr(tmp_crop)
            if crop_tess:
                tess_text = crop_tess
        finally:
            if os.path.exists(tmp_crop):
                os.remove(tmp_crop)

    buf = BytesIO()
    crop.save(buf, format="JPEG", quality=88)

    fast_lines = [a["text"] for a in anchors if a.get("text")]
    combined_ocr = "\n".join(fast_lines) if fast_lines else tess_text
    if tess_text and fast_lines:
        combined_ocr = f"[Apple Vision OCR]\n" + "\n".join(fast_lines[:35]) + f"\n[Tesseract OCR]\n{tess_text[:500]}"

    return {
        "base64": base64.b64encode(buf.getvalue()).decode("ascii"),
        "mime": "image/jpeg",
        "ocr_text": combined_ocr[:1400],
        "orig_size": [orig_w, orig_h],
        "prep_size": list(crop.size),
        "cropped": was_cropped,
    }


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(1)
    print(json.dumps(prepare(sys.argv[1])))
