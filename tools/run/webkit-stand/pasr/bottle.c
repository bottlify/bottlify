/* The bottle of a stopped tab: its bytes to OUT. Prints its address and length. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int c, char** v) { char p[64], l[4096]; snprintf(p, 64, "/proc/%s/smaps", v[1]); FILE* f = fopen(p, "r"); uintptr_t a = 0, b = 0, A = 0, B = 0; long most = 0; int ok = 0; while (fgets(l, sizeof l, f)) { char how[8]; unsigned long ino; if (sscanf(l, "%lx-%lx %7s %*s %*s %lu", &a, &b, how, &ino) == 4) ok = !ino && !strncmp(how, "rw-", 3); else if (ok && !strncmp(l, "Rss:", 4) && atol(l + 4) > most) { most = atol(l + 4); A = a; B = b; } }
 snprintf(p, 64, "/proc/%s/mem", v[1]); int m = open(p, O_RDONLY); if (c > 2) { FILE* o = fopen(v[2], "wb"); static char buf[1 << 20]; for (uintptr_t x = A; x < B; x += sizeof buf) { size_t n = B - x < sizeof buf ? B - x : sizeof buf; ssize_t g = pread(m, buf, n, x); if (g != (ssize_t)n) memset(buf, 0, n); fwrite(buf, 1, n, o); } fclose(o); } printf("%lx %lx\n", A, B); return 0; }
