/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * The process's processors, a thread's, and what is refused outside them, set by kernel32 and by
 * ntdll alike and read back by the other, on a machine of two processors.
 */
#include "rt.h"
typedef __UINTPTR_TYPE__ word;
typedef struct { word mask; unsigned short group, reserved[3]; } Group;
typedef struct { long exit; void *teb; word process, thread, affinity; long priority, base; } ThreadBasic;
typedef struct { long exit; void *peb; word affinity; long base; word id, parent; } ProcessBasic;
#define IMPORT(type, name, ...) __declspec(dllimport) type __stdcall name(__VA_ARGS__)
IMPORT(int, SetProcessAffinityMask, void *, word);
IMPORT(int, GetProcessAffinityMask, void *, word *, word *);
IMPORT(int, SetThreadGroupAffinity, void *, const Group *, Group *);
IMPORT(int, GetThreadGroupAffinity, void *, Group *);
IMPORT(word, SetThreadAffinityMask, void *, word);
IMPORT(void *, CreateRemoteThreadEx, void *, void *, word, unsigned(__stdcall *)(void *), void *,
    unsigned, void *, unsigned *);
IMPORT(int, InitializeProcThreadAttributeList, void *, unsigned, unsigned, word *);
IMPORT(int, UpdateProcThreadAttribute, void *, unsigned, word, void *, word, void *, word *);
IMPORT(unsigned, WaitForSingleObject, void *, unsigned);
IMPORT(unsigned, GetLastError, void);
IMPORT(unsigned, GetCurrentProcessorNumber, void);
IMPORT(void *, GetModuleHandleA, const char *);
IMPORT(void *, GetProcAddress, void *, const char *);

#define PROCESS ((void *)(word)-1)
#define THREAD ((void *)(word)-2)
static Group there;
static unsigned on;

static word threads(void) { Group now = { 0, 9 }; GetThreadGroupAffinity(THREAD, &now); return now.group ? 0 : now.mask; }
static word process(void) { word mine = 0, all = 0; GetProcessAffinityMask(PROCESS, &mine, &all); return all == 3 ? mine : 0; }
static int group(word mask) { Group wanted = { mask }; return SetThreadGroupAffinity(THREAD, &wanted, 0); }
static unsigned __stdcall looks(void *unused)
{
    (void)unused;
    GetThreadGroupAffinity(THREAD, &there);
    on = GetCurrentProcessorNumber();
    return 0;
}
static void *made(word mask, word *list)
{
    Group wanted = { mask };
    word size = 64 * sizeof(word);
    InitializeProcThreadAttributeList(list, 1, 0, &size);
    UpdateProcThreadAttribute(list, 0, 0x30003, &wanted, sizeof wanted, 0, 0);
    void *thread = CreateRemoteThreadEx(PROCESS, 0, 0, looks, 0, 0, list, 0);
    if (thread) { WaitForSingleObject(thread, 0xffffffff); }
    return thread;
}

int mainCRTStartup(void)
{
    static word list[64];
    void *ntdll = GetModuleHandleA("ntdll.dll");
    unsigned(__stdcall *setProcess)(void *, unsigned, void *, unsigned) = GetProcAddress(ntdll, "NtSetInformationProcess");
    unsigned(__stdcall *setThread)(void *, unsigned, void *, unsigned) = GetProcAddress(ntdll, "NtSetInformationThread");
    unsigned(__stdcall *askProcess)(void *, unsigned, void *, unsigned, void *) = GetProcAddress(ntdll, "NtQueryInformationProcess");
    unsigned(__stdcall *askThread)(void *, unsigned, void *, unsigned, void *) = GetProcAddress(ntdll, "NtQueryInformationThread");
    static ThreadBasic thread;
    static ProcessBasic basic;

    check("two processors, both the process's and the thread's", process() == 3 && threads() == 3);
    check("the process's mask is each thread's", SetProcessAffinityMask(PROCESS, 1) && process() == 1 && threads() == 1);
    check("no mask is the process's", group(0) && threads() == 1 && process() == 1);
    check("SetThreadAffinityMask stays within it", SetThreadAffinityMask(THREAD, 2) == 0 && GetLastError() == 87);
    check("a group mask outside it takes the bound away", group(2) && threads() == 2 && process() == 3);
    check("and the thread runs there", GetCurrentProcessorNumber() == 1);
    check("no mask is then every processor", group(0) && threads() == 3);
    check("one past the machine is refused", !group(4) && GetLastError() == 87 && threads() == 3);

    word mask = 2;
    check("ntdll sets the process's", setProcess(PROCESS, 21, &mask, sizeof mask) == 0 && process() == 2);
    check("and it runs there", GetCurrentProcessorNumber() == 1);
    askProcess(PROCESS, 0, &basic, sizeof basic, 0);
    askThread(THREAD, 0, &thread, sizeof thread, 0);
    check("ntdll reads both back", basic.affinity == 2 && thread.affinity == 2);
    mask = 1;
    check("a thread's outside it is refused", setThread(THREAD, 4, &mask, sizeof mask) == 0xc000000d && threads() == 2);
    mask = 0;
    check("none is refused", setProcess(PROCESS, 21, &mask, sizeof mask) == 0xc000000d && process() == 2);
    mask = 4;
    check("one past the machine is", setProcess(PROCESS, 21, &mask, sizeof mask) == 0xc000000d && process() == 2);
    check("a size not a mask's is", setProcess(PROCESS, 21, &mask, 2) == 0xc0000004);
    mask = 3;
    check("every processor again", setProcess(PROCESS, 21, &mask, sizeof mask) == 0 && threads() == 3);

    check("a thread is made on the processors asked", made(2, list) && there.mask == 2 && on == 1);
    check("or on the first", made(1, list) && there.mask == 1 && on == 0);
    check("with none asked, on every one", made(0, list) && there.mask == 3);
    check("one there is not makes none", !made(8, list) && GetLastError() == 87);
    ExitProcess(failures);
    return 0;
}
