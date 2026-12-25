/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Every form of printf and scanf a C runtime exports, called over its limits, and what each
 * answered, one line a call: the result, errno, how often the invalid parameter handler ran,
 * and what is in the buffer or the file. A name's parts say how it is called.
 */

#include "rt.h"

typedef __SIZE_TYPE__ size;
typedef __WCHAR_TYPE__ wchar_t;
typedef int (__cdecl *Function)(size, ...);
__declspec(dllimport) void *__stdcall LoadLibraryA(const char *);
__declspec(dllimport) void *__stdcall GetProcAddress(void *, const char *);
__declspec(dllimport) char *__stdcall GetCommandLineA(void);
#ifdef _WIN64
int _fltused = 0;
#endif

static void *library;
static void *find(const char *name) { return GetProcAddress(library, name); }

static const char *const printers[] = {
    "sprintf", "vsprintf", "_sprintf_l", "_vsprintf_l", "__swprintf_l", "__vswprintf_l",
    "sprintf_s", "vsprintf_s", "_sprintf_s_l", "_vsprintf_s_l",
    "swprintf_s", "vswprintf_s", "_swprintf_s_l", "_vswprintf_s_l",
    "_sprintf_p", "_vsprintf_p", "_sprintf_p_l", "_vsprintf_p_l",
    "_swprintf_p", "_vswprintf_p", "_swprintf_p_l", "_vswprintf_p_l",
    "_swprintf_c", "_vswprintf_c", "_swprintf_c_l", "_vswprintf_c_l",
    "_snprintf", "_vsnprintf", "_snprintf_l", "_vsnprintf_l",
    "_snwprintf", "_vsnwprintf", "_snwprintf_l", "_vsnwprintf_l",
    "_snprintf_c", "_vsnprintf_c", "_snprintf_c_l", "_vsnprintf_c_l",
    "_snprintf_s", "_vsnprintf_s", "_snprintf_s_l", "_vsnprintf_s_l",
    "_snwprintf_s", "_vsnwprintf_s", "_snwprintf_s_l", "_vsnwprintf_s_l",
    "_scprintf", "_vscprintf", "_scprintf_l", "_vscprintf_l",
    "_scprintf_p", "_vscprintf_p", "_scprintf_p_l", "_vscprintf_p_l",
    "_scwprintf", "_vscwprintf", "_scwprintf_l", "_vscwprintf_l",
    "_scwprintf_p", "_vscwprintf_p", "_scwprintf_p_l", "_vscwprintf_p_l",
    "printf", "vprintf", "_printf_l", "_vprintf_l", "printf_s", "vprintf_s", "_printf_s_l",
    "_vprintf_s_l", "_printf_p", "_vprintf_p", "_printf_p_l", "_vprintf_p_l",
    "wprintf", "vwprintf", "_wprintf_l", "_vwprintf_l", "wprintf_s", "vwprintf_s",
    "_wprintf_s_l", "_vwprintf_s_l", "_wprintf_p", "_vwprintf_p", "_wprintf_p_l",
    "_vwprintf_p_l",
    "fprintf", "vfprintf", "_fprintf_l", "_vfprintf_l", "fprintf_s", "vfprintf_s",
    "_fprintf_s_l", "_vfprintf_s_l", "_fprintf_p", "_vfprintf_p", "_fprintf_p_l",
    "_vfprintf_p_l",
    "fwprintf", "vfwprintf", "_fwprintf_l", "_vfwprintf_l", "fwprintf_s", "vfwprintf_s",
    "_fwprintf_s_l", "_vfwprintf_s_l", "_fwprintf_p", "_vfwprintf_p", "_fwprintf_p_l",
    "_vfwprintf_p_l",
};
static const char *const scanners[] = {
    "sscanf", "vsscanf", "_sscanf_l", "sscanf_s", "_sscanf_s_l",
    "swscanf", "vswscanf", "_swscanf_l", "swscanf_s", "_swscanf_s_l",
    "_snscanf", "_snscanf_l", "_snscanf_s", "_snscanf_s_l",
    "_snwscanf", "_snwscanf_l", "_snwscanf_s", "_snwscanf_s_l",
    "scanf", "_scanf_l", "scanf_s", "_scanf_s_l", "wscanf", "_wscanf_l", "wscanf_s",
    "_wscanf_s_l",
    "fscanf", "_fscanf_l", "fscanf_s", "_fscanf_s_l",
    "fwscanf", "_fwscanf_l", "fwscanf_s", "_fwscanf_s_l",
};

