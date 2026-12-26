/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A program that fills its bottle with as many MiB as its command line says, then reads a file
 * through in pieces of 1 MiB. Meanwhile a neighbour writes the bytes on both sides of the buffer
 * and walks all the rest, so the buffer's own memory goes out while the read waits; and, where
 * the command line has a "!", a reader is ended in the middle of a read, its file closed. It
 * prints a line a check, and ends with how many failed.
 */
#include "rt.h"
__declspec(dllimport) void *__stdcall VirtualAlloc(void *, __SIZE_TYPE__, unsigned, unsigned);
__declspec(dllimport) char *__stdcall GetCommandLineA(void);
__declspec(dllimport) void *__stdcall CreateFileA(const char *, unsigned, unsigned, void *,
    unsigned, unsigned, void *);
__declspec(dllimport) int __stdcall ReadFile(void *, void *, unsigned, unsigned *, void *);
__declspec(dllimport) unsigned __stdcall SetFilePointer(void *, int, int *, unsigned);
__declspec(dllimport) int __stdcall CloseHandle(void *);
__declspec(dllimport) void *__stdcall CreateThread(void *, __SIZE_TYPE__,
    unsigned (__stdcall *)(void *), void *, unsigned, unsigned *);
__declspec(dllimport) int __stdcall TerminateThread(void *, unsigned);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *, unsigned);
__declspec(dllimport) void __stdcall Sleep(unsigned);
__declspec(dllimport) void *__stdcall CreateFileMappingA(void *, void *, unsigned, unsigned,
    unsigned, const char *);
__declspec(dllimport) void *__stdcall MapViewOfFile(void *, unsigned, unsigned, unsigned,
    __SIZE_TYPE__);

#define MIB (1u << 20)
#define PIECE MIB
/* The buffer begins and ends inside a frame, whose other bytes are the neighbour's. */
#define ASIDE 5000
#define FILE_BYTES (32 * MIB)
#define MOST 1024

static unsigned char *blocks[MOST];
static unsigned count = 0;
static unsigned char *beside;
static volatile int over = 0;
static volatile int reading = 0;

/* What the file holds at each multiple of 4: no two alike. */
static unsigned word(unsigned at) { return at * 2654435761u + 1; }

static unsigned __stdcall neighbour(void *unused)
{
    unsigned round = 0;
    while (!over)
    {
        round++;
        for (unsigned at = 0; at < ASIDE; at += 4)
        {
            *(volatile unsigned *)(beside + at) = round;
            *(volatile unsigned *)(beside + ASIDE + PIECE + at) = round;
        }
        for (unsigned one = 0; one < count && !over; one++)
        {
            for (unsigned at = 0; at < MIB; at += 65536) { blocks[one][at + 4]++; }
        }
    }
    return 0;
}

static unsigned __stdcall ended(void *file)
{
    unsigned read;
    reading = 1;
    while (ReadFile(file, blocks[0] + 8192, MIB - 8192, &read, 0) && read != 0) { }
    return 0;
}

static void *opened(void) { return CreateFileA("C:\\App\\data.bin", 0x80000000u, 1, 0, 3, 0, 0); }

/* The file read through from its start: whether every byte of it came where it was asked. */
static int readThrough(void *file)
{
    unsigned read = 0, wrong = 0;
    SetFilePointer(file, 0, 0, 0);
    for (unsigned from = 0; from < FILE_BYTES; from += PIECE)
    {
        if (!ReadFile(file, beside + ASIDE, PIECE, &read, 0) || read != PIECE) { return 0; }
        for (unsigned at = 0; at < PIECE; at += 4)
        {
            wrong += *(unsigned *)(beside + ASIDE + at) != word(from + at);
        }
    }
    return wrong == 0;
}

int mainCRTStartup(void)
{
    const char *line = GetCommandLineA();
    unsigned wanted = 0;
    int ends = 0;
    while (*line) { ends |= *line++ == '!'; }
    while (line[-1] >= '0' && line[-1] <= '9') { line--; }
    while (*line) { wanted = wanted * 10 + (unsigned)(*line++ - '0'); }
    beside = VirtualAlloc(0, PIECE + 2 * ASIDE, 0x3000, 4);
    while (count < wanted && (blocks[count] = VirtualAlloc(0, MIB, 0x3000, 4)) != 0)
    {
        for (unsigned at = 0; at < MIB; at += 4096) { *(unsigned *)(blocks[count] + at) = count; }
        count++;
    }
    check("the bottle is filled", beside != 0 && count == wanted);

    if (ends)
    {
        void *half = opened();
        void *reader = CreateThread(0, 0, ended, half, 0, 0);
        /* Not while it starts, which the loader's lock is held for. */
        while (!reading) { Sleep(0); }
        Sleep(1);
        TerminateThread(reader, 0);
        CloseHandle(half);
        check("a thread ended in a read is ended", WaitForSingleObject(reader, 10000) == 0);
    }

    void *beating = CreateThread(0, 0, neighbour, 0, 0, 0);
    void *file = opened();
    check("the file is read", readThrough(file));
    check("and read again", readThrough(file));
    const unsigned char *view = MapViewOfFile(CreateFileMappingA(file, 0, 2, 0, 0, 0), 4, 0, 0, 0);
    unsigned apart = view == 0;
    for (unsigned at = 0; view != 0 && at < FILE_BYTES; at += 4096)
    {
        apart += *(const unsigned *)(view + at) != word(at);
    }
    check("and touched through a view", apart == 0);
    over = 1;
    WaitForSingleObject(beating, 0xffffffffu);

    unsigned first = *(unsigned *)beside, wrong = 0;
    for (unsigned at = 0; at < ASIDE; at += 4)
    {
        wrong += *(unsigned *)(beside + at) != first
            || *(unsigned *)(beside + ASIDE + PIECE + at) != first;
    }
    check("the bytes on both sides are the neighbour's", first != 0 && wrong == 0);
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
