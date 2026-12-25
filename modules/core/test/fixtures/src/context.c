/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A thread's own context, at both widths: the groups a record names are the
 * calling thread's as SetThreadContext, NtSetContextThread or NtContinue ends,
 * and GetThreadContext reads them back. With the control group the thread goes
 * on from the record's instruction and stack; without it the call returns.
 * Asked by the first thread, and by a second beside one that computes.
 */

#include "rt.h"

typedef unsigned long long u64;
typedef __SIZE_TYPE__ word;
__declspec(dllimport) void *__stdcall GetCurrentThread(void);
__declspec(dllimport) unsigned __stdcall GetCurrentThreadId(void);
__declspec(dllimport) void *__stdcall OpenThread(unsigned access, int inherit, unsigned id);
__declspec(dllimport) int __stdcall GetThreadContext(void *thread, void *context);
__declspec(dllimport) int __stdcall SetThreadContext(void *thread, const void *context);
__declspec(dllimport) void *__stdcall GetModuleHandleA(const char *name);
__declspec(dllimport) void *__stdcall GetProcAddress(void *module, const char *name);
__declspec(dllimport) void *__stdcall CreateThread(void *security, word stack,
    unsigned(__stdcall *entry)(void *), void *argument, unsigned flags, unsigned *id);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *handle, unsigned ms);
__declspec(dllimport) unsigned __stdcall ResumeThread(void *thread);

/* winnt.h's CONTEXT by offsets: the flags, Dr0, the integer register an answer is in, the x87's control word, the SSE's words and XMM6, the segments. */
#ifdef _WIN64
enum { SIZE = 0x4d0, FLAGS = 0x30, DR0 = 0x48, AX = 0x78, FCW = 0x100, MXCSR = 0x34,
    SAVED_MXCSR = 0x118, XMM6 = 0x200, DS = 0x3a };
#define MACHINE 0x100000
#else
enum { SIZE = 0x2cc, FLAGS = 0, DR0 = 0x04, AX = 0xb0, FCW = 0x1c };
#define MACHINE 0x10000
#endif
#define CONTROL (MACHINE | 1)
#define INTEGER (MACHINE | 2)
#define SEGMENTS (MACHINE | 4)
#define FLOATING (MACHINE | 8)
#define DEBUG (MACHINE | 16)
#define MARK ((word)0x5a5a1234)

typedef struct { unsigned char at[SIZE]; } __declspec(align(16)) Record;
#define WORD(record, offset) (*(volatile word *)((record).at + (offset)))
#define DWORD_AT(record, offset) (*(volatile unsigned *)((record).at + (offset)))
#define SHORT_AT(record, offset) (*(volatile unsigned short *)((record).at + (offset)))

typedef int(__stdcall *Native)(void *thread, void *record);
typedef int(__stdcall *Continue)(void *record, unsigned char alert);
static Native ntGet, ntSet;
static Continue ntContinue;
static void(__stdcall *capture)(void *record);

__declspec(dllimport) unsigned __stdcall QueueUserAPC(void(__stdcall *routine)(word), void *thread,
    word data);
__declspec(dllimport) unsigned __stdcall SleepEx(unsigned ms, int alertable);

static void cleared(Record *record, unsigned flags)
{
    for (int at = 0; at < SIZE; at++)
    {
        ((volatile unsigned char *)record->at)[at] = 0;
    }
    DWORD_AT(*record, FLAGS) = flags;
}

/* Reads the integer group by `get`, puts MARK in the record's kept register and another answer in
 * the one an answer is in, and puts it back by `set`, all from one place, so that nothing else of
 * it differs. Answers what `set` did, with the kept register, 7 till then, as it left it. */
#ifdef _WIN64
__attribute__((naked, noinline)) static int put_back(Native get, Native set, void *thread,
    void *record, word *kept)
{
    __asm__("push %rbx\n\tpush %rsi\n\tpush %rdi\n\tpush %r12\n\tpush %r13\n\tsub $0x20, %rsp\n\t"
        "mov %rcx, %rax\n\tmov %rdx, %rsi\n\tmov %r8, %rdi\n\tmov %r9, %r12\n\tmov $7, %ebx\n\t"
        "mov %rdi, %rcx\n\tmov %r12, %rdx\n\tcall *%rax\n\t"
        "movq $0x5a5a1234, 0x90(%r12)\n\tmovq $0x77, 0x78(%r12)\n\t"
        "mov %rdi, %rcx\n\tmov %r12, %rdx\n\tcall *%rsi\n\tmov 0x70(%rsp), %rcx\n\tmov %rbx, (%rcx)\n\t"
        "add $0x20, %rsp\n\tpop %r13\n\tpop %r12\n\tpop %rdi\n\tpop %rsi\n\tpop %rbx\n\tret");
}
#else
__attribute__((naked, noinline)) static int put_back(Native get, Native set, void *thread,
    void *record, word *kept)
{
    __asm__("push %ebx\n\tpush %esi\n\tpush %edi\n\tmov 28(%esp), %esi\n\tmov $7, %ebx\n\t"
        "push %esi\n\tpushl 28(%esp)\n\tcall *24(%esp)\n\t"
        "movl $0x5a5a1234, 0xa4(%esi)\n\tmovl $0x77, 0xb0(%esi)\n\t"
        "push %esi\n\tpushl 28(%esp)\n\tcall *28(%esp)\n\tmov 32(%esp), %ecx\n\tmov %ebx, (%ecx)\n\t"
        "pop %edi\n\tpop %esi\n\tpop %ebx\n\tret");
}
#endif

