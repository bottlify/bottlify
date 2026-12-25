/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Every live allocation of a process with the stack that made it, kept in a file another process
 * reads while this one is stopped (malloc-ledger.mjs). Preloaded into a WebKit whose own
 * allocator stands aside (Malloc=1), so all it holds is asked for here.
 *
 * An allocation of EVERY bytes or more is always written down; a smaller one by a draw over the
 * bytes asked for, and stands for size / (1 - exp(-size / EVERY)) bytes. Mappings are written
 * down whole. Stacks are walked by frame pointers, which Ubuntu 24.04 builds with.
 */

#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <malloc.h>
#include <math.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#define EVERY 65536
#define DEPTH 44
#define BUCKETS (1u << 17)
#define WAYS 16
#define STACKS (1u << 17)
#define MAPS (1u << 15)

/* The file's layout, which the reader knows by these numbers. */
struct Live { _Atomic uintptr_t at; uint64_t size; double stands; uint32_t stack; uint32_t ms; };
/* A stack is of one thread: the same calls on another have a row of their own. */
struct Stack { _Atomic uint64_t hash; uint64_t thread; uint64_t frames[DEPTH]; };
struct Map { _Atomic uintptr_t at; uint64_t size; uint32_t stack; uint32_t ms; };
struct Ledger {
    uint64_t magic, every, depth, buckets, ways, stacks, maps;
    /* Of what malloc's family gave and has not got back, exactly: usable bytes and pieces. */
    _Atomic int64_t usable, pieces;
    /* What there was no room for; not zero, and the reader refuses the figures. */
    _Atomic uint64_t lostLive, lostStacks, lostMaps;
    _Atomic uint64_t sampled;
    uint64_t pad[2];
    struct Live live[BUCKETS][WAYS];
    struct Stack stack[STACKS];
    struct Map map[MAPS];
};

static struct Ledger *_Atomic ledger;
static struct timespec begun;
static __thread int64_t left __attribute__((tls_model("initial-exec")));
static __thread uint64_t dice __attribute__((tls_model("initial-exec")));
static __thread uint64_t self __attribute__((tls_model("initial-exec")));
static __thread int inside __attribute__((tls_model("initial-exec")));
static __thread uintptr_t stackTop __attribute__((tls_model("initial-exec")));

extern void *__libc_malloc(size_t);
extern void *__libc_calloc(size_t, size_t);
extern void *__libc_realloc(void *, size_t);
extern void *__libc_memalign(size_t, size_t);
extern void __libc_free(void *);

static uint32_t now(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint32_t)((t.tv_sec - begun.tv_sec) * 1000 + (t.tv_nsec - begun.tv_nsec) / 1000000);
}

/* The bytes until the next draw, exponential, so that where a loop stands cannot hide from it. */
static int64_t draw(void)
{
    if (dice == 0)
        dice = (uint64_t)&dice ^ ((uint64_t)syscall(SYS_gettid) << 32) ^ 0x9E3779B97F4A7C15ull;
    dice ^= dice << 13; dice ^= dice >> 7; dice ^= dice << 17;
    double u = ((dice >> 11) + 1) / 9007199254740993.0;
    return (int64_t)(-log(u) * EVERY) + 1;
}

/* Where the main thread's stack begins (the dynamic loader's). */
extern void *__libc_stack_end;

/* No frame lies above it: another thread's own record stands at the top of its stack. The libc's
 * pthread_getattr_np is not asked: it allocates with a lock held, so when WebKit asks it, a call
 * of it from here waits for ever. */
static uintptr_t topOfStack(void)
{
    if (stackTop == 0)
        stackTop = syscall(SYS_gettid) == getpid() ? (uintptr_t)__libc_stack_end
            : (uintptr_t)pthread_self();
    return stackTop;
}

