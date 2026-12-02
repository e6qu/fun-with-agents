// Reads the import and export sections of a WebAssembly module (Node-side, at
// build time), enough to check how a compiled Python library links (V10).

export interface WasmImport {
  readonly module: string;
  readonly name: string;
  /** 0 function, 1 table, 2 memory, 3 global, 4 tag. */
  readonly kind: number;
}

export interface WasmExport {
  readonly name: string;
  readonly kind: number;
}

export interface WasmLinkage {
  readonly imports: readonly WasmImport[];
  readonly exports: readonly WasmExport[];
}

export function readLinkage(bytes: Uint8Array): WasmLinkage {
  let at = 0;
  const byte = (): number => {
    const value = bytes[at];
    if (value === undefined) throw new Error('the module ends early');
    at += 1;
    return value;
  };
  const leb = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const next = byte();
      result += (next & 0x7f) * 2 ** shift;
      if ((next & 0x80) === 0) return result;
      shift += 7;
    }
  };
  const name = (): string => {
    const length = leb();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(at, at + length));
    at += length;
    return text;
  };
  const limits = (): void => {
    const flags = byte();
    leb();
    if ((flags & 1) === 1) leb();
  };
  if (bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) throw new Error('not a WebAssembly module');
  at = 8;
  const imports: WasmImport[] = [];
  const exports: WasmExport[] = [];
  while (at < bytes.length) {
    const id = byte();
    const size = leb();
    const end = at + size;
    if (id === 2) {
      const count = leb();
      for (let index = 0; index < count; index++) {
        const module = name();
        const field = name();
        const kind = byte();
        if (kind === 0) leb();
        else if (kind === 1) {
          byte();
          limits();
        } else if (kind === 2) limits();
        else if (kind === 3) {
          byte();
          byte();
        } else if (kind === 4) {
          byte();
          leb();
        } else throw new Error(`an import of kind ${kind}`);
        imports.push({ module, name: field, kind });
      }
    } else if (id === 7) {
      const count = leb();
      for (let index = 0; index < count; index++) {
        const field = name();
        const kind = byte();
        leb();
        exports.push({ name: field, kind });
      }
    }
    at = end;
  }
  return { imports, exports };
}
