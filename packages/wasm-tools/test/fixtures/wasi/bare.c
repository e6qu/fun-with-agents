// Linked several wrong ways by build.sh, for the refusals. No libc.

#ifdef FOREIGN
__attribute__((import_module("env"), import_name("launch"))) extern int launch(int);
#endif
#ifdef WRONG_TYPE
// WASI defines fd_close as (i32) -> i32.
__attribute__((import_module("wasi_snapshot_preview1"), import_name("fd_close"))) extern long long fd_close(long long);
#endif

#ifndef NO_START
void _start(void) {
#ifdef FOREIGN
  launch(1);
#endif
#ifdef WRONG_TYPE
  fd_close(1);
#endif
}
#else
int unused(void) { return 1; }
#endif
