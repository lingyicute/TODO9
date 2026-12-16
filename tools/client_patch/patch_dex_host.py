#!/usr/bin/env python3
"""Point the Java layer of a Sky 0.35.6 client at a self-hosted server.

BuildConfig.SKY_SERVER_HOSTNAME ("live.radiance.thatgamecompany.com") is a
single string_id in classes3.dex.  The Java layer builds the web-login URL
https://<host>/account/auth/oauth_signin?... from it and the native layer
reads the same field over JNI to build https://<host>/... (REST) and
https://<host>/account/ws.  Patching this one string redirects all of them.

DEX constraints handled here:
  * the string pool must stay sorted (ART's verifier rejects out-of-order
    string_ids), so the new host must sort between its current neighbours
    ("live" < host < "liveAppstore" in the 0.35.6 sample: it must start with
    "live" followed by a character below 'A', e.g. live.sky.example.com or
    live-sky.example.com);
  * the new host must not be longer than the old one (33 bytes);
  * string_data_items are parsed back-to-back by ART's DexFileVerifier, so a
    shorter host can NOT simply be NUL-padded inside its old slot (the padding
    would be read as extra, empty string items and the whole dex is rejected
    with "String longer than indicated size 0", i.e. the app dies at launch).
    Instead the following string data is moved up and the freed bytes are
    left as zero padding at the end of the string_data section;
  * the header checksum (adler32) and SHA-1 signature are recomputed.

Usage:
  patch_dex_host.py --dex classes3.dex --out classes3.patched.dex --host live.sky.example.com
  patch_dex_host.py --apk in.apk --apk-out out.apk --host ...   (via build_private_client.py)
"""
import argparse
import hashlib
import re
import struct
import sys
import zlib
from pathlib import Path

OLD_HOST = b"live.radiance.thatgamecompany.com"
MAX_LEN = len(OLD_HOST)


class DexPatchError(Exception):
    pass


def _uleb(data, off):
    result = shift = 0
    while True:
        b = data[off]
        off += 1
        result |= (b & 0x7F) << shift
        shift += 7
        if not b & 0x80:
            return result, off


def _string_at(data, off):
    _size, start = _uleb(data, off)
    return start, data.index(b"\0", start)


def validate_host(host: str) -> bytes:
    h = host.strip().encode()
    if h.startswith((b"http://", b"https://")):
        raise DexPatchError("pass a bare hostname for the dex patch (no scheme), e.g. live.sky.example.com")
    if not h or any(c in h for c in b"/ :@?#\t\r\n") or any(c >= 0x80 for c in h):
        raise DexPatchError("host must be a bare ASCII hostname without port, path or spaces "
                            "(the client always uses port 443)")
    # Anything else (NUL, quotes, backslash, %, ...) would be written into the dex verbatim and later formatted into URLs.
    if not re.fullmatch(rb"[A-Za-z0-9._-]+", h):
        raise DexPatchError("host may only contain letters, digits, '.', '-' and '_'")
    if len(h) > MAX_LEN:
        raise DexPatchError(f"host is {len(h)} bytes; the dex slot holds at most {MAX_LEN}")
    return h


def patch_dex_host(data: bytes, host: str) -> tuple[bytes, dict]:
    new = validate_host(host)
    if data[:4] != b"dex\n":
        raise DexPatchError("not a DEX file")
    n_strings, ids_off = struct.unpack_from("<II", data, 56)
    offsets = struct.unpack_from(f"<{n_strings}I", data, ids_off)

    def content(i):
        s, e = _string_at(data, offsets[i])
        return data[s:e]

    hits = []
    for i in range(n_strings):
        s, e = _string_at(data, offsets[i])
        if e - s == len(OLD_HOST) and data[s:e] == OLD_HOST:
            hits.append(i)
    if len(hits) != 1:
        raise DexPatchError(f"expected exactly one {OLD_HOST.decode()} string_id, found {len(hits)} "
                            "(wrong dex? the hostname lives in classes3.dex)")
    idx = hits[0]
    prev_s = content(idx - 1) if idx > 0 else None
    next_s = content(idx + 1) if idx + 1 < n_strings else None
    if (prev_s is not None and not prev_s < new) or (next_s is not None and not new < next_s):
        raise DexPatchError(
            f"{new.decode()!r} would break the DEX string ordering (must sort between "
            f"{prev_s!r} and {next_s!r}). Use a name like live.<your-domain> or live-<name>.<domain>.")
    s, e = _string_at(data, offsets[idx])
    size_off = offsets[idx]
    old_item_len = (e + 1) - size_off          # uleb + chars + NUL
    new_item = bytes([len(new)]) + new + b"\0"   # utf16_size stays a one-byte uleb128 (<= 127)
    delta = old_item_len - len(new_item)
    out = bytearray(data)
    if delta == 0:
        out[size_off:e + 1] = new_item
    else:
        # End of the string_data section = end of the last string_data_item.
        # Items are contiguous; walk them to find it instead of trusting the map.
        sd_start = min(offsets)
        sd_end = sd_start
        for _ in range(n_strings):
            _s, _e = _string_at(data, sd_end)
            sd_end = _e + 1
        if not (sd_start <= size_off < sd_end):
            raise DexPatchError("host string is outside the string_data section (unexpected layout)")
        # Items of this section must tile it exactly (no gaps) for the move to be valid.
        seen = sorted(offsets)
        pos = sd_start
        for o in seen:
            if o != pos:
                raise DexPatchError("string_data section has gaps or shared items; refusing to move it")
            _s, _e = _string_at(data, o)
            pos = _e + 1
        # Move everything after the host item up by `delta`, zero the freed tail.
        out[size_off:size_off + len(new_item)] = new_item
        tail = data[e + 1:sd_end]
        start = size_off + len(new_item)
        out[start:start + len(tail)] = tail
        out[sd_end - delta:sd_end] = bytes(delta)
        # string_ids pointing behind the host item moved up as well.
        for i, off in enumerate(offsets):
            if off > size_off:
                struct.pack_into("<I", out, ids_off + 4 * i, off - delta)
    # recompute signature (sha1 of bytes 32..) then checksum (adler32 of bytes 12..)
    out[12:32] = hashlib.sha1(bytes(out[32:])).digest()
    struct.pack_into("<I", out, 8, zlib.adler32(bytes(out[12:])) & 0xFFFFFFFF)
    report = {"string_index": idx, "old": OLD_HOST.decode(), "new": new.decode(),
              "neighbours": [prev_s.decode("latin1") if prev_s else None, next_s.decode("latin1") if next_s else None]}
    return bytes(out), report


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--dex", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--host", required=True, help="bare hostname, e.g. live.sky.example.com")
    a = p.parse_args(argv)
    try:
        patched, report = patch_dex_host(Path(a.dex).read_bytes(), a.host)
    except (DexPatchError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    Path(a.out).write_bytes(patched)
    import json
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
