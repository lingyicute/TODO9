#!/usr/bin/env python3
"""Build a KTX1 ETC2 RGBA texture from a PNG, keeping a template's header.

The game ships textures as KTX1 files wrapping ETC2/EAC (RGBA8) blocks.
Two internal formats are used:

  0x9278  GL_COMPRESSED_RGBA8_ETC2_EAC         (non-sRGB, e.g. UILogo.ktx)
  0x9279  GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC  (sRGB, e.g. UiAccountSteamBadge.ktx)

We copy the template file's exact format fields and KTX key/value
metadata (KramVulkanFormat, KramMetalFormat, ...), rewrite width/height
and imageSize, and replace the compressed payload.  By default the
output uses the template's dimensions; --size WIDTHxHEIGHT encodes at a
higher resolution (the game's KTX loader accepts any size up to its
16-bit runtime fields).  The PNG is kept as RGBA and fitted into the
output dimensions without changing its aspect ratio (centered on
transparent padding), then encoded with Google's etc2comp (EtcTool) at
RGBA8 quality so alpha is preserved.

Build etc2comp once:
  git clone https://github.com/google/etc2comp && cd etc2comp
  cmake -S . -B build -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DCMAKE_CXX_FLAGS="-include cstdint -include cstring -w"
  cmake --build build -j
Then:
  python3 make_texture_ktx.py --template UILogo.ktx \\
      --png ../../assets/sky.png --etc2comp /path/to/EtcTool \\
      --size 2048x2048 --out new-uilogo.ktx
"""
import argparse
import os
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

KTX_IDENTIFIER = b"\xabKTX 11\xbb\r\n\x1a\n"
GL_RGBA = 0x1908
GL_SRGB_ALPHA = 0x8C42
GL_COMPRESSED_RGBA8_ETC2_EAC = 0x9278
GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC = 0x9279
SUPPORTED_INTERNAL_FORMATS = {
    GL_COMPRESSED_RGBA8_ETC2_EAC: "ETC2 RGBA8 EAC",
    GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC: "ETC2 sRGB8 Alpha8 EAC",
}
# Stock KTX files pair the compressed internal format with the matching
# base format: 0x9278 (non-sRGB) uses GL_RGBA (0x1908), while 0x9279 (sRGB)
# uses GL_SRGB_ALPHA (0x8C42).
BASE_INTERNAL_FORMATS = {
    GL_COMPRESSED_RGBA8_ETC2_EAC: GL_RGBA,
    GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC: GL_SRGB_ALPHA,
}
# Keep accidental/remote size overrides bounded (stock max is 2048x2048).
MAX_TEXTURE_DIM = 4096


class TextureError(Exception):
    pass


def parse_ktx(data: bytes):
    if len(data) < 64 or data[:12] != KTX_IDENTIFIER:
        raise TextureError("not a KTX1 file")
    fields = struct.unpack_from("<13I", data, 12)
    names = ["endian", "glType", "glTypeSize", "glFormat", "glInternalFormat",
             "glBaseInternalFormat", "width", "height", "depth", "array",
             "faces", "mipLevels", "kvBytes"]
    info = dict(zip(names, fields))
    kv_start = 64
    kv_end = kv_start + info["kvBytes"]
    if kv_end + 4 > len(data):
        raise TextureError("KTX header is truncated")
    (image_size,) = struct.unpack_from("<I", data, kv_end)
    info["header_len"] = kv_end + 4
    info["image_size"] = image_size
    return info


def validate_template(data: bytes):
    info = parse_ktx(data)
    if info["endian"] != 0x04030201:
        raise TextureError(f"unsupported KTX byte order {info['endian']:#x} (expected little-endian)")
    if info["glType"] != 0 or info["glFormat"] != 0 or info["glTypeSize"] != 1:
        raise TextureError(
            "template is not compressed KTX1 "
            f"(glType={info['glType']}, glFormat={info['glFormat']}, glTypeSize={info['glTypeSize']})")
    if info["glInternalFormat"] not in SUPPORTED_INTERNAL_FORMATS:
        raise TextureError(
            f"template internal format is {info['glInternalFormat']:#x}, expected ETC2 RGBA8 EAC "
            f"({GL_COMPRESSED_RGBA8_ETC2_EAC:#x}) or ETC2 sRGB8 Alpha8 EAC "
            f"({GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC:#x})")
    expected_base = BASE_INTERNAL_FORMATS[info["glInternalFormat"]]
    if info["glBaseInternalFormat"] != expected_base:
        if expected_base == GL_RGBA:
            expected_name = "GL_RGBA"
        else:
            expected_name = "GL_SRGB_ALPHA"
        raise TextureError(
            f"template base internal format is {info['glBaseInternalFormat']:#x}, expected "
            f"{expected_name} ({expected_base:#x}) for glInternalFormat "
            f"{info['glInternalFormat']:#x}")
    if info["depth"] != 0 or info["array"] != 0 or info["faces"] != 1:
        raise TextureError("only 2D, non-array, single-face KTX textures are supported")
    if info["width"] == 0 or info["height"] == 0:
        raise TextureError("template has zero width or height")
    if info["mipLevels"] != 1:
        raise TextureError(
            f"template has {info['mipLevels']} mip levels; only single-level textures are supported "
            "(the new file would keep the old mip count but carry one level of data)")
    expected = expected_rgba_etc2_bytes(info["width"], info["height"])
    if info["image_size"] != expected:
        raise TextureError(
            f"template imageSize is {info['image_size']}, expected {expected} "
            f"({info['width']}x{info['height']} ETC2 RGBA)")
    if info["header_len"] + info["image_size"] > len(data):
        raise TextureError("template image data is truncated")
    return info