static uint32_t stackOf(struct Ledger *l, uintptr_t *frame)
{
    uint64_t frames[DEPTH];
    int n = 0;
    uintptr_t top = topOfStack();
    uintptr_t at = (uintptr_t)frame;
    while (n < DEPTH && at + 16 <= top && (at & 7) == 0)
    {
        uintptr_t *f = (uintptr_t *)at;
        if (f[1] < 4096)
            break;
        frames[n++] = f[1];
        if (f[0] <= at)
            break;
        at = f[0];
    }
    if (self == 0)
        self = (uint64_t)syscall(SYS_gettid);
    uint64_t hash = (1469598103934665603ull ^ self) * 1099511628211ull;
    for (int i = 0; i < n; i++)
        hash = (hash ^ frames[i]) * 1099511628211ull, hash ^= hash >> 29;
    hash |= 1;
    for (uint32_t k = 0; k < 64; k++)
    {
        uint32_t slot = ((uint32_t)(hash >> 8) + k) & (STACKS - 1);
        struct Stack *s = &l->stack[slot];
        uint64_t seen = atomic_load(&s->hash);
        if (seen == hash)
            return slot;
        if (seen == 0 && atomic_compare_exchange_strong(&s->hash, &seen, hash))
        {
            s->thread = self;
            memcpy(s->frames, frames, n * sizeof *frames);
            return slot;
        }
        if (seen == hash)
            return slot;
    }
    atomic_fetch_add(&l->lostStacks, 1);
    return 0xffffffff;
}

/* JavaScriptCore's record of a piece of machine code: 16 bytes, the piece's size at 4 and its
 * place at 8. Each is written down, with -1 for what it stands for: the pieces lie in a pool no
 * malloc gives, and by these the reader finds whose each is. The maker is found by its name or,
 * where it was inlined, in the function that lies just before it (2.52.6). */
static int isCodeHandle(uintptr_t *frame)
{
    static _Atomic uintptr_t maker;
    uintptr_t from = atomic_load_explicit(&maker, memory_order_relaxed);
    if (from == 0)
    {
        inside++;
        from = (uintptr_t)dlsym(RTLD_DEFAULT, "_ZN3JSC22ExecutableMemoryHandle10createImplEm");
        inside--;
        if (from == 0)
            return 0;
        atomic_store(&maker, from);
    }
    uintptr_t top = topOfStack();
    for (int i = 0; i < 10 && (uintptr_t)frame + 16 <= top; i++)
    {
        if (frame[1] - from + 896 < 896 + 96)
            return 1;
        if (frame[0] <= (uintptr_t)frame)
            return 0;
        frame = (uintptr_t *)frame[0];
    }
    return 0;
}

static uint32_t bucketOf(uintptr_t at) { return (uint32_t)((at >> 4) * 0x9E3779B97F4A7C15ull >> 47); }

static void made(void *p, size_t size, uintptr_t *frame)
{
    struct Ledger *l = atomic_load_explicit(&ledger, memory_order_acquire);
    if (l == 0 || p == 0)
        return;
    atomic_fetch_add_explicit(&l->usable, malloc_usable_size(p), memory_order_relaxed);
    atomic_fetch_add_explicit(&l->pieces, 1, memory_order_relaxed);
    double stands = size;
    if (size == 16 && !inside && isCodeHandle(frame))
        stands = -1;
    else if (size < EVERY)
    {
        if (dice == 0)
            left = draw();
        if ((left -= (int64_t)size) > 0)
            return;
        left = draw();
        stands = size == 0 ? 0 : size / -expm1(-(double)size / EVERY);
    }
    if (inside)
        return;
    inside = 1;
    atomic_fetch_add_explicit(&l->sampled, 1, memory_order_relaxed);
    struct Live *row = l->live[bucketOf((uintptr_t)p)];
    int i = 0;
    for (; i < WAYS; i++)
    {
        uintptr_t none = 0;
        /* Taken by a mark no pointer has, and by the pointer once the row is whole. */
        if (atomic_load(&row[i].at) == 0 && atomic_compare_exchange_strong(&row[i].at, &none, 1))
        {
            row[i].size = size;
            row[i].stands = stands;
            row[i].stack = stackOf(l, frame);
            row[i].ms = now();
            atomic_store(&row[i].at, (uintptr_t)p);
            break;
        }
    }
    if (i == WAYS)
        atomic_fetch_add(&l->lostLive, 1);
    inside = 0;
}

static void gone(void *p)
{
    struct Ledger *l = atomic_load_explicit(&ledger, memory_order_acquire);
    if (l == 0 || p == 0)
        return;
    atomic_fetch_sub_explicit(&l->usable, malloc_usable_size(p), memory_order_relaxed);
    atomic_fetch_sub_explicit(&l->pieces, 1, memory_order_relaxed);
    struct Live *row = l->live[bucketOf((uintptr_t)p)];
    for (int i = 0; i < WAYS; i++)
        if (atomic_load_explicit(&row[i].at, memory_order_relaxed) == (uintptr_t)p)
        {
            atomic_store(&row[i].at, 0);
            return;
        }
}

#define FRAME ((uintptr_t *)__builtin_frame_address(0))

