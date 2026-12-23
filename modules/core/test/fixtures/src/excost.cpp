/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What an exception costs, for tools/translator/exception-bench.mjs: a raise
 * taken by __except and a C++ throw taken by catch, each through a number of
 * frames that have nothing to do with it or something to destroy. It prints a
 * line for each: the kind, the frames, how many, and the counter's ticks for
 * all of them with the ticks a second.
 */

#include "rt.h"

extern "C" {
__declspec(dllimport) void __stdcall RaiseException(unsigned long code, unsigned long flags,
    unsigned long count, const void *arguments);
__declspec(dllimport) int __stdcall QueryPerformanceCounter(long long *count);
__declspec(dllimport) int __stdcall QueryPerformanceFrequency(long long *frequency);
}

#ifdef _WIN64
/* support.c has it for the 32-bit fixtures; the runtime's tables name it. */
extern "C" const void *type_info_vftable[2] __asm__("??_7type_info@@6B@");
const void *type_info_vftable[2] = { 0, 0 };
#endif

static volatile int sink;

struct Held
{
    int value;
    Held(int given) : value(given) { sink += given; }
    ~Held() { sink -= value; }
};

/* The way down to the raise, none of it a leaf: plain frames, and frames with an object. */
__declspec(noinline) static void raiseUnder(int depth)
{
    if (depth == 0)
    {
        RaiseException(0xe0001234, 0, 0, 0);
    }
    else
    {
        raiseUnder(depth - 1);
    }
    sink++;
}
__declspec(noinline) static void throwUnder(int depth)
{
    Held held(depth);
    if (depth == 0)
    {
        throw 5;
    }
    throwUnder(depth - 1);
    sink++;
}

__declspec(noinline) static int takeRaise(int depth)
{
    __try
    {
        raiseUnder(depth);
    }
    __except (1)
    {
        return 1;
    }
    return 0;
}
__declspec(noinline) static int takeThrow(int depth)
{
    try
    {
        throwUnder(depth);
    }
    catch (int value)
    {
        return value == 5;
    }
    return 0;
}

static void sayNumber(unsigned long long value)
{
    char digits[24];
    int at = 23;
    digits[at] = 0;
    do
    {
        unsigned low = (unsigned)value, high = (unsigned)(value >> 32), rest = 0;
        /* Divided by ten a word at a time: a 32-bit build has no runtime to divide 64 bits. */
        unsigned long long quotient = 0;
        for (int bit = 63; bit >= 0; bit--)
        {
            unsigned next = bit > 31 ? high >> (bit - 32) & 1 : low >> bit & 1;
            rest = rest << 1 | next;
            if (rest >= 10)
            {
                rest -= 10;
                quotient |= 1ull << bit;
            }
        }
        digits[--at] = (char)('0' + rest);
        value = quotient;
    }
    while (value);
    say(digits + at);
    say(" ");
}

static void measure(const char *kind, int (*take)(int), int depth, int count, long long frequency)
{
    long long from, to;
    int taken = 0;
    /* Translated, and its tables read, before it is timed. */
    for (int at = 0; at < 200; at++)
    {
        taken += take(depth);
    }
    QueryPerformanceCounter(&from);
    for (int at = 0; at < count; at++)
    {
        taken += take(depth);
    }
    QueryPerformanceCounter(&to);
    failures += taken != count + 200;
    say(kind);
    sayNumber((unsigned)depth);
    sayNumber((unsigned)count);
    sayNumber((unsigned long long)(to - from));
    sayNumber((unsigned long long)frequency);
    say("\n");
}

extern "C" int mainCRTStartup(void)
{
    static const int depths[] = { 0, 8, 32 };
    long long frequency;
    QueryPerformanceFrequency(&frequency);
    for (int at = 0; at < 3; at++)
    {
        measure("seh ", takeRaise, depths[at], 3000, frequency);
        measure("c++ ", takeThrow, depths[at], 3000, frequency);
    }
    ExitProcess(failures);
    return 0;
}
