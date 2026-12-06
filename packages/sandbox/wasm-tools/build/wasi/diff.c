// diff for the WASI tools: compares two files line by line, or two directories.
// Written for this repository, under its MIT licence (LICENSE at the root).
//
//   diff [-u | -U n] [-r] [-q] [-N] a b
//
// - Output is the normal format by default, the unified one with -u or -U.
//   The `---` and `+++` lines carry the paths and no timestamp, so the same
//   files always give the same output.
// - -q says only whether files differ. -r goes into subdirectories, by name in
//   byte order. -N takes a file that is absent on one side as empty.
// - A file with a NUL byte in its first 4096 bytes is binary: only whether it
//   differs is said.
// - Exit status: 0 no difference, 1 some difference, 2 trouble.
//
// Which lines changed is worked out in four steps, described before
// find_changes: Myers' algorithm in linear space, then the runs of changes
// moved to where GNU diff puts them, so that ordinary output is the same as
// that of `diff` and `diff -u` from GNU diffutils.

#include <dirent.h>
#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

enum { SAME = 0, DIFFERENT = 1, TROUBLE = 2 };

/** Bytes read to tell a binary file: GNU diff's first block. */
#define BINARY_PROBE 4096

static int unified = 0;
static long context = 3;
static int recursive = 0;
static int brief = 0;
static int new_file = 0;
/** The options as given, each after a space, for the line `diff <options> a/f b/f`. */
static char *switches = NULL;

static _Noreturn void out_of_memory(void) {
  fputs("diff: memory exhausted\n", stderr);
  exit(TROUBLE);
}

static void *allocate(size_t count, size_t size) {
  void *p = calloc(count == 0 ? 1 : count, size == 0 ? 1 : size);
  if (p == NULL) out_of_memory();
  return p;
}

static int trouble(const char *path) {
  fprintf(stderr, "diff: %s: %s\n", path, strerror(errno));
  return TROUBLE;
}

// ---------------------------------------------------------------------------
// Files and lines
// ---------------------------------------------------------------------------

struct line {
  const char *text;
  size_t length; // with the newline, when there is one
};

struct file {
  const char *name;
  char *data;
  size_t size;
  struct line *lines;
  long count;
};

static int same_line(const struct line *a, const struct line *b) {
  return a->length == b->length && memcmp(a->text, b->text, a->length) == 0;
}

/** Reads the whole of PATH ("-" is standard input), or nothing if ABSENT. */
static int load(struct file *f, const char *path, int absent) {
  memset(f, 0, sizeof *f);
  f->name = path;
  if (absent) return SAME;
  int standard = strcmp(path, "-") == 0;
  FILE *in = standard ? stdin : fopen(path, "rb");
  if (in == NULL) return trouble(path);
  size_t capacity = 0;
  for (;;) {
    if (f->size == capacity) {
      capacity = capacity == 0 ? 65536 : capacity * 2;
      char *grown = realloc(f->data, capacity);
      if (grown == NULL) out_of_memory();
      f->data = grown;
    }
    size_t got = fread(f->data + f->size, 1, capacity - f->size, in);
    f->size += got;
    if (got == 0) break;
  }
  int failed = ferror(in);
  if (!standard) fclose(in);
  if (failed) return trouble(path);
  return SAME;
}

static void split_lines(struct file *f) {
  long count = 0;
  for (size_t i = 0; i < f->size; i++)
    if (f->data[i] == '\n') count++;
  if (f->size > 0 && f->data[f->size - 1] != '\n') count++;
  f->lines = allocate((size_t)count + 1, sizeof *f->lines);
  const char *start = f->data;
  const char *end = f->data + f->size;
  for (long i = 0; i < count; i++) {
    const char *newline = memchr(start, '\n', (size_t)(end - start));
    const char *next = newline == NULL ? end : newline + 1;
    f->lines[i].text = start;
    f->lines[i].length = (size_t)(next - start);
    start = next;
  }
  f->count = count;
}

static void unload(struct file *f) {
  free(f->data);
  free(f->lines);
  memset(f, 0, sizeof *f);
}

