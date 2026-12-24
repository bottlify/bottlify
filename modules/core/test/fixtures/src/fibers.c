/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What a program may count on of fibers, at both widths and on whatever stack
 * the thread that converts itself runs: the parameter where the start routine
 * looks for it, the fiber and its parameter through the thread block as
 * GetCurrentFiber and GetFiberData read them, the stack's bounds there, and
 * every register a call preserves - on x64 eight general ones whole and XMM6
 * to XMM15 - each fiber its own. With `own` on the command line the thread
 * first moves to a stack it allocated, past 4 GiB in a 64-bit process.
 */

#include "rt.h"

#ifdef _WIN64
typedef unsigned long long WORD_T;
#define BLOCK(offset) __extension__ ({ WORD_T value; \
    __asm__ volatile("movq %%gs:%c1, %0" : "=r"(value) : "i"((offset) * 2)); value; })
#define SET_BLOCK(offset, value) \
    __asm__ volatile("movq %0, %%gs:%c1" : : "r"((WORD_T)(value)), "i"((offset) * 2))
#define OWN_STACK ((void *)0x102000000)
#else
typedef unsigned WORD_T;
#define BLOCK(offset) __extension__ ({ WORD_T value; \
    __asm__ volatile("movl %%fs:%c1, %0" : "=r"(value) : "i"(offset)); value; })
#define SET_BLOCK(offset, value) \
    __asm__ volatile("movl %0, %%fs:%c1" : : "r"((WORD_T)(value)), "i"(offset))
#define OWN_STACK ((void *)0x60000000)
#endif
/* NT_TIB's words, each a pointer: their offsets in a 32-bit block. */
#define STACK_BASE 4
#define STACK_LIMIT 8
#define FIBER_DATA 16

typedef void (__stdcall *START)(void *parameter);
__declspec(dllimport) void *__stdcall ConvertThreadToFiber(void *parameter);
__declspec(dllimport) void *__stdcall CreateFiber(WORD_T stack, START start, void *parameter);
__declspec(dllimport) void __stdcall SwitchToFiber(void *fiber);
__declspec(dllimport) void __stdcall DeleteFiber(void *fiber);
__declspec(dllimport) const char *__stdcall GetCommandLineA(void);
__declspec(dllimport) void *__stdcall VirtualAlloc(void *address, WORD_T bytes, unsigned type,
    unsigned protect);
__declspec(dllimport) void __stdcall Sleep(unsigned milliseconds);

static void *home, *other;
static void *passed, *data, *running;
static int turns, in_bounds;

/* Fills every register a call preserves with `seed` and what follows, switches to `fiber`,
 * and answers how many are not as they were left. */
int switched(void *fiber, WORD_T seed);

#ifdef _WIN64
__asm__(
    ".globl switched\n"
    "switched:\n"
    "  push %rbx\n  push %rbp\n  push %rsi\n  push %rdi\n"
    "  push %r12\n  push %r13\n  push %r14\n  push %r15\n"
    "  sub $0xe8, %rsp\n"
    "  mov %rdx, 0xe0(%rsp)\n"
    "  .irp n, 6,7,8,9,10,11,12,13,14,15\n"
    "  movups %xmm\\n, 0x20+(\\n-6)*16(%rsp)\n"
    "  .endr\n"
    "  mov %rdx, %rbx\n  lea 1(%rdx), %rbp\n  lea 2(%rdx), %rsi\n  lea 3(%rdx), %rdi\n"
    "  lea 4(%rdx), %r12\n  lea 5(%rdx), %r13\n  lea 6(%rdx), %r14\n  lea 7(%rdx), %r15\n"
    "  .irp n, 6,7,8,9,10,11,12,13,14,15\n"
    "  lea \\n(%rdx), %rax\n  movq %rax, %xmm\\n\n  punpcklqdq %xmm\\n, %xmm\\n\n"
    "  .endr\n"
    "  call *__imp_SwitchToFiber(%rip)\n"
    "  mov 0xe0(%rsp), %rdx\n"
    "  xor %ecx, %ecx\n"
    "  .macro same reg, by\n"
    "  lea \\by(%rdx), %rax\n  cmp %rax, \\reg\n  setne %r8b\n  movzbl %r8b, %r8d\n"
    "  add %r8d, %ecx\n"
    "  .endm\n"
    "  same %rbx, 0\n  same %rbp, 1\n  same %rsi, 2\n  same %rdi, 3\n"
    "  same %r12, 4\n  same %r13, 5\n  same %r14, 6\n  same %r15, 7\n"
    "  .irp n, 6,7,8,9,10,11,12,13,14,15\n"
    "  movq %xmm\\n, %r9\n  same %r9, \\n\n"
    "  psrldq $8, %xmm\\n\n  movq %xmm\\n, %r9\n  same %r9, \\n\n"
    "  .endr\n"
    "  mov %ecx, %eax\n"
    "  .irp n, 6,7,8,9,10,11,12,13,14,15\n"
    "  movups 0x20+(\\n-6)*16(%rsp), %xmm\\n\n"
    "  .endr\n"
    "  add $0xe8, %rsp\n"
    "  pop %r15\n  pop %r14\n  pop %r13\n  pop %r12\n"
    "  pop %rdi\n  pop %rsi\n  pop %rbp\n  pop %rbx\n"
    "  ret\n");
