/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What `<filesystem>`, `<fstream>` and `<random>` of Visual C++ 2013 ask of the C++
 * library, in narrow and wide names at both widths. Every answer here is one Microsoft's
 * own library gave this program over the same kernel32.
 */

#include "rt.h"

typedef __SIZE_TYPE__ size;

namespace std {
struct _iobuf;
__declspec(dllimport) unsigned __cdecl _Random_device();
namespace tr2 {
namespace sys {
enum class file_type { unknown, not_found, regular, directory };
struct space_info { unsigned long long capacity, free, available; };
#define DECLARED(T) \
    __declspec(dllimport) unsigned long long __cdecl _File_size(const T *); \
    __declspec(dllimport) long long __cdecl _Last_write_time(const T *); \
    __declspec(dllimport) void __cdecl _Last_write_time(const T *, long long); \
    __declspec(dllimport) file_type __cdecl _Stat(const T *, int &); \
    __declspec(dllimport) file_type __cdecl _Lstat(const T *, int &); \
    __declspec(dllimport) int __cdecl _Equivalent(const T *, const T *); \
    __declspec(dllimport) space_info __cdecl _Statvfs(const T *); \
    __declspec(dllimport) void *__cdecl _Open_dir(T (&)[260], const T *, int &, file_type &); \
    __declspec(dllimport) T *__cdecl _Read_dir(T (&)[260], void *, file_type &); \
    __declspec(dllimport) T *__cdecl _Current_get(T (&)[260]); \
    __declspec(dllimport) bool __cdecl _Current_set(const T *); \
    __declspec(dllimport) int __cdecl _Copy_file(const T *, const T *, bool); \
    __declspec(dllimport) int __cdecl _Rename(const T *, const T *); \
    __declspec(dllimport) int __cdecl _Link(const T *, const T *); \
    __declspec(dllimport) int __cdecl _Symlink(const T *, const T *); \
    __declspec(dllimport) int __cdecl _Unlink(const T *); \
    __declspec(dllimport) int __cdecl _Make_dir(const T *); \
    __declspec(dllimport) bool __cdecl _Remove_dir(const T *);
DECLARED(char)
DECLARED(wchar_t)
__declspec(dllimport) void __cdecl _Close_dir(void *);
}
}
}
struct _iobuf;
namespace std {
__declspec(dllimport) ::_iobuf *__cdecl _Fiopen(const char *, int, int);
__declspec(dllimport) ::_iobuf *__cdecl _Fiopen(const wchar_t *, int, int);
}

extern "C" {
struct Cvtvec { unsigned page, longest; int isClocale; unsigned char lead[32]; };
__declspec(dllimport) Cvtvec __cdecl _Getcvt(void);
__declspec(dllimport) int __cdecl fclose(_iobuf *);
__declspec(dllimport) long __cdecl ftell(_iobuf *);
__declspec(dllimport) int __cdecl fputc(int, _iobuf *);
__declspec(dllimport) short __cdecl _Dtest(double *);
__declspec(dllimport) short __cdecl _Dscale(double *, long);
__declspec(dllimport) short __cdecl _Exp(double *, double, long);
__declspec(dllimport) short __cdecl _FExp(float *, float, long);
__declspec(dllimport) double __cdecl _Sinh(double, double);
__declspec(dllimport) double __cdecl _Cosh(double, double);
#ifdef _WIN64
int _fltused = 0;
#endif
}

using namespace std::tr2::sys;

/* A name in the character asked for: four at a time, as a call takes at most two. */
template <typename T> static const T *name(const char *text)
{
    static T kept[4][300];
    static unsigned next;
    T *at = kept[next++ % 4];
    unsigned i = 0;
    do
    {
        at[i] = (T)text[i];
    } while (text[i++]);
    return at;
}
template <typename T> static bool same(const T *left, const char *right)
{
    while (*left && *left == (T)*right)
    {
        left++;
        right++;
    }
    return *left == (T)*right;
}

enum { in = 1, out = 2, at_end = 4, app = 8, trunc = 0x10, binary = 0x20, nocreate = 0x40,
    noreplace = 0x80 };

