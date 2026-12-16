#!/usr/bin/env python3
"""Point a Sky 0.35.6 (433304) client at a self-hosted server.

Method (verified against the real 0.35.6 sample SkyCotL-run3.apk): the
official URLs that are *not* derived from the Java hostname live in unique,
tightly packed slots inside libBootloader.so (skynet, support, StarWatch
OTP create/revoke).  Each is rewritten in place, inside its own slot only.
The account host itself is patched in classes3.dex (patch_dex_host.py).
--shop-url additionally rewrites the hard-coded ThatSkyShop link slot.

Modes:
  --verify-so LIB            check a libBootloader.so against the 0.35.6 layout
  --so IN --so-out OUT       patch an extracted libBootloader.so
                             (requires --host and/or --shop-url)
  --apk IN --apk-out OUT     patch the .so entry inside an APK copy
                             (in place, same layout; re-sign afterwards)

The patched APK is NOT signed by this tool.  After patching, zipalign and
sign it with your own key (apksigner) before installing.
"""
import argparse
import hashlib
import json
import shutil
import struct
import sys
import zipfile
import zlib
from dataclasses import dataclass
from pathlib import Path

LIB_ENTRY = "lib/arm64-v8a/libBootloader.so"

SKYNET_OLD = b"http://skynet.radiance.thatgamecompany.com/"
SUPPORT_OLD = b"http://%s.support.radiance.thatgamecompany.com/admin/players/player/%s/change/"
OTP_CREATE_OLD = b"https://%s.radiance.thatgamecompany.com/starwatch/auth/api/v1/otp/create"
OTP_REVOKE_OLD = b"https://%s.radiance.thatgamecompany.com/starwatch/auth/api/v1/otp/revoke"
SHOP_URL_OLD = b"https://www.thatskyshop.com/%s?utm_source=game&utm_campaign=game&utm_medium=%s"
MAIN_TEMPLATE = b"https://%s"
WS_TEMPLATE = b"https://%s/account/ws"
# The original template is formatted with snprintf(buf, 0x100, fmt, env, player_id)
# (call site 0x239fd68).  Our replacement has no environment placeholder, so the
# player id must be addressed positionally (bionic supports %N$s); a plain "%s"
# would print the environment name instead of the player id.
SUPPORT_PATH = b"/admin/players/player/%2$s/change/"


class PatchError(Exception):
    pass


@dataclass(frozen=True)
class Redirect:
    pc: int                 # virtual address of the ADRP/ADD pair
    expected: bytes         # string the pair must currently point at
    target_slot: str        # "main" (host slot) or "skynet" (ws slot)


# The four references verified on the 0.35.6 fused sample.
DEFAULT_REDIRECTS = (
    Redirect(0xF29CEC, MAIN_TEMPLATE, "main"),
    Redirect(0xF2A7A8, MAIN_TEMPLATE, "main"),
    Redirect(0xF90168, WS_TEMPLATE, "skynet"),
    Redirect(0x1ED8F84, SKYNET_OLD, "main"),
)


class Segments:
    """PT_LOAD segments of an ELF64, for VA<->file-offset mapping."""

    def __init__(self, data: bytes):
        if len(data) < 64 or data[:4] != b"\x7fELF" or data[4] != 2 or data[5] != 1:
            raise PatchError("not a little-endian ELF64 file")
        (e_phoff,) = struct.unpack_from("<Q", data, 32)
        e_phentsize, e_phnum = struct.unpack_from("<HH", data, 54)
        self.loads = []
        for i in range(e_phnum):
            off = e_phoff + i * e_phentsize
            if off + 56 > len(data):
                raise PatchError("program header out of bounds")
            p_type, _flags, p_offset, p_vaddr, _p_paddr, p_filesz, *_rest = (
                struct.unpack_from("<IIQQQQQQ", data, off)
            )
            if p_type == 1 and p_filesz:
                self.loads.append((p_offset, p_vaddr, p_filesz))

    def va_of(self, offset: int) -> int:
        for p_offset, p_vaddr, p_filesz in self.loads:
            if p_offset <= offset < p_offset + p_filesz:
                return p_vaddr + (offset - p_offset)
        raise PatchError(f"file offset {offset:#x} is not in any PT_LOAD segment")

    def offset_of(self, va: int) -> int:
        for p_offset, p_vaddr, p_filesz in self.loads:
            if p_vaddr <= va < p_vaddr + p_filesz:
                return p_offset + (va - p_vaddr)
        raise PatchError(f"virtual address {va:#x} is not in any PT_LOAD segment")


