/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Threads ended by another (TerminateThread) at any moment of a call of theirs, both on processors
 * of their own, one after another. Each ends with the code it was given, not one of its own.
 */
#include "rt.h"
__declspec(dllimport) void *__stdcall CreateThread(void *, __SIZE_TYPE__,
    unsigned (__stdcall *)(void *), void *, unsigned, unsigned *);
__declspec(dllimport) int __stdcall TerminateThread(void *, unsigned);
__declspec(dllimport) int __stdcall GetExitCodeThread(void *, unsigned *);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *, unsigned);
__declspec(dllimport) int __stdcall SetFilePointer(void *, int, int *, unsigned);
__declspec(dllimport) void __stdcall Sleep(unsigned);

static volatile unsigned calls = 0;

static unsigned __stdcall calling(void *most)
{
    /* Some return by themselves about when they are ended. */
    for (unsigned made = 0; made < (unsigned)(__SIZE_TYPE__)most; made++)
    {
        SetFilePointer(0, 0, 0, 0);
        calls++;
    }
    return 5;
}

int mainCRTStartup(void)
{
    unsigned right = 1;
    for (unsigned round = 0; round < 400; round++)
    {
        unsigned code = 0, before = calls;
        void *thread = CreateThread(0, 0, calling,
            (void *)(__SIZE_TYPE__)(round % 2 ? 1000000 : 40 + round % 60), 0, 0);
        while (calls - before < 20) { }
        for (volatile unsigned spin = 0; spin < round * 7 % 900; spin++) { }
        TerminateThread(thread, 77);
        right &= WaitForSingleObject(thread, 10000) == 0 && GetExitCodeThread(thread, &code)
            && (code == 77 || (code == 5 && round % 2 == 0));
    }
    check("each thread is ended, with the code it was given", right);
    ExitProcess(failures);
    return 0;
}
