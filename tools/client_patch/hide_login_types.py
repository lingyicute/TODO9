#!/usr/bin/env python3
"""Hide login methods from the client's account picker (smali level).

The native engine owns nine fixed Android SystemAccount slots and builds
the account picker by iterating them (libBootloader.so around 0xe38f6c).
A slot is skipped only when its native state is NotAvailable (6) or
RegionNotAvailable (7).  The native constructor initializes every slot
to Initializing (0), so merely deleting the Hashtable registration in
SystemAccounts_android.<init> is NOT enough: the native slot still
exists and its stale state still passes the filter.

During construction the native side calls back into Java
SystemAccounts_android.InitializeCredentials(ordinal) for every slot.
For a registered account Java forwards GetClientInfo() to the native
OnSystemAccount JNI entry.  This script also patches
InitializeCredentials(): when GetSystemAccount() returns null (the
registration was removed), it reports a synthetic
SystemAccountClientInfo with state kSystemAccountClientState_NotAvailable.
The native side then stores state 6 and the picker loop skips the slot.

Local login is appended separately by the native side and cannot be hidden.
Its display text is resolved by Java LocalizationManager.LocalizeString
from the key "account_select_type_local"; --local-login-text prepends a
matching branch there so a longer name can be used without rebuilding
the fixed-size resources.arsc string slots.

Usage:
  java -jar baksmali.jar disassemble classes3.dex -o smali-out
  python3 hide_login_types.py smali-out/com/tgc/sky/SystemAccounts_android.smali \
      --hide Twitch,Sony,Steam --local-login-text "登录 梨のSky（调试模式）"
  java -jar smali.jar assemble smali-out -o classes3.dex
  # then put the new classes3.dex into the APK and re-sign (see README)
"""
import argparse
import re
import sys
from pathlib import Path

TYPE_LINE = "SystemAccountType;->kSystemAccountType_"
PUT_LINE = "Ljava/util/Hashtable;->put"
INIT_CREDENTIALS_HEADER = ".method public InitializeCredentials(I)V"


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


def patch_initialize_credentials(text: str) -> str:
    """Report removed registrations to native as NotAvailable.

    The native constructor invokes InitializeCredentials(ordinal) for each
    of its nine slots.  If the Java Hashtable has no entry, report a
    synthetic client info with state NotAvailable instead of doing
    nothing, so the native UI loop skips the button.
    """
    lines = text.splitlines(keepends=True)
    start = next(
        (i for i, line in enumerate(lines) if line.strip() == INIT_CREDENTIALS_HEADER),
        None,
    )
    if start is None:
        raise ValueError(f"method not found: {INIT_CREDENTIALS_HEADER}")
    end = next(
        (i for i in range(start + 1, len(lines)) if lines[i].strip() == ".end method"),
        None,
    )
    if end is None:
        raise ValueError("InitializeCredentials has no .end method")
    old = "".join(lines[start:end + 1])
    if "kSystemAccountClientState_NotAvailable" in old:
        return text
    required = [
        "SystemAccountType;->values()",
        "SystemAccounts_android;->GetSystemAccount",
        "SystemAccountInterface;->GetClientInfo()",
        "SystemAccounts_android;->UpdateClientInfo",
    ]
    missing = [token for token in required if token not in old]
    if missing:
        raise ValueError(
            "InitializeCredentials has an unexpected shape; missing: " + ", ".join(missing)
        )
    replacement = """.method public InitializeCredentials(I)V
    .registers 4

    invoke-static {}, Lcom/tgc/sky/accounts/SystemAccountType;->values()[Lcom/tgc/sky/accounts/SystemAccountType;

    move-result-object v0

    aget-object v1, v0, p1

    invoke-virtual {p0, v1}, Lcom/tgc/sky/SystemAccounts_android;->GetSystemAccount(Lcom/tgc/sky/accounts/SystemAccountType;)Lcom/tgc/sky/accounts/SystemAccountInterface;

    move-result-object v0

    if-eqz v0, :cond_not_registered

    invoke-interface {v0}, Lcom/tgc/sky/accounts/SystemAccountInterface;->GetClientInfo()Lcom/tgc/sky/accounts/SystemAccountClientInfo;

    move-result-object v0

    invoke-virtual {p0, v0}, Lcom/tgc/sky/SystemAccounts_android;->UpdateClientInfo(Lcom/tgc/sky/accounts/SystemAccountClientInfo;)V

    return-void

    :cond_not_registered
    new-instance v0, Lcom/tgc/sky/accounts/SystemAccountClientInfo;

    invoke-direct {v0}, Lcom/tgc/sky/accounts/SystemAccountClientInfo;-><init>()V

    iput-object v1, v0, Lcom/tgc/sky/accounts/SystemAccountClientInfo;->accountType:Lcom/tgc/sky/accounts/SystemAccountType;

    sget-object v1, Lcom/tgc/sky/accounts/SystemAccountClientState;->kSystemAccountClientState_NotAvailable:Lcom/tgc/sky/accounts/SystemAccountClientState;

    iput-object v1, v0, Lcom/tgc/sky/accounts/SystemAccountClientInfo;->state:Lcom/tgc/sky/accounts/SystemAccountClientState;

    invoke-virtual {p0, v0}, Lcom/tgc/sky/SystemAccounts_android;->UpdateClientInfo(Lcom/tgc/sky/accounts/SystemAccountClientInfo;)V

    return-void
.end method
"""
    return "".join(lines[:start]) + replacement + "".join(lines[end + 1:])


