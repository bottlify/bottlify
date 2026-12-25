/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A context handed to each of the thread pool's calls: an object past 4 GiB,
 * and a key that is no address, whose high half is as much the program's. Every
 * callback tells whether it was given the same.
 */

#include "rt.h"

typedef struct { unsigned low, high; } FILETIME;

__declspec(dllimport) void *__stdcall VirtualAlloc(void *address, __SIZE_TYPE__ size,
    unsigned type, unsigned protect);
__declspec(dllimport) void *__stdcall CreateEventA(void *security, int manual, int initial,
    const char *name);
__declspec(dllimport) int __stdcall SetEvent(void *event);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *handle, unsigned ms);
__declspec(dllimport) int __stdcall QueueUserWorkItem(unsigned(__stdcall *routine)(void *),
    void *context, unsigned flags);
__declspec(dllimport) int __stdcall RegisterWaitForSingleObject(void **made, void *object,
    void(__stdcall *routine)(void *, unsigned char), void *context, unsigned ms, unsigned flags);
__declspec(dllimport) int __stdcall CreateTimerQueueTimer(void **made, void *queue,
    void(__stdcall *routine)(void *, unsigned char), void *context, unsigned due, unsigned period,
    unsigned flags);
__declspec(dllimport) int __stdcall TrySubmitThreadpoolCallback(
    void(__stdcall *routine)(void *, void *), void *context, void *environment);
__declspec(dllimport) void *__stdcall CreateThreadpoolWork(
    void(__stdcall *routine)(void *, void *, void *), void *context, void *environment);
__declspec(dllimport) void __stdcall SubmitThreadpoolWork(void *work);
__declspec(dllimport) void *__stdcall CreateThreadpoolTimer(
    void(__stdcall *routine)(void *, void *, void *), void *context, void *environment);
__declspec(dllimport) void __stdcall SetThreadpoolTimer(void *timer, FILETIME *due,
    unsigned period, unsigned window);
__declspec(dllimport) void *__stdcall CreateThreadpoolWait(
    void(__stdcall *routine)(void *, void *, void *, unsigned), void *context, void *environment);
__declspec(dllimport) void __stdcall SetThreadpoolWait(void *wait, void *object, FILETIME *due);

__declspec(dllimport) void *__stdcall CreateThreadpoolCleanupGroup(void);
__declspec(dllimport) void __stdcall CloseThreadpoolCleanupGroupMembers(void *group, int cancel,
    void *context);

/* winnt.h's TP_CALLBACK_ENVIRON_V3, as far as a cleanup group goes. */
typedef struct
{
    unsigned version;
    void *pool, *group;
    void(__stdcall *cancel)(void *, void *);
    void *rest[6];
} Environment;

#define KEY ((void *)0x123456789abcdef0)
#define SIGNED ((void *)0xdeadbeef)
#define ONCE 8 /* WT_EXECUTEONLYONCE */

static void *told, *ready;
static void *volatile given;

static void tell(void *context)
{
    given = context;
    SetEvent(told);
}
static unsigned __stdcall item(void *context) { tell(context); return 0; }
static void __stdcall waited(void *context, unsigned char late) { (void)late; tell(context); }
static void __stdcall simple(void *instance, void *context) { (void)instance; tell(context); }
static void __stdcall object(void *instance, void *context, void *self)
{
    (void)instance; (void)self;
    tell(context);
}
static void __stdcall objectWait(void *instance, void *context, void *self, unsigned result)
{
    (void)instance; (void)self; (void)result;
    tell(context);
}

static void __stdcall cancelled(void *context, void *cleanup)
{
    given = context == cleanup ? context : 0;
    SetEvent(told);
}

static void came(const char *what, void *context)
{
    check(what, WaitForSingleObject(told, 10000) == 0 && given == context);
    given = 0;
}

int mainCRTStartup(void)
{
    void *context = VirtualAlloc((void *)0x200000000, 0x1000, 0x3000, 4);
    void *made;
    FILETIME now = { 0, 0 };
    told = CreateEventA(0, 0, 0, 0);
    ready = CreateEventA(0, 1, 1, 0);
    check("an object past 4 GiB", context == (void *)0x200000000);

    QueueUserWorkItem(item, context, 0);
    came("QueueUserWorkItem", context);
    QueueUserWorkItem(item, SIGNED, 0);
    came("a value whose low dword's top bit is set", SIGNED);
    QueueUserWorkItem(item, KEY, 0);
    came("QueueUserWorkItem, a key", KEY);
    SubmitThreadpoolWork(CreateThreadpoolWork(object, KEY, 0));
    came("a work, a key", KEY);
    CreateTimerQueueTimer(&made, 0, waited, KEY, 0, 0, 0);
    came("a timer queue's timer, a key", KEY);
    RegisterWaitForSingleObject(&made, ready, waited, KEY, 0xffffffff, ONCE);
    came("RegisterWaitForSingleObject, a key", KEY);
    Environment environment = { 1, 0, CreateThreadpoolCleanupGroup(), cancelled };
    CreateThreadpoolWork(object, SIGNED, &environment);
    CloseThreadpoolCleanupGroupMembers(environment.group, 1, SIGNED);
    came("a cleanup group's cancel", SIGNED);
    TrySubmitThreadpoolCallback(simple, context, 0);
    came("TrySubmitThreadpoolCallback", context);
    SubmitThreadpoolWork(CreateThreadpoolWork(object, context, 0));
    came("a work", context);
    SetThreadpoolTimer(CreateThreadpoolTimer(object, context, 0), &now, 0, 0);
    came("a timer", context);
    SetThreadpoolWait(CreateThreadpoolWait(objectWait, context, 0), ready, 0);
    came("a wait", context);
    RegisterWaitForSingleObject(&made, ready, waited, context, 0xffffffff, ONCE);
    came("RegisterWaitForSingleObject", context);
    CreateTimerQueueTimer(&made, 0, waited, context, 0, 0, 0);
    came("a timer queue's timer", context);
    ExitProcess(failures);
    return 0;
}
