// A test program for the WASI host: one small command per thing a tool does
// with its host. The first argument picks the command. It is written against
// libc, as the shipped tools are, except for the commands that pass the host a
// bad address, which call WASI directly.

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <wasi/api.h>

// WASI calls as the module sees them, for what libc's own wrappers cannot express: a path that is
// an address and a length with no string behind it, and a call libc no longer declares.
__attribute__((import_module("wasi_snapshot_preview1"), import_name("path_open")))
extern int32_t raw_path_open(int32_t, int32_t, uint32_t, uint32_t, int32_t, int64_t, int64_t, int32_t, uint32_t);
__attribute__((import_module("wasi_snapshot_preview1"), import_name("proc_raise"))) extern int32_t raw_proc_raise(int32_t);

static int fail(const char *what, const char *name) {
  fprintf(stderr, "%s %s: %s\n", what, name, strerror(errno));
  return 1;
}

static int cat(const char *name) {
  char buffer[4096];
  FILE *in = strcmp(name, "-") == 0 ? stdin : fopen(name, "rb");
  if (in == NULL) return fail("open", name);
  size_t got;
  while ((got = fread(buffer, 1, sizeof buffer, in)) > 0) fwrite(buffer, 1, got, stdout);
  if (ferror(in)) return fail("read", name);
  return 0;
}

static int list(const char *name) {
  DIR *dir = opendir(name);
  if (dir == NULL) return fail("opendir", name);
  struct dirent *entry;
  while ((entry = readdir(dir)) != NULL) printf("%s%s\n", entry->d_name, entry->d_type == DT_DIR ? "/" : "");
  closedir(dir);
  return 0;
}

// Reads a whole file with one read() into one buffer, to see that the host fills a large request.
static int slurp(const char *name) {
  struct stat st;
  if (stat(name, &st) != 0) return fail("stat", name);
  char *buffer = malloc((size_t)st.st_size + 1);
  if (buffer == NULL) return fail("malloc", name);
  int fd = open(name, O_RDONLY);
  if (fd < 0) return fail("open", name);
  ssize_t got = read(fd, buffer, (size_t)st.st_size + 1);
  if (got < 0) return fail("read", name);
  unsigned long sum = 0;
  for (ssize_t i = 0; i < got; i++) sum += (unsigned char)buffer[i];
  printf("%ld bytes, sum %lu\n", (long)got, sum);
  return 0;
}

