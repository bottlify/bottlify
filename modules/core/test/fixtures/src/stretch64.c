/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What a recorded stretch of a 64-bit program has to hold: the system storing past 8 GiB;
 * pages there given, closed, opened and taken back, and one read while it is closed; then a
 * thread that waits in its own loop, with no call, for a word another sets after a sleep, its
 * counter and its table there too. A block 8 GiB below keeps a page nobody reads again. The exit code
 * is a sum of it all.
 */

typedef unsigned long DWORD;
typedef void *HANDLE;
typedef unsigned long long QWORD;
typedef DWORD (__stdcall *ThreadStart)(void *parameter);

typedef struct
{
    DWORD code;
    DWORD flags;
    void *record;
    void *address;
    DWORD parameters;
    QWORD information[15];
} EXCEPTION_RECORD;
typedef struct { EXCEPTION_RECORD *record; void *context; } EXCEPTION_POINTERS;

__declspec(dllimport) void __stdcall ExitProcess(unsigned int code);
__declspec(dllimport) void *__stdcall VirtualAlloc(void *address, QWORD size, DWORD type,
    DWORD protect);
__declspec(dllimport) int __stdcall VirtualFree(void *address, QWORD size, DWORD type);
__declspec(dllimport) int __stdcall VirtualProtect(void *address, QWORD size, DWORD protect,
    DWORD *old);
__declspec(dllimport) void __stdcall GetSystemInfo(void *info);
__declspec(dllimport) HANDLE __stdcall CreateThread(void *security, QWORD stack,
    ThreadStart start, void *parameter, DWORD flags, DWORD *id);
__declspec(dllimport) DWORD __stdcall WaitForSingleObject(HANDLE object, DWORD milliseconds);
__declspec(dllimport) void *__stdcall AddVectoredExceptionHandler(DWORD first,
    long (__stdcall *handler)(EXCEPTION_POINTERS *));

#define NEAR ((unsigned char *)0x40000000ull)
#define FAR ((unsigned char *)0x240000000ull)
#define BLOCK 0x40000
#define COMMIT 0x3000
#define DECOMMIT 0x4000
#define NOACCESS 1
#define READWRITE 4
#define ROUNDS 3

typedef struct
{
    volatile DWORD flag;
    DWORD counter;
    QWORD table[256];
    unsigned char info[64];
} Shared;

static volatile DWORD met = 0;

/* The closed page is opened, and the read made again. */
static long __stdcall opened(EXCEPTION_POINTERS *at)
{
    DWORD old;
    met += (DWORD)(at->record->information[1] >> 32);
    VirtualProtect((void *)at->record->information[1], 1, READWRITE, &old);
    return -1;
}

static DWORD __stdcall waiter(void *parameter)
{
    Shared *shared = parameter;
    QWORD x = 1;
    for (int round = 0; round < ROUNDS; round++)
    {
        shared->flag = 0;
        if (round == 0)
        {
            /* Its registers the same at every turn: the memory alone tells one from another. */
            __asm__ volatile("1: incl %0\n\tcmpl $0, %1\n\tje 1b"
                : "+m"(shared->counter) : "m"(shared->flag) : "cc");
            GetSystemInfo(shared->info);
            continue;
        }
        do
        {
            shared->counter++;
            x = x * 6364136223846793005ull + 12345;
            shared->table[x >> 56] += x;
        }
        while (shared->flag == 0);
        GetSystemInfo(shared->info);
    }
    return 0;
}

void mainCRTStartup(void)
{
    Shared *shared = VirtualAlloc(FAR, BLOCK, COMMIT, READWRITE);
    unsigned char *near = VirtualAlloc(NEAR, BLOCK, COMMIT, READWRITE);
    DWORD sum = 0, old;
    if (shared == 0 || near == 0)
    {
        ExitProcess(200);
    }
    for (int i = 0; i < 4096; i++)
    {
        near[0x8000 + i] = 5;
    }
    AddVectoredExceptionHandler(1, opened);
    for (int i = 0; i < 24; i++)
    {
        /* A page past the shared part, by turns: closed and read, taken back, given again. */
        volatile unsigned char *page = FAR + 0x10000 + 0x1000 * (i % 7);
        page[i] += (unsigned char)(i + 1);
        VirtualProtect((void *)page, 4096, NOACCESS, &old);
        sum += page[i];
        if (i % 3 == 0)
        {
            VirtualFree((void *)page, 4096, DECOMMIT);
            VirtualAlloc((void *)page, 4096, 0x1000, READWRITE);
            sum += page[i];
        }
        GetSystemInfo(shared->info);
        sum += shared->info[4];
    }
    HANDLE thread = CreateThread(0, 0, waiter, shared, 0, 0);
    while (WaitForSingleObject(thread, 1) != 0)
    {
        shared->flag = 1;
    }
    ExitProcess(sum + met & 0x7f);
}
