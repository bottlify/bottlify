/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What a program sees of an unwind, written down as it happens: the order of
 * destructors, __finally blocks, filters and catches, with a destructor that
 * throws and catches of its own, one that calls the system back into the
 * program, one that waits for another thread that throws meanwhile, one that
 * runs past a time slice, and one that leaves by longjmp; and a __finally and a
 * filter each left by an exception and by longjmp, and a destructor by a throw,
 * which ends the process. The gate runs it
 * with the unwind's calls made in place and made a turn each, and holds the
 * two to one text.
 */

#include "rt.h"

extern "C" {
__declspec(dllimport) void __stdcall RaiseException(unsigned long code, unsigned long flags,
    unsigned long count, const void *arguments);
__declspec(dllimport) void *__stdcall CreateThread(void *security, __SIZE_TYPE__ stack,
    unsigned long(__stdcall *start)(void *), void *parameter, unsigned long flags,
    unsigned long *id);
__declspec(dllimport) void *__stdcall CreateEventA(void *security, int manual, int state,
    const char *name);
__declspec(dllimport) int __stdcall SetEvent(void *event);
__declspec(dllimport) void __stdcall GetSystemInfo(void *info);
__declspec(dllimport) unsigned long __stdcall WaitForSingleObject(void *handle, unsigned long ms);
__declspec(dllimport) void __cdecl qsort(void *base, __SIZE_TYPE__ count, __SIZE_TYPE__ size,
    int(__cdecl *compare)(const void *, const void *));
unsigned long __cdecl _exception_code(void);
#ifdef _WIN64
typedef __declspec(align(16)) struct { unsigned long long part[2]; } JumpPart;
typedef JumpPart jmp_buf[16];
int __cdecl _setjmp(jmp_buf);
#define MARK(buffer) _setjmp(buffer)
#else
typedef int jmp_buf[16];
int __cdecl _setjmp3(jmp_buf, int, ...);
#define MARK(buffer) _setjmp3(buffer, 0)
#endif
__declspec(noreturn) void __cdecl longjmp(jmp_buf, int);
}

#ifdef _WIN64
/* support.c has these for the 32-bit fixtures. */
extern "C" const void *type_info_vftable[2] __asm__("??_7type_info@@6B@");
const void *type_info_vftable[2] = { 0, 0 };
#endif

static char text[4096];
static volatile int length;
static void note(char what, int number)
{
    text[length++] = what;
    text[length++] = (char)('0' + number);
    text[length++] = ' ';
}

struct Noted
{
    int number;
    Noted(int given) : number(given) {}
    ~Noted() noexcept(false) { note('~', number); }
};

/* Each does its work in a destructor an unwind runs; what may leave one says so. */
struct Throws
{
    ~Throws() noexcept(false)
    {
        try
        {
            Noted inner(7);
            throw 3;
        }
        catch (int value)
        {
            note('i', value);
        }
    }
};
static int __cdecl compare(const void *a, const void *b)
{
    note('q', *(const int *)a);
    return *(const int *)a - *(const int *)b;
}
struct Sorts
{
    ~Sorts() noexcept(false)
    {
        int values[] = { 3, 1, 2 };
        qsort(values, 3, sizeof *values, compare);
        note('s', values[0]);
    }
};
static void *asked, *answered;
static unsigned long __stdcall other(void *)
{
    WaitForSingleObject(asked, 0xffffffff);
    try
    {
        Noted theirs(8);
        throw 6;
    }
    catch (int value)
    {
        note('o', value);
    }
    SetEvent(answered);
    return 0;
}
struct Waits
{
    ~Waits() noexcept(false)
    {
        note('w', 0);
        SetEvent(asked);
        WaitForSingleObject(answered, 0xffffffff);
        note('w', 1);
    }
};
struct Spins
{
    ~Spins() noexcept(false)
    {
        volatile unsigned sum = 0;
        for (unsigned at = 0; at < 3000000; at++)
        {
            sum += at;
        }
        note('p', 0);
    }
};
struct Escapes { ~Escapes() noexcept(false) { note('t', 0); throw 9; } };
static jmp_buf mark;
struct Leaves { ~Leaves() noexcept(false) { note('l', 0); longjmp(mark, 4); } };

template<class Between> __declspec(noinline) static void through(int depth)
{
    Noted held(depth);
    if (depth == 0)
    {
        throw 5;
    }
    Between between;
    through<Between>(depth - 1);
}
template<class Between> __declspec(noinline) static void caught(char name)
{
    note(name, 0);
    try
    {
        through<Between>(3);
    }
    catch (int value)
    {
        note('c', value);
    }
}
struct Nothing { ~Nothing() {} };

