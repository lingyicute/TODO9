#!/usr/bin/env python3
"""Assemble the private-server client APK in one pass.

Replaces the given entries (classes3.dex / resources.arsc / Steam badge .ktx /
Local badge .ktx / UILogo.ktx / pre-patched libBootloader.so) inside a copy of
the fused APK via streaming rewrite, then applies the bootloader host patch
(patch_bootloader.py) on the result.
Signing is left to you (apksigner) afterwards.

Order matters: entry swaps first, bootloader in-place patch last.
"""
import argparse
import json
import shutil
import struct
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import patch_bootloader  # noqa: E402
import patch_dex_host  # noqa: E402

BADGE_ENTRY = "assets/Data/Images/Bin/ETC2/UiAccountSteamBadge.ktx"
LOCAL_BADGE_ENTRY = "assets/Data/Images/Bin/ETC2/UiAccountLocalBadge.ktx"
LOGO_ENTRY = "assets/Data/Images/Bin/ETC2/UILogo.ktx"


SO_ALIGN = 16384   # original sample: every .so starts on a 16 KiB boundary
DEFAULT_ALIGN = 4  # zipalign default for other stored entries (resources.arsc needs 4)


def _align_for(name: str) -> int:
    return SO_ALIGN if name.endswith(".so") else DEFAULT_ALIGN


def _alignment_extra(position: int, header_len: int, align: int) -> bytes:
    """Padding 'extra' field so the entry data starts on an `align` boundary.

    `position` is where the local header will be written, `header_len` its
    length without padding.  Uses the same 0xD935 record zipalign writes:
    id(2) size(2) alignment-multiple(2) zero padding.

    The alignment-multiple field MUST be filled in.  apksigner (apksig) reads
    it back and, when it is 0, treats the entry as "no alignment needed" and
    copies it verbatim while re-padding its neighbours, which shifts every
    .so off its 16 KiB boundary.  Android then rejects the package with
    "Failed to extract native libraries, res=-2" (INSTALL_FAILED_INVALID_APK:
    extractNativeLibs=false needs page-aligned, STORED .so entries).
    """
    pad = (-(position + header_len)) % align
    if pad == 0:
        return b""
    while pad < 6:            # id + size + multiple = 6 bytes minimum
        pad += align
    return struct.pack("<HHH", 0xD935, pad - 4, align) + bytes(pad - 6)


def rewrite_entries(src: Path, dst: Path, replacements: dict) -> None:
    """Copy `src` to `dst` swapping `replacements`, keeping STORED entries aligned.

    The sample declares extractNativeLibs=false, so every .so must stay
    STORED and page aligned, and resources.arsc must stay 4-byte aligned;
    a plain zipfile rewrite loses both (the original layout is restored here
    so the result no longer depends on a later `zipalign -p` run).
    """
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", allowZip64=True) as zout:
        for info in zin.infolist():
            zi = zipfile.ZipInfo(info.filename, date_time=info.date_time)
            zi.compress_type = info.compress_type
            zi.external_attr = info.external_attr
            zi.internal_attr = info.internal_attr
            zi.create_system = info.create_system
            data = replacements.get(info.filename)
            size = len(data) if data is not None else info.file_size
            # zip64 local header only for entries that really need it
            big = data is None and size >= (1 << 30)
            if zi.compress_type == zipfile.ZIP_STORED and not info.is_dir():
                name_len = len(info.filename.encode("utf-8"))
                header_len = 30 + name_len + (20 if big else 0)
                zi.extra = _alignment_extra(zout.fp.tell(), header_len, _align_for(info.filename))
            if data is not None:
                zout.writestr(zi, data)
            else:
                with zin.open(info, "r") as fin, zout.open(zi, "w", force_zip64=big) as fout:
                    shutil.copyfileobj(fin, fout, 8 * 1024 * 1024)