/* A file of so many bytes. */
template <typename T> static void make(const char *path, int bytes)
{
    _iobuf *file = std::_Fiopen(name<T>(path), out | binary, 0x40);
    while (file && bytes--)
    {
        fputc('x', file);
    }
    fclose(file);
}
/* Opens a file of five bytes, or none, and writes one: where it began, and the file after. */
template <typename T> static int opened(int mode, bool there)
{
    int error;
    if (_Stat(name<T>("mode"), error) == file_type::regular)
    {
        _Unlink(name<T>("mode"));
    }
    if (there)
    {
        make<T>("mode", 5);
    }
    _iobuf *file = std::_Fiopen(name<T>("mode"), mode, 0x40);
    if (!file)
    {
        return -1;
    }
    int began = ftell(file);
    fputc('y', file);
    fclose(file);
    return began * 10 + (int)_File_size(name<T>("mode"));
}

template <typename T> static void files()
{
    T path[260], at[260];
    int error = 7;
    check("a folder is made once", _Make_dir(name<T>("d")) == 1 && _Make_dir(name<T>("d")) == 0
        && _Make_dir(name<T>("none\\d")) == -1);
    make<T>("d\\a", 7);
    check("a file has its size, a folder and nothing have none",
        _File_size(name<T>("d\\a")) == 7 && _File_size(name<T>("d")) == 0
        && _File_size(name<T>("d\\none")) == 0);
    check("a name is a file, a folder or nobody's",
        _Stat(name<T>("d\\a"), error) == file_type::regular && error == 0
        && _Lstat(name<T>("d"), error) == file_type::directory && error == 0
        && _Stat(name<T>("d\\none"), error) == file_type::not_found && error == 0
        && _Stat(name<T>("none\\a"), error) == file_type::not_found && error == 0);
    long long wrote = _Last_write_time(name<T>("d\\a"));
    _Last_write_time(name<T>("d\\a"), wrote + 1000);
    check("it was written since 2020, and setting that moves nothing",
        wrote > 1577836800 && _Last_write_time(name<T>("d\\a")) == wrote
        && _Last_write_time(name<T>("d\\none")) == 0);
    check("a copy is made, refused over one there, and made over it",
        _Copy_file(name<T>("d\\a"), name<T>("d\\b"), true) == 0
        && _Copy_file(name<T>("d\\a"), name<T>("d\\b"), true) == 80
        && _Copy_file(name<T>("d\\a"), name<T>("d\\b"), false) == 0
        && _Copy_file(name<T>("d\\none"), name<T>("d\\c"), false) == 2
        && _File_size(name<T>("d\\b")) == 7);
    check("a file is renamed, and not over another",
        _Rename(name<T>("d\\b"), name<T>("d\\c")) == 0
        && _Rename(name<T>("d\\b"), name<T>("d\\c")) == 2
        && _Rename(name<T>("d\\a"), name<T>("d\\c")) == 183);
    check("a second name is the same file",
        _Link(name<T>("d\\a"), name<T>("d\\l")) == 0
        && _Link(name<T>("d\\a"), name<T>("d\\l")) == 183
        && _Equivalent(name<T>("d\\a"), name<T>("d\\l")) == 1
        && _Equivalent(name<T>("d\\a"), name<T>("d\\c")) == 0
        && _Equivalent(name<T>("d\\a"), name<T>("d\\none")) == 0
        && _Equivalent(name<T>("d\\none"), name<T>("d\\none")) == -1
        && _Equivalent(name<T>("d"), name<T>("d")) == -1);
    check("a symbolic link is made, and has no size",
        _Symlink(name<T>("a"), name<T>("d\\s")) == 0
        && _Stat(name<T>("d\\s"), error) == file_type::regular
        && _File_size(name<T>("d\\s")) == 0);

    unsigned listed = 0;
    file_type type = file_type::unknown;
    void *search = _Open_dir(at, name<T>("d"), error, type);
    bool right = search && error == 0;
    while (*at)
    {
        listed = listed * 10 + (same(at, "a") ? 1 : same(at, "c") ? 2 : same(at, "l") ? 3
            : same(at, "s") ? 4 : 9);
        right = right && type == file_type::regular && _Read_dir(at, search, type) == at;
    }
    _Close_dir(search);
    check("a folder is listed without itself and its parent",
        right && listed == 1234 && type == file_type::unknown);
    type = file_type::directory;
    _Make_dir(name<T>("d\\e"));
    right = !_Open_dir(at, name<T>("d\\e"), error, type) && error == 0 && !*at
        && type == file_type::unknown;
    check("an empty one is no search and no error, one not there an error",
        right && !_Open_dir(at, name<T>("d\\none"), error, type) && error == 161 && !*at);
    check("a folder goes when it is empty", !_Remove_dir(name<T>("d"))
        && _Remove_dir(name<T>("d\\e")) && !_Remove_dir(name<T>("d\\e")));
    check("a name is taken away, a folder's not",
        _Unlink(name<T>("d\\a")) == 0 && _Unlink(name<T>("d\\a")) == 2
        && _Unlink(name<T>("d")) == 5 && _Unlink(name<T>("d\\l")) == 0
        && _Unlink(name<T>("d\\c")) == 0 && _Unlink(name<T>("d\\s")) == 0);
    _Current_get(path);
    check("the current folder is set and told", _Current_set(name<T>("d"))
        && _Current_get(at) == at && !same(at, "") && !_Current_set(name<T>("none"))
        && _Current_set(path) && _Remove_dir(name<T>("d")));
    space_info space = _Statvfs(name<T>("C:"));
    space_info none = _Statvfs(name<T>("d\\none"));
    check("a volume has its room", space.capacity > space.free && space.free > 0
        && space.available == space.free && !none.capacity && !none.free && !none.available);

    /* Ten times where the file stood as it opened, and its size after one more byte. */
    static const struct { int mode, missing, there; } modes[] = {
        { 0, -1, -1 }, { in, -1, 5 }, { out, 1, 1 }, { in | out, -1, 5 }, { app, 1, 6 },
        { in | app, 1, 6 }, { out | at_end, 1, 1 }, { in | out | at_end, -1, 56 },
        { in | out | trunc, 1, 1 }, { in | trunc, -1, -1 }, { app | trunc, -1, -1 },
        { out | nocreate, -1, 5 }, { app | nocreate, 1, 6 }, { out | trunc | nocreate, 1, 1 },
        { out | noreplace, 1, -1 }, { app | noreplace, 1, -1 }, { in | noreplace, -1, 5 },
        { out | nocreate | noreplace, -1, -1 },
    };
    right = true;
    for (const auto &each : modes)
    {
        right = right && opened<T>(each.mode | binary, false) == each.missing
            && opened<T>(each.mode | binary, true) == each.there;
    }
    check("a stream's file opens as its mode says", right);
    _Unlink(name<T>("mode"));
}