__declspec(noinline) static void rethrown(void)
{
    try
    {
        try
        {
            Noted held(1);
            throw 5;
        }
        catch (int value)
        {
            note('c', value);
            Noted inCatch(2);
            throw;
        }
    }
    catch (int value)
    {
        note('r', value);
    }
}

static int filter(int number, int answer)
{
    note('f', number);
    return answer;
}
__declspec(noinline) static void finallyUnder(int depth)
{
    __try
    {
        if (depth == 0)
        {
            RaiseException(0xe0001234, 0, 0, 0);
            note('g', 0); /* gone on from: the outer filter asked to continue */
            RaiseException(0xe0001235, 0, 0, 0);
        }
        else
        {
            finallyUnder(depth - 1);
        }
    }
    __finally
    {
        note('y', depth);
    }
}
__declspec(noinline) static void structured(void)
{
    __try
    {
        __try
        {
            finallyUnder(3);
        }
        __except (filter(1, 0))
        {
            note('X', 0);
        }
    }
    __except (filter(2, _exception_code() == 0xe0001234 ? -1 : 1))
    {
        note('e', 1);
    }
}
__declspec(noinline) static void jumped(void)
{
    int value = MARK(mark);
    if (value == 0)
    {
        caught<Leaves>('G');
    }
    note('j', value);
}

/* A __finally run by an unwind, and a filter, left by what `leave` does: the frames
 * between that point and the one gone on in are unwound, none of them twice. */
static void leave(int byJump)
{
    if (byJump)
    {
        longjmp(mark, 6);
    }
    RaiseException(0xe0002222, 0, 0, 0);
}
/* Between two guarded calls: with none there clang's scope ranges overlap by the byte
 * the first call returns to, and a __finally of both would be run for each. */
static volatile int apart;
__declspec(noinline) static void finallyLeft(int byJump)
{
    __try
    {
        __try
        {
            __try
            {
                RaiseException(0xe0001111, 0, 0, 0);
                apart = 1;
            }
            __finally
            {
                note('y', 0);
            }
            apart = 2;
        }
        __finally
        {
            note('y', 1);
            leave(byJump);
        }
        apart = 3;
    }
    __finally
    {
        note('y', 2);
    }
}
static int leaves(int byJump)
{
    note('f', 3);
    leave(byJump);
    return 1;
}
__declspec(noinline) static void filterLeft(int byJump)
{
    __try
    {
        __try
        {
            RaiseException(0xe0001111, 0, 0, 0);
        }
        __except (_exception_code() == 0xe0001111 ? leaves(byJump) : 0)
        {
            note('X', 1);
        }
    }
    __finally
    {
        note('y', 3);
    }
}
/* An exception a system call meets itself: raised at the call, as in its DLL. */
__declspec(noinline) static void refused(void)
{
    __try
    {
        GetSystemInfo((void *)16);
        note('?', 1);
    }
    __except (filter(_exception_code() == 0xc0000005 ? 4 : 5, 1))
    {
        note('e', 4);
    }
}
__declspec(noinline) static void left(void (*from)(int), int byJump)
{
    int value = MARK(mark);
    if (value != 0)
    {
        note('j', value);
        return;
    }
    __try
    {
        from(byJump);
    }
    __except (filter(_exception_code() == 0xe0002222 ? 2 : 1, 1))
    {
        note('e', 2);
    }
}

typedef void(__cdecl *Terminate)(void);
__declspec(dllimport) Terminate __cdecl set_terminate(Terminate);
static void __cdecl terminated(void)
{
    note('T', 0);
    text[length] = 0;
    say(text);
    ExitProcess(0);
}

extern "C" int mainCRTStartup(void)
{
    asked = CreateEventA(0, 0, 0, 0);
    answered = CreateEventA(0, 0, 0, 0);
    caught<Nothing>('A');
    caught<Throws>('B');
    caught<Sorts>('C');
    for (int at = 0; at < 3; at++)
    {
        CreateThread(0, 0, other, 0, 0, 0);
    }
    caught<Waits>('D');
    caught<Spins>('E');
    rethrown();
    structured();
    jumped();
    for (int byJump = 0; byJump < 2; byJump++)
    {
        note('H', byJump);
        left(finallyLeft, byJump);
        note('I', byJump);
        left(filterLeft, byJump);
    }
    refused();
    caught<Nothing>('F');
    /* The last: no C++ exception leaves a destructor an unwind runs. */
    set_terminate(terminated);
    caught<Escapes>('K');
    note('?', 0);
    text[length] = 0;
    say(text);
    ExitProcess(1);
    return 0;
}
