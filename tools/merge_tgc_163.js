#!/usr/bin/env node
/**
 * Replace every <string> entry in the TGC translation with the same-named
 * entry from the 163 translation. Entries only present in TGC are left as-is.
 *
 * The XML is edited as text, not re-serialized, so ordering, indentation,
 * blank lines, comments, the XML declaration and line endings are preserved.
 * Replaced entries are copied verbatim from the 163 file (only their line
 * endings are adapted to the TGC file's line endings).
 *
 * Usage:
 *   node tools/merge_tgc_163.js
 *   node tools/merge_tgc_163.js --in-place
 *   node tools/merge_tgc_163.js --tgc <file> --source <file> --out <file>
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DEFAULTS = {
  tgc: 'assets/TGC-zh-rCN.xml',
  source: 'assets/163-zh-rCN.xml',
  out: 'assets/TGC-zh-rCN.merged.xml',
};

const NAME_ATTR = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/;

function stringEntryRegex() {
  // (?=[\s>]) keeps <string-array> and <string name=...> distinct.
  return /<string(?=[\s>])([^>]*)>[\s\S]*?<\/string>/g;
}

function readEntries(xml, file) {
  const entries = [];
  const re = stringEntryRegex();
  let match;

  while ((match = re.exec(xml)) !== null) {
    const nameMatch = NAME_ATTR.exec(match[1]);
    if (!nameMatch) {
      const line = xml.slice(0, match.index).split('\n').length;
      throw new Error(`${file}:${line}: <string> entry has no name attribute`);
    }

    entries.push({
      name: nameMatch[1] ?? nameMatch[2],
      start: match.index,
      end: match.index + match[0].length,
      raw: match[0],
    });
  }

  return entries;
}

function detectEol(xml) {
  const crlf = (xml.match(/\r\n/g) ?? []).length;
  const lf = (xml.match(/\n/g) ?? []).length - crlf;
  return crlf > lf ? '\r\n' : '\n';
}

function parseArgs(argv) {
  const options = { ...DEFAULTS, inPlace: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--tgc':
        options.tgc = argv[++i];
        break;
      case '--source':
        options.source = argv[++i];
        break;
      case '--out':
      case '--output':
        options.out = argv[++i];
        break;
      case '--in-place':
        options.inPlace = true;
        break;
      case '-h':
      case '--help':
        console.log(`Usage: node tools/merge_tgc_163.js [options]

Options:
  --tgc <file>      TGC XML to edit (default: ${DEFAULTS.tgc})
  --source <file>   163 XML to copy entries from (default: ${DEFAULTS.source})
  --out <file>      Output path (default: ${DEFAULTS.out})
  --in-place        Overwrite the TGC file instead of writing --out
  -h, --help        Show this help`);
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.inPlace) options.out = options.tgc;
  if (!options.out) throw new Error('Missing output path');
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  const [tgcXml, sourceXml] = await Promise.all([
    readFile(options.tgc, 'utf8'),
    readFile(options.source, 'utf8'),
  ]);

  const tgcEntries = readEntries(tgcXml, options.tgc);
  const sourceEntries = readEntries(sourceXml, options.source);

  const sourceByName = new Map();
  for (const entry of sourceEntries) {
    if (sourceByName.has(entry.name)) {
      console.warn(`warning: duplicate entry "${entry.name}" in ${options.source}; using the last one`);
    }
    sourceByName.set(entry.name, entry.raw);
  }

  const commonKeys = tgcEntries.filter((entry) => sourceByName.has(entry.name)).length;
  const eol = detectEol(tgcXml);
  let replaced = 0;

  const outputXml = tgcXml.replace(stringEntryRegex(), (raw, attrs) => {
    const nameMatch = NAME_ATTR.exec(attrs);
    if (!nameMatch) return raw;

    const name = nameMatch[1] ?? nameMatch[2];
    const replacement = sourceByName.get(name);
    if (replacement === undefined) return raw;

    replaced++;
    return eol === '\n' ? replacement : replacement.replace(/\r\n|\r|\n/g, eol);
  });

  await mkdir(path.dirname(options.out), { recursive: true });
  await writeFile(options.out, outputXml, 'utf8');

  console.log(`TGC entries:    ${tgcEntries.length}`);
  console.log(`163 entries:    ${sourceEntries.length}`);
  console.log(`common keys:    ${commonKeys}`);
  console.log(`replaced:       ${replaced}`);
  console.log(`kept from TGC:  ${tgcEntries.length - replaced}`);
  console.log(`wrote:          ${options.out}`);
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exitCode = 1;
});
