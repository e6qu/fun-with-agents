// The imports of `wit/world.wit` as the component's JavaScript sees them:
// kebab-case names in camelCase, `s64` and `u64` as bigint, `option` as a
// value or `undefined`, a variant as `{ tag, val }`, and a `result` whose
// error is thrown. Only the build resolves these modules; nothing else may
// import them.

declare module 'fwa:host/sql@0.1.0' {
  export type Value =
    | { readonly tag: 'null' }
    | { readonly tag: 'integer'; readonly val: bigint }
    | { readonly tag: 'real'; readonly val: number }
    | { readonly tag: 'text'; readonly val: string }
    | { readonly tag: 'blob'; readonly val: Uint8Array };
  export interface Rows {
    readonly columns: readonly string[];
    readonly values: readonly (readonly Value[])[];
  }
  export function open(name: string): number;
  export function exec(db: number, statements: string): void;
  export function run(db: number, statement: string, params: readonly Value[]): bigint;
  export function query(db: number, statement: string, params: readonly Value[]): Rows;
}

declare module 'fwa:host/realm@0.1.0' {
  export interface Delivery {
    readonly messages: readonly string[];
    readonly ended: string | undefined;
  }
  export function start(options: string): Delivery;
  export function send(line: string): Delivery;
  export function kill(): void;
}

declare module 'fwa:host/secrets@0.1.0' {
  export function get(variable: string): string | undefined;
}
