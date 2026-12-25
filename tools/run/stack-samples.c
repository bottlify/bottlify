/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Where each thread of a process is, some times a second, kept in a file webkit-samples.mjs reads.
 * Preloaded into WebKit, a thread of its own signals those the kernel says run, and each writes
 * down its own stack by frame pointers, which Ubuntu 24.04 and JavaScriptCore's code keep. A
 * thread that waits is not disturbed and has no row.
 */

#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>

#define DEPTH 28
#define ROWS (1u << 19)
/* No stack of WebKit's is longer; a frame pointer further off is no frame's. */
#define STACK (16u << 20)

/* The file's layout, which the reader knows by these numbers. */
struct Row { uint64_t ns; uint32_t thread, depth; uint64_t at[DEPTH]; };
struct Samples {
    uint64_t magic, most, depth, every;
    /* Rows asked for, past ROWS too. */
    _Atomic uint64_t rows;
    uint64_t pad[3];
    struct Row row[ROWS];
};

static struct Samples *samples;
static pid_t process;
static int wanted;

static uint64_t now(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000000u + (uint64_t)t.tv_nsec;
}

/* A word of this process or a refusal: a frame pointer of code that keeps none may lead anywhere. */
static int readPair(uint64_t from, uint64_t pair[2])
{
    struct iovec into = { pair, 16 }, of = { (void *)from, 16 };
    return syscall(SYS_process_vm_readv, process, &into, 1, &of, 1, 0) == 16;
}

static void keep(int number, siginfo_t *info, void *context)
{
    const greg_t *registers = ((ucontext_t *)context)->uc_mcontext.gregs;
    uint64_t index = atomic_fetch_add(&samples->rows, 1);
    (void)number;
    (void)info;
    if (index >= ROWS)
        return;
    struct Row *row = &samples->row[index];
    uint64_t sp = (uint64_t)registers[REG_RSP], frame = (uint64_t)registers[REG_RBP], pair[2];
    uint32_t depth = 1;
    row->at[0] = (uint64_t)registers[REG_RIP];
    while (depth < DEPTH && frame >= sp && frame - sp < STACK && (frame & 7) == 0
        && readPair(frame, pair))
    {
        row->at[depth++] = pair[1];
        if (pair[0] <= frame)
            break;
        frame = pair[0];
    }
    row->ns = now();
    row->thread = (uint32_t)syscall(SYS_gettid);
    row->depth = depth;
}

static int runs(int thread)
{
    char path[64], line[256];
    snprintf(path, sizeof path, "/proc/self/task/%d/stat", thread);
    int file = open(path, O_RDONLY | O_CLOEXEC);
    if (file < 0)
        return 0;
    ssize_t length = read(file, line, sizeof line - 1);
    close(file);
    line[length > 0 ? length : 0] = 0;
    /* The name may hold a bracket of its own: the last one ends it. */
    const char *end = strrchr(line, ')');
    return end != 0 && end[1] != 0 && end[2] == 'R';
}

static void *sample(void *nothing)
{
    int mine = (int)syscall(SYS_gettid);
    struct timespec pause = { 0, (long)samples->every };
    (void)nothing;
    for (;;)
    {
        DIR *all = opendir("/proc/self/task");
        for (struct dirent *one; all != 0 && (one = readdir(all)) != 0;)
        {
            int thread = atoi(one->d_name);
            if (thread > 0 && thread != mine && runs(thread))
                syscall(SYS_tgkill, process, thread, wanted);
        }
        if (all != 0)
            closedir(all);
        nanosleep(&pause, 0);
    }
    return 0;
}

__attribute__((constructor)) static void begin(void)
{
    const char *directory = getenv("STACK_SAMPLES"), *only = getenv("STACK_SAMPLES_ONLY");
    const char *times = getenv("STACK_SAMPLES_A_SECOND");
    char name[4096];
    if (directory == 0 || (only != 0 && strstr(program_invocation_short_name, only) == 0))
        return;
    process = getpid();
    snprintf(name, sizeof name, "%s/samples-%d", directory, process);
    int file = open(name, O_CREAT | O_RDWR | O_TRUNC | O_CLOEXEC, 0644);
    if (file < 0 || ftruncate(file, sizeof(struct Samples)) != 0)
        return;
    samples = mmap(0, sizeof(struct Samples), PROT_READ | PROT_WRITE, MAP_SHARED, file, 0);
    close(file);
    if (samples == MAP_FAILED)
        return;
    int a_second = times != 0 ? atoi(times) : 50;
    samples->magic = 0x31504d4153544c42u;
    samples->most = ROWS;
    samples->depth = DEPTH;
    samples->every = 1000000000u / (uint64_t)(a_second > 0 ? a_second : 50);
    /* JavaScriptCore stops its threads by a signal of the ordinary ones: this is none of those. */
    wanted = SIGRTMIN + 9;
    struct sigaction action = { .sa_sigaction = keep, .sa_flags = SA_SIGINFO | SA_RESTART };
    pthread_t thread;
    if (sigaction(wanted, &action, 0) == 0 && pthread_create(&thread, 0, sample, 0) == 0)
        pthread_detach(thread);
}
