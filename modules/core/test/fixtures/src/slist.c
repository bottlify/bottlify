/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Two threads at once over one quadword that lies as a stack gives it, at 4 past a multiple of 8,
 * and at a multiple of 8: the program's own `lock cmpxchg8b`, then the interlocked lists, whose
 * every entry is there once at the end. Judged by count, never by time.
 */
#include "rt.h"
typedef unsigned long long quad;
typedef struct Entry { struct Entry *next; unsigned taken; } Entry;
__declspec(dllimport) void __stdcall InitializeSListHead(void *);
__declspec(dllimport) Entry *__stdcall InterlockedPushEntrySList(void *, Entry *);
__declspec(dllimport) Entry *__stdcall InterlockedPopEntrySList(void *);
__declspec(dllimport) Entry *__stdcall InterlockedFlushSList(void *);
__declspec(dllimport) unsigned short __stdcall QueryDepthSList(void *);
__declspec(dllimport) void *__stdcall CreateThread(void *, __SIZE_TYPE__,
    unsigned(__stdcall *)(void *), void *, unsigned, unsigned *);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *, unsigned);

enum { TURNS = 60000, ENTRIES = 64 };
static __declspec(align(8)) unsigned char room[16];
static Entry entries[2][ENTRIES];
static volatile long ready;
static void *at;
static unsigned lost;

static int swap(quad *to, quad *expected, quad value)
{
    unsigned char same;
    __asm__ volatile("lock cmpxchg8b %1; setz %0" : "=q"(same), "+m"(*to), "+A"(*expected)
        : "b"((unsigned)value), "c"((unsigned)(value >> 32)) : "memory", "cc");
    return same;
}

/* Both threads begin together. */
static void meet(void)
{
    __asm__ volatile("lock incl %0" : "+m"(ready) : : "memory");
    while (ready < 2) { }
}

static unsigned __stdcall counts(void *unused)
{
    (void)unused;
    meet();
    for (int turn = 0; turn < TURNS; turn++)
    {
        quad was = *(volatile quad *)at;
        /* The two halves move together, so a swap torn between them shows. */
        while (!swap(at, &was, was + 0x100000001ull)) { }
    }
    return 0;
}

static unsigned __stdcall lists(void *own)
{
    Entry *mine = own;
    Entry *held[ENTRIES];
    int count = ENTRIES;
    for (int i = 0; i < ENTRIES; i++) { held[i] = mine + i; }
    meet();
    for (int turn = 0; turn < TURNS; turn++)
    {
        if (count > 0 && (turn % 3 != 2)) { InterlockedPushEntrySList(at, held[--count]); }
        for (int take = turn % 2 + 1; take > 0 && count < ENTRIES; take--)
        {
            Entry *got = InterlockedPopEntrySList(at);
            if (got) { held[count++] = got; }
        }
    }
    while (count > 0) { InterlockedPushEntrySList(at, held[--count]); }
    return 0;
}

static void both(unsigned(__stdcall *work)(void *))
{
    ready = 0;
    void *other = CreateThread(0, 0, work, entries[1], 0, 0);
    work(entries[0]);
    WaitForSingleObject(other, 0xffffffff);
}

int mainCRTStartup(void)
{
    for (int past = 4; past >= 0; past -= 4)
    {
        at = room + past;
        *(quad *)at = 0;
        both(counts);
        check(past ? "a quadword at 4 past 8 counts every swap" : "one at 8 counts every swap",
            *(quad *)at == 0x100000001ull * (2 * TURNS));
        InitializeSListHead(at);
        for (int i = 0; i < 2 * ENTRIES; i++) { entries[i / ENTRIES][i % ENTRIES].taken = 0; }
        both(lists);
        check("its depth is every entry", QueryDepthSList(at) == 2 * ENTRIES);
        unsigned found = 0;
        for (Entry *entry = InterlockedFlushSList(at); entry && found <= 2 * ENTRIES; entry = entry->next)
        {
            found++;
            lost += entry->taken++ != 0;
        }
        check("each comes off once", found == 2 * ENTRIES && lost == 0);
        check("and none is left", InterlockedPopEntrySList(at) == 0 && QueryDepthSList(at) == 0);
    }
    ExitProcess(failures);
    return 0;
}
