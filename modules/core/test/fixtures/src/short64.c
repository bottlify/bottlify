/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A 64-bit program in a bottle short of memory, by what its command line's last letter and the
 * numbers after it ask (`short64.exe f 100`). What it wrote it reads back: 2 where a word is
 * not as written, 1 where a block was refused, 3 where the child did not start.
 *
 *   c              ends with 7: the child of `f` and `s`
 *   f mib          one block written, a word a frame, then the child started; its code
 *   s blocks       blocks of 1 MiB written, every third freed, then the child; its code
 *   w mib blocks   that many heap blocks of `mib` MiB written, then read; 0
 *   t mib passes   two threads, each writing and reading a block of its own; 0
 *   m blocks seed steps
 *                  three threads read and write words all over heap blocks of 16 MiB, then
 *                  32 KiB pieces are copied and a file written from them and read into them;
 *                  the sum of all that was read
 */

typedef unsigned long DWORD;
typedef unsigned int UINT;
typedef unsigned long long QWORD;
typedef void *HANDLE;
#define IMPORT __declspec(dllimport)

typedef struct
{
    DWORD cb;
    char *reserved, *desktop, *title;
    DWORD x, y, width, height, columns, rows, fill, flags;
    unsigned short show, more;
    void *moreBytes;
    HANDLE in, out, error;
} STARTUPINFOA;
typedef struct { HANDLE process, thread; DWORD processId, threadId; } PROCESS_INFORMATION;

IMPORT void __stdcall ExitProcess(UINT code);
IMPORT char *__stdcall GetCommandLineA(void);
IMPORT HANDLE __stdcall GetProcessHeap(void);
IMPORT void *__stdcall HeapAlloc(HANDLE heap, DWORD flags, QWORD bytes);
IMPORT void *__stdcall VirtualAlloc(void *address, QWORD bytes, DWORD type, DWORD protect);
IMPORT int __stdcall VirtualFree(void *address, QWORD bytes, DWORD type);
IMPORT HANDLE __stdcall CreateThread(void *security, QWORD stack, DWORD(__stdcall *start)(void *),
    void *given, DWORD flags, DWORD *id);
IMPORT DWORD __stdcall WaitForSingleObject(HANDLE object, DWORD ms);
IMPORT int __stdcall CreateProcessA(const char *image, char *command, void *process, void *thread,
    int inherit, DWORD flags, void *environment, const char *directory, STARTUPINFOA *startup,
    PROCESS_INFORMATION *made);
IMPORT int __stdcall GetExitCodeProcess(HANDLE process, DWORD *code);
IMPORT HANDLE __stdcall CreateFileA(const char *name, DWORD access, DWORD share, void *security,
    DWORD how, DWORD flags, HANDLE like);
IMPORT int __stdcall WriteFile(HANDLE file, const void *bytes, DWORD count, DWORD *written,
    void *overlapped);
IMPORT int __stdcall ReadFile(HANDLE file, void *bytes, DWORD count, DWORD *read,
    void *overlapped);
IMPORT DWORD __stdcall SetFilePointer(HANDLE file, long distance, long *high, DWORD from);

#define MIB (1ull << 20)
#define FRAME 0x10000ull
#define BLOCK (16 * MIB)
#define MOST 1024
#define THREADS 3
enum { SAME = 0, REFUSED = 1, OTHERWISE = 2, NO_CHILD = 3 };

static unsigned char *blocks[MOST];
static QWORD numbers[3];
static DWORD answers[THREADS];

static void *committed(QWORD bytes)
{
    return VirtualAlloc(0, bytes, 0x3000, 4);
}

/* Each frame's own address in its first bytes. */
static void write_frames(unsigned char *block, QWORD bytes)
{
    for (QWORD at = 0; at < bytes; at += FRAME)
    {
        *(volatile QWORD *)(block + at) = (QWORD)(block + at);
    }
}

static int as_written(const unsigned char *block, QWORD bytes)
{
    for (QWORD at = 0; at < bytes; at += FRAME)
    {
        if (*(volatile const QWORD *)(block + at) != (QWORD)(block + at))
        {
            return 0;
        }
    }
    return 1;
}

static DWORD child(void)
{
    static char command[] = "C:\\short64.exe c";
    static STARTUPINFOA startup;
    static PROCESS_INFORMATION made;
    DWORD code = 0;
    startup.cb = sizeof startup;
    if (!CreateProcessA(0, command, 0, 0, 0, 0, 0, 0, &startup, &made))
    {
        ExitProcess(NO_CHILD);
    }
    WaitForSingleObject(made.process, 0xffffffff);
    GetExitCodeProcess(made.process, &code);
    return code;
}

static DWORD full(void)
{
    unsigned char *block = committed(numbers[0] * MIB);
    if (!block)
    {
        return REFUSED;
    }
    write_frames(block, numbers[0] * MIB);
    DWORD code = child();
    return as_written(block, numbers[0] * MIB) ? code : OTHERWISE;
}

static DWORD scattered(void)
{
    for (QWORD index = 0; index < numbers[0]; index++)
    {
        blocks[index] = committed(MIB);
        if (!blocks[index])
        {
            return REFUSED;
        }
        write_frames(blocks[index], MIB);
    }
    for (QWORD index = 0; index < numbers[0]; index += 3)
    {
        VirtualFree(blocks[index], 0, 0x8000);
    }
    DWORD code = child();
    for (QWORD index = 0; index < numbers[0]; index++)
    {
        if (index % 3 != 0 && !as_written(blocks[index], MIB))
        {
            return OTHERWISE;
        }
    }
    return code;
}

