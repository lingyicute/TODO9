#!/usr/bin/env python3
"""Find code that references a string in an arm64 .so (ADRP+ADD/LDR), print its function start and string literals nearby.
usage: xref.py libBootloader.so STRING [STRING...]   (pip install pyelftools capstone numpy)"""
import sys, struct, numpy as np
from elftools.elf.elffile import ELFFile
from capstone import Cs, CS_ARCH_ARM64, CS_MODE_ARM
so = sys.argv[1]; data = open(so, 'rb').read(); elf = ELFFile(open(so, 'rb'))
t = elf.get_section_by_name('.text'); TA, TS, TO = t['sh_addr'], t['sh_size'], t['sh_offset']
loads = [s for s in elf.iter_segments() if s['p_type'] == 'PT_LOAD']
v2o = lambda va: next((va - s['p_vaddr'] + s['p_offset'] for s in loads if s['p_vaddr'] <= va < s['p_vaddr'] + s['p_filesz']), None)
o2v = lambda o: next((o - s['p_offset'] + s['p_vaddr'] for s in loads if s['p_offset'] <= o < s['p_offset'] + s['p_filesz']), None)
w = np.frombuffer(data[TO:TO + TS], dtype='<u4')

def xrefs(va):
    out = []
    for i in np.nonzero((w & 0x9f000000) == 0x90000000)[0]:
        x = int(w[i]); imm = ((x >> 5) & 0x7ffff) << 2 | (x >> 29) & 3
        imm -= (1 << 21) if imm & (1 << 20) else 0
        page = ((TA + i * 4 >> 12) + imm) << 12
        if not page <= va < page + 0x1000: continue
        for j in range(i + 1, min(i + 4, len(w))):
            y = int(w[j])
            if (y >> 5) & 31 == x & 31 and (y & 0xffc00000) == 0x91000000 and page + ((y >> 10) & 0xfff) == va: out.append(TA + i * 4); break
    return out

def func_start(va):  # nearest preceding prologue (sub sp / stp x29,x30)
    o = TO + va - TA
    while o > TO:
        x = struct.unpack_from('<I', data, o)[0]
        if (x & 0xffc07fff) == 0xa9807bfd or (x & 0xffc003ff) == 0xd10003ff: return TA + o - TO
        o -= 4

def literals(start, n=600):
    md, page, out = Cs(CS_ARCH_ARM64, CS_MODE_ARM), {}, []
    for i in md.disasm(data[v2o(start):v2o(start) + n * 4], start, n):
        a = i.op_str.replace(' ', '').split(',')
        if i.mnemonic == 'adrp': page[a[0]] = int(a[1][1:], 16)
        elif i.mnemonic == 'add' and a[1] in page and len(a) == 3 and a[2].startswith('#'):
            o = v2o(page[a[1]] + int(a[2][1:], 16)); s = data[o:o + 60].split(b'\0')[0] if o else b''
            if len(s) >= 2 and all(32 <= c < 127 for c in s): out.append((hex(i.address), s.decode()))
    return out

for s in sys.argv[2:]:
    b = s.encode() + b'\0'; p = -1
    while (p := data.find(b, p + 1)) >= 0:
        if p and data[p - 1]: continue
        va = o2v(p); refs = xrefs(va); print(f'{s!r} @ {va:#x} refs {[hex(r) for r in refs]}')
        for r in refs[:3]:
            f = func_start(r); print(f'  fn {f:#x}:', ' | '.join(x for _, x in literals(f)[:14]))
