/* Every piece libpas has given out in a stopped process of the same JavaScriptCore, by libpas's own
   enumerator, read from /proc/PID/mem: address, size and kind (0 its own, 1 room for objects, 2 an object). */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <link.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
typedef void* (*reader_t)(void*, void*, size_t, void*);
typedef void (*recorder_t)(void*, void*, size_t, int, void*);
static uintptr_t local_base, remote_base, lib_from, lib_to; static int mem; static FILE* out;
static struct { uintptr_t at; size_t size; } own[3]; static uint64_t counts[3], bytes[3]; static uint64_t reads, failed;
static char* rooms[64]; static size_t room_size[64]; static int turn;
static void* reader(void* e, void* address, size_t size, void* arg) {
    uintptr_t at = (uintptr_t)address; (void)e; (void)arg;
    for (int i = 0; i < 3; i++) if (at >= own[i].at && at + size <= own[i].at + own[i].size) return address;
    turn = (turn + 1) % 64;
    if (room_size[turn] < size) { free(rooms[turn]); room_size[turn] = size + 4096; rooms[turn] = malloc(room_size[turn]); }
    size_t done = 0; while (done < size) { ssize_t n = pread(mem, rooms[turn] + done, size - done, at + done); if (n <= 0) { failed++; fprintf(stderr, "no memory at %lx, %zu bytes\n", at + done, size - done); return NULL; } done += n; }
    reads++; return rooms[turn];
}
static void recorder(void* e, void* address, size_t size, int kind, void* arg) { (void)e; (void)arg; counts[kind]++; bytes[kind] += size; uint64_t row[3] = { (uint64_t)address, size, kind }; fwrite(row, 8, 3, out); }
static uintptr_t base_in(const char* maps, const char* name, uintptr_t* end) { FILE* f = fopen(maps, "r"); char line[4096]; uintptr_t base = 0; while (fgets(line, sizeof line, f)) { uintptr_t a, b, off; if (sscanf(line, "%lx-%lx %*s %lx", &a, &b, &off) != 3) continue; if (strstr(line, name)) { if (!base) base = a - off; *end = b; } } fclose(f); return base; }
/* The library's end, its zeros included, which no file's name stands beside. */
static int end_of(struct dl_phdr_info* i, size_t n, void* arg) { (void)n; (void)arg; if (i->dlpi_addr == local_base) for (int k = 0; k < i->dlpi_phnum; k++) if (i->dlpi_phdr[k].p_type == PT_LOAD && local_base + i->dlpi_phdr[k].p_vaddr + i->dlpi_phdr[k].p_memsz > lib_to) lib_to = local_base + i->dlpi_phdr[k].p_vaddr + i->dlpi_phdr[k].p_memsz; return 0; }
int main(int argc, char** argv) {
    if (argc != 10) { fprintf(stderr, "pasread PID OUT LIB root_create enumerator_create enumerate_all root_size fast_malloc heap_lock\n"); return 2; }
    char path[64]; snprintf(path, sizeof path, "/proc/%s/mem", argv[1]); mem = open(path, O_RDONLY); if (mem < 0) { perror(path); return 1; }
    void* lib = dlopen(argv[3], RTLD_NOW); if (!lib) { fprintf(stderr, "%s\n", dlerror()); return 1; }
    const char* leaf = strrchr(argv[3], '/') + 1; uintptr_t end; local_base = base_in("/proc/self/maps", leaf, &lib_to); lib_from = local_base; dl_iterate_phdr(end_of, 0);
    snprintf(path, sizeof path, "/proc/%s/maps", argv[1]); remote_base = base_in(path, leaf, &end); if (!remote_base || !local_base) { fprintf(stderr, "the library is not there\n"); return 1; }
#define FN(i) (local_base + strtoull(argv[i], 0, 16))
    ((void* (*)(size_t))FN(8))(64);
    /* libpas's own lock in this process, held as its root is made: its allocator asks for that. */
    volatile unsigned char* lock = (void*)FN(9); __atomic_store_n(lock, 1, __ATOMIC_SEQ_CST);
    uint64_t* root = ((uint64_t* (*)(void))FN(4))(); __atomic_store_n(lock, 0, __ATOMIC_SEQ_CST); size_t root_size = strtoull(argv[7], 0, 10); fprintf(stderr, "root magic %lx\n", root[0]);
    uintptr_t delta = remote_base - local_base; own[0].at = (uintptr_t)root; own[0].size = root_size;
    /* pas_root's lists: static_heaps, a count after it, and heap_configs, the same. */
    static const int lists[2] = { 12, 21 };
    for (int k = 0; k < 2; k++) { uint64_t* list = (uint64_t*)root[lists[k]]; uint32_t n = (uint32_t)root[lists[k] + 1]; own[k + 1].at = (uintptr_t)list; own[k + 1].size = n * 8; for (uint32_t i = 0; i < n; i++) if (list[i] >= lib_from && list[i] < lib_to) list[i] += delta; fprintf(stderr, "list of %u\n", n); }
    for (size_t i = 0; i < root_size / 8; i++) if (root[i] >= lib_from && root[i] < lib_to) root[i] += delta;
    out = fopen(argv[2], "wb");
    void* e = ((void* (*)(void*, reader_t, void*, recorder_t, void*, int, int, int))FN(5))(root, reader, 0, recorder, 0, 1, 1, 1);
    if (!e) { fprintf(stderr, "no enumerator\n"); return 1; }
    /* It looks for the list of static heaps in the process's compact heap: laid at the end of its copy here. */
    { uint64_t* f = e; uint64_t* r = (uint64_t*)f[4]; uint32_t n = (uint32_t)r[13]; memcpy((void*)(f[6] + f[7] - 8 * n), (void*)own[1].at, 8 * n); r[12] = f[5] + f[7] - 8 * n; }
    int ok = ((_Bool (*)(void*))FN(6))(e); fclose(out);
    printf("%s; reads %lu, failed %lu | its own %lu, %.1f MB | room %lu, %.1f MB | objects %lu, %.1f MB\n", ok ? "whole" : "NOT WHOLE", reads, failed, counts[0], bytes[0] / 1048576.0, counts[1], bytes[1] / 1048576.0, counts[2], bytes[2] / 1048576.0);
    _exit(ok ? 0 : 1);
}
