// Linked into every WASI tool. wasi-libc starts a program in `/` and does not
// read PWD, so a relative path would be resolved against the root whatever
// directory the caller is in. The host passes the caller's directory as PWD;
// this enters it before main() runs.

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((constructor)) static void fwa_enter_working_directory(void) {
  const char *pwd = getenv("PWD");
  if (pwd == NULL) return;
  if (chdir(pwd) != 0) {
    fprintf(stderr, "cannot enter the working directory %s: %s\n", pwd, strerror(errno));
    _Exit(126);
  }
}
