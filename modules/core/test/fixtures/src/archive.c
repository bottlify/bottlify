/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * An archive's directory read again and again, as a game's file system reads
 * its own: what another thread gets to run inside a read of bytes the machine
 * has read before.
 *
 * The archive is `ENTRIES` records of 64 bytes at the end of the file, each
 * beginning with its number, and before them 16 KiB of data for each. Two
 * things are measured, on lines of name and numbers.
 *
 * `window`: a thread that does nothing but count runs beside the reader; what
 * it counted between a seek and the end of the read behind it is how long the
 * read took by the one clock both threads share, and nothing where the reader
 * kept its turn.
 *
 * `opens`: two threads open files the way a game was seen to. One flag gives a
 * thread the archive's own handle, the other opens the archive again; either
 * way the entry is looked up through the shared handle, and the shared state
 * copied after. Nothing guards that. A header that is another entry's was read
 * inside the other thread's lookup.
 *
 * `stream`: two threads read records through one file, the seek and the read each
 * under the file's lock as fseek and fread are. What keeps a record whole is only
 * that a thread which lets go of the lock and takes it again has it, tens of
 * nanoseconds later, before one that waits for it is awake.
 */

#include "rt.h"

__declspec(dllimport) void *__stdcall CreateThread(void *, unsigned, unsigned(__stdcall *)(void *),
    void *, unsigned, unsigned *);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *, unsigned);
__declspec(dllimport) void *__stdcall CreateFileA(const char *, unsigned, unsigned, void *,
    unsigned, unsigned, void *);
__declspec(dllimport) int __stdcall ReadFile(void *, void *, unsigned, unsigned *, void *);
__declspec(dllimport) unsigned __stdcall SetFilePointer(void *, int, int *, unsigned);
__declspec(dllimport) int __stdcall CloseHandle(void *);
__declspec(dllimport) unsigned __stdcall GetFileSize(void *, unsigned *);
__declspec(dllimport) int __stdcall InitializeCriticalSectionAndSpinCount(void *, unsigned);
__declspec(dllimport) void __stdcall EnterCriticalSection(void *);
__declspec(dllimport) void __stdcall LeaveCriticalSection(void *);
__declspec(dllimport) void __stdcall AcquireSRWLockExclusive(void **);
__declspec(dllimport) void __stdcall ReleaseSRWLockExclusive(void **);
__declspec(dllimport) int __stdcall QueryPerformanceCounter(unsigned __int64 *);
__declspec(dllimport) int __stdcall QueryPerformanceFrequency(unsigned __int64 *);
__declspec(dllimport) char *__stdcall GetCommandLineA(void);
long _InterlockedCompareExchange(long volatile *, long, long);
#pragma intrinsic(_InterlockedCompareExchange)

#define RECORD 64
#define DATA 16384
#define PAGE 4096
/* The seek and the small reads one entry takes, each under the file's lock in the C runtime. */
#define FIELDS 18
#define PATH "C:\\Game\\archive.iwd"

typedef struct { void *file; unsigned at; unsigned number; } Position;

static Position shared;
static volatile long taken;
static unsigned section[12];
static void *slim;
static unsigned char pages[2][PAGE];
static unsigned entries, directory;
static unsigned spin, rounds, variant;

static volatile unsigned counter;
static volatile unsigned stop;

static void number(const char *name, unsigned value)
{
    char text[64];
    unsigned length = 0;
    char digits[16];
    unsigned count = 0;
    while (name[length])
    {
        text[length] = name[length];
        length++;
    }
    text[length++] = ' ';
    do
    {
        digits[count++] = (char)('0' + value % 10);
        value /= 10;
    } while (value);
    while (count)
    {
        text[length++] = digits[--count];
    }
    text[length++] = '\n';
    text[length] = 0;
    say(text);
}

static void *open_archive(void)
{
    return CreateFileA(PATH, 0x80000000u, 1, 0, 3, 0x80, 0);
}

/* The page of the directory an entry lies in, through the C runtime's one buffer of a file. */
static unsigned lookup(void *file, unsigned entry, unsigned char *page)
{
    unsigned at = directory + entry * RECORD, got = 0;
    SetFilePointer(file, (int)(at & ~(PAGE - 1u)), 0, 0);
    ReadFile(file, page, PAGE, &got, 0);
    return *(unsigned *)(page + (at & (PAGE - 1u)));
}

static unsigned __stdcall counting(void *unused)
{
    while (!stop)
    {
        counter++;
    }
    (void)unused;
    return 0;
}

static unsigned ticks_to_us(unsigned __int64 ticks, unsigned frequency)
{
    unsigned value = (unsigned)ticks;
    return frequency >= 1000000 ? value / (frequency / 1000000) : value * (1000000 / frequency);
}

static unsigned took[8192];

static unsigned __stdcall reading(void *unused)
{
    void *file = open_archive();
    unsigned __int64 frequency, from, to;
    unsigned i, at, before, idle, ran = 0;
    QueryPerformanceFrequency(&frequency);
    for (i = 0; i < entries; i += PAGE / RECORD)
    {
        lookup(file, i, pages[0]);
    }
    while (!counter)
    {
    }
    for (i = 0; i < rounds && i < 8192; i++)
    {
        volatile unsigned work;
        before = counter;
        lookup(file, (i * 7919u) % entries, pages[0]);
        took[i] = counter - before;
        ran += took[i] != 0;
        for (work = 0; work < spin; work++)
        {
        }
    }
    /* What the other thread counts in a tenth of a second beside this one. */
    QueryPerformanceCounter(&from);
    before = counter;
    do
    {
        QueryPerformanceCounter(&to);
    } while (ticks_to_us(to - from, (unsigned)frequency) < 100000);
    idle = (counter - before) / 100;
    stop = 1;
    CloseHandle(file);
    /* In order, by gaps that halve. */
    for (at = rounds / 2; at > 0; at /= 2)
    {
        for (i = at; i < rounds; i++)
        {
            unsigned value = took[i], to_at = i;
            while (to_at >= at && took[to_at - at] > value)
            {
                took[to_at] = took[to_at - at];
                to_at -= at;
            }
            took[to_at] = value;
        }
    }
    number("reads", rounds);
    number("counted-a-ms", idle);
    number("others-ran-in", ran);
    number("median", took[rounds / 2]);
    number("nine-in-ten", took[rounds * 9 / 10]);
    number("ninety-nine", took[rounds * 99 / 100]);
    number("most", took[rounds - 1]);
    (void)unused;
    return 0;
}

