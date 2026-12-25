/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A QEMU TCG plugin for the counting stands (qemu-count.mjs): counts the instructions every guest
 * thread executes, by the symbol of a block's first instruction - V8's "builtins" (`Builtins_*`),
 * "compile" (its optimising compilers, the deoptimiser and their zones), "gc" (the collector) and
 * "other" (the rest of node). A compiler's call into a common routine counts as "other": the
 * split is by where the code is, not by who called it. Code with no symbol - what V8 made at run
 * time, its builtins where it copied them, a stripped library - is counted by its address, for
 * qemu-count.mjs to name by V8's own list. At every fdatasync the guest makes (the measured
 * program's mark) the totals are printed, and to the file COUNT_BLOCKS names, if it is given, a
 * line a block that ran since the mark before - the mark, its address, its instructions since and
 * how many it has, and with COUNT_TEXT set its machine code in hex - and a line `end` with the
 * mark, so that a file cut short is seen.
 *
 * COUNT_CACHES names a file for a model of a processor's caches: each thread has its own first
 * and second level, translation buffers and jump targets, the least lately used let go. Nothing
 * is fetched ahead and no time is reckoned: these are misses, not cycles. At a mark, a line a
 * block that ran since the mark before - the mark, its address, its bytes, how often it ran, its
 * kind ("-" with no symbol), and its misses in the order of `Miss` - and a line `end`.
 *
 *     gcc -shared -fPIC -O2 $(pkg-config --cflags glib-2.0) -I<qemu>/include/qemu count.c -o count.so
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <glib.h>
#include "qemu-plugin.h"

QEMU_PLUGIN_EXPORT int qemu_plugin_version = QEMU_PLUGIN_VERSION;

enum { BUILTINS, COMPILE, GC, OTHER, KINDS };
static uint64_t totals[KINDS];
static GMutex lock;
static int marks;

/* What a block missed: code in the first level, in the second, the page of its code, where its
 * jump went; data in the first level, in the second, its page. */
enum Miss { CODE1, CODE2, CODE_PAGE, TARGET, DATA1, DATA2, DATA_PAGE, MISSES };
static const char *const KIND_NAMES[] = { "builtins", "compile", "gc", "other", "-" };

/* Sets of tags, a power of two of them, the latest used first in each. */
typedef struct { unsigned sets; unsigned ways; uint64_t *tags; } Cache;
typedef struct { Cache code, data, second, codePages, dataPages, pages, targets; uint64_t end; } Core;
#define THREADS 256
static Core *cores[THREADS];
static FILE *caches;
static unsigned secondKb = 1024;

typedef struct { uint64_t at, bytes, runs, told, missed[MISSES], missedTold[MISSES]; int kind; } Placed;
static GPtrArray *placed;

static Cache cache_of(unsigned entries, unsigned ways)
{
    Cache made = { entries / ways, ways, g_new0(uint64_t, entries) };
    return made;
}

/* Whether `key` was not there; it is now. */
static int missed(Cache *cache, uint64_t key)
{
    uint64_t *set = cache->tags + (key & (cache->sets - 1)) * cache->ways;
    uint64_t tag = key + 1;
    if (set[0] == tag)
    {
        return 0;
    }
    unsigned at = 0;
    while (at < cache->ways - 1 && set[at] != tag)
    {
        at++;
    }
    int miss = set[at] != tag;
    memmove(set + 1, set, at * sizeof(*set));
    set[0] = tag;
    return miss;
}

/* A Cascade Lake core, but for the second level's size. */
static Core *core_of(unsigned cpu)
{
    Core *core = cores[cpu % THREADS];
    if (!core)
    {
        core = g_new0(Core, 1);
        core->code = cache_of(512, 8);
        core->data = cache_of(512, 8);
        core->second = cache_of(secondKb * 16, 16);
        core->codePages = cache_of(128, 8);
        core->dataPages = cache_of(64, 4);
        core->pages = cache_of(1536, 12);
        core->targets = cache_of(4096, 4);
        cores[cpu % THREADS] = core;
    }
    return core;
}

/* A jump by where it is and where it goes, spread over the sets: code lies at even places. */
static uint64_t jump_key(uint64_t from, uint64_t to)
{
    uint64_t key = (from * 0x9e3779b97f4a7c15u ^ to) * 0xbf58476d1ce4e5b9u;
    return (key ^ key >> 32) >> 1;
}

static void miss_of(Placed *block, enum Miss what)
{
    __atomic_fetch_add(&block->missed[what], 1, __ATOMIC_RELAXED);
}

static void fetched(unsigned int cpu, void *data)
{
    Placed *block = data;
    Core *core = core_of(cpu);
    __atomic_fetch_add(&block->runs, 1, __ATOMIC_RELAXED);
    if (core->end != block->at && missed(&core->targets, jump_key(core->end, block->at)))
    {
        miss_of(block, TARGET);
    }
    core->end = block->at + block->bytes;
    for (uint64_t line = block->at >> 6; line <= (core->end - 1) >> 6; line++)
    {
        if (missed(&core->code, line))
        {
            miss_of(block, CODE1);
            if (missed(&core->second, line))
            {
                miss_of(block, CODE2);
            }
        }
    }
    for (uint64_t page = block->at >> 12; page <= (core->end - 1) >> 12; page++)
    {
        if (missed(&core->codePages, page) && missed(&core->pages, page))
        {
            miss_of(block, CODE_PAGE);
        }
    }
}

