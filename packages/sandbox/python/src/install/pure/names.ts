// Package names as package indexes compare them (PEP 503). Pure.

/** Normalises a package name the way package indexes do: lower case, runs of `-`, `_`, `.` as one `-`. */
export function normalizePackageName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}
