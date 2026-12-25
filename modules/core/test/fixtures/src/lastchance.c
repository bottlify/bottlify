/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * An exception nothing handles on a second thread, the first one running on: the program's
 * top-level filter hears of it on the thread that raised it, and the process ends with its code.
 * "raise" at the command line's end raises one, anything else reads address 0x10.
 */
#include "rt.h"
typedef __UINTPTR_TYPE__ word;
typedef struct { unsigned code, flags; void *next, *address; } Record;
typedef struct { Record *record; void *context; } Pointers;
__declspec(dllimport) void *__stdcall SetUnhandledExceptionFilter(int(__stdcall *)(Pointers *));
__declspec(dllimport) void *__stdcall CreateThread(void *, word, unsigned(__stdcall *)(void *), void *,
    unsigned, unsigned *);
__declspec(dllimport) unsigned __stdcall GetCurrentThreadId(void);
__declspec(dllimport) char *__stdcall GetCommandLineA(void);
__declspec(dllimport) void __stdcall RaiseException(unsigned, unsigned, unsigned, const word *);
__declspec(dllimport) void __stdcall Sleep(unsigned);

enum { ACCESS_VIOLATION = 0xc0000005, OWN = 0xe0001234 };
static volatile unsigned faulting, raises, turns;

static int __stdcall last(Pointers *pointers)
{
    /* Long enough for the other executor's thread to come between. */
    const unsigned from = turns;
    while (turns - from < 1000) { }
    Sleep(1);
    check("the filter is told of it", pointers->record->code == (raises ? OWN : ACCESS_VIOLATION));
    check("on the thread it is of", GetCurrentThreadId() == faulting);
    return 1;
}

static unsigned __stdcall faults(void *unused)
{
    (void)unused;
    faulting = GetCurrentThreadId();
    if (raises) { RaiseException(OWN, 0, 0, 0); }
    else { *(volatile unsigned *)0x10 = 1; }
    check("nothing goes on after it", 0);
    return 0;
}

int mainCRTStartup(void)
{
    const char *line = GetCommandLineA();
    while (*line) { line++; }
    raises = line[-1] == 'e' && line[-2] == 's' && line[-3] == 'i';
    SetUnhandledExceptionFilter(last);
    CreateThread(0, 0, faults, 0, 0, 0);
    for (;;)
    {
        turns++;
        if ((turns & 0xfffff) == 0) { Sleep(0); }
    }
}
