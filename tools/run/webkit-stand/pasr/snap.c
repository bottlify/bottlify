/* The resident pages of a stopped process that no file gives and that can be written, but the largest range (the bottle) and what runs as code:
   OUT.pages their bytes, OUT.index rows of two: address, bytes. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char** argv) {
    char p[256], line[4096]; snprintf(p, 256, "/proc/%s/smaps", argv[1]); FILE* f = fopen(p, "r"); static struct { uintptr_t a, b; char how[8]; char file[256]; long rss; } m[200000]; int n = 0;
    while (fgets(line, sizeof line, f)) { uintptr_t a, b; char how[8]; if (sscanf(line, "%lx-%lx %7s", &a, &b, how) == 3 && line[0] != 'V') { m[n].a = a; m[n].b = b; strcpy(m[n].how, how); m[n].file[0] = 0; sscanf(line, "%*s %*s %*s %*s %*s %255[^\n]", m[n].file); n++; } else if (!strncmp(line, "Rss:", 4)) m[n - 1].rss = atol(line + 4); }
    int big = -1; for (int i = 0; i < n; i++) if (!m[i].file[0] && m[i].how[1] == 'w' && m[i].how[2] != 'x' && (big < 0 || m[i].rss > m[big].rss)) big = i;
    int skip = argc > 3; snprintf(p, 256, "/proc/%s/mem", argv[1]); int mem = open(p, O_RDONLY); snprintf(p, 256, "/proc/%s/pagemap", argv[1]); int pm = open(p, O_RDONLY);
    snprintf(p, 256, "%s.pages", argv[2]); FILE* out = fopen(p, "wb"); snprintf(p, 256, "%s.index", argv[2]); FILE* ix = fopen(p, "wb"); static char buf[1 << 20]; uint64_t total = 0;
    for (int i = 0; i < n; i++) { if (m[i].how[0] != 'r' || m[i].how[1] != 'w' || m[i].how[2] == 'x' || (skip && i == big) || (m[i].file[0] == '/' && !strstr(m[i].file, ".so"))) continue; if (!m[i].rss) continue;
        uint64_t from = 0, run = 0; for (uintptr_t at = m[i].a; at < m[i].b;) { size_t want = (m[i].b - at) / 4096; if (want > 65536) want = 65536; static uint64_t e[65536]; if (pread(pm, e, want * 8, at / 4096 * 8) != (ssize_t)want * 8) { perror("pagemap"); return 1; }
            for (size_t k = 0; k <= want; k++) { int there = k < want && (e[k] >> 63 & 1); uintptr_t page = at + k * 4096; if (there) { if (!run) from = page; run += 4096; } if (run && (!there || run >= sizeof buf)) { ssize_t got = pread(mem, buf, run, from); if (got == (ssize_t)run) { fwrite(buf, 1, run, out); uint64_t r[2] = { from, run }; fwrite(r, 8, 2, ix); total += run; } run = 0; } }
            at += want * 4096; } }
    fclose(out); fclose(ix); printf("pages %.1f MB%s\n", total / 1048576.0, skip ? ", the bottle left out" : ""); return 0; }
