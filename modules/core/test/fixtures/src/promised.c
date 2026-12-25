/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Memory a program is given is there: it commits a MiB at a time to what GlobalMemoryStatusEx
 * says can be committed, or till it is refused, writes every page of it, a thread made and ended
 * meanwhile, and reads it all back. With an argument it first takes that many MiB by the heap.
 */
#include "rt.h"
typedef unsigned long long wide;
typedef struct { unsigned length, load; wide phys, availPhys, file, availFile, space, availSpace, ext; } Status;
__declspec(dllimport) int __stdcall GlobalMemoryStatusEx(Status *status);
__declspec(dllimport) void *__stdcall VirtualAlloc(void *, __SIZE_TYPE__, unsigned, unsigned);
__declspec(dllimport) void *__stdcall CreateThread(void *, __SIZE_TYPE__,
    unsigned(__stdcall *)(void *), void *, unsigned, unsigned *);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *, unsigned);

enum { MIB = 1 << 20, MOST = 4096 };
static volatile unsigned char *blocks[MOST];
static unsigned held;

static void number(const char *what, unsigned value)
{
    char text[12];
    int at = 11;
    text[at] = 0;
    do { text[--at] = (char)('0' + value % 10); value /= 10; } while (value);
    say(what);
    say(text + at);
    say("\r\n");
}

static unsigned __stdcall touches(void *unused)
{
    (void)unused;
    for (unsigned block = 0; block < held; block++)
    {
        for (unsigned at = 0; at < MIB; at += 4096) { blocks[block][at] = (unsigned char)(block + (at >> 12)); }
    }
    return 7;
}

int mainCRTStartup(void)
{
    static Status status;
    status.length = sizeof status;
    check("the machine says what it has", GlobalMemoryStatusEx(&status) == 1);
    const unsigned told = (unsigned)(status.availFile / MIB);
    number("told ", told);
    /* The rest of a MiB, and what the calls themselves take. */
    while (held + 2 < told && held < MOST && (blocks[held] = VirtualAlloc(0, MIB, 0x3000, 4)) != 0) { held++; }
    number("given ", held);
    /* Not touched before others want memory for themselves: a thread, and what runs it. */
    void *thread = CreateThread(0, 0, touches, 0, 0, 0);
    touches(0);
    if (thread) { WaitForSingleObject(thread, 0xffffffff); }
    unsigned wrong = 0;
    for (unsigned block = 0; block < held; block++)
    {
        for (unsigned at = 0; at < MIB; at += 4096) { wrong += blocks[block][at] != (unsigned char)(block + (at >> 12)); }
    }
    check("all it was given is there", wrong == 0);
    /* Told honestly: within an eighth of what it was then given. */
    check("what it was told is what it is given", held + told / 8 >= told);
    ExitProcess(failures);
    return 0;
}
