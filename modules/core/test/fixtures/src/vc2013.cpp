/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What a program built with Visual C++ 2013 asks of its runtime's two libraries,
 * at both widths: the exceptions the C++ library throws for the headers, caught
 * as the classes they are and as their bases, with the message each carries; an
 * error code's name; a locale's id; and the C runtime's printers, C99's rounding
 * and the context the stack check reports.
 */

#include "rt.h"

typedef __SIZE_TYPE__ size;

/* As the 2013 headers declare them: a vtable, a message and whether it is the object's. */
namespace std {
class exception
{
public:
    virtual ~exception();
    virtual const char *what() const;
    const char *text;
    bool owned;
};
class bad_alloc : public exception { };
class logic_error : public exception { };
class length_error : public logic_error { };
class out_of_range : public logic_error { };
class runtime_error : public exception { };

__declspec(dllimport) void __cdecl _Xbad_alloc();
__declspec(dllimport) void __cdecl _Xlength_error(const char *);
__declspec(dllimport) void __cdecl _Xout_of_range(const char *);
__declspec(dllimport) const char *__cdecl _Syserror_map(int);
__declspec(dllimport) const char *__cdecl _Winerror_map(int);

class locale
{
public:
    class __declspec(dllimport) id
    {
    public:
        id(size value);
        size value;
    };
};
}

extern "C" {
__declspec(dllimport) int __cdecl _snprintf_s(char *, size, size, const char *, ...);
__declspec(dllimport) int __cdecl swprintf_s(wchar_t *, size, const wchar_t *, ...);
__declspec(dllimport) void *__cdecl _calloc_crt(size, size);
__declspec(dllimport) void __cdecl free(void *);
__declspec(dllimport) double __cdecl rint(double);
/* What 2013's isless, isgreater, fpclassify and signbit call: each type's own. */
__declspec(dllimport) int __cdecl _dpcomp(double, double);
__declspec(dllimport) int __cdecl _fdpcomp(float, float);
__declspec(dllimport) int __cdecl _ldpcomp(long double, long double);
__declspec(dllimport) short __cdecl _ldclass(long double);
__declspec(dllimport) int __cdecl _ldsign(long double);
__declspec(dllimport) short __cdecl _ldtest(long double *);
#ifdef _WIN64
__declspec(dllimport) void __cdecl __crtCapturePreviousContext(void *);
/* What support.c gives a 32-bit fixture. */
int _fltused = 0;
extern const void *type_info_vftable[2] __asm__("??_7type_info@@6B@");
const void *type_info_vftable[2] = { 0, 0 };
#endif
}

template <typename Unit> static bool same(const Unit *left, const Unit *right)
{
    while (*left && *left == *right)
    {
        left++;
        right++;
    }
    return *left == *right;
}

static int destroyed = 0;
struct Local { ~Local() { destroyed++; } };

static __declspec(noinline) void tooLong()
{
    Local local;
    char message[] = "string too long";
    std::_Xlength_error(message);
}

static __declspec(noinline) void outOfRange()
{
    try
    {
        std::_Xout_of_range("invalid position");
    }
    catch (const std::length_error &)
    {
        check("an out_of_range is no length_error", 0);
    }
}

#ifdef _WIN64
static __attribute__((aligned(16))) unsigned char context[1232];
static __declspec(noinline) bool capturesCaller()
{
    __crtCapturePreviousContext(context);
    return *(void **)(context + 0xf8) == __builtin_return_address(0);
}
#endif

extern "C" void __cdecl mainCRTStartup()
{
    bool caught = false;
    try { tooLong(); }
    catch (const std::exception &e) { caught = same(e.what(), "string too long"); }
    check("a length_error is caught as an exception, its message a copy", caught);
    check("a local below it is destroyed", destroyed == 1);

    caught = false;
    try { tooLong(); }
    catch (const std::runtime_error &) { }
    catch (const std::length_error &e) { caught = same(e.what(), "string too long"); }
    check("and as itself, past a class it is not", caught);

    caught = false;
    try { outOfRange(); }
    catch (const std::logic_error &e) { caught = same(e.what(), "invalid position"); }
    check("an out_of_range is caught as a logic_error", caught);

    caught = false;
    try { std::_Xbad_alloc(); }
    catch (const std::bad_alloc &e) { caught = same(e.what(), "bad allocation"); }
    check("a bad_alloc is caught as itself", caught);

    int count = 0;
    for (int n = 0; n < 200; n++)
    {
        try { tooLong(); }
        catch (const std::exception &) { count++; }
    }
    check("two hundred in a row", count == 200);

    check("an errno has std::errc's name", same(std::_Syserror_map(13), "permission denied"));
    check("one without a name has none", std::_Syserror_map(9999) == 0);
    check("a Windows error has its errno's", same(std::_Winerror_map(2),
        "no such file or directory"));
    std::locale::id id(7);
    check("a locale's id holds its number", id.value == 7);

    char narrow[8];
    check("_snprintf_s cuts to its count", _snprintf_s(narrow, 8, 3, "%d", 12345) == -1
        && same(narrow, "123"));
    char numbers[32];
    check("_snprintf_s takes a double and a 64-bit number whole",
        _snprintf_s(numbers, 32, 31, "%.2f %I64d %s", 1.25, 1234567890123LL, "end") == 22
        && same(numbers, "1.25 1234567890123 end"));
    wchar_t wide[16];
    check("swprintf_s prints whole", swprintf_s(wide, 16, L"%d %s", 42, L"of") == 5
        && same(wide, L"42 of"));
    unsigned char *zeroed = (unsigned char *)_calloc_crt(4, 4);
    check("_calloc_crt answers zeroed bytes", zeroed && zeroed[0] == 0 && zeroed[15] == 0);
    free(zeroed);
    check("rint rounds a half to even", rint(2.5) == 2 && rint(3.5) == 4 && rint(-0.5) == 0);
    volatile double zero = 0;
    double nan = zero / zero;
    long double tiny = 4.9e-324;
    check("numbers compare, less 1, equal 2 and greater 4", _dpcomp(1, 2) == 1
        && _dpcomp(-1, -1) == 2 && _dpcomp(2, -1) == 4 && _fdpcomp(1, 2) == 1
        && _fdpcomp(3, 3) == 2 && _fdpcomp(2, 1) == 4 && _ldpcomp(1, 2) == 1
        && _ldpcomp(2, 2) == 2 && _ldpcomp(2, 1) == 4);
    check("and a NaN with nothing", _dpcomp(nan, 1) == 0 && _dpcomp(1, nan) == 0
        && _fdpcomp((float)nan, 1) == 0 && _ldpcomp(nan, nan) == 0);
    check("a long double has its class and sign", _ldclass(nan) == 2 && _ldclass(1) == -1
        && _ldtest(&tiny) == -2 && _ldsign(-1) == 0x8000 && _ldsign(1) == 0);
#ifdef _WIN64
    check("the context captured is the caller's", capturesCaller());
#endif
    ExitProcess((unsigned)failures);
}
