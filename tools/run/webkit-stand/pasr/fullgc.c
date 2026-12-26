/* A diagnosis only: every JavaScript heap of a WebKit 2.52.6 tab told that its next collection is a full one and due now. PID stands still while it is told.
   Heap = VM + 0xf8; m_sizeAfterLastCollect +0x40, m_maxHeapSize +0x98, m_shouldDoFullCollection +0xc2. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char** argv) {
    int pid = atoi(argv[1]); kill(pid, SIGSTOP); usleep(50000); char p[64], line[4096]; snprintf(p, 64, "/proc/%d/mem", pid); int mem = open(p, O_RDWR); snprintf(p, 64, "/proc/%d/pagemap", pid); int pm = open(p, O_RDONLY); snprintf(p, 64, "/proc/%d/maps", pid); FILE* f = fopen(p, "r");
    uint64_t vm[64]; int count[64], n = 0; while (fgets(line, sizeof line, f)) { uintptr_t a, b; char how[8]; unsigned long ino; if (sscanf(line, "%lx-%lx %7s %*s %*s %lu", &a, &b, how, &ino) != 4 || ino || strncmp(how, "rw-", 3)) continue;
        for (uintptr_t at = (a + 16383) & ~16383ull; at + 16384 <= b; at += 16384) { uint64_t e; if (pread(pm, &e, 8, at / 4096 * 8) != 8 || !(e >> 63)) { continue; } uint64_t w[5]; if (pread(mem, w, 40, at) != 40) continue; uint32_t* h = (uint32_t*)w; if (w[0] > 1ull << 46 && w[0] % 8 == 0 && w[1] > 1ull << 46 && w[1] < 1ull << 47 && w[1] % 16 == 0 && h[7] >> 25 == 0x7f && h[8] > 0 && h[8] < 1u << 20) { int k = 0; while (k < n && vm[k] != w[1]) k++; if (k == n && n < 64) { vm[n] = w[1]; count[n++] = 0; } count[k]++; } } }
    for (int k = 0; k < n; k++) if (count[k] >= 20) { uint64_t heap = vm[k] + 0xf8, after = 0, most = 0; uint8_t one = 1, was = 9; pread(mem, &after, 8, heap + 0x40); pread(mem, &most, 8, heap + 0x98); pread(mem, &was, 1, heap + 0xc2); if (was > 1 || most < after || most > 1ull << 40) { printf("%lx not as expected: %lu %lu %u\n", heap, after, most, was); continue; } uint64_t due = after + 1; pwrite(mem, &due, 8, heap + 0x98); pwrite(mem, &one, 1, heap + 0xc2); printf("%lx blocks %d, after the last %lu MB, due had been %lu MB\n", heap, count[k], after >> 20, most >> 20); }
    kill(pid, SIGCONT); return 0; }