static void debug_group(void *self)
{
    static const word given[6] = { 0x42424240, 0, 0x126bb070, 0x0badbad0, 0, 0x100 };
    Record record, read;
    int same = 1;
    cleared(&record, DEBUG);
    for (int at = 0; at < 6; at++)
    {
        WORD(record, DR0 + at * sizeof(word)) = given[at];
    }
    const int set = ntSet(self, &record);
    cleared(&read, DEBUG);
    const int got = ntGet(self, &read);
    for (int at = 0; at < 4; at++)
    {
        same &= WORD(read, DR0 + at * sizeof(word)) == given[at];
    }
    check("the debug registers alone are set and read back", set == 0 && got == 0 && same);
    cleared(&record, DEBUG);
    check("and cleared by SetThreadContext", SetThreadContext(self, &record) == 1
        && ntGet(self, &read) == 0 && WORD(read, DR0) == 0);
}

static void integer_group(void *self)
{
    Record record;
    word kept = 0;
    cleared(&record, INTEGER);
    const int native = put_back(ntGet, ntSet, self, &record, &kept);
    check("a kept register is the record's as NtSetContextThread returns", kept == MARK);
    check("which answers for itself, not from the record", native == 0);
    cleared(&record, INTEGER);
    check("and so does SetThreadContext",
        put_back((Native)GetThreadContext, (Native)SetThreadContext, self, &record, &kept) == 1);
}

static void control_group(void *self, int asked)
{
    static const char *const names[] = { "SetThreadContext goes on from the record",
        "NtSetContextThread goes on from the record", "NtContinue goes on from the record" };
    Record record;
    /* In memory: with the control group alone no other register is put back. */
    volatile int how = asked, pass = 0, returned = 0;
    cleared(&record, CONTROL | INTEGER);
    capture(&record);
    if (pass++ == 0)
    {
        DWORD_AT(record, FLAGS) = CONTROL;
        how == 0 ? SetThreadContext(self, &record) : how == 1 ? ntSet(self, &record)
            : ntContinue(&record, 0);
        returned = 1;
    }
    check(names[how], pass == 2 && !returned);
}

/* The instruction read is in the call's own code and the stack is its caller's: put back, the
 * thread returns from whichever call put it there. */
static void read_and_put_back(void *self)
{
    Record record;
    cleared(&record, CONTROL);
    const int got = ntGet(self, &record);
    const int set = got == 0 ? ntSet(self, &record) : -1;
    check("a control group read and put back returns", got == 0 && set == 0);
}

static unsigned short control_word(void)
{
    unsigned short value;
    __asm__ volatile("fnstcw %0" : "=m"(value));
    return value;
}

static void floating_group(void *self)
{
    Record record;
    const unsigned short usual = control_word();
    cleared(&record, FLOATING);
    check("the floating-point group is read", GetThreadContext(self, &record) == 1
        && SHORT_AT(record, FCW) == usual);
    SHORT_AT(record, FCW) = 0x0e7f;
#ifdef _WIN64
    unsigned mxcsr;
    __asm__ volatile("stmxcsr %0" : "=m"(mxcsr));
    check("with the SSE's word", DWORD_AT(record, MXCSR) == mxcsr
        && DWORD_AT(record, SAVED_MXCSR) == mxcsr);
    DWORD_AT(record, MXCSR) = DWORD_AT(record, SAVED_MXCSR) = 0x3f80;
    WORD(record, XMM6) = MARK;
#endif
    const int set = SetThreadContext(self, &record);
    const unsigned short now = control_word();
    __asm__ volatile("fldcw %0" : : "m"(usual));
#ifdef _WIN64
    unsigned after;
    u64 low;
    __asm__ volatile("stmxcsr %0\n\tmovq %%xmm6, %1" : "=m"(after), "=r"(low));
    __asm__ volatile("ldmxcsr %0" : : "m"(mxcsr));
    check("and set, with it and an XMM register", set == 1 && after == 0x3f80 && low == MARK);
#endif
    check("and set, the x87's control word", set == 1 && now == 0x0e7f);
}

