/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A fault inside a system routine, taken by the __except of the 64-bit program
 * that called it: each routine is handed memory that is not there, from a frame
 * that holds a value of its own in every register a callee keeps. The handler
 * must be entered, and find each of them, and the stack, as the frame had it.
 * A line a routine; the exit code counts the ones that failed.
 */

typedef unsigned long DWORD;
typedef unsigned long long U64;
typedef void *HANDLE;

__declspec(dllimport) void __stdcall ExitProcess(unsigned code);
__declspec(dllimport) HANDLE __stdcall GetStdHandle(DWORD which);
__declspec(dllimport) int __stdcall WriteFile(HANDLE file, const void *bytes, DWORD count,
    DWORD *written, void *overlapped);
__declspec(dllimport) HANDLE __stdcall LoadLibraryA(const char *name);
__declspec(dllimport) void *__stdcall GetProcAddress(HANDLE module, const char *name);

/* 1 where the call faulted and the handler ran, `kept` then the nine it found. */
int guarded(void *routine, U64 a, U64 b, U64 *kept);

/* The filter: every exception is taken, its code kept. */
static DWORD raised;
int __cdecl taking(DWORD **pointers, void *frame)
{
    raised = *pointers[0];
    return 1;
}
__asm__(
    ".text\n.globl guarded\n.seh_proc guarded\nguarded:\n"
    "pushq %rbx\n.seh_pushreg %rbx\npushq %rsi\n.seh_pushreg %rsi\n"
    "pushq %rdi\n.seh_pushreg %rdi\npushq %rbp\n.seh_pushreg %rbp\n"
    "pushq %r12\n.seh_pushreg %r12\npushq %r13\n.seh_pushreg %r13\n"
    "pushq %r14\n.seh_pushreg %r14\npushq %r15\n.seh_pushreg %r15\n"
    "subq $0x38, %rsp\n.seh_stackalloc 0x38\n.seh_endprologue\n"
    "movq %rsp, 0x30(%rsp)\n"
    "movq %r9, 0x28(%rsp)\n"
    "movq %rcx, %rax\nmovq %rdx, %rcx\nmovq %r8, %rdx\n"
    "movq $0x1101, %rbx\nmovq $0x1102, %rsi\nmovq $0x1103, %rdi\nmovq $0x1104, %rbp\n"
    "movq $0x1105, %r12\nmovq $0x1106, %r13\nmovq $0x1107, %r14\nmovq $0x1108, %r15\n"
    ".Lcall:\ncallq *%rax\nnop\n.Lcalled:\n"
    "xorl %eax, %eax\njmp .Lout\n"
    ".Ltaken:\nmovq 0x28(%rsp), %rax\n"
    "movq %rbx, (%rax)\nmovq %rsi, 8(%rax)\nmovq %rdi, 16(%rax)\nmovq %rbp, 24(%rax)\n"
    "movq %r12, 32(%rax)\nmovq %r13, 40(%rax)\nmovq %r14, 48(%rax)\nmovq %r15, 56(%rax)\n"
    "movq 0x30(%rsp), %rcx\nsubq %rsp, %rcx\nmovq %rcx, 64(%rax)\n"
    "movl $1, %eax\n"
    ".Lout:\naddq $0x38, %rsp\npopq %r15\npopq %r14\npopq %r13\npopq %r12\npopq %rbp\n"
    "popq %rdi\npopq %rsi\npopq %rbx\nretq\n"
    ".seh_handler __C_specific_handler, @except\n.seh_handlerdata\n"
    ".long 1\n.long .Lcall@IMGREL, .Lcalled@IMGREL, taking@IMGREL, .Ltaken@IMGREL\n.text\n.seh_endproc\n");

static void say(const char *text)
{
    DWORD length = 0, written;
    while (text[length])
    {
        length++;
    }
    WriteFile(GetStdHandle((DWORD)-11), text, length, &written, 0);
}

static int failures = 0;
static HANDLE library;

/* The program's own leaf: what the others are held to. */
__declspec(noinline) static int own(const int *from)
{
    return *(const volatile int *)from;
}

enum { ACCESS = (int)0xc0000005, MISALIGNED = (int)0x80000002 };

static void row(const char *name, const char *what, U64 a, U64 b, int code)
{
    static const U64 wanted[9] = { 0x1101, 0x1102, 0x1103, 0x1104, 0x1105, 0x1106, 0x1107,
        0x1108, 0 };
    U64 kept[9] = { 0 };
    void *routine = library ? GetProcAddress(library, name) : (void *)own;
    int faulted = routine ? guarded(routine, a, b, kept) : 0;
    int wrong = 0;
    for (int i = 0; faulted && i < 9; i++)
    {
        wrong += kept[i] != wanted[i];
    }
    say(!routine ? "FAIL absent " : !faulted ? "FAIL no fault "
        : raised != (DWORD)code ? "FAIL code " : wrong ? "FAIL registers " : "ok ");
    say(name);
    say(what);
    say("\n");
    failures += !faulted || wrong || raised != (DWORD)code;
}

/* A list the program owns, its first entry at last where no page is. */
static __declspec(align(16)) U64 header[2];

void __cdecl mainCRTStartup(void)
{
    const U64 none = 0x30000;   /* No page: below every allocation, past the null page. */
    static __declspec(align(16)) U64 entry[2];

    row("the program's own", " leaf", none, 0, ACCESS);
    library = LoadLibraryA("kernel32.dll");
    row("InterlockedIncrement", " of no memory", none, 0, ACCESS);
    row("InterlockedCompareExchange64", " of no memory", none, 0, ACCESS);
    row("InitializeSListHead", " in no memory", none, 0, ACCESS);
    row("InitializeSListHead", " off its 16 bytes", (U64)header + 8, 0, MISALIGNED);
    row("QueryDepthSList", " of no memory", none, 0, ACCESS);
    row("InterlockedPushEntrySList", " on a header in no memory", none, (U64)entry, ACCESS);
    row("InterlockedPushEntrySList", " on a header off its 16 bytes", (U64)header + 8,
        (U64)entry, ACCESS);
    row("InterlockedPushEntrySList", " of an entry in no memory", (U64)header, none, ACCESS);
    row("InterlockedPopEntrySList", " off a header in no memory", none, 0, ACCESS);
    row("InterlockedPopEntrySList", " off a header off its 16 bytes", (U64)header + 8, 0,
        ACCESS);
    row("InterlockedFlushSList", " of a header in no memory", none, 0, ACCESS);
    row("InterlockedFlushSList", " of a header off its 16 bytes", (U64)header + 8, 0, ACCESS);
    header[1] = none;
    row("InterlockedPopEntrySList", " of an entry whose page is gone", (U64)header, 0, ACCESS);
    ExitProcess(failures);
}