static void touched(unsigned int cpu, qemu_plugin_meminfo_t info, uint64_t at, void *data)
{
    Core *core = core_of(cpu);
    if (missed(&core->data, at >> 6))
    {
        miss_of(data, DATA1);
        if (missed(&core->second, at >> 6))
        {
            miss_of(data, DATA2);
        }
    }
    if (missed(&core->dataPages, at >> 12) && missed(&core->pages, at >> 12))
    {
        miss_of(data, DATA_PAGE);
    }
}

static void place(struct qemu_plugin_tb *tb, int kind)
{
    size_t count = qemu_plugin_tb_n_insns(tb);
    struct qemu_plugin_insn *last = qemu_plugin_tb_get_insn(tb, count - 1);
    Placed *block = g_new0(Placed, 1);
    block->at = qemu_plugin_tb_vaddr(tb);
    block->bytes = qemu_plugin_insn_vaddr(last) + qemu_plugin_insn_size(last) - block->at;
    block->kind = kind;
    g_mutex_lock(&lock);
    g_ptr_array_add(placed, block);
    g_mutex_unlock(&lock);
    qemu_plugin_register_vcpu_tb_exec_cb(tb, fetched, QEMU_PLUGIN_CB_NO_REGS, block);
    for (size_t i = 0; i < count; i++)
    {
        qemu_plugin_register_vcpu_mem_cb(qemu_plugin_tb_get_insn(tb, i), touched,
            QEMU_PLUGIN_CB_NO_REGS, QEMU_PLUGIN_MEM_RW, block);
    }
}

static void tell_caches(void)
{
    for (guint i = 0; i < placed->len; i++)
    {
        Placed *block = g_ptr_array_index(placed, i);
        uint64_t runs = __atomic_load_n(&block->runs, __ATOMIC_RELAXED);
        if (runs == block->told)
        {
            continue;
        }
        fprintf(caches, "%d %llx %llu %llu %s", marks, (unsigned long long)block->at,
            (unsigned long long)block->bytes, (unsigned long long)(runs - block->told),
            KIND_NAMES[block->kind]);
        block->told = runs;
        for (int what = 0; what < MISSES; what++)
        {
            uint64_t now = __atomic_load_n(&block->missed[what], __ATOMIC_RELAXED);
            fprintf(caches, " %llu", (unsigned long long)(now - block->missedTold[what]));
            block->missedTold[what] = now;
        }
        fputc('\n', caches);
    }
    fprintf(caches, "end %d\n", marks);
    fflush(caches);
}

/* A block with no symbol: where it is, its instructions, how often it ran and by the last mark. */
typedef struct { uint64_t at; uint64_t size; uint64_t runs; uint64_t told; char *text; } Unnamed;
static GPtrArray *unnamed;
static FILE *blocks;
static int texts;

/* A block's machine code in hex. */
static char *text_of(struct qemu_plugin_tb *tb, size_t count)
{
    GString *text = g_string_new(" ");
    for (size_t i = 0; i < count; i++)
    {
        struct qemu_plugin_insn *insn = qemu_plugin_tb_get_insn(tb, i);
        const unsigned char *data = qemu_plugin_insn_data(insn);
        for (size_t k = 0; k < qemu_plugin_insn_size(insn); k++)
        {
            g_string_append_printf(text, "%02x", data[k]);
        }
    }
    return g_string_free(text, FALSE);
}

/* Pieces of mangled C++ names (`_ZN2v88internal8compiler...`). */
static const char *const COMPILE_NAMES[] = { "8compiler", "6maglev", "10turboshaft", "Deoptimizer",
    "4Zone", "ZoneList", "OptimizedCompilationJob", "TurbofanCompilationJob", NULL };
static const char *const GC_NAMES[] = { "4Heap", "Scavenger", "MarkCompact", "Sweeper",
    "MarkingVisitor", "ConcurrentMarking", "MinorMark", "Evacuat", "Marking", "SemiSpace",
    "NewSpace", "PagedSpace", "MemoryAllocator", "LocalHeap", "WeakObjects", NULL };

static int any(const char *symbol, const char *const *names)
{
    for (int i = 0; names[i]; i++)
    {
        if (strstr(symbol, names[i]))
        {
            return 1;
        }
    }
    return 0;
}

static int kind_of(const char *symbol)
{
    if (strncmp(symbol, "Builtins_", 9) == 0)
    {
        return BUILTINS;
    }
    if (any(symbol, COMPILE_NAMES))
    {
        return COMPILE;
    }
    return any(symbol, GC_NAMES) ? GC : OTHER;
}