def unique_string_offset(data: bytes, needle: bytes, label: str) -> int:
    if b"\0" in needle:
        raise PatchError(f"{label}: internal needle contains NUL")
    hits = data.count(needle + b"\0")
    if hits != 1:
        raise PatchError(f"{label}: expected exactly one NUL-terminated copy, found {hits}: {needle!r}")
    return data.index(needle + b"\0")


def put_in_slot(library: bytearray, offset: int, slot_len: int, new: bytes, label: str,
                changes: list) -> None:
    if len(new) > slot_len:
        raise PatchError(
            f"{label}: host does not fit the {slot_len}-byte slot "
            f"(needs {len(new)}); use a shorter hostname")
    library[offset:offset + slot_len + 1] = new + bytes(slot_len + 1 - len(new))
    changes.append({"type": "string", "label": label, "offset": offset, "new": new.decode("utf-8", "replace")})


def pair_target(pc: int, adrp: int, add: int) -> int:
    imm = ((adrp >> 29) & 3) | (((adrp >> 5) & 0x7FFFF) << 2)
    if imm & (1 << 20):
        imm -= 1 << 21
    return (pc & ~0xFFF) + (imm << 12) + ((add >> 10) & 0xFFF)


def read_pair(data: bytes, segments: Segments, pc: int) -> tuple[int, int]:
    off = segments.offset_of(pc)
    adrp, add = struct.unpack_from("<II", data, off)
    if adrp & 0x9F000000 != 0x90000000 or add & 0xFFC00000 != 0x91000000:
        raise PatchError(f"{pc:#x}: not an ADRP/ADD pair")
    if (adrp & 31) != ((add >> 5) & 31):
        raise PatchError(f"{pc:#x}: ADRP/ADD register mismatch")
    return adrp, add


def verify_library(data: bytes, redirects=DEFAULT_REDIRECTS) -> dict:
    segments = Segments(data)
    report = {"checks": [], "ok": True}
    for label, needle in [
        ("skynet", SKYNET_OLD), ("support", SUPPORT_OLD),
        ("otp_create", OTP_CREATE_OLD), ("otp_revoke", OTP_REVOKE_OLD),
        ("main_template", MAIN_TEMPLATE), ("ws_template", WS_TEMPLATE),
    ]:
        off = unique_string_offset(data, needle, label)
        report["checks"].append({"string": label, "offset": off, "va": segments.va_of(off)})
    for red in redirects:
        adrp, add = read_pair(data, segments, red.pc)
        target = pair_target(red.pc, adrp, add)
        expected_off = unique_string_offset(data, red.expected, f"target of {red.pc:#x}")
        if target != segments.va_of(expected_off):
            raise PatchError(
                f"{red.pc:#x}: points at {target:#x}, expected the {red.expected!r} string "
                f"at {segments.va_of(expected_off):#x}")
        report["checks"].append({"redirect": hex(red.pc), "target_va": target})
    return report


def validate_origin(host: str) -> bytes:
    host_b = host.rstrip("/").encode()
    if not host_b.startswith((b"http://", b"https://")):
        raise PatchError("--host must start with http:// or https://")
    rest = host_b.split(b"://", 1)[1]
    if not rest or any(c in rest for c in b"/ \t\r\n@?#"):
        raise PatchError("--host must be a bare origin like https://sky.example.com (no path, userinfo, query or spaces)")
    return host_b


