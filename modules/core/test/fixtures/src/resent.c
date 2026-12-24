/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A thread in an alertable wait whose context is read and put back, once before an APC ends its
 * wait and once after, all while it is suspended: it runs the APC and goes on from its wait.
 */
#include "rt.h"
__declspec(dllimport) void *__stdcall CreateThread(void *, __SIZE_TYPE__,
    unsigned(__stdcall *)(void *), void *, unsigned, unsigned *);
__declspec(dllimport) unsigned __stdcall SuspendThread(void *);
__declspec(dllimport) unsigned __stdcall ResumeThread(void *);
__declspec(dllimport) int __stdcall GetThreadContext(void *, void *);
__declspec(dllimport) int __stdcall SetThreadContext(void *, const void *);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *, unsigned);
__declspec(dllimport) unsigned __stdcall SleepEx(unsigned, int);
__declspec(dllimport) void __stdcall Sleep(unsigned);
__declspec(dllimport) unsigned __stdcall QueueUserAPC(void(__stdcall *)(__SIZE_TYPE__), void *,
    __SIZE_TYPE__);

#ifdef _WIN64
enum { SIZE = 0x4d0, FLAGS = 0x30, ASKED = 0x100003 };
#else
enum { SIZE = 0x2cc, FLAGS = 0, ASKED = 0x10003 };
#endif

static __declspec(align(16)) unsigned char record[SIZE];
static volatile int waiting, ran, right;

static void __stdcall apc(__SIZE_TYPE__ count) { ran += (int)count; }

static unsigned __stdcall waits(void *unused)
{
    volatile int kept = 0x1234;
    (void)unused;
    for (int round = 0; round < 3; round++)
    {
        waiting = round + 1;
        right += SleepEx(0xffffffff, 1) == 0xc0 && kept == 0x1234 && ran == round + 1;
    }
    return 7;
}

static int again(void *thread)
{
    *(volatile unsigned *)(record + FLAGS) = ASKED;
    return GetThreadContext(thread, record) && SetThreadContext(thread, record);
}

int mainCRTStartup(void)
{
    void *thread = CreateThread(0, 0, waits, 0, 0, 0);
    for (int round = 0; round < 3; round++)
    {
        while (waiting != round + 1) { Sleep(1); }
        Sleep(20);
        SuspendThread(thread);
        const int before = again(thread);
        QueueUserAPC(apc, thread, 1);
        /* The third time put back twice more: a record of a record is no other. */
        const int after = again(thread) && (round < 2 || (again(thread) && again(thread)));
        ResumeThread(thread);
        check("its context is read and put back, before and after", before && after);
    }
    check("the thread ends", WaitForSingleObject(thread, 10000) == 0);
    check("each wait ran its APC and answered that it did", right == 3 && ran == 3);
    ExitProcess(failures);
    return 0;
}
