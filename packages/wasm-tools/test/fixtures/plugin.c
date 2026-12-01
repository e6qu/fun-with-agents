// A small tool plugin for the tests, written against the plugin interface
// `fwa-plugin-1` (see ../../src/plugin/plugin.ts). Freestanding: no libc, no WASI.
// Rebuild with ./build.sh; the binary is committed so the tests need no compiler.

__attribute__((import_module("fwa"), import_name("size"))) int host_size(const char *path, int path_len);
__attribute__((import_module("fwa"), import_name("read"))) int host_read(const char *path, int path_len, int offset, char *dst, int dst_len);

extern unsigned char __heap_base;
static unsigned long top = 0;

static int pages(void) { return (int)__builtin_wasm_memory_size(0); }

__attribute__((export_name("fwa_alloc"))) char *fwa_alloc(int len) {
  if (top == 0) top = (unsigned long)&__heap_base;
  unsigned long start = (top + 7) & ~7ul;
  unsigned long end = start + (unsigned long)len;
  while (end > (unsigned long)pages() * 65536ul) {
    if (__builtin_wasm_memory_grow(0, 1) == (unsigned long)-1) return 0;
  }
  top = end;
  return (char *)start;
}

static int same(const char *a, int a_len, const char *b) {
  int i = 0;
  for (; i < a_len; i++) if (b[i] == 0 || a[i] != b[i]) return 0;
  return b[i] == 0;
}

// The text of a field, without escapes: enough for the tests.
static const char *field(const char *json, int len, const char *name, int *out_len) {
  int n = 0;
  while (name[n] != 0) n++;
  for (int i = 0; i + n + 4 <= len; i++) {
    if (json[i] != '"') continue;
    int j = 0;
    while (j < n && json[i + 1 + j] == name[j]) j++;
    if (j != n || json[i + 1 + n] != '"' || json[i + 2 + n] != ':') continue;
    int at = i + 3 + n;
    if (at < len && json[at] == '"') {
      int end = at + 1;
      while (end < len && json[end] != '"') end++;
      *out_len = end - at - 1;
      return json + at + 1;
    }
    int end = at;
    while (end < len && json[end] != ',' && json[end] != '}') end++;
    *out_len = end - at;
    return json + at;
  }
  *out_len = 0;
  return 0;
}

static int number(const char *text, int len) {
  int value = 0;
  for (int i = 0; i < len; i++) if (text[i] >= '0' && text[i] <= '9') value = value * 10 + (text[i] - '0');
  return value;
}

static char *put(char *at, const char *text) {
  while (*text != 0) *at++ = *text++;
  return at;
}

static char *put_int(char *at, int value) {
  char digits[12];
  int n = 0;
  unsigned int v = value < 0 ? (unsigned int)(-value) : (unsigned int)value;
  if (value < 0) *at++ = '-';
  do { digits[n++] = (char)('0' + v % 10); v /= 10; } while (v != 0);
  while (n > 0) *at++ = digits[--n];
  return at;
}

static unsigned int result[2];

static unsigned int *done(char *start, char *end) {
  result[0] = (unsigned int)(unsigned long)start;
  result[1] = (unsigned int)(end - start);
  return result;
}

__attribute__((export_name("fwa_call"))) unsigned int *fwa_call(const char *tool, int tool_len, const char *input, int input_len) {
  char *out = fwa_alloc(256);
  if (out == 0) return 0;
  char *at = out;

  if (same(tool, tool_len, "count_words")) {
    int len = 0;
    const char *text = field(input, input_len, "text", &len);
    if (text == 0) return 0;
    int words = 0, inside = 0;
    for (int i = 0; i < len; i++) {
      int space = text[i] == ' ';
      if (!space && !inside) words++;
      inside = !space;
    }
    at = put(at, "{\"words\":");
    at = put_int(at, words);
    at = put(at, "}");
    return done(out, at);
  }

  if (same(tool, tool_len, "file_sum")) {
    int len = 0;
    const char *path = field(input, input_len, "path", &len);
    if (path == 0) return 0;
    int size = host_size(path, len);
    int sum = 0;
    if (size >= 0) {
      char *chunk = fwa_alloc(64);
      if (chunk == 0) return 0;
      for (int offset = 0; offset < size;) {
        int got = host_read(path, len, offset, chunk, 64);
        if (got <= 0) break;
        for (int i = 0; i < got; i++) sum += (unsigned char)chunk[i];
        offset += got;
      }
    }
    at = put(at, "{\"size\":");
    at = put_int(at, size);
    at = put(at, ",\"sum\":");
    at = put_int(at, sum);
    at = put(at, "}");
    return done(out, at);
  }

  // Grows its memory a page at a time until the host's ceiling stops it.
  if (same(tool, tool_len, "grow")) {
    while (__builtin_wasm_memory_grow(0, 1) != (unsigned long)-1) {}
    at = put(at, "{\"pages\":");
    at = put_int(at, pages());
    at = put(at, "}");
    return done(out, at);
  }

  // Answers with a text of the length asked for.
  if (same(tool, tool_len, "repeat")) {
    int len = 0;
    const char *count = field(input, input_len, "bytes", &len);
    int bytes = count == 0 ? 0 : number(count, len);
    char *big = fwa_alloc(bytes + 2);
    if (big == 0) return 0;
    big[0] = '"';
    for (int i = 0; i < bytes; i++) big[1 + i] = 'x';
    big[1 + bytes] = '"';
    return done(big, big + bytes + 2);
  }

  if (same(tool, tool_len, "not_json")) {
    at = put(at, "certainly not JSON");
    return done(out, at);
  }

  if (same(tool, tool_len, "trap")) __builtin_trap();

  if (same(tool, tool_len, "spin")) {
    volatile int forever = 1;
    while (forever) {}
  }

  return 0;
}