/* A name's parts: `v`, where the text goes or comes from, `w`, how, and a locale. */
struct Form { int list, wide, locale; char to, how; };
static struct Form parsed(const char *name)
{
    struct Form form = { 0, 0, 0, 'o', 0 };
    while (*name == '_')
        name++;
    if (*name == 'v')
        form.list = 1, name++;
    if (name[0] == 's' && name[1] == 'n')
        form.to = 'n', name += 2;
    else if (name[0] == 's' && name[1] == 'c' && name[2] != 'a')
        form.to = 'c', name += 2;
    else if (name[0] == 'f' || (name[0] == 's' && name[1] != 'c'))
        form.to = *name++;
    if (*name == 'w')
        form.wide = 1, name++;
    while (*name && *name != '_')
        name++;
    for (; *name; name += 2)
        if (name[1] == 'l')
            form.locale = 1;
        else
            form.how = name[1];
    return form;
}

static char out[4096];
static int used;
static void put(const char *text)
{
    while (*text)
        out[used++] = *text++;
}
static void number(int value)
{
    char digits[12];
    int at = 0;
    unsigned rest = value < 0 ? 0u - (unsigned)value : (unsigned)value;
    if (value < 0)
        out[used++] = '-';
    do
        digits[at++] = (char)('0' + rest % 10);
    while (rest /= 10);
    while (at)
        out[used++] = digits[--at];
}
static void line(void)
{
    unsigned written;
    out[used++] = '\r';
    out[used++] = '\n';
    WriteFile(GetStdHandle((unsigned)-11), out, (unsigned)used, &written, 0);
    used = 0;
}

static int invalid;
static void __cdecl refused(const wchar_t *a, const wchar_t *b, const wchar_t *c, unsigned d, size e)
{
    (void)a, (void)b, (void)c, (void)d, (void)e;
    invalid++;
}

static wchar_t widened[4][32];
/* A text as the form takes it; kept in place `at`. */
static size text(const struct Form *form, const char *from, int at)
{
    int each = 0;
    if (!form->wide || !from)
        return (size)from;
    do
        widened[at][each] = (unsigned char)from[each];
    while (from[each++]);
    return (size)widened[at];
}

/* What was called: its fixed arguments, then the rest as they lie on the stack. */
static size fixed[16], rest[8];
static int taken;
static union { char bytes[80]; wchar_t units[40]; } buffer;

static int call(const char *name, const struct Form *form, const char *format)
{
    Function function = (Function)find(name);
    int *error = ((int *(__cdecl *)(void))find("_errno"))();
    int each = taken;
    fixed[each++] = text(form, format, 0);
    if (form->locale)
        fixed[each++] = 0;
    if (form->list)
        fixed[each++] = (size)rest;
    else
        for (int from = 0; from < 8; from++)
            fixed[each++] = rest[from];
    invalid = 0;
    *error = 0;
    int answer = function(fixed[0], fixed[1], fixed[2], fixed[3], fixed[4], fixed[5], fixed[6],
        fixed[7], fixed[8], fixed[9], fixed[10], fixed[11], fixed[12]);
    put(name);
    put(" ");
    number(answer);
    put(" ");
    number(*error);
    put(" ");
    number(invalid);
    put(" ");
    return answer;
}

/* What the buffer holds: a dot for a terminator, nothing where it was not written. */
static void shown(const struct Form *form)
{
    for (int each = 0; each < 18; each++)
    {
        unsigned unit = form->wide ? buffer.units[each] : (unsigned char)buffer.bytes[each];
        out[used++] = unit == 0 ? '.' : unit < 32 || unit > 126 ? '?' : (char)unit;
    }
    line();
}

static void real(double value, int at)
{
    union { double real; size words[2]; } it;
    it.real = value;
    rest[at] = it.words[0];
    if (sizeof(size) == 4)
        rest[at + 1] = it.words[1];
}

static const char *const formats[] = { "%d|%s|%.2f", "%2$s|%1$d|%3$.2f", 0, "%y|%d", "%2$s|%d",
    "%3$.2f" };

static char *stream(int index)
{
    return ((char *(__cdecl *)(void))find("__iob_func"))() + index * (sizeof(void *) == 8 ? 48 : 32);
}
static void *opened(const char *path, const char *mode)
{
    return ((void *(__cdecl *)(const char *, const char *))find("fopen"))(path, mode);
}
static void reopened(const char *path, const char *mode, void *file)
{
    ((void *(__cdecl *)(const char *, const char *, void *))find("freopen"))(path, mode, file);
}
static void closed(void *file) { ((int (__cdecl *)(void *))find("fclose"))(file); }