// ---------------------------------------------------------------------------
// Which lines changed
// ---------------------------------------------------------------------------
//
// 1. The lines both files begin with, and those both end with, are left out,
//    but for `context` lines of each (the "part" of each file compared), so
//    that the first and the last run of changes can still move into them.
// 2. Every line gets a number, the same for equal lines. A line of the part
//    that has no equal in the other file's part is a change whatever the
//    script, so it is marked at once and not given to the search. A line with
//    very many equals there (more than 5 in a part of under 256 lines; twice
//    that from 256, and twice again for every four times as many lines) is
//    left out of the search too, but only well inside a run of lines that are
//    changes for certain: see `settle`. In such a run the search would mostly
//    match it with a far one.
// 3. The search finds a shortest edit script between the lines given to it:
//    Myers, "An O(ND) difference algorithm and its variations" (1986),
//    section 4b. It searches from both ends at once and splits the problem
//    where the two meet, so it needs space linear in the lines. Past a bound
//    on the cost it splits where the forward search got furthest instead, and
//    the script is then short but not always shortest.
// 4. A run of changed lines can move along lines equal to its own without
//    changing what the script does. Each run is moved up, then down, as far
//    as it goes, taking in the runs it meets; then it is left beside a change
//    of the other file, the lowest one it passed, or else as low as it goes.
//
// GNU diff (analyze.c) takes the same four steps with the same rules, and
// they are taken here so that the output is the same as GNU's. The code is
// this repository's own.

/** One file as the comparison sees it. */
struct seq {
  long n;          // its lines
  long *number;    // per line; equal lines have equal numbers
  char *flags;     // per line, with a zero before the first and after the last
  char *mark;      // flags + 1: set when the line is deleted or inserted
  long *key;       // numbers of the lines given to the search
  long *at;        // and where they are in the file
  long given;      // how many
};

/** Numbers lines through a hash table that holds one line of each kind. */
struct numbering {
  const struct line **seen;
  long *number;
  size_t mask;
  long next;
};

static uint32_t hash_line(const struct line *l) {
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < l->length; i++) h = (h ^ (unsigned char)l->text[i]) * 16777619u;
  return h;
}

static long number_of(struct numbering *t, const struct line *l) {
  size_t slot = hash_line(l) & t->mask;
  for (; t->seen[slot] != NULL; slot = (slot + 1) & t->mask)
    if (same_line(t->seen[slot], l)) return t->number[slot];
  t->seen[slot] = l;
  t->number[slot] = t->next;
  return t->next++;
}

enum { KEEP = 0, CERTAIN = 1, MAYBE = 2 };

/** Step 2 for the end of a run: MAYBE lines are kept up to three CERTAIN lines in a row, or a CERTAIN line from the ninth on. */
static void keep_end(char *line, long length, long step) {
  long in_a_row = 0;
  for (long k = 0; k < length; k++, line += step) {
    if (*line == CERTAIN) {
      if (k >= 8 || ++in_a_row == 3) break;
      continue;
    }
    if (*line == MAYBE) *line = KEEP;
    in_a_row = 0;
  }
}

/** Step 2 for one run that starts and ends with a CERTAIN line and has no KEEP line. */
static void settle_run(char *run, long length) {
  long maybe = 0;
  for (long k = 0; k < length; k++)
    if (run[k] == MAYBE) maybe++;
  if (maybe * 4 > length) {
    // A quarter of the run or more: all of them are kept.
    for (long k = 0; k < length; k++)
      if (run[k] == MAYBE) run[k] = KEEP;
    return;
  }
  // So are those in a block of `block` or more in a row: 2 when the run has 16 lines or more, 3 from 64, 5 from 256, ...
  long block = 1;
  for (long q = length >> 2; (q >>= 2) > 0;) block *= 2;
  block++;
  for (long k = 0; k < length;) {
    long end = k;
    while (end < length && run[end] == MAYBE) end++;
    if (end - k >= block)
      for (long x = k; x < end; x++) run[x] = KEEP;
    k = end > k ? end : k + 1;
  }
  // And those near either end of the run.
  keep_end(run, length, 1);
  keep_end(run + length - 1, length, -1);
}

/** Step 2: decides which MAYBE lines are left out of the search (CERTAIN) and which are not (KEEP). */
static void settle(char *kind, long n) {
  for (long i = 0; i < n;) {
    if (kind[i] != CERTAIN) {
      kind[i++] = KEEP;
      continue;
    }
    // The run goes from this CERTAIN line to the last one before a KEEP line.
    long last = i, j = i;
    for (; j < n && kind[j] != KEEP; j++)
      if (kind[j] == CERTAIN) last = j;
    for (long k = last + 1; k < j; k++) kind[k] = KEEP;
    settle_run(kind + i, last + 1 - i);
    for (long k = i; k <= last; k++)
      if (kind[k] == MAYBE) kind[k] = CERTAIN;
    i = last + 1;
  }
}