#ifdef _WIN64
static void segment_group(void *self)
{
    Record record;
    unsigned short ds, es, fs, gs, ss;
    cleared(&record, CONTROL | SEGMENTS);
    const int got = ntGet(self, &record);
    __asm__ volatile("movw %%ds, %0" : "=g"(ds));
    __asm__ volatile("movw %%es, %0" : "=g"(es));
    __asm__ volatile("movw %%fs, %0" : "=g"(fs));
    __asm__ volatile("movw %%gs, %0" : "=g"(gs));
    __asm__ volatile("movw %%ss, %0" : "=g"(ss));
    check("the segments read are those the code sees", got == 0 && SHORT_AT(record, DS) == ds
        && SHORT_AT(record, DS + 2) == es && SHORT_AT(record, DS + 4) == fs
        && (SHORT_AT(record, DS + 6) == gs || !gs) && SHORT_AT(record, DS + 8) == ss);
    SHORT_AT(record, DS) = 0;
    check("and one put back otherwise is no failure", ntSet(self, &record) == 0);
}
#endif

/* The answer NtContinue leaves in the register an answer is in is the record's. */
static void continue_answers(void)
{
    Record record;
    volatile int pass = 0;
    cleared(&record, CONTROL | INTEGER);
    int(__stdcall *answering)(void *) = (int(__stdcall *)(void *))capture;
    const int answer = answering(&record);
    if (pass++ == 0)
    {
        DWORD_AT(record, FLAGS) = CONTROL | INTEGER;
        WORD(record, AX) = 0x1234;
        ntContinue(&record, 0);
    }
    check("NtContinue's record gives the answer's register too", pass == 2 && answer == 0x1234);
}

static volatile int alerted;
static void __stdcall alert(word count) { alerted += (int)count; }

/* An APC that waits runs before the thread goes on, where NtContinue is told to look. */
static void continue_alerts(void)
{
    for (int look = 0; look < 2; look++)
    {
        Record record;
        volatile int pass = 0, ran = -1;
        alerted = 0;
        QueueUserAPC(alert, GetCurrentThread(), 1);
        cleared(&record, CONTROL | INTEGER);
        capture(&record);
        if (pass++ == 0)
        {
            DWORD_AT(record, FLAGS) = CONTROL | INTEGER;
            ntContinue(&record, (unsigned char)look);
        }
        ran = alerted;
        SleepEx(0, 1);
        check(look ? "NtContinue that looks for an APC runs it first"
            : "one that does not leaves it waiting", pass == 2 && ran == look && alerted == 1);
    }
}

static unsigned __stdcall nothing(void *unused) { (void)unused; return 0; }

static unsigned __stdcall asks(void *unused)
{
    (void)unused;
    void *const handles[] = { GetCurrentThread(),
        OpenThread(0x1fffff, 0, GetCurrentThreadId()) };
    for (int at = 0; at < 2; at++)
    {
        debug_group(handles[at]);
        integer_group(handles[at]);
        control_group(handles[at], 0);
        control_group(handles[at], 1);
        read_and_put_back(handles[at]);
        floating_group(handles[at]);
#ifdef _WIN64
        segment_group(handles[at]);
#endif
    }
    control_group(0, 2);
    continue_answers();
    continue_alerts();
    /* Another thread, stopped: its debug registers are its own. */
    Record record;
    void *other = CreateThread(0, 0, nothing, 0, 4, 0);
    cleared(&record, DEBUG);
    WORD(record, DR0) = 0x1000;
    const int set = SetThreadContext(other, &record);
    cleared(&record, DEBUG);
    check("a stopped thread's debug registers are set and read back", set == 1
        && GetThreadContext(other, &record) == 1 && WORD(record, DR0) == 0x1000);
    cleared(&record, DEBUG);
    check("and are not the caller's", GetThreadContext(GetCurrentThread(), &record) == 1
        && WORD(record, DR0) == 0);
    ResumeThread(other);
    WaitForSingleObject(other, 0xffffffff);
    return 0;
}

static volatile int over;
static unsigned __stdcall beside(void *unused)
{
    asks(unused);
    over = 1;
    return 0;
}

int mainCRTStartup(void)
{
    void *ntdll = GetModuleHandleA("ntdll.dll");
    ntGet = (Native)GetProcAddress(ntdll, "NtGetContextThread");
    ntSet = (Native)GetProcAddress(ntdll, "NtSetContextThread");
    ntContinue = (Continue)GetProcAddress(ntdll, "NtContinue");
    capture = (void(__stdcall *)(void *))GetProcAddress(ntdll, "RtlCaptureContext");
    asks(0);
    say("--- beside another\r\n");
    void *second = CreateThread(0, 0, beside, 0, 0, 0);
    volatile unsigned turns = 0;
    while (!over) { turns++; }
    WaitForSingleObject(second, 0xffffffff);
    ExitProcess(failures);
    return 0;
}