/* The block's instruction count and kind in one pointer: count << 2 | kind. */
static void executed(unsigned int cpu, void *packed)
{
    uintptr_t value = (uintptr_t)packed;
    __atomic_fetch_add(&totals[value & 3], (uint64_t)(value >> 2), __ATOMIC_RELAXED);
}

static void ran(unsigned int cpu, void *block)
{
    __atomic_fetch_add(&((Unnamed *)block)->runs, 1, __ATOMIC_RELAXED);
}

static void translated(qemu_plugin_id_t id, struct qemu_plugin_tb *tb)
{
    size_t count = qemu_plugin_tb_n_insns(tb);
    const char *symbol = qemu_plugin_insn_symbol(qemu_plugin_tb_get_insn(tb, 0));
    int named = symbol && *symbol;
    if (caches)
    {
        place(tb, named ? kind_of(symbol) : KINDS);
    }
    if (!named)
    {
        Unnamed *block = g_new0(Unnamed, 1);
        block->at = qemu_plugin_tb_vaddr(tb);
        block->size = count;
        block->text = texts ? text_of(tb, count) : "";
        g_mutex_lock(&lock);
        g_ptr_array_add(unnamed, block);
        g_mutex_unlock(&lock);
        qemu_plugin_register_vcpu_tb_exec_cb(tb, ran, QEMU_PLUGIN_CB_NO_REGS, block);
        return;
    }
    int kind = kind_of(symbol);
    qemu_plugin_register_vcpu_tb_exec_cb(tb, executed, QEMU_PLUGIN_CB_NO_REGS,
        (void *)(uintptr_t)(count << 2 | kind));
}

static void say(const char *what)
{
    uint64_t now[KINDS];
    uint64_t all = 0;
    uint64_t rest = 0;
    g_mutex_lock(&lock);
    for (guint i = 0; i < unnamed->len; i++)
    {
        Unnamed *block = g_ptr_array_index(unnamed, i);
        rest += __atomic_load_n(&block->runs, __ATOMIC_RELAXED) * block->size;
    }
    g_mutex_unlock(&lock);
    all = rest;
    for (int i = 0; i < KINDS; i++)
    {
        now[i] = __atomic_load_n(&totals[i], __ATOMIC_RELAXED);
        all += now[i];
    }
    fprintf(stderr, "%s : %llu builtins %llu compile %llu gc %llu other %llu unnamed %llu\n", what,
        (unsigned long long)all, (unsigned long long)now[BUILTINS], (unsigned long long)now[COMPILE], (unsigned long long)now[GC],
        (unsigned long long)now[OTHER], (unsigned long long)rest);
}

/* fdatasync: nothing in node calls it, so the measured program does to mark. Its number is the
 * counted machine's - 75 on x86-64 unless the build names another (83 on arm64). */
#ifndef MARK_SYSCALL
#define MARK_SYSCALL 75
#endif
static void on_syscall(qemu_plugin_id_t id, unsigned int cpu, int64_t number, uint64_t a1, uint64_t a2,
    uint64_t a3, uint64_t a4, uint64_t a5, uint64_t a6, uint64_t a7, uint64_t a8)
{
    if (number == MARK_SYSCALL)
    {
        say("Mark");
        g_mutex_lock(&lock);
        for (guint i = 0; blocks && i < unnamed->len; i++)
        {
            Unnamed *block = g_ptr_array_index(unnamed, i);
            uint64_t runs = __atomic_load_n(&block->runs, __ATOMIC_RELAXED);
            if (runs != block->told)
            {
                fprintf(blocks, "%d %llx %llu %llu%s\n", marks, (unsigned long long)block->at,
                    (unsigned long long)((runs - block->told) * block->size),
                    (unsigned long long)block->size, block->text);
                block->told = runs;
            }
        }
        if (blocks)
        {
            fprintf(blocks, "end %d\n", marks);
            fflush(blocks);
        }
        if (caches)
        {
            tell_caches();
        }
        marks++;
        g_mutex_unlock(&lock);
    }
}

static void exited(qemu_plugin_id_t id, void *data)
{
    say("Collected");
}

QEMU_PLUGIN_EXPORT int qemu_plugin_install(qemu_plugin_id_t id, const qemu_info_t *info, int argc,
    char **argv)
{
    const char *file = getenv("COUNT_BLOCKS");
    unnamed = g_ptr_array_new();
    texts = getenv("COUNT_TEXT") != NULL;
    blocks = file ? fopen(file, "w") : NULL;
    const char *model = getenv("COUNT_CACHES");
    const char *second = getenv("COUNT_SECOND_KB");
    placed = g_ptr_array_new();
    caches = model ? fopen(model, "w") : NULL;
    secondKb = second ? (unsigned)atoi(second) : secondKb;
    if (secondKb == 0 || (secondKb & (secondKb - 1)) != 0)
    {
        fprintf(stderr, "COUNT_SECOND_KB %u is no power of two\n", secondKb);
        return 1;
    }
    qemu_plugin_register_vcpu_tb_trans_cb(id, translated);
    qemu_plugin_register_vcpu_syscall_cb(id, on_syscall);
    qemu_plugin_register_atexit_cb(id, exited, NULL);
    return 0;
}