/** The lines searched, from the start and from the end, and where results go. */
struct search {
  const long *a, *b;   // keys of the lines of each file given to the search
  const long *a_at, *b_at;
  char *a_mark, *b_mark;
  long *forward;       // per diagonal k = x - y: the furthest x the forward search reached
  long *backward;      // per diagonal: the least x the backward search reached
  long bound;          // the cost past which a split need not be on a shortest script
};

/** A point (x, y) where a shortest script from (x0, y0) to (x1, y1) passes, found from both ends. */
static void meet(struct search *s, long x0, long x1, long y0, long y1, long *x_meet, long *y_meet) {
  long *fw = s->forward, *bw = s->backward;
  const long low = x0 - y1, high = x1 - y0;  // the diagonals inside the box
  const long fk = x0 - y0, bk = x1 - y1;     // the diagonal each search starts on
  const int odd = ((fk - bk) % 2) != 0;      // whether the forward search is the one to find the meeting
  long f_low = fk, f_high = fk, b_low = bk, b_high = bk;
  fw[fk] = x0;
  bw[bk] = x1;
  for (long cost = 1;; cost++) {
    // One more edit forward: the diagonals reached widen by one on each side, inside the box.
    // A diagonal outside last round's reach counts as never reached.
    long lo = f_low > low ? f_low - 1 : f_low + 1;
    long hi = f_high < high ? f_high + 1 : f_high - 1;
    for (long k = hi; k >= lo; k -= 2) {
      long from_below = k - 1 >= f_low ? fw[k - 1] : -1; // a deletion from diagonal k - 1
      long from_above = k + 1 <= f_high ? fw[k + 1] : -1; // an insertion from diagonal k + 1
      long x = from_below < from_above ? from_above : from_below + 1;
      long y = x - k;
      while (x < x1 && y < y1 && s->a[x] == s->b[y]) x++, y++;
      fw[k] = x;
      if (odd && k >= b_low && k <= b_high && bw[k] <= x) {
        *x_meet = x;
        *y_meet = y;
        return;
      }
    }
    f_low = lo;
    f_high = hi;

    // One more edit backward, the same way from the other corner.
    lo = b_low > low ? b_low - 1 : b_low + 1;
    hi = b_high < high ? b_high + 1 : b_high - 1;
    for (long k = hi; k >= lo; k -= 2) {
      long from_below = k - 1 >= b_low ? bw[k - 1] : LONG_MAX;
      long from_above = k + 1 <= b_high ? bw[k + 1] : LONG_MAX;
      long x = from_below < from_above ? from_below : from_above - 1;
      long y = x - k;
      while (x > x0 && y > y0 && s->a[x - 1] == s->b[y - 1]) x--, y--;
      bw[k] = x;
      if (!odd && k >= f_low && k <= f_high && x <= fw[k]) {
        *x_meet = x;
        *y_meet = y;
        return;
      }
    }
    b_low = lo;
    b_high = hi;

    if (cost < s->bound) continue;
    // Too costly to finish: split where the forward search got furthest along.
    long best = -1;
    for (long k = f_high; k >= f_low; k -= 2) {
      long x = fw[k] < x1 ? fw[k] : x1;
      long y = x - k;
      if (y > y1) y = y1, x = y1 + k;
      if (x + y > best) best = x + y, *x_meet = x, *y_meet = y;
    }
    return;
  }
}

/** Marks what a shortest script from (x0, y0) to (x1, y1) deletes and inserts. */
static void search(struct search *s, long x0, long x1, long y0, long y1) {
  while (x0 < x1 && y0 < y1 && s->a[x0] == s->b[y0]) x0++, y0++;
  while (x0 < x1 && y0 < y1 && s->a[x1 - 1] == s->b[y1 - 1]) x1--, y1--;
  if (x0 == x1 || y0 == y1) {
    for (long x = x0; x < x1; x++) s->a_mark[s->a_at[x]] = 1;
    for (long y = y0; y < y1; y++) s->b_mark[s->b_at[y]] = 1;
    return;
  }
  long x, y;
  meet(s, x0, x1, y0, y1, &x, &y);
  if ((x == x0 && y == y0) || (x == x1 && y == y1)) {
    // Only the cost bound can split at a corner; take one step so that the search ends.
    if (x1 - x0 > y1 - y0) s->a_mark[s->a_at[x0++]] = 1;
    else s->b_mark[s->b_at[y0++]] = 1;
    search(s, x0, x1, y0, y1);
    return;
  }
  search(s, x0, x, y0, y);
  search(s, x, x1, y, y1);
}