/* Where the reader runs: the main thread, one of its own while the main thread counts, or
   one of its own while another counts and the main thread waits. */
static void window(void)
{
    void *thread = CreateThread(0, 0, variant ? reading : counting, 0, 0, 0);
    if (variant == 1)
    {
        counting(0);
    }
    else if (variant == 2)
    {
        WaitForSingleObject(CreateThread(0, 0, counting, 0, 0, 0), 0xffffffffu);
    }
    else
    {
        reading(0);
    }
    WaitForSingleObject(thread, 0xffffffffu);
}

static volatile long wrong[2], alone[2];

/* The lock on the archive's file taken or let go: a section, none, or an SRW lock. */
static void lock(int take)
{
    if (variant == 2)
    {
        take ? AcquireSRWLockExclusive(&slim) : ReleaseSRWLockExclusive(&slim);
    }
    else if (variant != 1)
    {
        take ? EnterCriticalSection(section) : LeaveCriticalSection(section);
    }
}

static unsigned __stdcall opening(void *which)
{
    static unsigned char data[2][DATA];
    unsigned me = (unsigned)(unsigned __int64)which, i, got;
    for (i = 0; i < rounds; i++)
    {
        unsigned entry = (i * 2u + me) * 37u % entries;
        volatile unsigned work;
        Position mine;
        int own = _InterlockedCompareExchange(&taken, 1, 0) == 0;
        void *file = own ? shared.file : open_archive();
        unsigned found, field;
        /* The position goes to the shared state, and the record is read through its handle. */
        shared.at = directory + entry * RECORD;
        found = 0;
        for (field = 0; field < FIELDS; field++)
        {
            lock(1);
            if (field == 0)
            {
                found = lookup(shared.file, entry, pages[me]);
            }
            lock(0);
        }
        shared.number = found;
        mine = shared;
        mine.file = file;
        wrong[me] += mine.number != entry || mine.at != directory + entry * RECORD;
        alone[me] += own;
        SetFilePointer(file, (int)(entry * DATA), 0, 0);
        ReadFile(file, data[me], DATA, &got, 0);
        for (work = 0; work < spin; work++)
        {
        }
        if (own)
        {
            taken = 0;
        }
        else
        {
            CloseHandle(file);
        }
    }
    return 0;
}

static unsigned __stdcall streaming(void *which)
{
    unsigned me = (unsigned)(unsigned __int64)which, i, got;
    for (i = 0; i < rounds; i++)
    {
        unsigned entry = (i * 2u + me) * 37u % entries;
        volatile unsigned work;
        lock(1);
        SetFilePointer(shared.file, (int)(directory + entry * RECORD), 0, 0);
        lock(0);
        lock(1);
        ReadFile(shared.file, pages[me], RECORD, &got, 0);
        lock(0);
        wrong[me] += got != RECORD || *(unsigned *)pages[me] != entry;
        for (work = 0; work < spin; work++)
        {
        }
    }
    return 0;
}

static void both(unsigned(__stdcall *work)(void *))
{
    void *threads[2];
    unsigned i;
    /* The count the C runtime gives a file's lock. */
    InitializeCriticalSectionAndSpinCount(section, 4000);
    shared.file = open_archive();
    for (i = 0; i < entries; i += PAGE / RECORD)
    {
        lookup(shared.file, i, pages[0]);
    }
    for (i = 0; i < 2; i++)
    {
        threads[i] = CreateThread(0, 0, work, (void *)(unsigned __int64)i, 0, 0);
    }
    for (i = 0; i < 2; i++)
    {
        WaitForSingleObject(threads[i], 0xffffffffu);
    }
    number("opened", 2 * rounds);
    number("shared-handle", (unsigned)(alone[0] + alone[1]));
    number("wrong", (unsigned)(wrong[0] + wrong[1]));
}

static unsigned argument(const char **at)
{
    unsigned value = 0;
    while (**at == ' ')
    {
        (*at)++;
    }
    while (**at >= '0' && **at <= '9')
    {
        value = value * 10 + (unsigned)(*(*at)++ - '0');
    }
    return value;
}

/* archive.exe |window ROUNDS SPIN [1 or 2: who counts] or
   archive.exe |opens or |stream ROUNDS SPIN [1: no lock, 2: SRW] */
void mainCRTStartup(void)
{
    const char *line = GetCommandLineA();
    void *file = open_archive();
    char mode;
    while (*line && *line != '|')
    {
        line++;
    }
    mode = line[0] ? line[1] : 0;
    while (*line && *line != ' ')
    {
        line++;
    }
    rounds = argument(&line);
    spin = argument(&line);
    variant = argument(&line);
    entries = GetFileSize(file, 0) / (DATA + RECORD);
    directory = entries * DATA;
    CloseHandle(file);
    if (mode == 'w')
    {
        window();
    }
    else
    {
        both(mode == 's' ? streaming : opening);
    }
    ExitProcess(0);
}
