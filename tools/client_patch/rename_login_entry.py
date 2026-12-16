#!/usr/bin/env python3
"""Rename one login entry in resources.arsc, in place per string slot.

The login rows' texts are Android string resources
(`string/account_select_type_*`, one value per locale config in the
global string pool).  This tool finds the values of one entry across
all configs and rewrites each pool string in place: the new text is
padded with trailing spaces to the old byte length, so the string pool
offset table and the byte-length prefix stay valid.  (This client's
global pool has styleCount=0; `<b>` is plain text.)  Values whose slot
is shorter than the new text are left unchanged and reported.

Usage:
  python3 rename_login_entry.py --arsc resources.arsc --arsc-out new.arsc \
      --entry account_select_type_steam --text "登录 梨のSky"
"""
import argparse
import json
import struct
import sys
from pathlib import Path


class ArscError(Exception):
    pass


def _u16(data, off):
    return struct.unpack_from("<H", data, off)[0]


def _u32(data, off):
    return struct.unpack_from("<I", data, off)[0]


def _read_len(data, off):
    """ResStringPool UTF-8 length encoding; returns (value, width)."""
    b = data[off]
    if b & 0x80:
        return ((b & 0x7F) << 8) | data[off + 1], 2
    return b, 1


def _encode_len_min(value):
    """Shortest encoding used by ResStringPool: 1 byte if < 0x80 else 2."""
    if value < 0x80:
        return bytes([value])
    return bytes([0x80 | (value >> 8), value & 0xFF])


class PoolString:
    __slots__ = ("header_off", "data_off", "byte_len", "char_len", "utf8", "value")

    def __init__(self, header_off, data_off, byte_len, char_len, value):
        self.header_off = header_off
        self.data_off = data_off
        self.byte_len = byte_len
        self.char_len = char_len
        self.utf8 = True
        self.value = value


def parse_pool(data, off):
    """Parse a ResStringPool chunk (UTF-8 or UTF-16). Returns list[PoolString]."""
    if _u16(data, off) != 0x0001:
        raise ArscError(f"expected string pool at {off:#x}")
    count = _u32(data, off + 8)
    flags = _u32(data, off + 16)
    strings_start = _u32(data, off + 20)
    is_utf8 = bool(flags & 0x100)
    out = []
    for i in range(count):
        rel = _u32(data, off + 28 + i * 4)
        p = off + strings_start + rel
        if is_utf8:
            char_len, n1 = _read_len(data, p)
            byte_len, n2 = _read_len(data, p + n1)
            raw = data[p + n1 + n2:p + n1 + n2 + byte_len]
            try:
                value = raw.decode("utf-8")
            except UnicodeDecodeError:
                value = raw.decode("utf-8", "replace")
            entry = PoolString(p, p + n1 + n2, byte_len, char_len, value)
        else:
            char_len = _u16(data, p)
            hdr = 2
            if char_len & 0x8000:
                char_len = ((char_len & 0x7FFF) << 16) | _u16(data, p + 2)
                hdr = 4
            raw = data[p + hdr:p + hdr + char_len * 2]
            value = raw.decode("utf-16le", "replace")
            entry = PoolString(p, p + hdr, char_len * 2, char_len, value)
            entry.utf8 = False
        out.append(entry)
    return out


def _chunks(data, start, end):
    off = start
    while off + 8 <= end:
        size = _u32(data, off + 4)
        if size < 8:
            break
        yield off, _u16(data, off), _u16(data, off + 2), size
        off += size