/** Moves the runs of changed lines of F as step 4 says, inside its part [low, high). O's marks stay as they are. */
static void slide(struct seq *f, const struct seq *o, long low, long high) {
  // Between its unchanged lines number g - 1 and g (counting from 0), does O have a change?
  long gaps = 0;
  for (long i = 0; i < o->n; i++)
    if (!o->mark[i]) gaps++;
  char *other = allocate((size_t)gaps + 1, 1);
  long g = 0;
  for (long i = 0; i < o->n; i++) {
    if (o->mark[i]) other[g] = 1;
    else g++;
  }

  char *mark = f->mark;
  const long *number = f->number;
  g = 0;
  for (long i = 0; i < f->n;) {
    if (!mark[i]) {
      i++;
      g++;
      continue;
    }
    // The run [start, end), after the first g unchanged lines.
    long start = i, end = i;
    while (mark[end]) end++;
    long length, beside;
    do {
      length = end - start;
      while (start > low && number[start - 1] == number[end - 1]) {
        mark[--start] = 1;
        mark[--end] = 0;
        g--;
        while (mark[start - 1]) start--;
      }
      beside = other[g] ? end : -1;
      while (end < high && number[start] == number[end]) {
        mark[start++] = 0;
        mark[end++] = 1;
        g++;
        while (mark[end]) end++;
        if (other[g]) beside = end;
      }
    } while (length != end - start);
    while (beside >= 0 && end > beside) {
      mark[--start] = 1;
      mark[--end] = 0;
      g--;
    }
    i = end;
  }
  free(other);
}

/** One change: `deleted` lines of the first file from line0, replaced by `inserted` lines of the second from line1. */
struct change {
  long line0, line1;
  long deleted, inserted;
};