static DWORD heap(void)
{
    for (QWORD index = 0; index < numbers[1]; index++)
    {
        blocks[index] = HeapAlloc(GetProcessHeap(), 0, numbers[0] * MIB);
        if (!blocks[index])
        {
            return REFUSED;
        }
        write_frames(blocks[index], numbers[0] * MIB);
    }
    for (QWORD index = 0; index < numbers[1]; index++)
    {
        if (!as_written(blocks[index], numbers[0] * MIB))
        {
            return OTHERWISE;
        }
    }
    return SAME;
}

static DWORD __stdcall passes(void *given)
{
    QWORD index = (QWORD)given;
    for (QWORD pass = 0; pass < numbers[1]; pass++)
    {
        write_frames(blocks[index], numbers[0] * MIB);
        if (!as_written(blocks[index], numbers[0] * MIB))
        {
            answers[index] = OTHERWISE;
        }
    }
    return 0;
}

static DWORD two(void)
{
    blocks[0] = committed(numbers[0] * MIB);
    blocks[1] = committed(numbers[0] * MIB);
    if (!blocks[0] || !blocks[1])
    {
        return REFUSED;
    }
    HANDLE thread = CreateThread(0, 0, passes, (void *)1, 0, 0);
    passes((void *)0);
    WaitForSingleObject(thread, 0xffffffff);
    return answers[0] | answers[1];
}

static UINT next(UINT *seed)
{
    return *seed = *seed * 1664525 + 1013904223;
}

/* A line of any frame, an even one where what is done there runs over the frame's end. */
static unsigned char *place(UINT seed, QWORD mask)
{
    QWORD frame = (QWORD)seed * (numbers[0] * (BLOCK / FRAME)) >> 32 & mask;
    return blocks[frame / (BLOCK / FRAME)] + frame % (BLOCK / FRAME) * FRAME + (seed >> 4 & 0xfff0);
}

static UINT turned(UINT sum, UINT word)
{
    return (sum << 5 | sum >> 27) ^ word;
}

/* Words of this thread's own, in lines all three share. */
static DWORD __stdcall words(void *given)
{
    QWORD index = (QWORD)given;
    UINT seed = (UINT)index * 0x9e3779b1u + (UINT)numbers[1], sum = 0;
    for (QWORD step = 0; step < numbers[2]; step++)
    {
        next(&seed);
        volatile UINT *word = (volatile UINT *)place(seed, ~0ull) + index;
        UINT was = *word;
        sum = turned(sum, was);
        *word = was + seed;
    }
    answers[index] = sum;
    return 0;
}

static DWORD mixed(void)
{
    HANDLE threads[THREADS];
    DWORD moved;
    UINT sum = 0, seed = (UINT)numbers[1] ^ 0x5bd1e995;
    for (QWORD index = 0; index < numbers[0]; index++)
    {
        blocks[index] = HeapAlloc(GetProcessHeap(), 8, BLOCK);
        if (!blocks[index])
        {
            return REFUSED;
        }
    }
    for (QWORD index = 0; index < THREADS; index++)
    {
        threads[index] = CreateThread(0, 0, words, (void *)index, 0, 0);
    }
    for (int index = 0; index < THREADS; index++)
    {
        WaitForSingleObject(threads[index], 0xffffffff);
        sum = turned(sum, answers[index]);
    }
    for (QWORD step = 0; step < numbers[2] >> 5; step++)
    {
        const unsigned char *from = place(next(&seed), ~1ull);
        unsigned char *to = place(next(&seed), ~1ull);
        QWORD count = 0x8000;
        __asm__ volatile("rep movsb" : "+S"(from), "+D"(to), "+c"(count) : : "memory");
    }
    HANDLE file = CreateFileA("C:\\App\\frames.bin", 0xc0000000, 0, 0, 2, 0x80, 0);
    WriteFile(file, blocks[0], 4 * MIB, &moved, 0);
    SetFilePointer(file, 0, 0, 0);
    ReadFile(file, blocks[numbers[0] - 1] + 0x1234, 4 * MIB, &moved, 0);
    for (QWORD index = 0; index < numbers[0]; index++)
    {
        for (QWORD at = 0; at < BLOCK; at += 0x1010)
        {
            sum = turned(sum, *(volatile UINT *)(blocks[index] + at));
        }
    }
    // Never a refusal's code.
    return sum | 0x80000000;
}

void mainCRTStartup(void)
{
    const char *at = GetCommandLineA();
    char what = 'c';
    // The letter that stands alone, then its numbers.
    for (; *at; at++)
    {
        if (at[0] == ' ' && at[1] != 0 && (at[2] == ' ' || at[2] == 0))
        {
            what = at[1];
            at += 2;
            break;
        }
    }
    for (int n = 0; n < 3 && *at; n++)
    {
        while (*at == ' ')
        {
            at++;
        }
        while (*at >= '0' && *at <= '9')
        {
            numbers[n] = numbers[n] * 10 + (*at++ - '0');
        }
    }
    ExitProcess(what == 'f' ? full() : what == 's' ? scattered() : what == 'w' ? heap()
        : what == 't' ? two() : what == 'm' ? mixed() : 7);
}