LOCALIZE_STRING_HEADER = ".method public LocalizeString(Ljava/lang/String;)Ljava/lang/String;"
LOCAL_TEXT_KEY = "account_select_type_local"


def _smali_string(value: str) -> str:
    if any(ord(c) < 0x20 for c in value):
        raise ValueError("text must not contain control characters")
    return value.replace("\\", "\\\\").replace('"', '\\"')


def build_local_login_patch(smali_dir: Path, new_text: str) -> tuple[Path, str]:
    """Make LocalizeString return `new_text` for account_select_type_local.

    The Local entry's stock resource string has a fixed pool slot (31 bytes
    for zh-CN), too small for a longer branded name.  Prepending a key check
    to the JNI-facing LocalizeString avoids rebuilding resources.arsc.
    """
    path = smali_dir / "ui" / "text" / "LocalizationManager.smali"
    text = path.read_text(encoding="utf-8")
    marker = f'const-string v0, "{LOCAL_TEXT_KEY}"'
    if marker in text:
        raise ValueError("LocalizationManager already contains the local login text patch")
    lines = text.splitlines(keepends=True)
    start = next((i for i, l in enumerate(lines) if l.strip() == LOCALIZE_STRING_HEADER), None)
    if start is None:
        raise ValueError(f"method not found: {LOCALIZE_STRING_HEADER}")
    end = next((i for i in range(start + 1, len(lines)) if lines[i].strip() == ".end method"), None)
    if end is None:
        raise ValueError("LocalizeString has no .end method")
    reg = next((i for i in range(start + 1, end) if lines[i].strip().startswith(".registers ")), None)
    if reg is None:
        raise ValueError("LocalizeString has no .registers directive")
    try:
        reg_count = int(lines[reg].split()[1])
    except (IndexError, ValueError):
        raise ValueError("LocalizeString has an invalid .registers directive")
    if reg_count < 2:
        raise ValueError("LocalizeString has too few registers")
    label = ":cond_local_login_text"
    while label in text:
        label += "_"
    escaped = _smali_string(new_text)
    block = (
        f'    const-string v0, "{LOCAL_TEXT_KEY}"\n\n'
        f'    invoke-virtual {{v0, p1}}, Ljava/lang/String;->equals(Ljava/lang/Object;)Z\n\n'
        f'    move-result v0\n\n'
        f'    if-eqz v0, {label}\n\n'
        f'    const-string v0, "{escaped}"\n\n'
        f'    return-object v0\n\n'
        f'    {label}\n'
    )
    lines.insert(reg + 1, block)
    return path, "".join(lines)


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
    parser.add_argument("--local-login-text", default="",
                        help="also make the Local login row show this text (patches LocalizationManager.LocalizeString)")
    args = parser.parse_args(argv)
    path = Path(args.smali)
    text = path.read_text(encoding="utf-8")
    hide = [t.strip() for t in args.hide.split(",") if t.strip()]
    try:
        new_text, removed = remove_types(text, hide)
        new_text = patch_initialize_credentials(new_text)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    _lines = new_text.splitlines(keepends=True)
    _s, _e = _constructor_span(_lines)
    remaining = registered_types("".join(_lines[_s:_e]))
    print(f"would remove: {', '.join(removed)}")
    print(f"still registered: {', '.join(remaining) if remaining else '(none)'}")
    print("removed types will be reported to native as NotAvailable so their buttons are hidden")
    oauth_path = path.parent / "accounts" / "OAuth.smali"
    new_oauth_text = None
    if args.dialog_title:
        try:
            new_oauth_text = patch_dialog_title(oauth_path.read_text(encoding="utf-8"), args.dialog_title)
        except (ValueError, OSError) as exc:
            print(f"error: dialog title: {exc}", file=sys.stderr)
            return 2
        print(f"dialog title will be: {args.dialog_title}")
    local_patch = None
    if args.local_login_text:
        try:
            local_patch = build_local_login_patch(path.parent, args.local_login_text)
        except (ValueError, OSError) as exc:
            print(f"error: local login text: {exc}", file=sys.stderr)
            return 2
        print(f"local login text will be: {args.local_login_text}")
    if args.apply:
        path.write_text(new_text, encoding="utf-8")
        print(f"wrote {path}")
        if new_oauth_text is not None:
            oauth_path.write_text(new_oauth_text, encoding="utf-8")
            print(f"wrote {oauth_path}")
        if local_patch is not None:
            local_patch[0].write_text(local_patch[1], encoding="utf-8")
            print(f"wrote {local_patch[0]}")
    else:
        print("(dry run; add --apply to write)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
