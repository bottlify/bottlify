/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A program that fills its bottle with as many MiB as its command line says and writes two files
 * of 24 MiB through the C library, as most do: bytes as they are, and text, whose line ends it
 * turns. Both are read back by the system's calls. It prints a line a check, and ends with how
 * many failed.
 */
#include "rt.h"
__declspec(dllimport) void *__stdcall VirtualAlloc(void *, __SIZE_TYPE__, unsigned, unsigned);
__declspec(dllimport) char *__stdcall GetCommandLineA(void);
__declspec(dllimport) void *__stdcall CreateFileA(const char *, unsigned, unsigned, void *,
    unsigned, unsigned, void *);
__declspec(dllimport) int __stdcall ReadFile(void *, void *, unsigned, unsigned *, void *);
__declspec(dllimport) void *__cdecl fopen(const char *, const char *);
__declspec(dllimport) __SIZE_TYPE__ __cdecl fwrite(const void *, __SIZE_TYPE__, __SIZE_TYPE__,
    void *);
__declspec(dllimport) int __cdecl fclose(void *);

#define MIB (1u << 20)
#define FILE_BYTES (24 * MIB)
/* A line of text, and as it lies in the file, with a carriage return before its end. */
#define LINE 64

static unsigned char *bytes;

static unsigned word(unsigned at) { return at * 2654435761u + 1; }
static char letter(unsigned line, unsigned at) { return (char)('a' + (line * 7 + at * 3) % 26); }

static void *opened(const char *path) { return CreateFileA(path, 0x80000000u, 1, 0, 3, 0, 0); }

int mainCRTStartup(void)
{
    const char *line = GetCommandLineA();
    unsigned wanted = 0, count = 0, moved = 0, whole = 1, wrong = 0;
    while (*line) { line++; }
    while (line[-1] >= '0' && line[-1] <= '9') { line--; }
    while (*line) { wanted = wanted * 10 + (unsigned)(*line++ - '0'); }
    bytes = VirtualAlloc(0, 2 * MIB, 0x3000, 4);
    for (; count < wanted; count++)
    {
        unsigned char *block = VirtualAlloc(0, MIB, 0x3000, 4);
        for (unsigned at = 0; block != 0 && at < MIB; at += 4096) { block[at] = 1; }
    }
    void *file = fopen("C:\\save.bin", "wb");
    for (unsigned from = 0; from < FILE_BYTES; from += MIB)
    {
        for (unsigned at = 0; at < MIB; at += 4)
        {
            *(unsigned *)(bytes + 5000 + at) = word(from + at);
        }
        whole &= fwrite(bytes + 5000, 1, MIB, file) == MIB;
    }
    whole &= fclose(file) == 0;
    check("bytes are written", whole);
    file = fopen("C:\\save.txt", "wt");
    for (unsigned from = 0; from < FILE_BYTES / LINE; from += MIB / LINE)
    {
        for (unsigned at = 0; at < MIB; at++)
        {
            bytes[5000 + at] = at % LINE == LINE - 1 ? '\n' : letter(from + at / LINE, at % LINE);
        }
        whole &= fwrite(bytes + 5000, 1, MIB, file) == MIB;
    }
    whole &= fclose(file) == 0;
    check("and text", whole);
    file = opened("C:\\save.bin");
    for (unsigned from = 0; from < FILE_BYTES; from += MIB)
    {
        wrong += !ReadFile(file, bytes + 5000, MIB, &moved, 0) || moved != MIB;
        for (unsigned at = 0; at < MIB; at += 4)
        {
            wrong += *(unsigned *)(bytes + 5000 + at) != word(from + at);
        }
    }
    check("the bytes are those written", wrong == 0);
    wrong = 0;
    file = opened("C:\\save.txt");
    for (unsigned row = 0; row < FILE_BYTES / LINE; row += 8192)
    {
        wrong += !ReadFile(file, bytes, 8192 * (LINE + 1), &moved, 0) || moved != 8192 * (LINE + 1);
        for (unsigned at = 0; at < 8192 * (LINE + 1); at++)
        {
            unsigned in = at % (LINE + 1);
            wrong += bytes[at] != (in == LINE ? '\n' : in == LINE - 1 ? '\r'
                : letter(row + at / (LINE + 1), in));
        }
    }
    check("the text is that written", wrong == 0);
    ExitProcess(failures);
    return 0;
}
