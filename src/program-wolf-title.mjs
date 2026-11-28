// WOLF RPG Editor's loose, plaintext BasicData/Game.dat. The title is the
// first length-prefixed string in its settings table, not an arbitrary string
// from a binary. Keyed, custom or unknown .wolf archives are not opened.
const header = Buffer.from('005700004f4c00464d', 'hex');
const layouts = new Map([[0x00, { settings: 0x16, strings: 9 }], [0x55, { settings: 0x23, strings: 13 }]]);

function decodeTitle(bytes, encoding) {
  try {
    const title = new TextDecoder(encoding, { fatal: true }).decode(bytes).trim();
    return title && title.length <= 200 && !/[\x00-\x1f\x7f-\x9f]/u.test(title) && /\p{L}/u.test(title) ? title : null;
  } catch { return null; }
}

export function readWolfGameTitle(read, size) {
  if (!Number.isSafeInteger(size) || size < 56) return null;
  const bytes = read(0, Math.min(size, 1024));
  if (!Buffer.isBuffer(bytes) || bytes.length !== Math.min(size, 1024) || !bytes.subarray(0, header.length).equals(header)) return null;
  const format = bytes[9];
  const layout = layouts.get(format);
  if (!layout || bytes.readUInt32LE(10) !== layout.settings) return null;
  const index = 14 + layout.settings;
  if (bytes.length - index < 8 || bytes.readUInt32LE(index) !== layout.strings) return null;
  const titleStart = index + 8;
  const titleSize = bytes.readUInt32LE(index + 4);
  const after = titleStart + titleSize;
  if (titleSize < 2 || titleSize > 801 || after + 14 > bytes.length || bytes[after - 1] !== 0) return null;
  // The next table field is the WOLF game's numeric four-four identifier.
  if (bytes.readUInt32LE(after) !== 10 || bytes[after + 13] !== 0
    || !/^\d{4}-\d{4}$/u.test(bytes.toString('latin1', after + 4, after + 13))) return null;
  const title = bytes.subarray(titleStart, after - 1);
  if (title.includes(0)) return null;
  return format === 0x55 ? decodeTitle(title, 'utf-8')
    : decodeTitle(title, 'shift_jis') ?? decodeTitle(title, 'gb18030');
}

export function readWolfTitles(read) {
  const source = 'Data/BasicData/Game.dat';
  const title = read(source, readWolfGameTitle);
  return title ? [{ title, kind: 'wolf-game-title', source }] : [];
}
