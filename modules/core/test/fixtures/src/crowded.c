/*
 * A program short of memory that faults under a library's frame: the library guards a call in
 * which the program fills as many MiB as its command line says, reads a file of its own through,
 * and faults. What handles it is read from the library, whose file nobody has read since; then a
 * call reads a table of the library itself, and writes it to a file.
 * It prints a line a check, and ends with how many failed.
 */
#include "rt.h"
__declspec(dllimport) void *__stdcall VirtualAlloc(void *, __SIZE_TYPE__, unsigned, unsigned);
__declspec(dllimport) char *__stdcall GetCommandLineA(void);
__declspec(dllimport) void *__stdcall LoadLibraryA(const char *);
__declspec(dllimport) void *__stdcall GetProcAddress(void *, const char *);
__declspec(dllimport) void *__stdcall CreateFileA(const char *, unsigned, unsigned, void *,
    unsigned, unsigned, void *);
__declspec(dllimport) int __stdcall ReadFile(void *, void *, unsigned, unsigned *, void *);

/* Data of the program's own image, first touched by the host. */
static unsigned char piece[0x10000];

static void crowd(void)
{
    const char *line = GetCommandLineA();
    unsigned blocks = 0;
    while (*line) { line++; }
    while (line[-1] >= '0' && line[-1] <= '9') { line--; }
    while (*line) { blocks = blocks * 10 + (unsigned)(*line++ - '0'); }
    for (; blocks > 0; blocks--)
    {
        volatile unsigned char *block = VirtualAlloc(0, 1 << 20, 0x3000, 4);
        for (unsigned at = 0; block != 0 && at < 1 << 20; at += 4096) { block[at] = 1; }
    }
    void *file = CreateFileA("C:\\App\\data.bin", 0x80000000u, 1, 0, 3, 0, 0);
    unsigned read = 0, total = 0;
    while (ReadFile(file, piece, sizeof piece, &read, 0) && read != 0) { total += read; }
    check("the file is read", total == 48u << 20 && piece[7] == 7);
    *(volatile int *)0 = 1;
}

int mainCRTStartup(void)
{
    void *library = LoadLibraryA("C:\\App\\guard.dll");
    int (__cdecl *guarded)(void (__cdecl *)(void)) =
        (int (__cdecl *)(void (__cdecl *)(void)))GetProcAddress(library, "guarded");
    check("the library is there", guarded != 0);
    check("the exception is handled", guarded(crowd) == 7);
    void *out = CreateFileA("C:\\table.bin", 0x40000000u, 0, 0, 2, 0, 0);
    unsigned wrote = 0;
    check("a call reads the library's table",
        WriteFile(out, GetProcAddress(library, "after"), 0x10000, &wrote, 0) && wrote == 0x10000);
    ExitProcess(failures);
    return 0;
}