static void print(const char *name, int which, size room, int count, int nowhere)
{
    struct Form form = parsed(name);
    void *file = 0;
    taken = 0;
    for (int each = 0; each < 80; each++)
        buffer.bytes[each] = form.wide && (each & 1) ? 0 : '#';
    if (form.to == 's' || form.to == 'n')
        fixed[taken++] = nowhere ? 0 : (size)&buffer;
    if (form.to == 'n' || (form.to == 's' && form.how))
        fixed[taken++] = room;
    if (form.to == 'n' && form.how == 's')
        fixed[taken++] = (size)(long long)count;
    if (form.to == 'f' || form.to == 'o')
    {
        file = form.to == 'o' ? stream(1) : opened("C:\\forms.txt", "w");
        if (form.to == 'o')
            reopened("C:\\forms.txt", "w", file);
        else
            fixed[taken++] = (size)file;
    }
    rest[0] = 42;
    rest[1] = text(&form, "text", 1);
    real(1.5, 2);
    call(name, &form, formats[which]);
    if (file)
    {
        closed(file);
        form.wide = 0;
        for (int each = 0; each < 80; each++)
            buffer.bytes[each] = '#';
        file = opened("C:\\forms.txt", "rb");
        ((size (__cdecl *)(void *, size, size, void *))find("fread"))(&buffer, 1, 80, file);
        closed(file);
    }
    shown(&form);
}

static void scan(const char *name, const char *format, const char *from, int room, int length)
{
    struct Form form = parsed(name);
    struct Form stored = form;
    void *file = 0;
    int whole = -1;
    double number8 = -1;
    taken = 0;
    for (int each = 0; each < 80; each++)
        buffer.bytes[each] = form.wide && (each & 1) ? 0 : '#';
    if (form.to == 's' || form.to == 'n')
        fixed[taken++] = text(&form, from, 1);
    else
    {
        file = opened("C:\\forms.txt", "w");
        while (from && *from)
            ((int (__cdecl *)(int, void *))find("fputc"))(*from++, file);
        closed(file);
        file = form.to == 'o' ? stream(0) : opened("C:\\forms.txt", "r");
        if (form.to == 'o')
            reopened("C:\\forms.txt", "r", file);
        else
            fixed[taken++] = (size)file;
    }
    if (form.to == 'n')
        fixed[taken++] = (size)length;
    int at = 0;
    rest[at++] = (size)&whole;
    rest[at++] = (size)&buffer;
    if (form.how == 's')
        rest[at++] = (size)room;
    rest[at++] = (size)&number8;
    call(name, &form, format);
    number(whole);
    put(" ");
    number((int)(number8 * 100));
    put(" ");
    if (file)
        closed(file);
    shown(&stored);
}

void mainCRTStartup(void)
{
    /* The library is the last word of the command line. */
    const char *word = "msvcrt.dll";
    for (const char *at = GetCommandLineA(); *at; at++)
        if (*at == ' ' && at[1])
            word = at + 1;
    library = LoadLibraryA(word);
    void *(__cdecl *handler)(void *) = find("_set_invalid_parameter_handler");
    if (handler)
        handler((void *)refused);
    for (unsigned each = 0; each < sizeof printers / sizeof *printers; each++)
    {
        const char *name = printers[each];
        struct Form form = parsed(name);
        if (!find(name))
            continue;
        for (int which = 0; which < 6; which++)
            /* A null format and one of no kind are the caller's fault where nothing checks. */
            if (which != 1 && which != 4 && which != 5 || form.how == 'p')
                print(name, which, 32, 31, 0);
        if (form.to == 'n' || (form.to == 's' && form.how))
        {
            static const int rooms[] = { 13, 12, 5, 1, 0 };
            for (int room = 0; room < 5; room++)
                print(name, form.how == 'p', (size)rooms[room], -1, 0);
            print(name, 0, 32, -1, 1);
            print(name, 0, 0, 0, 1);
        }
        if (form.to == 'n' && form.how == 's')
        {
            print(name, 0, 32, 3, 0);
            print(name, 0, 5, 3, 0);
            print(name, 0, 5, 4, 0);
            print(name, 0, 5, 5, 0);
            print(name, 0, 5, 31, 0);
            print(name, 0, 32, 0, 0);
            print(name, 0, 0, 0, 0);
        }
    }
    for (unsigned each = 0; each < sizeof scanners / sizeof *scanners; each++)
    {
        const char *name = scanners[each];
        if (!find(name))
            continue;
        scan(name, "%d %s %lf", "42 text 1.5", 32, 11);
        scan(name, "%d %s %lf", "42 text 1.5", 5, 9);
        scan(name, "%d %s %lf", "42 text 1.5", 4, 5);
        scan(name, "%d %s %lf", "", 32, 0);
        scan(name, "%d %s %lf", "x", 32, 1);
        scan(name, "%d %3c %lf", "42 text 1.5", 3, 11);
        scan(name, "%d %3c %lf", "42 text 1.5", 2, 11);
        scan(name, "%d %[a-t] %lf", "42 text 1.5", 32, 11);
        scan(name, 0, "42 text 1.5", 32, 11);
    }
    ExitProcess(0);
}