// Writes `count` bytes with one write(), then reads the middle back through a seek.
static int big(const char *name, long count) {
  char *buffer = malloc((size_t)count);
  if (buffer == NULL) return fail("malloc", name);
  for (long i = 0; i < count; i++) buffer[i] = (char)('a' + i % 26);
  int fd = open(name, O_RDWR | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return fail("open", name);
  if (write(fd, buffer, (size_t)count) != count) return fail("write", name);
  char middle[5] = {0};
  if (lseek(fd, count / 2, SEEK_SET) != count / 2) return fail("lseek", name);
  if (read(fd, middle, 4) != 4) return fail("read", name);
  long end = (long)lseek(fd, 0, SEEK_END);
  long back = (long)lseek(fd, -3, SEEK_CUR);
  printf("end %ld, middle %s, tell %ld\n", end, middle, back);
  return close(fd);
}

static void report(const char *what, int result) {
  if (result == 0) printf("%s: done\n", what);
  else printf("%s: %s\n", what, strerror(errno));
}

int main(int argc, char **argv) {
  const char *command = argc > 1 ? argv[1] : "";
  const char *a = argc > 2 ? argv[2] : "";
  const char *b = argc > 3 ? argv[3] : "";

  if (strcmp(command, "args") == 0) {
    for (int i = 0; i < argc; i++) printf("%d=%s\n", i, argv[i]);
    const char *value = getenv("GREETING");
    printf("GREETING=%s\n", value == NULL ? "(unset)" : value);
    char cwd[256];
    printf("cwd=%s\n", getcwd(cwd, sizeof cwd) == NULL ? "(none)" : cwd);
    printf("tty=%d%d%d\n", isatty(0), isatty(1), isatty(2));
    return 0;
  }
  if (strcmp(command, "cat") == 0) return cat(a);
  if (strcmp(command, "ls") == 0) return list(a);
  if (strcmp(command, "slurp") == 0) return slurp(a);
  if (strcmp(command, "big") == 0) return big(a, atol(b));
  if (strcmp(command, "write") == 0 || strcmp(command, "append") == 0) {
    FILE *out = fopen(a, command[0] == 'w' ? "w" : "a");
    if (out == NULL) return fail("open", a);
    fputs(b, out);
    if (fclose(out) != 0) return fail("close", a);
    return 0;
  }
  if (strcmp(command, "update") == 0) {
    // Opens an existing file for writing without cutting it, as a database does.
    int fd = open(a, O_RDWR);
    if (fd < 0) return fail("open", a);
    if (write(fd, b, strlen(b)) < 0) return fail("write", a);
    return close(fd);
  }
  if (strcmp(command, "exclusive") == 0) {
    int fd = open(a, O_WRONLY | O_CREAT | O_EXCL, 0644);
    if (fd < 0) return fail("open", a);
    return close(fd);
  }
  if (strcmp(command, "stat") == 0) {
    struct stat st;
    if (stat(a, &st) != 0) return fail("stat", a);
    printf("%s %ld\n", S_ISDIR(st.st_mode) ? "directory" : S_ISREG(st.st_mode) ? "file" : S_ISCHR(st.st_mode) ? "device" : "other", (long)st.st_size);
    return 0;
  }
  if (strcmp(command, "mkdir") == 0) return mkdir(a, 0755) == 0 ? 0 : fail("mkdir", a);
  if (strcmp(command, "rmdir") == 0) return rmdir(a) == 0 ? 0 : fail("rmdir", a);
  if (strcmp(command, "unlink") == 0) return unlink(a) == 0 ? 0 : fail("unlink", a);
  if (strcmp(command, "rename") == 0) return rename(a, b) == 0 ? 0 : fail("rename", a);
  if (strcmp(command, "truncate") == 0) return truncate(a, atol(b)) == 0 ? 0 : fail("truncate", a);
  if (strcmp(command, "clock") == 0) {
    struct timespec first, second;
    clock_gettime(CLOCK_REALTIME, &first);
    clock_gettime(CLOCK_REALTIME, &second);
    long long before = (long long)first.tv_sec * 1000 + first.tv_nsec / 1000000;
    long long after = (long long)second.tv_sec * 1000 + second.tv_nsec / 1000000;
    printf("%lld %lld\n", before, after - before);
    return 0;
  }
  if (strcmp(command, "random") == 0) {
    unsigned char bytes[8];
    if (getentropy(bytes, sizeof bytes) != 0) return fail("getentropy", "");
    for (size_t i = 0; i < sizeof bytes; i++) printf("%02x", bytes[i]);
    printf("\n");
    return 0;
  }
  if (strcmp(command, "exit") == 0) {
    printf("leaving\n");
    exit(atoi(a));
  }
  // What a tool must be told is not there, and never told it worked.
  if (strcmp(command, "unsupported") == 0) {
    char target[64];
    __wasi_size_t n = 0;
    __wasi_event_t event;
    __wasi_subscription_t subscription = {.u = {.tag = __WASI_EVENTTYPE_CLOCK, .u = {.clock = {.id = __WASI_CLOCKID_MONOTONIC, .timeout = 1}}}};
    report("symlink", symlink("a", "link"));
    report("link", link(a, "hard"));
    report("readlink", readlink(a, target, sizeof target) < 0 ? -1 : 0);
    report("utimensat", utimensat(AT_FDCWD, a, NULL, 0));
    errno = __wasi_poll_oneoff(&subscription, &event, 1, &n);
    report("poll", errno == 0 ? 0 : -1);
    errno = __wasi_sock_shutdown(1, __WASI_SDFLAGS_RD);
    report("sock_shutdown", errno == 0 ? 0 : -1);
    errno = raw_proc_raise(15);
    report("raise", errno == 0 ? 0 : -1);
    errno = __wasi_fd_allocate(1, 0, 10);
    report("allocate", errno == 0 ? 0 : -1);
    return 0;
  }
  if (strcmp(command, "spin") == 0) {
    for (volatile unsigned long i = 0;; i++) {
    }
  }
  if (strcmp(command, "flood") == 0) {
    for (;;) puts("all work and no play makes a dull program");
  }
  // Takes memory until there is no more, then says how far it got.
  if (strcmp(command, "grow") == 0) {
    // The blocks are chained and walked afterwards, so the compiler cannot drop the allocations.
    long taken = 0;
    void **chain = NULL;
    for (;;) {
      void **block = malloc(1 << 20);
      if (block == NULL) break;
      memset(block, 1, 1 << 20);
      *block = chain;
      chain = block;
    }
    int failure = errno;
    for (void **block = chain; block != NULL; block = *block) taken++;
    errno = failure;
    printf("stopped after %ld MiB: %s\n", taken, strerror(errno));
    return 0;
  }
  // The hostile ones: an address or a length the module does not own.
  if (strcmp(command, "bad-iovec") == 0) {
    __wasi_size_t n = 0;
    return __wasi_fd_write(1, (const __wasi_ciovec_t *)0xfffffff0u, 1, &n);
  }
  if (strcmp(command, "bad-buffer") == 0) {
    __wasi_size_t n = 0;
    __wasi_ciovec_t vector = {.buf = (const uint8_t *)"x", .buf_len = 0x7fffffffu};
    return __wasi_fd_write(1, &vector, 1, &n);
  }
  if (strcmp(command, "bad-path") == 0) {
    __wasi_fd_t fd = 0;
    return raw_path_open(3, 0, 0xffff0000u, 0x10000u, 0, 0, 0, 0, (uint32_t)(uintptr_t)&fd);
  }
  if (strcmp(command, "bad-result") == 0) {
    __wasi_ciovec_t vector = {.buf = (const uint8_t *)"x", .buf_len = 1};
    return __wasi_fd_write(1, &vector, 1, (__wasi_size_t *)0xfffffffeu);
  }
  if (strcmp(command, "bad-read") == 0) {
    __wasi_size_t n = 0;
    __wasi_iovec_t vector = {.buf = (uint8_t *)0xfffffff0u, .buf_len = 64};
    return __wasi_fd_read(0, &vector, 1, &n);
  }
  if (strcmp(command, "trap") == 0) __builtin_trap();
  if (strcmp(command, "absolute") == 0) {
    // WASI paths are relative to a directory; libc strips the slash, a hostile module would not.
    __wasi_fd_t fd = 0;
    errno = raw_path_open(3, 0, (uint32_t)(uintptr_t)a, (uint32_t)strlen(a), 0, __WASI_RIGHTS_FD_READ, 0, 0, (uint32_t)(uintptr_t)&fd);
    report("open", errno == 0 ? 0 : -1);
    return 0;
  }
  fprintf(stderr, "unknown command %s\n", command);
  return 2;
}