def patch_shop_url(data: bytes, shop_url: str) -> tuple[bytes, dict]:
    """Rewrite the hard-coded ThatSkyShop URL in place inside its 78-byte slot."""
    new = validate_origin(shop_url)
    library = bytearray(data)
    changes: list = []
    off = unique_string_offset(bytes(library), SHOP_URL_OLD, "shop_url")
    put_in_slot(library, off, len(SHOP_URL_OLD), new, "shop_url", changes)
    return bytes(library), {
        "source_sha256": hashlib.sha256(data).hexdigest(),
        "output_sha256": hashlib.sha256(bytes(library)).hexdigest(),
        "changes": changes,
    }


def build_patched_library(data: bytes, host: str, redirects=DEFAULT_REDIRECTS) -> tuple[bytes, dict]:
    """Rewrite the four hard-coded official URLs in place.

    Layout facts (real 0.35.6 library): the string pool is packed, so every
    string is followed directly by the next one -- there is NO spare room
    behind any string.  We therefore only ever write inside the slot the old
    string already owns (new string + NUL padding up to the old length).

    The account host itself ("https://%s", "https://%s/account/ws", the OAuth
    URLs) is NOT stored in this library: it is formatted from the Java
    BuildConfig.SKY_SERVER_HOSTNAME value (patch_dex_host.py).  Those template
    references are left untouched on purpose.
    """
    host_b = validate_origin(host)
    verify_library(data, redirects)   # layout + ADRP/ADD sanity, read-only

    library = bytearray(data)
    changes: list = []
    for label, old, new in [
        ("skynet", SKYNET_OLD, host_b + b"/"),
        ("support", SUPPORT_OLD, host_b + SUPPORT_PATH),
        ("otp_create", OTP_CREATE_OLD, host_b + b"/starwatch/auth/api/v1/otp/create"),
        ("otp_revoke", OTP_REVOKE_OLD, host_b + b"/starwatch/auth/api/v1/otp/revoke"),
    ]:
        off = unique_string_offset(bytes(library), old, label)
        put_in_slot(library, off, len(old), new, label, changes)

    if len(library) != len(data):
        raise PatchError("internal error: library size changed")
    report = {
        "host": host,
        "source_sha256": hashlib.sha256(data).hexdigest(),
        "output_sha256": hashlib.sha256(bytes(library)).hexdigest(),
        "changes": changes,
        "note": "account host comes from BuildConfig.SKY_SERVER_HOSTNAME; run patch_dex_host.py too",
    }
    return bytes(library), report


