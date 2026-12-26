/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A thread that waits for a word by looking at it over and over, with no call, above the thread
 * that is to write it (`spins.itest.js`). Its command line's last letter says how it looks:
 *   p plain, a with PAUSE, i through a pointer in memory, x by a cmpxchg that changes nothing,
 *   b in a loop of several blocks, t two such threads, c it computes instead and waits for no one,
 *   r it reads the time-stamp counter as it looks.
 * It ends with 0, and by `c` with what it computed.
 *
 *   i686-w64-mingw32-gcc -O1 -nostdlib -ffreestanding -e _start -o spins.exe spins.c -lkernel32
 *   x86_64-w64-mingw32-gcc -O1 -nostdlib -ffreestanding -e start -o spins64.exe spins.c -lkernel32
 */

typedef void *HANDLE;
typedef unsigned int DWORD;
#define API __stdcall
#define IMPORT __declspec(dllimport)
IMPORT HANDLE API CreateThread(void *, __SIZE_TYPE__, DWORD(API *)(void *), void *, DWORD, DWORD *);
IMPORT int API SetThreadPriority(HANDLE, int);
IMPORT HANDLE API GetCurrentThread(void);
IMPORT DWORD API WaitForSingleObject(HANDLE, DWORD);
IMPORT const char *API GetCommandLineA(void);
IMPORT void API ExitProcess(DWORD);

static volatile int word = 1;
static volatile int *volatile place = &word;
static volatile int other = 1, third = 1;
static volatile DWORD sum;

/* Some 60 million instructions, then the word. */
static DWORD API work(void *unused){
    DWORD s = 1;
    for (int i = 0; i < 20000000; i++)
    {
        __asm__ volatile ("addl $3, %0\n\troll $5, %0" : "+r" (s));
    }
    sum = s;
    word = 0;
    return 0;
}

static void look(char how){
    int one = 1, seen;
    DWORD low, high;
    switch (how)
    {
    case 'a':
        while (word > 0)
        {
            __asm__ volatile ("pause");
        }
        break;
    case 'i':
        while (*place > 0)
        {
        }
        break;
    case 'x':
        do
        {
            seen = 5;
            __asm__ volatile ("lock cmpxchgl %2, %1" : "+a" (seen), "+m" (word) : "r" (one)
                : "cc");
        }
        while (seen > 0);
        break;
    case 'b':
        while (word > 0)
        {
            if (other == 0 || third == 0)
            {
                break;
            }
            if (other == third && other > 5)
            {
                third = 7;
            }
        }
        break;
    case 'r':
        do
        {
            __asm__ volatile ("rdtsc" : "=a" (low), "=d" (high));
        }
        while (word > 0);
        break;
    default:
        while (word > 0)
        {
        }
    }
}

static DWORD API looks(void *how){
    look((char)(__SIZE_TYPE__)how);
    return 0;
}

void start(void){
    const char *line = GetCommandLineA();
    char how = 'p';
    for (; *line; line++)
    {
        how = *line > ' ' ? *line : how;
    }
    HANDLE below = CreateThread(0, 0, work, 0, 4, 0), beside = 0;
    SetThreadPriority(GetCurrentThread(), 1);
    if (how == 't')
    {
        beside = CreateThread(0, 0, looks, (void *)(__SIZE_TYPE__)'p', 4, 0);
        SetThreadPriority(beside, 1);
    }
    extern IMPORT DWORD API ResumeThread(HANDLE);
    ResumeThread(below);
    beside && ResumeThread(beside);
    if (how == 'c')
    {
        DWORD s = 7;
        for (int i = 0; i < 20000000; i++)
        {
            __asm__ volatile ("addl $5, %0\n\troll $3, %0" : "+r" (s));
        }
        ExitProcess(word ? (s & 0xffff) | 0x10000 : 1);
    }
    look(how);
    WaitForSingleObject(below, 0xffffffff);
    beside && WaitForSingleObject(beside, 0xffffffff);
    ExitProcess(word);
}
