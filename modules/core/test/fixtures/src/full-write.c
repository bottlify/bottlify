/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A program that fills its bottle with as many MiB as its command line says, writes a file of
 * 24 MiB, writes over it at places no piece of the file ends at, and reads it back - while a
 * neighbour walks all the memory, the bytes being written with it. It prints a line a check, and
 * ends with how many failed.
 */
#include "rt.h"
__declspec(dllimport) void *__stdcall VirtualAlloc(void *, __SIZE_TYPE__, unsigned, unsigned);
__declspec(dllimport) char *__stdcall GetCommandLineA(void);
__declspec(dllimport) void *__stdcall CreateFileA(const char *, unsigned, unsigned, void *,
    unsigned, unsigned, void *);
__declspec(dllimport) int __stdcall ReadFile(void *, void *, unsigned, unsigned *, void *);
__declspec(dllimport) unsigned __stdcall SetFilePointer(void *, int, int *, unsigned);
__declspec(dllimport) void *__stdcall CreateThread(void *, __SIZE_TYPE__,
    unsigned (__stdcall *)(void *), void *, unsigned, unsigned *);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *, unsigned);
__declspec(dllimport) void __stdcall Sleep(unsigned);

#define MIB (1u << 20)
#define FILE_BYTES (24 * MIB)
#define OVERS 200
/* A run written over: across the end of a frame of the program's memory, and of a file's piece. */
#define STEP 1012
#define OVER (89 * STEP)
#define MOST 1024

static unsigned char *blocks[MOST];
static unsigned count = 0;
static unsigned char *bytes;
static volatile int over = 0;
/* The round each step of the file was written in last. */
static unsigned char last[FILE_BYTES / STEP + 1];

/* What the file holds at `at`, a multiple of 4, written in round `round`. */
static unsigned word(unsigned at, unsigned round) { return (at + round) * 2654435761u + round; }
static unsigned place(unsigned one) { return one * 7919u % ((FILE_BYTES - OVER) / STEP) * STEP; }

static unsigned __stdcall neighbour(void *unused)
{
    while (!over)
    {
        for (unsigned one = 0; one < count && !over; one++)
        {
            for (unsigned at = 0; at < MIB; at += 65536) { blocks[one][at + 4]++; }
            /* Or two threads on one processor do nothing but page. */
            if (one % 8 == 0) { Sleep(1); }
        }
    }
    return 0;
}

int mainCRTStartup(void)
{
    const char *line = GetCommandLineA();
    unsigned wanted = 0, moved = 0, written = 1, wrong = 0;
    while (*line) { line++; }
    while (line[-1] >= '0' && line[-1] <= '9') { line--; }
    while (*line) { wanted = wanted * 10 + (unsigned)(*line++ - '0'); }
    bytes = VirtualAlloc(0, MIB + 65536, 0x3000, 4);
    while (count < wanted && (blocks[count] = VirtualAlloc(0, MIB, 0x3000, 4)) != 0)
    {
        for (unsigned at = 0; at < MIB; at += 4096) { *(unsigned *)(blocks[count] + at) = count; }
        count++;
    }
    check("the bottle is filled", bytes != 0 && count == wanted);
    void *beating = CreateThread(0, 0, neighbour, 0, 0, 0);
    void *file = CreateFileA("C:\\save.bin", 0xc0000000u, 0, 0, 2, 0, 0);
    for (unsigned from = 0; from < FILE_BYTES; from += MIB)
    {
        for (unsigned at = 0; at < MIB; at += 4)
        {
            *(unsigned *)(bytes + 5000 + at) = word(from + at, 0);
        }
        written &= WriteFile(file, bytes + 5000, MIB, &moved, 0) && moved == MIB;
    }
    check("the file is written", written);
    for (unsigned one = 1; one <= OVERS; one++)
    {
        for (unsigned at = 0; at < OVER; at += 4)
        {
            *(unsigned *)(bytes + 5000 + at) = word(place(one) + at, one);
        }
        for (unsigned step = 0; step < OVER / STEP; step++)
        {
            last[place(one) / STEP + step] = (unsigned char)one;
        }
        SetFilePointer(file, (int)place(one), 0, 0);
        written &= WriteFile(file, bytes + 5000, OVER, &moved, 0) && moved == OVER;
    }
    check("and written over", written);
    SetFilePointer(file, 0, 0, 0);
    for (unsigned from = 0; from < FILE_BYTES; from += MIB)
    {
        wrong += !ReadFile(file, bytes + 5000, MIB, &moved, 0) || moved != MIB;
        for (unsigned at = 0; at < MIB; at += 4)
        {
            wrong += *(unsigned *)(bytes + 5000 + at) != word(from + at, last[(from + at) / STEP]);
        }
    }
    check("each byte is the one written last", wrong == 0);
    over = 1;
    WaitForSingleObject(beating, 0xffffffffu);
    wrong = 0;
    for (unsigned one = 1; one < count; one++)
    {
        for (unsigned at = 0; at < MIB; at += 4096)
        {
            wrong += *(unsigned *)(blocks[one] + at) != one;
        }
    }
    check("the rest is as it was written", wrong == 0);
    ExitProcess(failures);
    return 0;
}