def patch_apk_copy(src: Path, dst: Path, library: bytes) -> dict:
    """Copy an APK and replace the .so entry in place (same size/layout)."""
    if src.resolve() == dst.resolve():
        raise PatchError("output must differ from source")
    with zipfile.ZipFile(src) as archive:
        try:
            info = archive.getinfo(LIB_ENTRY)
        except KeyError:
            raise PatchError(f"{LIB_ENTRY} not found in APK")
        if info.compress_type != zipfile.ZIP_STORED:
            raise PatchError(f"{LIB_ENTRY} must be STORED (uncompressed) in the APK")
        if info.file_size != len(library):
            raise PatchError("patched library size differs from the APK entry (internal error)")

    with open(src, "rb") as fin, open(dst, "wb") as fout:
        shutil.copyfileobj(fin, fout, length=8 * 1024 * 1024)

    crc = zlib.crc32(library) & 0xFFFFFFFF
    with open(dst, "r+b") as f:
        # Local header: signature(4) version(2) flags(2) method(2) time(2)
        # date(2) crc(4) -> CRC at +14; name/extra lengths at +26.
        f.seek(info.header_offset)
        header = f.read(30)
        if header[:4] != b"PK\x03\x04":
            raise PatchError("local file header not found for library entry")
        name_len, extra_len = struct.unpack_from("<HH", header, 26)
        content_off = info.header_offset + 30 + name_len + extra_len
        f.seek(content_off)
        f.write(library)
        f.seek(info.header_offset + 14)
        f.write(struct.pack("<I", crc))
        # Central directory: find our entry and fix its CRC (at +16).
        f.seek(0, 2)
        size = f.tell()
        f.seek(max(0, size - 65557))
        tail = f.read()
        eocd = tail.rfind(b"PK\x05\x06")
        if eocd < 0:
            raise PatchError("end of central directory not found")
        # EOCD layout: ... total entries at +10, CD size at +12, CD offset at +16.
        cd_offset = struct.unpack_from("<I", tail, eocd + 16)[0]
        cd_count = struct.unpack_from("<H", tail, eocd + 10)[0]
        if cd_offset == 0xFFFFFFFF or cd_count == 0xFFFF:
            raise PatchError("ZIP64 central directory is not supported by this tool")
        pos = cd_offset
        for _ in range(cd_count):
            f.seek(pos)
            rec = f.read(46)
            if rec[:4] != b"PK\x01\x02":
                raise PatchError("invalid central directory while patching APK copy")
            nlen, elen, clen = struct.unpack_from("<HHH", rec, 28)
            name = f.read(nlen)
            if name == LIB_ENTRY.encode():
                f.seek(pos + 16)
                f.write(struct.pack("<I", crc))
                break
            pos += 46 + nlen + elen + clen
        else:
            raise PatchError("library entry missing from central directory")

    with zipfile.ZipFile(dst) as archive:
        bad = archive.testzip()
        if bad is not None:
            raise PatchError(f"output APK failed CRC check at {bad}")
        if archive.read(LIB_ENTRY) != library:
            raise PatchError("output APK library entry does not match patched bytes")
    return {"library_data_offset": content_off, "crc32": hex(crc)}


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--verify-so", help="check a libBootloader.so file")
    group.add_argument("--so", help="patch an extracted libBootloader.so")
    group.add_argument("--apk", help="patch the library entry inside an APK copy")
    parser.add_argument("--so-out", help="patched .so output path")
    parser.add_argument("--apk-out", help="patched APK output path")
    parser.add_argument("--host", help="public origin, e.g. https://sky.example.com")
    parser.add_argument("--shop-url", help="with --so: replace the ThatSkyShop URL with this bare origin")
    parser.add_argument("--audit", help="write the JSON report to this path too")
    args = parser.parse_args(argv)
    if args.shop_url and not args.so:
        parser.error("--shop-url is only supported with --so")
    try:
        if args.verify_so:
            report = verify_library(Path(args.verify_so).read_bytes())
            report["mode"] = "verify-so"
            report["source_sha256"] = hashlib.sha256(Path(args.verify_so).read_bytes()).hexdigest()
        elif args.so:
            if not args.so_out or (not args.host and not args.shop_url):
                parser.error("--so needs --so-out and at least one of --host / --shop-url")
            data = Path(args.so).read_bytes()
            report = {"source_sha256": hashlib.sha256(data).hexdigest(), "changes": []}
            if args.host:
                data, patched = build_patched_library(data, args.host)
                report["host"] = args.host
                report["changes"] += patched["changes"]
                report["note"] = patched["note"]
            if args.shop_url:
                data, shop_report = patch_shop_url(data, args.shop_url)
                report["shop_url"] = args.shop_url
                report["changes"] += shop_report["changes"]
            report["output_sha256"] = hashlib.sha256(data).hexdigest()
            Path(args.so_out).write_bytes(data)
        elif args.apk:
            if not args.apk_out or not args.host:
                parser.error("--apk needs --apk-out and --host")
            src = Path(args.apk)
            with zipfile.ZipFile(src) as archive:
                original = archive.read(LIB_ENTRY)
            patched, report = build_patched_library(original, args.host)
            report["apk"] = patch_apk_copy(src, Path(args.apk_out), patched)
    except (PatchError, zipfile.BadZipFile, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    text = json.dumps(report, indent=2)
    if args.audit:
        Path(args.audit).write_text(text + "\n", encoding="utf-8")
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
