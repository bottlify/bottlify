/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A program that debugs its child, itself started with "child": what WaitForDebugEvent hands out,
 * field by field as this compiler lays DEBUG_EVENT out, and that ContinueDebugEvent lets it go on.
 */
#include "rt.h"
typedef __UINTPTR_TYPE__ word;
typedef struct { unsigned size; char *reserved, *desktop, *title; unsigned x[8]; unsigned short show, bytes;
    void *more, *in, *out, *err; } Startup;
typedef struct { void *process, *thread; unsigned processId, threadId; } Started;
typedef struct Record { unsigned code, flags; struct Record *next; void *address; unsigned count;
    word parameters[15]; } Record;
typedef struct
{
    unsigned code, processId, threadId;
    union
    {
        struct { Record record; unsigned firstChance; } exception;
        struct { void *thread, *local, *start; } thread;
        struct { void *file, *process, *thread, *base; unsigned offset, size; void *local, *start, *name;
            unsigned short unicode; } process;
        struct { unsigned code; } exit;
        struct { void *file, *base; unsigned offset, size; void *name; unsigned short unicode; } library;
        struct { char *text; unsigned short unicode, length; } string;
    } u;
} Event;
__declspec(dllimport) int __stdcall CreateProcessA(const char *, char *, void *, void *, int,
    unsigned, void *, const char *, Startup *, Started *);
__declspec(dllimport) int __stdcall WaitForDebugEvent(Event *, unsigned);
__declspec(dllimport) int __stdcall ContinueDebugEvent(unsigned, unsigned, unsigned);
__declspec(dllimport) int __stdcall ReadProcessMemory(void *, const void *, void *, word, word *);
__declspec(dllimport) unsigned __stdcall GetProcessId(void *);
__declspec(dllimport) unsigned __stdcall GetThreadId(void *);
__declspec(dllimport) unsigned __stdcall GetLastError(void);
__declspec(dllimport) char *__stdcall GetCommandLineA(void);
__declspec(dllimport) void __stdcall OutputDebugStringA(const char *);
__declspec(dllimport) void __stdcall RaiseException(unsigned, unsigned, unsigned, const word *);
__declspec(dllimport) void *__stdcall CreateThread(void *, word, unsigned(__stdcall *)(void *), void *,
    unsigned, unsigned *);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *, unsigned);

enum { CONTINUE = 0x00010002, NOT_HANDLED = 0x80010001, TAKEN = 0xe0001234, UNTAKEN = 0xe0001235 };
static const word PARAMETERS[2] = { 5, (word)0xfedcba9876543210ull };

static unsigned __stdcall five(void *unused) { (void)unused; return 5; }

static void child(void)
{
    OutputDebugStringA("hi");
    WaitForSingleObject(CreateThread(0, 0, five, 0, 0, 0), 0xffffffff);
    RaiseException(TAKEN, 0, 2, PARAMETERS);
    OutputDebugStringA("on");
    RaiseException(UNTAKEN, 0, 0, 0);
    ExitProcess(9);
}

static int asked(const char *line)
{
    while (*line) { line++; }
    return line[-1] == 'd' && line[-2] == 'l' && line[-3] == 'i';
}

int mainCRTStartup(void)
{
    static Startup startup;
    static Started started;
    static Event event;
    static char command[] = "C:\\child.exe child";
    if (asked(GetCommandLineA())) { child(); }
    startup.size = sizeof startup;
    check("a child is started debugged",
        CreateProcessA(0, command, 0, 0, 0, 1, 0, 0, &startup, &started));
    void *process = 0;
    void *base = 0;
    unsigned libraries = 0, breaks = 0, taken = 0, first = 0, second = 0, words = 0, step = 0;
    unsigned threads = 0, ends = 0;
    for (;;)
    {
        unsigned answer = CONTINUE;
        if (!WaitForDebugEvent(&event, 20000))
        {
            check(GetLastError() == 6 ? "an event comes: there is a debug object" : "an event comes", 0);
            break;
        }
        step++;
        if (event.processId != started.processId) { check("the event is the child's", 0); }
        if (event.code == 5) { break; }
        switch (event.code)
        {
            case 3:
                process = event.u.process.process;
                base = event.u.process.base;
                check("the process is first", step == 1);
                check("its handles are the child's", GetProcessId(process) == started.processId
                    && GetThreadId(event.u.process.thread) == started.threadId);
                char head[2] = { 0, 0 };
                check("its base is its image's", ReadProcessMemory(process, base, head, 2, 0)
                    && head[0] == 'M' && head[1] == 'Z');
                check("its start is in it", (word)event.u.process.start - (word)base < 0x100000);
                break;
            case 6: libraries += event.u.library.base != 0; break;
            case 2: threads += event.u.thread.thread != 0 && event.u.thread.start != 0; break;
            case 4: ends += event.u.exit.code == 5; break;
            case 8:
            {
                char text[4] = { 0, 0, 0, 0 };
                words += ReadProcessMemory(process, event.u.string.text, text, 3, 0)
                    && event.u.string.length == 3 && !event.u.string.unicode
                    && ((text[0] == 'h' && text[1] == 'i') || (text[0] == 'o' && text[1] == 'n'));
                break;
            }
            case 1:
            {
                const Record *record = &event.u.exception.record;
                if (record->code == 0x80000003) { breaks++; }
                else if (record->code == TAKEN)
                {
                    taken++;
                    check("an exception's parameters are whole", record->count == 2
                        && record->parameters[0] == PARAMETERS[0]
                        && record->parameters[1] == PARAMETERS[1] && record->address != 0
                        && event.u.exception.firstChance);
                }
                else if (record->code == UNTAKEN)
                {
                    answer = NOT_HANDLED;
                    if (event.u.exception.firstChance) { first++; } else { second++; }
                }
                break;
            }
        }
        if (!ContinueDebugEvent(event.processId, event.threadId, answer))
        {
            check("it is continued", 0);
            break;
        }
    }
    check("its libraries are told", libraries >= 2);
    check("the loader's breakpoint, once", breaks == 1);
    check("its thread is told, and that thread's end", threads == 1 && ends == 1);
    check("an exception the debugger takes is told once, and the child goes on", taken == 1);
    check("what it says is told", words == 2);
    check("one nobody takes is told twice", first == 1 && second == 1);
    check("its end is the last, with its code", event.code == 5 && event.u.exit.code == UNTAKEN);
    ExitProcess(failures);
    return 0;
}
