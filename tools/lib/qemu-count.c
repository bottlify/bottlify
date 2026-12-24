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
 * how many it has - and a line `end` with the mark, so that a file cut short is seen.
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

/* A block with no symbol: where it is, its instructions, how often it ran and by the last mark. */
typedef struct { uint64_t at; uint64_t size; uint64_t runs; uint64_t told; } Unnamed;
static GPtrArray *unnamed;
static GMutex lock;
static FILE *blocks;
static int marks;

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
    if (!symbol || !*symbol)
    {
        Unnamed *block = g_new0(Unnamed, 1);
        block->at = qemu_plugin_tb_vaddr(tb);
        block->size = count;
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
                fprintf(blocks, "%d %llx %llu %llu\n", marks, (unsigned long long)block->at,
                    (unsigned long long)((runs - block->told) * block->size),
                    (unsigned long long)block->size);
                block->told = runs;
            }
        }
        if (blocks)
        {
            fprintf(blocks, "end %d\n", marks);
            fflush(blocks);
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
    blocks = file ? fopen(file, "w") : NULL;
    qemu_plugin_register_vcpu_tb_trans_cb(id, translated);
    qemu_plugin_register_vcpu_syscall_cb(id, on_syscall);
    qemu_plugin_register_atexit_cb(id, exited, NULL);
    return 0;
}
