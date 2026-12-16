#!/usr/bin/env python3
"""Disassemble arm64 code from a .so with string-literal annotations (adrp+add).  usage: disasm.py libBootloader.so 0xADDR [ninsn=120]"""
import sys
from elftools.elf.elffile import ELFFile
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM
so, start, n = sys.argv[1], int(sys.argv[2], 16), int(sys.argv[3]) if len(sys.argv) > 3 else 120
data = open(so, 'rb').read(); loads = [s for s in ELFFile(open(so, 'rb')).iter_segments() if s['p_type'] == 'PT_LOAD']
v2o = lambda va: next((va - s['p_vaddr'] + s['p_offset'] for s in loads if s['p_vaddr'] <= va < s['p_vaddr'] + s['p_filesz']), None)
page = {}
for i in Cs(CS_ARCH_ARM64, CS_MODE_ARM).disasm(data[v2o(start):v2o(start) + n * 4], start, n):
    a = i.op_str.replace(' ', '').split(','); note = ''
    if i.mnemonic == 'adrp': page[a[0]] = int(a[1][1:], 16)
    elif i.mnemonic == 'add' and a[1] in page and len(a) == 3 and a[2].startswith('#'):
        o = v2o(page[a[1]] + int(a[2][1:], 16)); s = data[o:o + 60].split(b'\0')[0] if o else b''
        if len(s) >= 2 and all(32 <= c < 127 for c in s): note = '  ; "' + s.decode() + '"'
    print(f'{i.address:#x}: {i.mnemonic} {i.op_str}{note}')