/* Doubles by their bits; their results within a few of the last. */
static double number(unsigned long long bits) { return *(double *)&bits; }
static bool near(double value, unsigned long long bits)
{
    long long apart = *(long long *)&value - (long long)bits;
    return apart >= -2 && apart <= 2;
}

extern "C" void mainCRTStartup()
{
    Cvtvec conversion = _Getcvt();
    bool right = conversion.page == 0 && conversion.longest == 1 && conversion.isClocale == 1;
    for (unsigned char lead : conversion.lead)
    {
        right = right && lead == 0;
    }
    check("the C locale converts byte for byte", right);
    check("a random device's numbers differ", std::_Random_device() != std::_Random_device());

    double x = number(1);
    right = _Dtest(&x) == -2;
    x = number(0x3ff0000000000000);
    right = right && _Dscale(&x, -1074) == -1 && near(x, 1) && _Dscale(&x, -1) == 0 && x == 0;
    x = number(0x3ff5555555555555);
    right = right && _Dscale(&x, 2000) == 1 && near(x, 0x7ff0000000000000);
    check("a number is scaled, and its class told", right);
    x = number(0x4086300000000000);
    right = _Exp(&x, 1, -2000) == -1 && near(x, 0x02f3e21a464507f9);
    x = 1;
    right = right && _Exp(&x, -2, 1) == -1 && near(x, 0xc025bf0a8b145769);
    x = 8192;
    right = right && _Exp(&x, -2, 0) == 1 && x > 0;
    float single = 90;
    right = right && _FExp(&single, 1, -50) == -1 && single > 1.083935e24f
        && single < 1.083937e24f;
    check("an exponential is as large as its product", right);
    check("and a hyperbolic function", _Cosh(number(0x4086340000000000), 0) == 0
        && near(_Sinh(1, 1), 0x3ff2cd9fc44eb982) && near(_Cosh(0, -2), 0xc000000000000000));
    files<char>();
    files<wchar_t>();
    ExitProcess((unsigned)failures);
}
