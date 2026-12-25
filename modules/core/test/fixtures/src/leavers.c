/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A process that ends while its threads wait on objects of its parent's. The parent then gives
 * each object back what one waiter would take, and takes it itself: what a dead thread took is
 * lost for everyone. "<way>": 0 the child calls ExitProcess, 1 its parent ends it. The exit code
 * is a bit for each object the parent did not get, 0x100 where the child was not there.
 */

typedef __SIZE_TYPE__ size_t;
typedef void *handle;
#define API(type, name, ...) __declspec(dllimport) type __stdcall name(__VA_ARGS__)
API(handle, CreateSemaphoreA, void *, int, int, const char *);
API(handle, CreateEventA, void *, int, int, const char *);
API(int, ReleaseSemaphore, handle, int, int *);
API(int, SetEvent, handle);
API(handle, CreateThread, void *, size_t, void *, void *, unsigned, unsigned *);
API(unsigned, WaitForSingleObject, handle, unsigned);
API(unsigned, WaitForMultipleObjects, unsigned, const handle *, int, unsigned);
API(int, CreateProcessA, const char *, char *, void *, void *, int, unsigned, void *, const char *,
    void *, void *);
API(int, TerminateProcess, handle, unsigned);
API(char *, GetCommandLineA, void);
API(void, ExitProcess, unsigned);
API(void, Sleep, unsigned);

void *memset(void *at, int value, size_t size)
{
    for (char *p = at; size--; p++) { *p = (char)value; }
    return at;
}

static handle count, event, ready, there, never;

static unsigned __stdcall waits(void *which)
{
    handle both[2] = { count, never };
    ReleaseSemaphore(ready, 1, 0);
    if (which == 0) { WaitForSingleObject(count, 0xffffffff); }
    if (which == (void *)1) { WaitForMultipleObjects(2, both, 0, 0xffffffff); }
    if (which == (void *)2) { WaitForSingleObject(event, 0xffffffff); }
    ExitProcess(99);
    return 0;
}

int mainCRTStartup(void)
{
    const char *line = GetCommandLineA();
    char way = '0', child = 0;
    for (; *line; line++)
    {
        if (*line == ' ' && line[1]) { way = line[1]; }
        if (*line == '/') { child = 1; }
    }
    count = CreateSemaphoreA(0, 0, 9, "leavers count");
    ready = CreateSemaphoreA(0, 0, 9, "leavers ready");
    event = CreateEventA(0, 0, 0, "leavers event");
    there = CreateEventA(0, 1, 0, "leavers there");
    never = CreateEventA(0, 1, 0, "leavers never");
    if (child)
    {
        for (size_t i = 0; i < 3; i++) { CreateThread(0, 0, waits, (void *)i, 0, 0); }
        for (int i = 0; i < 3; i++) { WaitForSingleObject(ready, 0xffffffff); }
        Sleep(50);
        SetEvent(there);
        if (way == '0') { ExitProcess(7); }
        Sleep(0xffffffff);
    }
    struct { unsigned size; char *rest[2]; char zero[120]; } startup;
    struct { handle process, thread; unsigned ids[2]; } made;
    memset(&startup, 0, sizeof startup);
    startup.size = sizeof(void *) == 8 ? 104 : 68;
    char command[] = "leavers.exe / 0";
    command[14] = way;
    char path[] = "C:\\leavers.exe";
    if (!CreateProcessA(path, command, 0, 0, 0, 0, 0, 0, &startup, &made)) { ExitProcess(0x100); }
    /* Its threads stand in the queues. */
    if (WaitForSingleObject(there, 20000) != 0) { ExitProcess(0x400); }
    if (way == '1') { TerminateProcess(made.process, 7); }
    if (WaitForSingleObject(made.process, 20000) != 0) { ExitProcess(0x200); }
    unsigned lost = 0;
    ReleaseSemaphore(count, 1, 0);
    lost |= WaitForSingleObject(count, 0) != 0 ? 1 : 0;
    SetEvent(event);
    lost |= WaitForSingleObject(event, 0) != 0 ? 2 : 0;
    ExitProcess(lost);
    return 0;
}
