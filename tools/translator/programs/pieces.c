/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A 64-bit program that lives in reservations, as a Unity player does: sixteen of 512 MB, each
 * committed a megabyte at a time as an allocator of its own fills it, then walked. argv[1] says
 * how, argv[2] how many rounds (odd: two rounds of one walk cancel in the exit code):
 *   own     a loop an allocator, over its own array
 *   shared  one routine over the list of one allocator after another
 *   mixed   one list whose next node lies in any of them
 *   alloc   the allocators' own code, called for one after another
 *   copy    records copied from one to another
 * The patterns are this file's; how much of each a player does was not measured.
 */

#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define PIECES 16
#define SIZE (512ull << 20)
#define STEP (1u << 20)
#define N 20000

typedef struct Node {
    struct Node *next;
    struct Node *peer;
    unsigned value, kind;
    float at[4];
} Node;

typedef struct {
    char *base;
    size_t used, committed;
    Node *free;
} Pool;

static Pool pools[PIECES];
static Node *heads[PIECES];
static Node *all[PIECES * N];
static Node *mixed;
static unsigned seed = 0x9e3779b9u;

static unsigned rnd(void)
{
    seed ^= seed << 13;
    seed ^= seed >> 17;
    seed ^= seed << 5;
    return seed;
}

static __attribute__((noinline)) void *take(Pool *p, size_t n)
{
    n = (n + 15) & ~(size_t)15;
    if (p->free && n == 48)
    {
        Node *f = p->free;
        p->free = f->next;
        return f;
    }
    while (p->used + n > p->committed)
    {
        if (!VirtualAlloc(p->base + p->committed, STEP, MEM_COMMIT, PAGE_READWRITE))
            ExitProcess(3);
        p->committed += STEP;
    }
    void *at = p->base + p->used;
    p->used += n;
    return at;
}

static __attribute__((noinline)) void give(Pool *p, Node *n)
{
    n->next = p->free;
    p->free = n;
}

static __attribute__((noinline)) unsigned walkShared(Node *n)
{
    unsigned h = 0;
    for (; n; n = n->next)
    {
        h = h * 31 + n->value;
        n->at[0] += n->at[1];
        n->kind = h;
    }
    return h;
}

static __attribute__((noinline)) unsigned walkMixed(Node *n)
{
    unsigned h = 0;
    for (; n; n = n->peer)
    {
        h = h * 31 + n->value;
        n->at[2] += n->at[3];
    }
    return h;
}

#define OWN(k) \
    static __attribute__((noinline)) unsigned own##k(Node *n) \
    { \
        unsigned h = k; \
        for (int i = 0; i < N; i++) \
        { \
            h += n[i].value ^ (h >> 3); \
            n[i].at[k & 3] = (float)h; \
        } \
        return h; \
    }
OWN(0) OWN(1) OWN(2) OWN(3) OWN(4) OWN(5) OWN(6) OWN(7)
OWN(8) OWN(9) OWN(10) OWN(11) OWN(12) OWN(13) OWN(14) OWN(15)
static unsigned (*const owns[PIECES])(Node *) = {
    own0, own1, own2, own3, own4, own5, own6, own7,
    own8, own9, own10, own11, own12, own13, own14, own15,
};

/* Every piece reserved, an array and a list in each, and one list through all of them. */
static void fill(Node **arrays)
{
    for (int i = 0; i < PIECES; i++)
    {
        pools[i].base = VirtualAlloc(0, SIZE, MEM_RESERVE, PAGE_NOACCESS);
        if (!pools[i].base)
            ExitProcess(2);
    }
    for (int i = 0; i < PIECES; i++)
    {
        arrays[i] = take(&pools[i], sizeof(Node) * N);
        for (int k = 0; k < N; k++)
            arrays[i][k].value = rnd();
    }
    for (int k = 0; k < N; k++)
        for (int i = 0; i < PIECES; i++)
        {
            Node *n = take(&pools[i], sizeof(Node));
            n->value = rnd();
            n->at[1] = n->at[3] = 1;
            n->next = heads[i];
            heads[i] = n;
            all[k * PIECES + i] = n;
        }
    for (int i = PIECES * N - 1; i > 0; i--)
    {
        int j = rnd() % (i + 1);
        Node *t = all[i];
        all[i] = all[j];
        all[j] = t;
    }
    for (int i = 0; i < PIECES * N; i++)
    {
        all[i]->peer = mixed;
        mixed = all[i];
    }
}

int main(int argc, char **argv)
{
    const char *what = argc > 1 ? argv[1] : "mixed";
    int rounds = argc > 2 ? atoi(argv[2]) : 1;
    unsigned h = 0;
    Node *arrays[PIECES];
    fill(arrays);
    for (int r = 0; r < rounds; r++)
    {
        if (!strcmp(what, "own"))
            for (int i = 0; i < PIECES; i++)
                h ^= owns[i](arrays[i]);
        if (!strcmp(what, "shared"))
            for (int i = 0; i < PIECES; i++)
                h ^= walkShared(heads[i]);
        if (!strcmp(what, "mixed"))
            h ^= walkMixed(mixed);
        if (!strcmp(what, "alloc"))
            for (int k = 0; k < N; k++)
                for (int i = 0; i < PIECES; i++)
                {
                    Node *n = take(&pools[i], 48);
                    n->value = k;
                    h += n->value;
                    give(&pools[i], n);
                }
        if (!strcmp(what, "copy"))
            for (int k = 0; k < N; k++)
            {
                int i = k & 15, j = (k * 7 + 3) & 15;
                arrays[j][k] = arrays[i][k];
                h += arrays[j][k].value;
            }
    }
    printf("%s %d: %08x\n", what, rounds, h);
    return (int)(h & 0x7fffffff);
}