def find_entry_pool_strings(data, entry_key):
    """Return (global_pool_strings, [(config_index, pool_index, PoolString)])."""
    if _u16(data, 0) != 0x0002:
        raise ArscError("not a resources.arsc (ResTable)")
    table_end = _u32(data, 4)
    header = _u16(data, 2)
    global_pool_off = None
    packages = []
    for off, typ, _hs, size in _chunks(data, header, table_end):
        if typ == 0x0001 and global_pool_off is None:
            global_pool_off = off
        elif typ == 0x0200:
            packages.append(off)
    if global_pool_off is None:
        raise ArscError("global string pool not found")
    global_pool = parse_pool(data, global_pool_off)

    targets = []
    config_index = 0
    for pkg in packages:
        pkg_end = pkg + _u32(data, pkg + 4)
        type_pool = parse_pool(data, pkg + _u32(data, pkg + 268))
        key_pool = parse_pool(data, pkg + _u32(data, pkg + 276))
        type_names = [s.value for s in type_pool]
        if "string" not in type_names:
            continue
        string_type_id = type_names.index("string") + 1
        key_values = [s.value for s in key_pool]
        if entry_key not in key_values:
            continue
        key_index = key_values.index(entry_key)
        for off, typ, hs, size in _chunks(data, pkg + 288, pkg_end):
            if typ != 0x0201 or data[off + 8] != string_type_id:
                continue
            # ResTable_type.flags: 0x01 sparse, 0x02 16-bit offsets. This parser only understands the plain u32 offset table;
            # reading anything else would pick random bytes as entries.
            if data[off + 9] & 0x03:
                raise ArscError("string type uses sparse / 16-bit entry offsets (unsupported)")
            entry_count = _u32(data, off + 12)
            entries_start = _u32(data, off + 16)
            for entry_i in range(entry_count):
                eoff_rel = _u32(data, off + hs + entry_i * 4)
                if eoff_rel == 0xFFFFFFFF:
                    continue
                eo = off + entries_start + eoff_rel
                if _u32(data, eo + 4) != key_index:
                    continue
                if _u16(data, eo + 2) & 0x0001:  # FLAG_COMPLEX: a bag, not a plain value
                    continue
                if data[eo + 11] != 3:  # Res_value dataType STRING
                    continue
                pool_idx = _u32(data, eo + 12)
                targets.append((config_index, pool_idx, global_pool[pool_idx]))
            config_index += 1
    return global_pool, targets


def rewrite_pool_string(data: bytearray, entry: PoolString, new_text: str) -> bool:
    """Rewrite one UTF-8 pool string in place (space-padded). Returns success."""
    new_bytes = new_text.encode("utf-8")
    if len(new_bytes) > entry.byte_len:
        return False
    pad = entry.byte_len - len(new_bytes)
    # Char count (UTF-16 units) of the padded replacement.
    new_char_len = len(new_text.encode("utf-16le")) // 2 + pad
    enc = _encode_len_min(new_char_len)
    old_width = _read_len(data, entry.header_off)[1]
    if len(enc) != old_width:
        return False
    data[entry.header_off:entry.header_off + len(enc)] = enc
    data[entry.data_off:entry.data_off + entry.byte_len] = new_bytes + b" " * pad
    return True


def rename_entry(data_bytes: bytes, entry_key: str, new_text: str):
    data = bytearray(data_bytes)
    _pool, targets = find_entry_pool_strings(bytes(data), entry_key)
    if not targets:
        raise ArscError(f"entry {entry_key!r} not found as a string resource")
    report = []
    seen = {}
    for config_index, pool_idx, entry in targets:
        if entry.header_off in seen:
            report.append({
                "config": config_index, "pool_index": pool_idx,
                "old": entry.value, "rewritten": seen[entry.header_off],
                "note": "shared pool string, see first occurrence",
            })
            continue
        if not entry.utf8:
            seen[entry.header_off] = False
            report.append({
                "config": config_index, "pool_index": pool_idx,
                "old": entry.value, "rewritten": False,
                "reason": "non-UTF-8 string pool (unsupported)",
            })
            continue
        ok = rewrite_pool_string(data, entry, new_text)
        seen[entry.header_off] = ok
        report.append({
            "config": config_index, "pool_index": pool_idx,
            "old": entry.value, "rewritten": ok,
            "reason": None if ok else "slot shorter than new text",
        })
    return bytes(data), report


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--arsc", required=True)
    parser.add_argument("--arsc-out", required=True)
    parser.add_argument("--entry", required=True, help="string resource name, e.g. account_select_type_steam")
    parser.add_argument("--text", required=True, help="new display text (markup such as <b> is not added)")
    args = parser.parse_args(argv)
    try:
        new_data, report = rename_entry(Path(args.arsc).read_bytes(), args.entry, args.text)
    except (ArscError, OSError, struct.error) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    Path(args.arsc_out).write_bytes(new_data)
    rewritten = sum(bool(r["rewritten"]) for r in report)
    print(json.dumps({
        "entry": args.entry, "new_text": args.text,
        "configs": report, "rewritten": rewritten,
        "skipped": len(report) - rewritten,
    }, ensure_ascii=False, indent=2))
    if rewritten == 0:
        # Do not stay silent: the output is byte-identical to the input and the login row keeps the stock text.
        print("::warning::no string slot was large enough for the new text; nothing was renamed (use a shorter text)",
              file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