def build(apk_in: Path, apk_out: Path, host: str, *, dex=None, arsc=None,
          badge_ktx=None, local_badge_ktx=None, logo_ktx=None,
          bootloader_so=None, patch_host=True) -> dict:
    replacements = {}
    if dex is not None:
        replacements["classes3.dex"] = Path(dex).read_bytes()
    if arsc is not None:
        replacements["resources.arsc"] = Path(arsc).read_bytes()
    if badge_ktx is not None:
        replacements[BADGE_ENTRY] = Path(badge_ktx).read_bytes()
    if local_badge_ktx is not None:
        replacements[LOCAL_BADGE_ENTRY] = Path(local_badge_ktx).read_bytes()
    if logo_ktx is not None:
        replacements[LOGO_ENTRY] = Path(logo_ktx).read_bytes()
    if bootloader_so is not None:
        replacements[patch_bootloader.LIB_ENTRY] = Path(bootloader_so).read_bytes()
    if apk_in.resolve() == apk_out.resolve():
        raise patch_bootloader.PatchError("output must differ from source")
    dex_report = None
    if patch_host:
        # The account host is BuildConfig.SKY_SERVER_HOSTNAME in classes3.dex
        # (used for REST, WebSocket and the web-login URL).  Patch it in the
        # dex that will actually ship (the replacement if one was given).
        origin = patch_bootloader.validate_origin(host)
        hostname = origin.split(b"://", 1)[1].decode()
        if ":" in hostname:
            raise patch_bootloader.PatchError("--host must not carry a port: the client always connects on 443")
        if "classes3.dex" in replacements:
            dex_bytes = replacements["classes3.dex"]
        else:
            with zipfile.ZipFile(apk_in) as z:
                dex_bytes = z.read("classes3.dex")
        try:
            replacements["classes3.dex"], dex_report = patch_dex_host.patch_dex_host(dex_bytes, hostname)
        except patch_dex_host.DexPatchError as exc:
            raise patch_bootloader.PatchError(str(exc)) from exc
    rewritten = apk_out.with_suffix(".rewritten.apk.tmp")
    try:
        if replacements:
            rewrite_entries(apk_in, rewritten, replacements)
            source = rewritten
        else:
            source = apk_in
        report = {"replaced_entries": sorted(replacements)}
        if dex_report:
            report["dex_host"] = dex_report
        if patch_host:
            with zipfile.ZipFile(source) as z:
                original_lib = z.read(patch_bootloader.LIB_ENTRY)
            patched_lib, patch_report = patch_bootloader.build_patched_library(original_lib, host)
            report["bootloader"] = patch_bootloader.patch_apk_copy(source, apk_out, patched_lib)
            report["bootloader"]["source_sha256"] = patch_report["source_sha256"]
            report["bootloader"]["output_library_sha256"] = patch_report["output_sha256"]
        else:
            with open(source, "rb") as fin, open(apk_out, "wb") as fout:
                shutil.copyfileobj(fin, fout, 8 * 1024 * 1024)
        return report
    finally:
        if rewritten.exists() and rewritten != apk_out:
            rewritten.unlink()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apk", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--host", default="", help="public origin, e.g. https://sky.example.com")
    parser.add_argument("--dex", help="replacement classes3.dex (see hide_login_types.py)")
    parser.add_argument("--arsc", help="replacement resources.arsc (see rename_login_entry.py)")
    parser.add_argument("--badge-ktx", help="replacement UiAccountSteamBadge.ktx (see make_texture_ktx.py)")
    parser.add_argument("--local-badge-ktx", help="replacement UiAccountLocalBadge.ktx (see make_texture_ktx.py)")
    parser.add_argument("--logo-ktx", help="replacement UILogo.ktx (see make_texture_ktx.py)")
    parser.add_argument("--bootloader-so", help="replacement libBootloader.so (e.g. --shop-url patched)")
    parser.add_argument("--no-bootloader-patch", action="store_true",
                        help="skip the libBootloader.so host patch")
    args = parser.parse_args(argv)
    if not args.no_bootloader_patch and not args.host:
        parser.error("--host is required unless --no-bootloader-patch")
    try:
        report = build(
            Path(args.apk), Path(args.out), args.host,
            dex=args.dex, arsc=args.arsc, badge_ktx=args.badge_ktx,
            local_badge_ktx=args.local_badge_ktx, logo_ktx=args.logo_ktx,
            bootloader_so=args.bootloader_so,
            patch_host=not args.no_bootloader_patch,
        )
    except (patch_bootloader.PatchError, zipfile.BadZipFile, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(report, indent=2))
    print("Now zipalign + sign the output before installing (apksigner).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
