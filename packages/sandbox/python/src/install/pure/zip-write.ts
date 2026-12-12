// Writes a zip archive of stored (uncompressed) entries. An editable install
// is made as a small wheel of its own, so it goes through the same unpacking,
// records and checks as any other. Pure.

export interface ZipFile {
  readonly name: string;
  readonly content: Uint8Array;
}

const CRC_TABLE: readonly number[] = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function u16(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function u32(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

/** The archive, each file with Unix mode 0644, names in UTF-8, no compression and a fixed date. */
export function writeStoredZip(files: readonly ZipFile[]): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    // Version 2.0, UTF-8 names, stored, 1980-01-01 00:00.
    const common = [...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc32(file.content)), ...u32(file.content.length), ...u32(file.content.length), ...u16(name.length)];
    const local = Uint8Array.from([...u32(0x04034b50), ...common, ...u16(0)]);
    parts.push(local, name, file.content);
    const unix = ((0o100000 | 0o644) << 16) >>> 0;
    directory.push(Uint8Array.from([...u32(0x02014b50), ...u16((3 << 8) | 20), ...common, ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(unix), ...u32(offset)]), name);
    offset += local.length + name.length + file.content.length;
  }
  const size = directory.reduce((total, part) => total + part.length, 0);
  const end = Uint8Array.from([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(size), ...u32(offset), ...u16(0)]);
  const all = [...parts, ...directory, end];
  const out = new Uint8Array(all.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
