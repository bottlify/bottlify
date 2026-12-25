/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What JavaScript makes, with the stack that asked for it, kept in a file webkit-made.mjs reads.
 * JavaScriptCore tells its heap of each free list used up and of each large cell or buffer
 * (JSC::Heap::didAllocate); preloaded into WebKit, this stands before that function.
 */

#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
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

#define DEPTH 44
#define ROWS (1u << 22)
#define STACKS (1u << 20)
/* So many rows on, the ledger's pages leave the process: they stay in the file. WebKit throws its
 * code away as the tab passes a limit, which must not be passed for the ledger. */
#define LET_GO 2048

/* The file's layout, which the reader knows by these numbers. */
struct Row { uint64_t bytes, ns; uint32_t stack, thread; };
struct Stack { _Atomic uint64_t hash; uint64_t frames[DEPTH]; };
struct Ledger {
    uint64_t magic, rowsMost, stacksMost, depth;
    /* Rows asked for, past ROWS too; stacks there was no room for. */
    _Atomic uint64_t rows, lost;
    uint64_t pad[2];
    struct Row row[ROWS];
    struct Stack stack[STACKS];
};

static struct Ledger *ledger;
void *madeRest;
static __thread uintptr_t stackTop;
static __thread uint32_t thread;

static uintptr_t topOfStack(void)
{
    if (stackTop == 0)
    {
        pthread_attr_t attr;
        void *base = 0;
        size_t size = 0;
        stackTop = 1;
        thread = syscall(SYS_gettid);
        if (pthread_getattr_np(pthread_self(), &attr) == 0)
        {
            pthread_attr_getstack(&attr, &base, &size);
            pthread_attr_destroy(&attr);
            stackTop = (uintptr_t)base + size;
        }
    }
    return stackTop;
}

static uint32_t stackOf(const uint64_t *frames, int n)
{
    uint64_t hash = 1469598103934665603ull;
    for (int i = 0; i < n; i++)
        hash = (hash ^ frames[i]) * 1099511628211ull, hash ^= hash >> 29;
    hash |= 1;
    for (uint32_t k = 0; k < 64; k++)
    {
        uint32_t slot = ((uint32_t)(hash >> 8) + k) & (STACKS - 1);
        struct Stack *s = &ledger->stack[slot];
        uint64_t seen = atomic_load(&s->hash);
        if (seen == 0 && atomic_compare_exchange_strong(&s->hash, &seen, hash))
        {
            memcpy(s->frames, frames, n * sizeof *frames);
            return slot;
        }
        if (seen == hash)
            return slot;
    }
    atomic_fetch_add(&ledger->lost, 1);
    return 0xffffffff;
}

/* `caller`: where didAllocate returns to; `frame`: its caller's. */
void madeNote(uint64_t bytes, uint64_t caller, uintptr_t frame)
{
    if (ledger == 0 || bytes == 0)
        return;
    uint64_t frames[DEPTH] = { caller };
    int n = 1;
    uintptr_t top = topOfStack();
    while (n < DEPTH && frame + 16 <= top && (frame & 7) == 0)
    {
        uintptr_t *f = (uintptr_t *)frame;
        if (f[1] < 4096)
            break;
        frames[n++] = f[1];
        if (f[0] <= frame)
            break;
        frame = f[0];
    }
    uint32_t stack = stackOf(frames, n);
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    uint64_t at = atomic_fetch_add(&ledger->rows, 1);
    if (at < ROWS)
        ledger->row[at] = (struct Row){ bytes, t.tv_sec * 1000000000ull + t.tv_nsec, stack, thread };
    if (at % LET_GO == 0)
        madvise(ledger, sizeof *ledger, MADV_DONTNEED);
}

/* Entered in didAllocate(heap, bytes)'s place: notes, does what its first bytes did, goes on. */
__asm__(
    ".text\n.globl madeEntry\n.hidden madeEntry\nmadeEntry:\n"
    " push %rdi\n push %rsi\n sub $8, %rsp\n"
    " mov %rsi, %rdi\n mov 24(%rsp), %rsi\n mov %rbp, %rdx\n call madeNote@PLT\n"
    " add $8, %rsp\n pop %rsi\n pop %rdi\n"
    " push %rbp\n mov %rsp, %rbp\n push %r15\n push %r14\n push %rbx\n sub $0x28, %rsp\n"
    " mov madeRest@GOTPCREL(%rip), %rax\n jmp *(%rax)\n");
extern char madeEntry[] __attribute__((visibility("hidden")));

/* didAllocate's first bytes in 2.52.6 for x86-64: what `madeEntry` does in their place. */
static const unsigned char BEGINS[17] = { 0xf3, 0x0f, 0x1e, 0xfa, 0x55, 0x48, 0x89, 0xe5, 0x41, 0x57,
    0x41, 0x56, 0x53, 0x48, 0x83, 0xec, 0x28 };

__attribute__((constructor)) static void begin(void)
{
    const char *into = getenv("MADE_LEDGER");
    const char *only = getenv("MADE_LEDGER_ONLY");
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
    unsigned char *at = dlsym(RTLD_DEFAULT, "_ZN3JSC4Heap11didAllocateEm");
    /* No file: the reader says that this engine is not one it knows. */
    if (at == 0 || memcmp(at, BEGINS, sizeof BEGINS) != 0)
        return;
    snprintf(name, sizeof name, "%s/made-%d", into, getpid());
    f = open(name, O_RDWR | O_CREAT | O_TRUNC, 0600);
    if (f < 0 || ftruncate(f, sizeof(struct Ledger)) != 0)
        return;
    struct Ledger *l = mmap(0, sizeof *l, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    close(f);
    uintptr_t page = (uintptr_t)at & ~4095ul;
    if (l == MAP_FAILED || mprotect((void *)page, 8192, PROT_READ | PROT_WRITE | PROT_EXEC) != 0)
        return;
    l->magic = 0x3152474445444d4dull;
    l->rowsMost = ROWS; l->stacksMost = STACKS; l->depth = DEPTH;
    ledger = l;
    madeRest = at + sizeof BEGINS;
    unsigned char jump[12] = { 0x48, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xe0 };
    void *entry = madeEntry;
    memcpy(jump + 2, &entry, 8);
    memcpy(at, jump, sizeof jump);
    mprotect((void *)page, 8192, PROT_READ | PROT_EXEC);
}
