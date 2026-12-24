/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Two threads at once over a critical section and a slim lock in a packed structure, the word each
 * is taken by across two quadwords, which Windows takes as any other: held often enough that the
 * other waits, and what they guard counts every turn.
 */
#include "rt.h"
__declspec(dllimport) void __stdcall InitializeCriticalSection(void *);
__declspec(dllimport) void __stdcall EnterCriticalSection(void *);
__declspec(dllimport) void __stdcall LeaveCriticalSection(void *);
__declspec(dllimport) void __stdcall AcquireSRWLockExclusive(void *);
__declspec(dllimport) void __stdcall ReleaseSRWLockExclusive(void *);
__declspec(dllimport) void *__stdcall CreateThread(void *, __SIZE_TYPE__,
    unsigned(__stdcall *)(void *), void *, unsigned, unsigned *);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *, unsigned);

enum { TURNS = 20000 };
static __declspec(align(8)) unsigned char room[128];
static void *lock;
static volatile long ready;
static volatile unsigned count;

static void guarded(void)
{
    const unsigned was = count;
    for (volatile int i = 0; i < 20; i++) { }
    count = was + 1;
}
static void meet(void)
{
    __asm__ volatile("lock incl %0" : "+m"(ready) : : "memory");
    while (ready < 2) { }
}
static unsigned __stdcall sections(void *unused)
{
    (void)unused;
    meet();
    for (int turn = 0; turn < TURNS; turn++) { EnterCriticalSection(lock); guarded(); LeaveCriticalSection(lock); }
    return 0;
}
static unsigned __stdcall slim(void *unused)
{
    (void)unused;
    meet();
    for (int turn = 0; turn < TURNS; turn++) { AcquireSRWLockExclusive(lock); guarded(); ReleaseSRWLockExclusive(lock); }
    return 0;
}
static void both(unsigned(__stdcall *work)(void *))
{
    ready = 0;
    count = 0;
    void *other = CreateThread(0, 0, work, 0, 0, 0);
    work(0);
    WaitForSingleObject(other, 0xffffffff);
}

int mainCRTStartup(void)
{
    /* LockCount lies a pointer into the section: at 5 past a multiple of 8 at either width. */
    lock = room + 13 - sizeof(void *);
    InitializeCriticalSection(lock);
    both(sections);
    check("a section across two quadwords keeps the other out", count == 2 * TURNS);
    lock = room + 69;
    *(void **)lock = 0;
    both(slim);
    check("a slim lock across two quadwords does", count == 2 * TURNS);
    ExitProcess(failures);
    return 0;
}
