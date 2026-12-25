/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * The four waits on one object, in every order a seed gives them, over events, semaphores and a
 * mutex, routines queued to the thread between: every answer, last error and the place each
 * routine ran at folded into the exit code. "race <n>" instead hands jobs and routines to a second
 * thread at once, each to be had once; "order" queues a routine, then sets an event, each round:
 * the routine has always run by the time the event answers.
 */
#include "rt.h"
typedef __UINTPTR_TYPE__ word;
#define IMPORT(type, name, ...) __declspec(dllimport) type __stdcall name(__VA_ARGS__)
IMPORT(void *, CreateEventA, void *, int, int, const char *);
IMPORT(void *, CreateSemaphoreA, void *, long, long, const char *);
IMPORT(void *, CreateMutexA, void *, int, const char *);
IMPORT(int, SetEvent, void *);
IMPORT(int, ResetEvent, void *);
IMPORT(int, ReleaseSemaphore, void *, long, long *);
IMPORT(int, ReleaseMutex, void *);
IMPORT(unsigned, WaitForSingleObject, void *, unsigned);
IMPORT(unsigned, WaitForSingleObjectEx, void *, unsigned, int);
IMPORT(unsigned, WaitForMultipleObjects, unsigned, void *const *, int, unsigned);
IMPORT(unsigned, WaitForMultipleObjectsEx, unsigned, void *const *, int, unsigned, int);
IMPORT(unsigned, QueueUserAPC, void(__stdcall *)(word), void *, word);
IMPORT(void *, CreateThread, void *, __SIZE_TYPE__, unsigned(__stdcall *)(void *), void *, unsigned,
    unsigned *);
IMPORT(unsigned, GetLastError, void);
IMPORT(void, SetLastError, unsigned);
IMPORT(char *, GetCommandLineA, void);

enum { OBJECTS = 7, RACE = 3000, ROUNDS = 400 };
static void *objects[OBJECTS];
static unsigned state, hash, routines, jobs;
static void *work;

static unsigned pick(unsigned n) { state = state * 1664525 + 1013904223; return (state >> 8) % n; }
static void fold(unsigned value) { hash = hash * 31 + value; }
static void __stdcall ran(word value) { fold((unsigned)value); SetLastError(9); }
static void __stdcall counts(word value) { routines += (unsigned)value; }

static unsigned waits(void *object, unsigned form, unsigned timeout, int alertable)
{
    /* The array's next is no handle: a wait on one must not look at it. */
    void *const set[2] = { object, (void *)(word)0x7771 };
    switch (form)
    {
        case 0: return WaitForSingleObject(object, timeout);
        case 1: return WaitForSingleObjectEx(object, timeout, alertable);
        case 2: return WaitForMultipleObjects(1, set, alertable, timeout);
        default: return WaitForMultipleObjectsEx(1, set, timeout & 1, timeout, alertable);
    }
}

static unsigned __stdcall takes(void *unused)
{
    (void)unused;
    for (unsigned form = 0; jobs < RACE || routines < RACE; form++)
    {
        /* Always alertable, so that every routine has its turn: forms 1 and 3. */
        if (waits(work, form % 2 * 2 + 1, form % 5 == 0 ? 0 : 20, 1) == 0) { jobs++; }
    }
    return 0;
}

static void *answered;
static unsigned late;
static unsigned __stdcall ordered(void *unused)
{
    (void)unused;
    for (unsigned round = 1; round <= ROUNDS; round++)
    {
        /* A few polls, which look at the event while the other thread is between its two calls. */
        for (unsigned look = 0; WaitForSingleObjectEx(work, look < 200 ? 0 : 20, 1) != 0; look++) { }
        late += routines < round;
        SetEvent(answered);
    }
    return 0;
}

int mainCRTStartup(void)
{
    const char *line = GetCommandLineA();
    int race = 0;
    while (*line && *line != ' ') { line++; }
    while (*line)
    {
        if (*line == 'r' && !race) { race = 1; }
        if (*line == 'o') { race = 2; }
        if (*line >= '0' && *line <= '9') { state = state * 10 + (unsigned)(*line - '0'); }
        line++;
    }
    if (race == 2)
    {
        work = CreateEventA(0, 0, 0, 0);
        answered = CreateEventA(0, 0, 0, 0);
        void *thread = CreateThread(0, 0, ordered, 0, 0, 0);
        for (int i = 0; i < ROUNDS; i++)
        {
            QueueUserAPC(counts, thread, 1);
            SetEvent(work);
            WaitForSingleObject(answered, 0xffffffff);
        }
        WaitForSingleObject(thread, 0xffffffff);
        ExitProcess(late == 0 && routines == ROUNDS ? 1 : 2);
    }
    if (race)
    {
        work = CreateSemaphoreA(0, 0, 0x7fffffff, 0);
        void *thread = CreateThread(0, 0, takes, 0, 0, 0);
        for (int i = 0; i < RACE; i++)
        {
            if (pick(2)) { ReleaseSemaphore(work, 1, 0); QueueUserAPC(counts, thread, 1); }
            else { QueueUserAPC(counts, thread, 1); ReleaseSemaphore(work, 1, 0); }
            for (volatile unsigned spin = pick(400); spin; spin--) { }
        }
        WaitForSingleObject(thread, 0xffffffff);
        ExitProcess(jobs == RACE && routines == RACE && WaitForSingleObject(work, 0) == 0x102 ? 1 : 2);
    }
    objects[0] = CreateEventA(0, 0, 1, 0);
    objects[1] = CreateEventA(0, 1, 0, 0);
    objects[2] = CreateEventA(0, 0, 0, 0);
    objects[3] = CreateSemaphoreA(0, 2, 5, 0);
    objects[4] = CreateSemaphoreA(0, 0, 0x7fffffff, 0);
    objects[5] = CreateMutexA(0, 0, 0);
    objects[6] = 0;
    for (unsigned turn = 0; turn < 4000; turn++)
    {
        void *object = objects[pick(OBJECTS)];
        SetLastError(7);
        switch (pick(10))
        {
            case 0: fold((unsigned)SetEvent(objects[pick(3)])); break;
            case 1: fold((unsigned)ResetEvent(objects[pick(3)])); break;
            case 2: fold((unsigned)ReleaseSemaphore(objects[3 + pick(2)], (long)pick(3), 0)); break;
            case 3: fold((unsigned)ReleaseMutex(objects[5])); break;
            case 4: fold(QueueUserAPC(ran, (void *)(word)-2, turn)); break;
            default: fold(waits(object, pick(4), pick(8) == 0 ? 1 : 0, (int)pick(2))); break;
        }
        fold(GetLastError());
    }
    ExitProcess(hash);
    return 0;
}
