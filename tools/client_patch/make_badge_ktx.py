#!/usr/bin/env python3
"""Replace a login-row badge texture (KTX, ETC2 RGBA) with a PNG logo.

The stock badge files (e.g. UiAccountSteamBadge.ktx, 64x64) are KTX1
wrapping ETC2+EAC blocks.  We keep the template file's exact header
(internal format, key/value metadata) and swap only the image data,
encoded with Google's etc2comp (EtcTool) at RGBA8 quality.

Build etc2comp once:
  git clone https://github.com/google/etc2comp && cd etc2comp
  cmake -S . -B build && cmake --build build -j
Then:
  python3 make_badge_ktx.py --template UiAccountSteamBadge.ktx \\
      --png lingyicute.png --etc2comp /path/to/EtcTool --out new-badge.ktx
"""
import argparse
import os
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

KTX_IDENTIFIER = b"\xabKTX 11\xbb\r\n\x1a\n"
GL_COMPRESSED_RGBA8_ETC2_EAC = 0x9279


class BadgeError(Exception):
    pass


def parse_ktx(data: bytes):
    if data[:12] != KTX_IDENTIFIER:
        raise BadgeError("not a KTX1 file")
    fields = struct.unpack_from("<13I", data, 12)
    names = ["endian", "glType", "glTypeSize", "glFormat", "glInternalFormat",
             "glBaseInternalFormat", "width", "height", "depth", "array",
             "faces", "mipLevels", "kvBytes"]
    info = dict(zip(names, fields))
    kv_start = 64
    kv_end = kv_start + info["kvBytes"]
    (image_size,) = struct.unpack_from("<I", data, kv_end)
    info["header_len"] = kv_end + 4
    info["image_size"] = image_size
    return info


def expected_rgba_etc2_bytes(width, height):
    return ((width + 3) // 4) * ((height + 3) // 4) * 16


def build_ktx(template: bytes, image_data: bytes) -> bytes:
    info = parse_ktx(template)
    if info["glInternalFormat"] != GL_COMPRESSED_RGBA8_ETC2_EAC:
        raise BadgeError(
            f"template internal format is {info['glInternalFormat']:#x}, "
            f"expected ETC2 RGBA ({GL_COMPRESSED_RGBA8_ETC2_EAC:#x})")
    if info["mipLevels"] > 1:
        raise BadgeError(f"template has {info['mipLevels']} mip levels; only single-level badges are supported "
                         "(the new file would keep the old mip count but carry one level of data)")
    expected = expected_rgba_etc2_bytes(info["width"], info["height"])
    if len(image_data) != expected:
        raise BadgeError(
            f"encoded image is {len(image_data)} bytes, template needs {expected} "
            f"({info['width']}x{info['height']} ETC2 RGBA)")
    out = bytearray(template[:info["header_len"]])
    struct.pack_into("<I", out, info["header_len"] - 4, len(image_data))
    return bytes(out) + image_data


def extract_image_data(pvr_or_ktx: bytes) -> bytes:
    info = parse_ktx(pvr_or_ktx)
    start = info["header_len"]
    end = start + info["image_size"]
    if end > len(pvr_or_ktx):
        raise BadgeError("encoded output is truncated")
    return pvr_or_ktx[start:end]


def encode_png(png_path: Path, size: int, etc2comp: str) -> bytes:
    try:
        from PIL import Image
    except ImportError as exc:
        raise BadgeError("Pillow is required (pip install pillow)") from exc
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        resized = td / "badge.png"
        encoded = td / "badge.pvr"
        Image.open(png_path).convert("RGB").resize((size, size), Image.LANCZOS).save(resized)
        proc = subprocess.run(
            [etc2comp, str(resized), "-format", "RGBA8", "-output", str(encoded)],
            capture_output=True, text=True, timeout=300,
        )
        if proc.returncode != 0:
            raise BadgeError(f"etc2comp failed: {proc.stdout[-500:]} {proc.stderr[-500:]}")
        return extract_image_data(encoded.read_bytes())


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--template", required=True, help="stock badge .ktx to copy the header from")
    parser.add_argument("--png", required=True)
    parser.add_argument("--etc2comp", default=os.environ.get("ETC2COMP", ""), help="path to EtcTool binary (or $ETC2COMP)")
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    if not args.etc2comp:
        print("error: --etc2comp <path to EtcTool> is required (see module docstring)", file=sys.stderr)
        return 2
    try:
        template = Path(args.template).read_bytes()
        info = parse_ktx(template)
        if info["width"] != info["height"]:
            raise BadgeError("template badge is not square; resize logic assumes square")
        image_data = encode_png(Path(args.png), info["width"], args.etc2comp)
        out = build_ktx(template, image_data)
    except (BadgeError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    Path(args.out).write_bytes(out)
    print(f"wrote {args.out} ({len(out)} bytes, {info['width']}x{info['height']} ETC2 RGBA)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