#define SEED(n) (0x1122334400000000ull * (n) + 0x89abcdef00ull)
#else
__asm__(
    ".globl _switched\n"
    "_switched:\n"
    "  push %ebx\n  push %ebp\n  push %esi\n  push %edi\n"
    "  mov 20(%esp), %eax\n  mov 24(%esp), %ebx\n"
    "  lea 1(%ebx), %ebp\n  lea 2(%ebx), %esi\n  lea 3(%ebx), %edi\n"
    "  push %eax\n  call *__imp__SwitchToFiber@4\n"
    "  mov 24(%esp), %edx\n  xor %ecx, %ecx\n"
    "  .macro same reg, by\n"
    "  lea \\by(%edx), %eax\n  cmp %eax, \\reg\n  setne %al\n  movzbl %al, %eax\n"
    "  add %eax, %ecx\n"
    "  .endm\n"
    "  same %ebx, 0\n  same %ebp, 1\n  same %esi, 2\n  same %edi, 3\n"
    "  mov %ecx, %eax\n"
    "  pop %edi\n  pop %esi\n  pop %ebp\n  pop %ebx\n"
    "  ret\n");
#define SEED(n) (0x11223344u * (n))
#endif

static int within(void *address)
{
    return (WORD_T)address < BLOCK(STACK_BASE) && (WORD_T)address >= BLOCK(STACK_LIMIT);
}

static void __stdcall routine(void *parameter)
{
    int local = 0, wrong = 0;
    passed = parameter;
    running = (void *)BLOCK(FIBER_DATA);
    data = *(void **)running;
    in_bounds = within(&local);
    for (;;)
    {
        wrong += switched(home, SEED(3));
        turns += wrong ? 1000 : 1;
    }
}

static int checks(void)
{
    int local = 0, wrong = 0, parameter;
    WORD_T base = BLOCK(STACK_BASE);
    home = ConvertThreadToFiber(&local);
    check("the thread is the fiber it was converted to",
        home && (void *)BLOCK(FIBER_DATA) == home && *(void **)home == &local);
    other = CreateFiber(0, routine, &parameter);
    wrong += switched(other, SEED(1));
    check("a fiber's routine is handed its parameter", passed == &parameter);
    check("and reads itself and it through the thread block",
        running == other && data == &parameter);
    check("its stack lies in the bounds the block names", in_bounds);
    check("which are the thread's own again after", within(&local) && BLOCK(STACK_BASE) == base);
    for (int turn = 0; turn < 20; turn++)
    {
        wrong += switched(other, SEED(5 + turn));
        /* A call that parks, on the stack this fiber is on. */
        Sleep(0);
    }
    Sleep(1);
    check("every register a call preserves is the fiber's own, here", wrong == 0);
    check("and there", turns == 20);
    DeleteFiber(other);
    check("the thread is on its fiber still", (void *)BLOCK(FIBER_DATA) == home);
    ExitProcess(failures);
    return 0;
}

/* The checks on a stack that starts at `top`, called by nobody. */
#ifdef _WIN64
__attribute__((naked, noreturn)) static void on_stack(void *top, int (*run)(void))
{
    __asm__("mov %rcx, %rsp\n\tsub $0x28, %rsp\n\tmovq $0, (%rsp)\n\tjmp *%rdx");
}
#else
__attribute__((naked, noreturn)) static void on_stack(void *top, int (*run)(void))
{
    __asm__("mov 8(%esp), %eax\n\tmov 4(%esp), %esp\n\tpush $0\n\tjmp *%eax");
}
#endif

int mainCRTStartup(void)
{
    const char *line = GetCommandLineA();
    while (*line && !(line[0] == ' ' && line[1] == 'o'))
    {
        line++;
    }
    if (*line)
    {
        const WORD_T size = 1 << 20;
        char *stack = VirtualAlloc(OWN_STACK, size, 0x3000, 4);
        check("a stack of the program's own", stack == OWN_STACK);
        SET_BLOCK(STACK_BASE, stack + size);
        SET_BLOCK(STACK_LIMIT, stack);
        on_stack(stack + size, checks);
    }
    return checks();
}