def expected_rgba_etc2_bytes(width, height):
    # ETC2/EAC uses 16-byte blocks covering 4x4 pixels; partial edge
    # blocks exist for NPOT or non-multiple-of-4 dimensions.
    return ((width + 3) // 4) * ((height + 3) // 4) * 16


def parse_size(value: str):
    try:
        width, height = (int(part) for part in value.lower().split("x"))
    except ValueError:
        raise TextureError("--size must be WIDTHxHEIGHT, e.g. 512x512")
    if not (1 <= width <= MAX_TEXTURE_DIM and 1 <= height <= MAX_TEXTURE_DIM):
        raise TextureError(f"--size dimensions must be between 1 and {MAX_TEXTURE_DIM}")
    return width, height


def build_ktx(template: bytes, image_data: bytes, width: int, height: int) -> bytes:
    info = validate_template(template)
    if not (1 <= width <= MAX_TEXTURE_DIM and 1 <= height <= MAX_TEXTURE_DIM):
        raise TextureError(f"output dimensions must be between 1 and {MAX_TEXTURE_DIM}")
    expected = expected_rgba_etc2_bytes(width, height)
    if len(image_data) != expected:
        raise TextureError(
            f"encoded image is {len(image_data)} bytes, output needs {expected} "
            f"({width}x{height} ETC2 RGBA)")
    out = bytearray(template[:info["header_len"]])
    struct.pack_into("<II", out, 0x24, width, height)
    struct.pack_into("<I", out, info["header_len"] - 4, len(image_data))
    return bytes(out) + image_data


def extract_image_data(pvr_or_ktx: bytes) -> bytes:
    info = parse_ktx(pvr_or_ktx)
    start = info["header_len"]
    end = start + info["image_size"]
    if end > len(pvr_or_ktx):
        raise TextureError("encoded output is truncated")
    return pvr_or_ktx[start:end]


def prepare_image(png_path: Path, width: int, height: int):
    """Return an RGBA image of exactly width x height.

    The source image is scaled to fit (preserving aspect ratio) and
    centered; uncovered areas are fully transparent (0, 0, 0, 0).
    Scaling is done in premultiplied-alpha space to avoid dark halos
    around transparent edges.  Images that already match the target
    dimensions are used unchanged.
    """
    try:
        from PIL import Image
    except ImportError as exc:
        raise TextureError("Pillow is required (pip install pillow)") from exc

    with Image.open(png_path) as src:
        image = src.convert("RGBA")
    if image.size == (width, height):
        return image

    src_w, src_h = image.size
    scale = min(width / src_w, height / src_h)
    new_w = min(width, max(1, round(src_w * scale)))
    new_h = min(height, max(1, round(src_h * scale)))
    if (new_w, new_h) != image.size:
        # Pillow's "RGBa" mode is straight sRGB channels with premultiplied
        # alpha; resampling it keeps transparent pixels from bleeding into
        # opaque edges.
        image = image.convert("RGBa").resize((new_w, new_h), Image.LANCZOS).convert("RGBA")
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    canvas.paste(image, ((width - new_w) // 2, (height - new_h) // 2))
    return canvas


def encode_png(png_path: Path, width: int, height: int, etc2comp: str) -> bytes:
    image = prepare_image(png_path, width, height)
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        source = td / "texture.png"
        encoded = td / "texture.pvr"
        image.save(source)
        proc = subprocess.run(
            [etc2comp, str(source), "-format", "RGBA8", "-output", str(encoded)],
            capture_output=True, text=True, timeout=300,
        )
        if proc.returncode != 0:
            raise TextureError(f"etc2comp failed: {proc.stdout[-500:]} {proc.stderr[-500:]}")
        if not encoded.exists():
            raise TextureError("etc2comp did not produce an output file")
        encoded_bytes = encoded.read_bytes()
        enc = parse_ktx(encoded_bytes)
        if (enc["width"], enc["height"]) != (width, height):
            raise TextureError(
                f"etc2comp produced {enc['width']}x{enc['height']}, expected {width}x{height}")
        return extract_image_data(encoded_bytes)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--template", required=True,
                        help="stock texture .ktx to copy the header/metadata from")
    parser.add_argument("--png", required=True, help="source PNG (RGBA alpha is preserved)")
    parser.add_argument("--etc2comp", default=os.environ.get("ETC2COMP", ""),
                        help="path to EtcTool binary (or $ETC2COMP)")
    parser.add_argument("--size",
                        help=f"output WIDTHxHEIGHT (default: template size, max {MAX_TEXTURE_DIM})")
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    if not args.etc2comp:
        print("error: --etc2comp <path to EtcTool> is required (see module docstring)", file=sys.stderr)
        return 2
    try:
        template = Path(args.template).read_bytes()
        info = validate_template(template)
        width, height = parse_size(args.size) if args.size is not None else (info["width"], info["height"])
        image_data = encode_png(Path(args.png), width, height, args.etc2comp)
        out = build_ktx(template, image_data, width, height)
    except (TextureError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    Path(args.out).write_bytes(out)
    fmt = SUPPORTED_INTERNAL_FORMATS[info["glInternalFormat"]]
    print(f"wrote {args.out} ({len(out)} bytes, {width}x{height} {fmt}, "
          f"format/Kram metadata kept from template)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
