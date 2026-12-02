// TypeShape: the small closed description of a data shape (19.3). Codecs
// describe themselves with it, third-party JSON Schemas are parsed into it, and
// code-mode stubs and vendor tool definitions are generated from it.

import type { NonEmptyArray } from './result.ts';

export type TypeShape =
  | { readonly kind: 'String' }
  | { readonly kind: 'Number' }
  /** A number with no fractional part. Kept apart from `Number` so a schema can say so. */
  | { readonly kind: 'Integer' }
  | { readonly kind: 'Boolean' }
  | { readonly kind: 'Literal'; readonly value: string }
  | { readonly kind: 'List'; readonly item: TypeShape }
  | { readonly kind: 'Fields'; readonly fields: readonly FieldShape[] }
  | { readonly kind: 'Union'; readonly options: NonEmptyArray<TypeShape> }
  | { readonly kind: 'Unknown' };

export interface FieldShape {
  readonly name: string;
  readonly shape: TypeShape;
  readonly presence: 'Required' | 'Optional';
  readonly description: string;
}

export const stringShape: TypeShape = { kind: 'String' };
export const numberShape: TypeShape = { kind: 'Number' };
export const booleanShape: TypeShape = { kind: 'Boolean' };
export const unknownShape: TypeShape = { kind: 'Unknown' };