/** Finds the changes between two files that differ, in order. Returns how many. */
static long find_changes(const struct file *a, const struct file *b, long context_lines, struct change **result) {
  const struct file *files[2] = {a, b};
  struct seq seq[2];

  // Step 1: the part of each file is [head, count - tail).
  long shorter = a->count < b->count ? a->count : b->count;
  long head = 0, tail = 0;
  while (head < shorter && same_line(&a->lines[head], &b->lines[head])) head++;
  head = head > context_lines ? head - context_lines : 0;
  while (tail < shorter - head && same_line(&a->lines[a->count - 1 - tail], &b->lines[b->count - 1 - tail])) tail++;
  tail = tail > context_lines ? tail - context_lines : 0;

  // Step 2.
  struct numbering numbering;
  size_t slots = 16;
  while (slots < (size_t)(a->count + b->count) * 2) slots *= 2;
  numbering.seen = allocate(slots, sizeof *numbering.seen);
  numbering.number = allocate(slots, sizeof *numbering.number);
  numbering.mask = slots - 1;
  numbering.next = 1;
  for (int f = 0; f < 2; f++) {
    struct seq *s = &seq[f];
    s->n = files[f]->count;
    s->number = allocate((size_t)s->n, sizeof(long));
    for (long i = 0; i < s->n; i++) s->number[i] = number_of(&numbering, &files[f]->lines[i]);
    s->flags = allocate((size_t)s->n + 2, 1);
    s->mark = s->flags + 1;
  }
  free(numbering.seen);
  free(numbering.number);
  long *in_part[2];
  for (int f = 0; f < 2; f++) {
    in_part[f] = allocate((size_t)numbering.next, sizeof(long));
    for (long i = head; i < seq[f].n - tail; i++) in_part[f][seq[f].number[i]]++;
  }
  for (int f = 0; f < 2; f++) {
    struct seq *s = &seq[f];
    long part = s->n - head - tail;
    long many = 5;
    for (long q = part / 64; (q >>= 2) > 0;) many *= 2;
    char *kind = allocate((size_t)part, 1);
    for (long i = 0; i < part; i++) {
      long equals = in_part[1 - f][s->number[head + i]];
      kind[i] = equals == 0 ? CERTAIN : equals > many ? MAYBE : KEEP;
    }
    settle(kind, part);
    s->key = allocate((size_t)part, sizeof(long));
    s->at = allocate((size_t)part, sizeof(long));
    s->given = 0;
    for (long i = 0; i < part; i++) {
      if (kind[i] == CERTAIN) {
        s->mark[head + i] = 1;
      } else {
        s->key[s->given] = s->number[head + i];
        s->at[s->given++] = head + i;
      }
    }
    free(kind);
  }
  free(in_part[0]);
  free(in_part[1]);

  // Step 3.
  struct search s;
  long m = seq[0].given, n = seq[1].given;
  s.a = seq[0].key;
  s.b = seq[1].key;
  s.a_at = seq[0].at;
  s.b_at = seq[1].at;
  s.a_mark = seq[0].mark;
  s.b_mark = seq[1].mark;
  // Diagonals run from -n to m; one more on each side is read as never reached.
  long *forward = allocate((size_t)(m + n + 3), sizeof(long));
  long *backward = allocate((size_t)(m + n + 3), sizeof(long));
  s.forward = forward + n + 1;
  s.backward = backward + n + 1;
  // About the square root of the lines searched, and at least 4096 edits.
  s.bound = 4096;
  for (long r = 1; r * r < m + n; r++)
    if (r > s.bound) s.bound = r;
  search(&s, 0, m, 0, n);
  free(forward);
  free(backward);

  // Step 4.
  slide(&seq[0], &seq[1], head, seq[0].n - tail);
  slide(&seq[1], &seq[0], head, seq[1].n - tail);

  long count = 0, capacity = 16;
  struct change *changes = allocate((size_t)capacity, sizeof *changes);
  const char *m0 = seq[0].mark, *m1 = seq[1].mark;
  for (long i0 = 0, i1 = 0; i0 < seq[0].n || i1 < seq[1].n;) {
    if (!m0[i0] && !m1[i1]) {
      i0++;
      i1++;
      continue;
    }
    struct change c = {i0, i1, 0, 0};
    while (m0[i0]) i0++, c.deleted++;
    while (m1[i1]) i1++, c.inserted++;
    if (count == capacity) {
      capacity *= 2;
      changes = realloc(changes, (size_t)capacity * sizeof *changes);
      if (changes == NULL) out_of_memory();
    }
    changes[count++] = c;
  }
  for (int f = 0; f < 2; f++) {
    free(seq[f].number);
    free(seq[f].flags);
    free(seq[f].key);
    free(seq[f].at);
  }
  *result = changes;
  return count;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

static void print_line(const char *prefix, const struct line *l) {
  fputs(prefix, stdout);
  fwrite(l->text, 1, l->length, stdout);
  if (l->length == 0 || l->text[l->length - 1] != '\n') fputs("\n\\ No newline at end of file\n", stdout);
}

/** A range of lines first..last (from 0) as GNU diff writes it in a unified hunk header. */
static void print_unified_range(long first, long last) {
  long a = first + 1, b = last + 1;
  if (b < a) printf("%ld,0", b);
  else if (b == a) printf("%ld", b);
  else printf("%ld,%ld", a, b - a + 1);
}

static void print_unified(const struct file *a, const struct file *b, const struct change *changes, long count) {
  printf("--- %s\n+++ %s\n", a->name, b->name);
  for (long h = 0; h < count;) {
    long e = h;
    while (e + 1 < count && changes[e + 1].line0 - (changes[e].line0 + changes[e].deleted) < 2 * context + 1) e++;
    long first0 = changes[h].line0 - context, first1 = changes[h].line1 - context;
    if (first0 < 0) first0 = 0;
    if (first1 < 0) first1 = 0;
    long last0 = changes[e].line0 + changes[e].deleted - 1, last1 = changes[e].line1 + changes[e].inserted - 1;
    last0 = last0 < a->count - context ? last0 + context : a->count - 1;
    last1 = last1 < b->count - context ? last1 + context : b->count - 1;
    fputs("@@ -", stdout);
    print_unified_range(first0, last0);
    fputs(" +", stdout);
    print_unified_range(first1, last1);
    fputs(" @@\n", stdout);
    long i = first0, j = first1, next = h;
    while (i <= last0 || j <= last1) {
      if (next > e || i < changes[next].line0) {
        print_line(" ", &a->lines[i++]);
        j++;
      } else {
        for (long k = 0; k < changes[next].deleted; k++) print_line("-", &a->lines[i++]);
        for (long k = 0; k < changes[next].inserted; k++) print_line("+", &b->lines[j++]);
        next++;
      }
    }
    h = e + 1;
  }
}

/** A range of lines first..last (from 0) as the normal format writes it; an empty range is the line before it. */
static void print_normal_range(long first, long last) {
  if (last > first) printf("%ld,%ld", first + 1, last + 1);
  else printf("%ld", last + 1);
}

static void print_normal(const struct file *a, const struct file *b, const struct change *changes, long count) {
  for (long h = 0; h < count; h++) {
    const struct change *c = &changes[h];
    print_normal_range(c->line0, c->line0 + c->deleted - 1);
    putchar(c->deleted == 0 ? 'a' : c->inserted == 0 ? 'd' : 'c');
    print_normal_range(c->line1, c->line1 + c->inserted - 1);
    putchar('\n');
    for (long k = 0; k < c->deleted; k++) print_line("< ", &a->lines[c->line0 + k]);
    if (c->deleted > 0 && c->inserted > 0) fputs("---\n", stdout);
    for (long k = 0; k < c->inserted; k++) print_line("> ", &b->lines[c->line1 + k]);
  }
}

// ---------------------------------------------------------------------------
// Comparing files and directories
// ---------------------------------------------------------------------------

static int is_binary(const struct file *f) {
  return f->size > 0 && memchr(f->data, 0, f->size < BINARY_PROBE ? f->size : BINARY_PROBE) != NULL;
}

/** Compares two files, either of which may be absent (-N). Inside a directory, a difference is headed by the command. */
static int compare_files(const char *path0, const char *path1, int absent0, int absent1, int inside) {
  struct file a, b;
  int status = load(&a, path0, absent0);
  if (status == SAME) status = load(&b, path1, absent1);
  else memset(&b, 0, sizeof b);
  if (status != SAME) {
    unload(&a);
    unload(&b);
    return status;
  }
  if (a.size == b.size && (a.size == 0 || memcmp(a.data, b.data, a.size) == 0)) {
    status = SAME;
  } else if (brief) {
    printf("Files %s and %s differ\n", path0, path1);
    status = DIFFERENT;
  } else if (is_binary(&a) || is_binary(&b)) {
    printf("Binary files %s and %s differ\n", path0, path1);
    status = DIFFERENT;
  } else {
    split_lines(&a);
    split_lines(&b);
    struct change *changes;
    long count = find_changes(&a, &b, unified ? context : 0, &changes);
    if (count > 0) {
      if (inside) printf("diff%s %s %s\n", switches, path0, path1);
      if (unified) print_unified(&a, &b, changes, count);
      else print_normal(&a, &b, changes, count);
    }
    free(changes);
    status = count > 0 ? DIFFERENT : SAME;
  }
  unload(&a);
  unload(&b);
  return status;
}

static char *join(const char *directory, const char *name) {
  size_t length = strlen(directory);
  int slash = length > 0 && directory[length - 1] != '/';
  char *path = allocate(length + slash + strlen(name) + 1, 1);
  memcpy(path, directory, length);
  if (slash) path[length] = '/';
  strcpy(path + length + slash, name);
  return path;
}

static int by_name(const void *a, const void *b) {
  return strcmp(*(char *const *)a, *(char *const *)b);
}

/** The names in a directory but `.` and `..`, in byte order. An absent directory has none. */
static int list(const char *path, int absent, char ***names, size_t *count) {
  *names = NULL;
  *count = 0;
  if (absent) return SAME;
  DIR *dir = opendir(path);
  if (dir == NULL) return trouble(path);
  size_t capacity = 0;
  struct dirent *entry;
  errno = 0;
  while ((entry = readdir(dir)) != NULL) {
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    if (*count == capacity) {
      capacity = capacity == 0 ? 32 : capacity * 2;
      char **grown = realloc(*names, capacity * sizeof **names);
      if (grown == NULL) out_of_memory();
      *names = grown;
    }
    (*names)[(*count)++] = strdup(entry->d_name);
    if ((*names)[*count - 1] == NULL) out_of_memory();
    errno = 0;
  }
  int failed = errno != 0;
  closedir(dir);
  if (failed) return trouble(path);
  if (*count > 1) qsort(*names, *count, sizeof **names, by_name);
  return SAME;
}

static int compare_entries(const char *path0, const char *path1, int absent0, int absent1);

static int worst(int a, int b) {
  return a > b ? a : b;
}

static int compare_directories(const char *path0, const char *path1, int absent0, int absent1) {
  char **names[2];
  size_t counts[2];
  int status = list(path0, absent0, &names[0], &counts[0]);
  if (status == SAME) status = list(path1, absent1, &names[1], &counts[1]);
  else names[1] = NULL, counts[1] = 0;
  if (status != SAME) {
    for (int f = 0; f < 2; f++) {
      for (size_t i = 0; i < counts[f]; i++) free(names[f][i]);
      free(names[f]);
    }
    return status;
  }
  size_t i = 0, j = 0;
  while (i < counts[0] || j < counts[1]) {
    int order = i == counts[0] ? 1 : j == counts[1] ? -1 : strcmp(names[0][i], names[1][j]);
    const char *name = order <= 0 ? names[0][i] : names[1][j];
    if (order != 0 && !new_file) {
      printf("Only in %s: %s\n", order < 0 ? path0 : path1, name);
      status = worst(status, DIFFERENT);
    } else {
      char *child0 = join(path0, name);
      char *child1 = join(path1, name);
      status = worst(status, compare_entries(child0, child1, order > 0, order < 0));
      free(child0);
      free(child1);
    }
    if (order <= 0) i++;
    if (order >= 0) j++;
  }
  for (int f = 0; f < 2; f++) {
    for (size_t k = 0; k < counts[f]; k++) free(names[f][k]);
    free(names[f]);
  }
  return status;
}

static const char *kind(const struct stat *st) {
  if (S_ISDIR(st->st_mode)) return "directory";
  if (S_ISREG(st->st_mode)) return st->st_size == 0 ? "regular empty file" : "regular file";
  return "special file";
}

/** Two entries of directories being compared, either of which may be absent (-N). */
static int compare_entries(const char *path0, const char *path1, int absent0, int absent1) {
  struct stat st[2];
  if (!absent0 && stat(path0, &st[0]) != 0) return trouble(path0);
  if (!absent1 && stat(path1, &st[1]) != 0) return trouble(path1);
  int directory0 = !absent0 && S_ISDIR(st[0].st_mode);
  int directory1 = !absent1 && S_ISDIR(st[1].st_mode);
  if (directory0 || directory1) {
    if (!absent0 && !absent1 && directory0 != directory1) {
      printf("File %s is a %s while file %s is a %s\n", path0, kind(&st[0]), path1, kind(&st[1]));
      return DIFFERENT;
    }
    if (recursive) return compare_directories(path0, path1, absent0, absent1);
    if (absent0 || absent1) {
      const char *present = absent0 ? path1 : path0;
      const char *slash = strrchr(present, '/');
      printf("Only in %.*s: %s\n", (int)(slash - present), present, slash + 1);
      return DIFFERENT;
    }
    printf("Common subdirectories: %s and %s\n", path0, path1);
    return SAME;
  }
  return compare_files(path0, path1, absent0, absent1, 1);
}

static const char *base_name(const char *path) {
  size_t length = strlen(path);
  while (length > 1 && path[length - 1] == '/') length--;
  const char *start = path + length;
  while (start > path && start[-1] != '/') start--;
  static char name[4096];
  size_t n = (size_t)(path + length - start);
  if (n >= sizeof name) n = sizeof name - 1;
  memcpy(name, start, n);
  name[n] = '\0';
  return name;
}

/** The two operands: files, directories, or a file and the directory to look for it in. */
static int compare_operands(const char *path0, const char *path1) {
  struct stat st[2];
  const char *paths[2] = {path0, path1};
  int absent[2] = {0, 0};
  for (int f = 0; f < 2; f++) {
    if (strcmp(paths[f], "-") == 0) {
      memset(&st[f], 0, sizeof st[f]);
      st[f].st_mode = S_IFREG;
    } else if (stat(paths[f], &st[f]) != 0) {
      if (!(new_file && errno == ENOENT)) return trouble(paths[f]);
      absent[f] = 1;
    }
  }
  if (absent[0] && absent[1]) {
    errno = ENOENT;
    return trouble(path0);
  }
  int directory0 = !absent[0] && S_ISDIR(st[0].st_mode);
  int directory1 = !absent[1] && S_ISDIR(st[1].st_mode);
  if (directory0 && directory1) return compare_directories(path0, path1, 0, 0);
  if (directory0 != directory1 && !absent[0] && !absent[1]) {
    // `diff file dir` compares file with dir/file.
    const char *file = directory0 ? path1 : path0;
    if (strcmp(file, "-") == 0) {
      fprintf(stderr, "diff: cannot compare '-' to a directory\n");
      return TROUBLE;
    }
    char *inner = join(directory0 ? path0 : path1, base_name(file));
    int status = directory0 ? compare_operands(inner, path1) : compare_operands(path0, inner);
    free(inner);
    return status;
  }
  if (directory0 || directory1) return compare_directories(path0, path1, absent[0], absent[1]);
  return compare_files(path0, path1, absent[0], absent[1], 0);
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

static _Noreturn void usage(const char *problem, const char *what) {
  if (problem != NULL) fprintf(stderr, "diff: %s%s\n", problem, what);
  fputs("usage: diff [-u | -U n] [-r] [-q] [-N] file1 file2\n", stderr);
  exit(TROUBLE);
}

static void add_switch(const char *text) {
  size_t length = switches == NULL ? 0 : strlen(switches);
  char *grown = realloc(switches, length + 1 + strlen(text) + 1);
  if (grown == NULL) out_of_memory();
  grown[length] = ' ';
  strcpy(grown + length + 1, text);
  switches = grown;
}

static void set_context(const char *text) {
  char *end;
  errno = 0;
  long n = strtol(text, &end, 10);
  if (*text == '\0' || *end != '\0' || n < 0 || errno != 0) {
    fprintf(stderr, "diff: invalid context length '%s'\n", text);
    exit(TROUBLE);
  }
  context = n;
  unified = 1;
}

int main(int argc, char **argv) {
  const char *operands[2];
  int count = 0;
  int options_done = 0;
  switches = allocate(1, 1);
  for (int i = 1; i < argc; i++) {
    const char *arg = argv[i];
    if (options_done || arg[0] != '-' || arg[1] == '\0') {
      if (count == 2) usage("extra operand ", arg);
      operands[count++] = arg;
      continue;
    }
    if (strcmp(arg, "--") == 0) {
      options_done = 1;
      continue;
    }
    add_switch(arg);
    if (arg[1] == '-') {
      if (strcmp(arg, "--unified") == 0) unified = 1;
      else if (strncmp(arg, "--unified=", 10) == 0) set_context(arg + 10);
      else if (strcmp(arg, "--recursive") == 0) recursive = 1;
      else if (strcmp(arg, "--brief") == 0) brief = 1;
      else if (strcmp(arg, "--new-file") == 0) new_file = 1;
      else if (strcmp(arg, "--normal") == 0) unified = 0;
      else if (strcmp(arg, "--help") == 0) {
        fputs("usage: diff [-u | -U n] [-r] [-q] [-N] file1 file2\n", stdout);
        return SAME;
      } else usage("unrecognized option ", arg);
      continue;
    }
    for (const char *c = arg + 1; *c != '\0'; c++) {
      if (*c == 'u') unified = 1;
      else if (*c == 'r') recursive = 1;
      else if (*c == 'q') brief = 1;
      else if (*c == 'N') new_file = 1;
      else if (*c == 'U') {
        if (c[1] != '\0') set_context(c + 1);
        else if (i + 1 < argc) {
          add_switch(argv[++i]);
          set_context(argv[i]);
        } else usage("option requires an argument -- ", "U");
        break;
      } else {
        char option[2] = {*c, '\0'};
        usage("invalid option -- ", option);
      }
    }
  }
  if (count < 2) usage(count == 0 ? "missing operand" : "missing operand after ", count == 0 ? "" : operands[0]);

  static char buffer[65536];
  setvbuf(stdout, buffer, _IOFBF, sizeof buffer);
  int status = compare_operands(operands[0], operands[1]);
  if (fflush(stdout) != 0 || ferror(stdout)) {
    fprintf(stderr, "diff: write error: %s\n", strerror(errno));
    return TROUBLE;
  }
  return status;
}
