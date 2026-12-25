/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Every variadic printer and reader of each C runtime, called as a compiler calls it: a double,
 * an int after it, a quadword and a string, narrow and wide. A 64-bit caller's double is whole
 * only where both halves of its slot are taken.
 */

#include "rt.h"

typedef __SIZE_TYPE__ size;
typedef __WCHAR_TYPE__ wchar_t;
__declspec(dllimport) void *__stdcall LoadLibraryA(const char *);
__declspec(dllimport) void *__stdcall GetProcAddress(void *, const char *);
#ifdef _WIN64
/* What support.c gives a 32-bit fixture. */
int _fltused = 0;
#endif

typedef int (__cdecl *Printer)();
static void *library;
static void *find(const char *name) { return GetProcAddress(library, name); }

static int equal(const char *left, const char *right)
{
    while (*left && *left == *right)
        left++, right++;
    return *left == *right;
}
static char narrow[200], file[400];
static wchar_t wide[200];
/* The wide text in `narrow`. */
static const char *narrowed(void)
{
    int at = 0;
    do
        narrow[at] = (char)wide[at];
    while (wide[at++]);
    return narrow;
}

#define TEXT "%g %.3f %d %I64x %s"
#define VALUES 1.5, -2.25, 7, 0x123456789aLL
#define WANTED "1.5 -2.250 7 123456789a end"
#define LENGTH 27

static void prints(const char *who)
{
    char line[80];
    static const char *const names[] = { "sprintf", "_snprintf", "sprintf_s", "_snprintf_s",
        "_snwprintf", "swprintf_s", "_snwprintf_s", "_scprintf", "_scwprintf" };
    for (int each = 0; each < 9; each++)
    {
        void *it = find(names[each]);
        int length = 0;
        const char *made = WANTED;
        if (!it)
            continue;
        narrow[0] = 0;
        wide[0] = 0;
        switch (each)
        {
            case 0:
                length = ((int (__cdecl *)(char *, const char *, ...))it)(narrow, TEXT, VALUES, "end");
                made = narrow;
                break;
            case 1:
            case 2:
                length = ((int (__cdecl *)(char *, size, const char *, ...))it)(narrow, 200, TEXT,
                    VALUES, "end");
                made = narrow;
                break;
            case 3:
                length = ((int (__cdecl *)(char *, size, size, const char *, ...))it)(narrow, 200,
                    199, TEXT, VALUES, "end");
                made = narrow;
                break;
            case 4:
            case 5:
                length = ((int (__cdecl *)(wchar_t *, size, const wchar_t *, ...))it)(wide, 200,
                    L"" TEXT, VALUES, L"end");
                made = narrowed();
                break;
            case 6:
                length = ((int (__cdecl *)(wchar_t *, size, size, const wchar_t *, ...))it)(wide,
                    200, 199, L"" TEXT, VALUES, L"end");
                made = narrowed();
                break;
            case 7:
                length = ((int (__cdecl *)(const char *, ...))it)(TEXT, VALUES, "end");
                break;
            case 8:
                length = ((int (__cdecl *)(const wchar_t *, ...))it)(L"" TEXT, VALUES, L"end");
                break;
        }
        int at = 0;
        for (const char *from = who; *from; from++)
            line[at++] = *from;
        line[at++] = ' ';
        for (const char *from = names[each]; *from; from++)
            line[at++] = *from;
        line[at] = 0;
        check(line, length == LENGTH && equal(made, WANTED));
    }
}

static void streams(const char *who)
{
    void *(__cdecl *open)(const char *, const char *) = find("fopen");
    void *(__cdecl *reopen)(const char *, const char *, void *) = find("freopen");
    int (__cdecl *close)(void *) = find("fclose");
    size (__cdecl *read)(void *, size, size, void *) = find("fread");
    char *(__cdecl *standard)(void) = find("__iob_func");
    void *out = standard() + (sizeof(void *) == 8 ? 48 : 32);

    reopen("C:\\out.txt", "wb", out);
    int good = ((int (__cdecl *)(const char *, ...))find("printf"))(TEXT "|", VALUES, "end") == 28;
    good &= ((int (__cdecl *)(const wchar_t *, ...))find("wprintf"))(L"" TEXT "|", VALUES, L"end")
        == 28;
    good &= ((int (__cdecl *)(void *, const char *, ...))find("fprintf"))(out, TEXT "|", VALUES,
        "end") == 28;
    good &= ((int (__cdecl *)(void *, const wchar_t *, ...))find("fwprintf"))(out, L"" TEXT "|",
        VALUES, L"end") == 28;
    close(out);
    void *from = open("C:\\out.txt", "rb");
    size length = read(file, 1, sizeof file, from);
    close(from);
    /* A wide printer's text is two bytes a character in a binary stream. */
    int at = 0;
    for (int part = 0; part < 4; part++)
    {
        int unit = 1 + part % 2;
        for (int each = 0; each < 28; each++, at += unit)
            good &= file[at] == (WANTED "|")[each] && (unit == 1 || file[at + 1] == 0);
    }
    good &= length == 28 * 6;
    checkIn(who, "printf, wprintf, fprintf and fwprintf", good);

    double real = 0;
    float single = 0;
    int whole = 0;
    char word[8];
    from = open("C:\\in.txt", "wb");
    ((int (__cdecl *)(void *, const char *, ...))find("fprintf"))(from, "%f %f %d %s", 1.5, 2.5, 7,
        "end");
    close(from);
    from = open("C:\\in.txt", "rb");
    int taken = ((int (__cdecl *)(void *, const char *, ...))find("fscanf"))(from, "%lf %f %d %s",
        &real, &single, &whole, word);
    close(from);
    checkIn(who, "fscanf", taken == 4 && real == 1.5 && single == 2.5f && whole == 7
        && equal(word, "end"));
    real = single = whole = 0;
    taken = ((int (__cdecl *)(const char *, const char *, ...))find("sscanf"))("1.5 2.5 7 end",
        "%lf %f %d %s", &real, &single, &whole, word);
    checkIn(who, "sscanf", taken == 4 && real == 1.5 && single == 2.5f && whole == 7
        && equal(word, "end"));
}

void mainCRTStartup(void)
{
    static const char *const libraries[] = { "msvcrt.dll", "MSVCR80.dll", "MSVCR90.dll",
        "MSVCR120.dll" };
    for (int each = 0; each < 4; each++)
    {
        library = LoadLibraryA(libraries[each]);
        prints(libraries[each]);
        streams(libraries[each]);
    }
    ExitProcess((unsigned)failures);
}