void *malloc(size_t n) { void *p = __libc_malloc(n); made(p, n, FRAME); return p; }
void free(void *p) { gone(p); __libc_free(p); }
void *calloc(size_t a, size_t b) { void *p = __libc_calloc(a, b); made(p, a * b, FRAME); return p; }
void *memalign(size_t a, size_t n) { void *p = __libc_memalign(a, n); made(p, n, FRAME); return p; }
void *aligned_alloc(size_t a, size_t n) { void *p = __libc_memalign(a, n); made(p, n, FRAME); return p; }
void *valloc(size_t n) { void *p = __libc_memalign(4096, n); made(p, n, FRAME); return p; }

int posix_memalign(void **to, size_t a, size_t n)
{
    void *p = __libc_memalign(a, n);
    if (p == 0)
        return 12;
    made(p, n, FRAME);
    *to = p;
    return 0;
}

void *realloc(void *p, size_t n)
{
    /* Gone before it can be given to another thread; put back where it was not moved. */
    gone(p);
    void *q = __libc_realloc(p, n);
    if (q)
        made(q, n, FRAME);
    else if (p && n)
        made(p, malloc_usable_size(p), FRAME);
    return q;
}

/* The system call itself: the libc's own mappings, as its heaps and threads' stacks, come by
 * other names and are told apart by the reader, by what no line of the file covers. */
static void mapped(void *p, size_t size, uintptr_t *frame)
{
    struct Ledger *l = atomic_load(&ledger);
    if (l == 0 || p == MAP_FAILED || inside)
        return;
    inside = 1;
    int i = 0;
    for (; i < (int)MAPS; i++)
    {
        uintptr_t none = 0;
        struct Map *m = &l->map[i];
        if (atomic_load(&m->at) == 0 && atomic_compare_exchange_strong(&m->at, &none, 1))
        {
            m->size = size;
            m->stack = stackOf(l, frame);
            m->ms = now();
            atomic_store(&m->at, (uintptr_t)p);
            break;
        }
    }
    if (i == (int)MAPS)
        atomic_fetch_add(&l->lostMaps, 1);
    inside = 0;
}

static void unmapped(uintptr_t at, size_t size)
{
    struct Ledger *l = atomic_load(&ledger);
    if (l == 0)
        return;
    /* A part let go of leaves the line: what is resident is read from the kernel, not here. */
    for (uint32_t i = 0; i < MAPS; i++)
    {
        uintptr_t was = atomic_load(&l->map[i].at);
        if (was > 1 && was >= at && was + l->map[i].size <= at + size)
            atomic_store(&l->map[i].at, 0);
    }
}

void *mmap(void *at, size_t size, int prot, int flags, int fd, off_t offset)
{
    void *p = (void *)syscall(SYS_mmap, at, size, prot, flags, fd, offset);
    mapped(p, size, FRAME);
    return p;
}
void *mmap64(void *at, size_t size, int prot, int flags, int fd, off_t offset)
{
    void *p = (void *)syscall(SYS_mmap, at, size, prot, flags, fd, offset);
    mapped(p, size, FRAME);
    return p;
}
int munmap(void *at, size_t size) { unmapped((uintptr_t)at, size); return (int)syscall(SYS_munmap, at, size); }

__attribute__((constructor)) static void begin(void)
{
    const char *into = getenv("MALLOC_LEDGER");
    const char *only = getenv("MALLOC_LEDGER_ONLY");
    char name[512], comm[64] = "";
    int f = open("/proc/self/comm", O_RDONLY);
    if (f >= 0)
    {
        ssize_t n = read(f, comm, sizeof comm - 1);
        comm[n > 0 ? n - 1 : 0] = 0;
        close(f);
    }
    if (into == 0 || (only && strncmp(comm, only, 15) != 0))
        return;
    snprintf(name, sizeof name, "%s/ledger-%d", into, getpid());
    f = open(name, O_RDWR | O_CREAT | O_TRUNC, 0600);
    if (f < 0 || ftruncate(f, sizeof(struct Ledger)) != 0)
        return;
    struct Ledger *l = (void *)syscall(SYS_mmap, 0, sizeof *l, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    close(f);
    if (l == MAP_FAILED)
        return;
    clock_gettime(CLOCK_MONOTONIC, &begun);
    l->magic = 0x3152474445474c4dull;
    l->every = EVERY; l->depth = DEPTH; l->buckets = BUCKETS; l->ways = WAYS;
    l->stacks = STACKS; l->maps = MAPS;
    atomic_store(&ledger, l);
}
