#!/usr/bin/env python3
"""Remove login methods from the client's account list (smali level).

Why this works: the login-method buttons are
built by the native engine, but a button is only created for a method
the Java layer actually registered.  Deleting one registration block
in SystemAccounts_android's constructor (the sget/new/Initialize/put
sequence for that type) means the native side never receives that
method's state, so no button is built for it.  Local login is created
by the native side itself and is unaffected.

Usage:
  java -jar baksmali.jar disassemble classes3.dex -o smali-out
  python3 hide_login_types.py smali-out/com/tgc/sky/SystemAccounts_android.smali \
      --hide Twitch,Sony,Steam
  java -jar smali.jar assemble smali-out -o classes3.dex
  # then put the new classes3.dex into the APK and re-sign (see README)
"""
import argparse
import re
import sys
from pathlib import Path

TYPE_LINE = "SystemAccountType;->kSystemAccountType_"
PUT_LINE = "Ljava/util/Hashtable;->put"


def registered_types(text: str) -> list[str]:
    return sorted(set(re.findall(re.escape(TYPE_LINE) + r"(\w+):", text)))


def _constructor_span(lines: list[str]) -> tuple[int, int]:
    start = next(
        (i for i, l in enumerate(lines) if l.startswith(".method constructor")),
        None,
    )
    if start is None:
        raise ValueError("constructor method not found (.method constructor ...)")
    end = next(
        (i for i in range(start, len(lines)) if lines[i].strip().startswith(".end method")),
        None,
    )
    if end is None:
        raise ValueError("constructor has no .end method")
    return start, end


def remove_types(text: str, hide: list[str]) -> tuple[str, list[str]]:
    """Delete the registration block for each type in the constructor."""
    lines = text.splitlines(keepends=True)
    removed = []
    for type_name in hide:
        start, end = _constructor_span(lines)
        block_start = None
        for i in range(start, end):
            if TYPE_LINE + type_name + ":" in lines[i] and "sget-object v1" in lines[i]:
                block_start = i
                break
        if block_start is None:
            available = registered_types("\n".join(lines[start:end]))
            raise ValueError(
                f"login type {type_name!r} is not registered in the constructor; "
                f"registered types are: {', '.join(available)}")
        block_end = next(
            (i for i in range(block_start, end) if PUT_LINE in lines[i]),
            None,
        )
        if block_end is None:
            raise ValueError(f"registration block for {type_name} has no Hashtable.put")
        del lines[block_start:block_end + 1]
        removed.append(type_name)
    return "".join(lines), removed


def patch_dialog_title(smali_text: str, new_title: str) -> str:
    """Replace the WebView dialog title format ("%s Sign In") in OAuth.smali.

    String.format with a title containing no % specifiers returns the
    text unchanged, so this is a safe same-instruction replacement
    ('%' in the new title is doubled so it stays literal).
    """
    old = 'const-string v2, "%s Sign In"'
    if smali_text.count(old) != 1:
        raise ValueError(f"expected exactly one dialog title const-string, found {smali_text.count(old)}")
    if any(ord(c) < 0x20 for c in new_title):
        raise ValueError("dialog title must not contain control characters")
    # The string goes through String.format(): a lone '%' would throw IllegalFormatException when the dialog opens.
    escaped = new_title.replace("%", "%%").replace("\\", "\\\\").replace('"', '\\"')
    return smali_text.replace(old, f'const-string v2, "{escaped}"')


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("smali", help="path to SystemAccounts_android.smali")
    parser.add_argument("--hide", required=True,
                        help="comma-separated type suffixes, e.g. Twitch,Sony,Steam")
    parser.add_argument("--apply", action="store_true",
                        help="write the edited file back (default: dry run, print summary)")
    parser.add_argument("--dialog-title", default="",
                        help="also set the WebView dialog title in the sibling accounts/OAuth.smali")
    args = parser.parse_args(argv)
    path = Path(args.smali)
    text = path.read_text(encoding="utf-8")
    hide = [t.strip() for t in args.hide.split(",") if t.strip()]
    try:
        new_text, removed = remove_types(text, hide)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    _lines = new_text.splitlines(keepends=True)
    _s, _e = _constructor_span(_lines)
    remaining = registered_types("".join(_lines[_s:_e]))
    print(f"would remove: {', '.join(removed)}")
    print(f"still registered: {', '.join(remaining) if remaining else '(none)'}")
    oauth_path = path.parent / "accounts" / "OAuth.smali"
    new_oauth_text = None
    if args.dialog_title:
        try:
            new_oauth_text = patch_dialog_title(oauth_path.read_text(encoding="utf-8"), args.dialog_title)
        except (ValueError, OSError) as exc:
            print(f"error: dialog title: {exc}", file=sys.stderr)
            return 2
        print(f"dialog title will be: {args.dialog_title}")
    if args.apply:
        path.write_text(new_text, encoding="utf-8")
        print(f"wrote {path}")
        if new_oauth_text is not None:
            oauth_path.write_text(new_oauth_text, encoding="utf-8")
            print(f"wrote {oauth_path}")
    else:
        print("(dry run; add --apply to write)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
