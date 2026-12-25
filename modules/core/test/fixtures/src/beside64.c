/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * An exception's handlers wait while another thread computes: a longjmp's
 * floating-point control word, and the last-chance filter, are the thread's that
 * jumped or faulted, and the other's stay its own.
 */

#include "rt.h"

typedef struct { void *record, *context; } POINTERS;
typedef long(__stdcall *FILTER)(POINTERS *);
__declspec(dllimport) FILTER __stdcall SetUnhandledExceptionFilter(FILTER filter);
__declspec(dllimport) void *__stdcall CreateThread(void *security, __SIZE_TYPE__ stack,
    unsigned(__stdcall *entry)(void *), void *argument, unsigned flags, unsigned *id);
__declspec(dllimport) unsigned __stdcall GetCurrentThreadId(void);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *handle, unsigned ms);
__declspec(dllimport) void __stdcall Sleep(unsigned ms);
__declspec(dllimport) int __cdecl __C_specific_handler();

typedef struct { unsigned long long part[2]; } __declspec(align(16)) jmp_part;
typedef jmp_part jmp_buf[16];
int __cdecl _setjmp(jmp_buf);
__declspec(noreturn) void __cdecl longjmp(jmp_buf, int);

/* Rounding is what tells them apart: the marked one's up, the jumper's nearest, the other's down. */
#define MARKED 0x0a7f
#define JUMPING 0x027f
#define OTHER 0x067f
#define ROUNDS 60
/* Frames walked past after the handler that waited, each with a scope and none of them called. */
#define FRAMES 40

static void load_word(unsigned short word) { __asm__ volatile("fldcw %0" : : "m"(word)); }
static unsigned short word_now(void)
{
    unsigned short word;
    __asm__ volatile("fnstcw %0" : "=m"(word));
    return word;
}

static volatile int stop, turns, spoiled;
static unsigned __stdcall computes(void *unused)
{
    (void)unused;
    load_word(OTHER);
    while (!stop)
    {
        turns++;
        if (word_now() != OTHER)
        {
            spoiled++;
            load_word(OTHER);
        }
    }
    return 0;
}

static jmp_buf mark;
static volatile int ended;

/* Its termination handler returns only once the other has run beside it. */
__declspec(noinline) static void jumps(void)
{
    __try
    {
        longjmp(mark, 1);
    }
    __finally
    {
        const int before = turns;
        while (turns == before) { }
        ended++;
    }
}

__declspec(noinline) static int below_blocks(int frames)
{
    __try
    {
        if (frames == 0)
        {
            jumps();
        }
        return below_blocks(frames - 1) + 1;
    }
    __except (1)
    {
        return -1;
    }
}

__declspec(noinline) static int marked(void)
{
    load_word(MARKED);
    if (_setjmp(mark) == 0)
    {
        load_word(JUMPING);
        below_blocks(FRAMES);
    }
    return word_now() == MARKED;
}

__declspec(noinline) static int load(const int *from)
{
    int value;
    __asm__ volatile("movl (%%rcx), %0" : "=r"(value) : "c"(from));
    return value;
}

static const int good = 1234;
static volatile unsigned filtered_on, passed;
static long waits_and_passes(void)
{
    const int before = turns;
    passed++;
    while (turns == before) { }
    return 0;
}

/* Mends RCX, at 0x80 of the x64 context. */
static long __stdcall last_chance(POINTERS *pointers)
{
    filtered_on = GetCurrentThreadId();
    *(const int **)((char *)pointers->context + 0x80) = &good;
    return -1;
}

__declspec(noinline) static int faults(void)
{
    __try
    {
        return load(0);
    }
    __except (waits_and_passes())
    {
        return -1;
    }
}

static volatile int left;
__declspec(noinline) static int below_handlers(int frames)
{
    __try
    {
        return frames == 0 ? faults() : below_handlers(frames - 1);
    }
    __finally
    {
        left++;
    }
}

static unsigned __stdcall raises(void *unused)
{
    (void)unused;
    int kept = 0, mine = 0, mended = 0;
    while (turns == 0) { Sleep(1); }
    for (int round = 0; round < ROUNDS; round++)
    {
        kept += marked();
    }
    check("a longjmp puts the mark's control word back on the thread that jumped", kept == ROUNDS);
    check("each through its termination handler, which waited", ended == ROUNDS);
    check("and never on the thread beside it", spoiled == 0);
    SetUnhandledExceptionFilter(last_chance);
    for (int round = 0; round < ROUNDS; round++)
    {
        filtered_on = 0;
        mended += below_handlers(FRAMES) == 1234;
        mine += filtered_on == GetCurrentThreadId();
    }
    check("the last-chance filter runs after a filter that waited, on the thread that faulted",
        passed == ROUNDS && mine == ROUNDS && left == ROUNDS * (FRAMES + 1));
    check("and what it mends goes on there", mended == ROUNDS);
    check("the other's control word its own to the end", spoiled == 0);
    stop = 1;
    return 0;
}

/* The raising thread is the second, which another executor runs where there is one: there the
 * engine's own current thread is this one, not the one an exception is of. */
int mainCRTStartup(void)
{
    void *raising = CreateThread(0, 0, raises, 0, 0, 0);
    computes(0);
    WaitForSingleObject(raising, 0xffffffff);
    ExitProcess(failures);
    return 0;
}
