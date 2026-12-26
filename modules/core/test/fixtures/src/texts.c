/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Text saved in a full bottle: three threads at once write 20 MB each with line ends to turn, by
 * fwrite ("wt"), _write (_O_TEXT) and fwrite appended in 20 openings ("at"): stretches with no
 * line end, with one in two, and with lone and paired carriage returns, in sizes by lot. Read back
 * as bytes (every \n is \r\n, all else untouched) and as text (what was written).
 */
typedef unsigned U;
typedef void *H;
typedef __SIZE_TYPE__ P;
__declspec(dllimport) H __stdcall LoadLibraryA(const char *);
__declspec(dllimport) H __stdcall GetProcAddress(H, const char *);
__declspec(dllimport) int __cdecl printf(const char *, ...);
__declspec(dllimport) void __cdecl exit(int);
#define F(ret, name, types) static ret(__stdcall *name) types
#define C(ret, name, types) static ret(__cdecl *name) types
F(H, CreateThread, (void *, P, H, void *, U, U *));
F(U, WaitForSingleObject, (H, U));
F(void *, VirtualAlloc, (void *, P, U, U));
F(char *, GetCommandLineA, (void));
F(U, GetTickCount, (void));
C(H, fopen, (const char *, const char *));
C(P, fwrite, (const void *, P, P, H));
C(P, fread, (void *, P, P, H));
C(int, fclose, (H));
C(int, _open, (const char *, int, int));
C(int, _write, (int, const void *, U));
C(int, _close, (int));
C(int *, _errno, (void));
#define SIZE (20u << 20)
static unsigned char at(U f, U i)
{
    U x = (i ^ f * 0x9e3779b9u) * 2654435761u;
    x ^= x >> 15;
    x *= 2246822519u;
    x ^= x >> 13;
    U z = ((i >> 17) + f) % 3;
    if (z == 1 && (x & 1))
    {
        return 10;
    }
    if (z == 2)
    {
        if (!(x & 31))
        {
            return 10;
        }
        if (!(x & 0x3e0))
        {
            return 13;
        }
        if (!(x & 0x7c00))
        {
            return i & 1 ? 10 : 13;
        }
    }
    unsigned char c = x >> 16;
    return c == 10 || c == 26 || (c == 13 && z != 2) ? 'x' : c;
}
static unsigned char out[3][262144], in[262144];
static volatile int refused, lasterr;
static const char *path[] = {"C:\\t0.txt", "C:\\t1.txt", "C:\\t2.txt"};
static void put(U f, H h, int fd, U from, U n, U *s)
{
    U i = from, end = from + n;
    while (i < end)
    {
        *s ^= *s << 13;
        *s ^= *s >> 17;
        *s ^= *s << 5;
        U k = (*s & 7) ? 1 + (*s >> 8) % 9000 : 1 + (*s >> 8) % 262144;
        if (k > end - i)
        {
            k = end - i;
        }
        for (U j = 0; j < k; j++)
        {
            out[f][j] = at(f, i + j);
        }
        int r = f == 1 ? _write(fd, out[f], k) : (int)fwrite(out[f], 1, k, h);
        if (r != (int)k)
        {
            __sync_fetch_and_add(&refused, 1);
            lasterr = *_errno();
            if (r <= 0)
            {
                return;
            }
            k = r;
        }
        i += k;
    }
}
static U __stdcall run(void *a)
{
    U f = (U)(P)a, s = f * 7919 + 5;
    if (f == 1)
    {
        int fd = _open(path[1], 0x4301, 0x180);
        put(1, 0, fd, 0, SIZE, &s);
        if (_close(fd))
        {
            __sync_fetch_and_add(&refused, 1);
        }
    }
    else
    {
        for (U n = f ? 20 : 1, p = 0; p < n; p++)
        {
            H h = fopen(path[f], f ? "at" : "wt");
            if (!h)
            {
                __sync_fetch_and_add(&refused, 1);
                return 1;
            }
            put(f, h, 0, SIZE / n * p, p + 1 == n ? SIZE - SIZE / n * p : SIZE / n, &s);
            if (fclose(h))
            {
                __sync_fetch_and_add(&refused, 1);
            }
        }
    }
    return 0;
}
void mainCRTStartup(void)
{
    H k = LoadLibraryA("kernel32.dll"), m = LoadLibraryA("msvcrt.dll");
#define G(l, n) n = (void *)GetProcAddress(l, #n);
    G(k, CreateThread)
    G(k, WaitForSingleObject) G(k, VirtualAlloc) G(k, GetCommandLineA) G(k, GetTickCount)
        G(m, fopen) G(m, fwrite) G(m, fread) G(m, fclose) G(m, _open) G(m, _write) G(m, _close)
            G(m, _errno) U mb = 0,
                           t0 = GetTickCount();
    for (char *c = GetCommandLineA(); *c; c++)
    {
        mb = *c >= '0' && *c <= '9' ? mb * 10 + *c - '0' : 0;
    }
    static U *fill[400];
    U have = 0;
    for (; have < mb; have++)
    {
        fill[have] = VirtualAlloc(0, 1 << 20, 0x3000, 4);
        if (!fill[have])
        {
            break;
        }
        for (U i = 0; i < 262144; i += 1024)
        {
            fill[have][i] = have * 4099 + i;
        }
    }
    H t[3];
    for (U i = 0; i < 3; i++)
    {
        t[i] = CreateThread(0, 0, run, (void *)(P)i, 0, 0);
    }
    for (U i = 0; i < 3; i++)
    {
        WaitForSingleObject(t[i], 0xffffffff);
    }
    printf("filled %u MB; writes refused %d (error %d)\n", have, refused, lasterr);
    for (U f = 0; f < 3; f++)
    {
        for (U x = 0; x < 2; x++)
        {
            H h = fopen(path[f], x ? "rt" : "rb");
            U i = 0, cr = 0, bad = 0, first = 0, r, all = 0;
            while (h && (r = (U)fread(in, 1, sizeof in, h)))
            {
                for (U j = 0; j < r; j++, all++)
                {
                    unsigned char w = at(f, i);
                    if (!x && w == 10 && !cr)
                    {
                        w = 13;
                        cr = 1;
                    }
                    else
                    {
                        cr = 0;
                        i++;
                    }
                    if (in[j] != w && !bad++)
                    {
                        first = all;
                    }
                }
            }
            if (i != SIZE || cr)
            {
                bad += 1000000000;
            }
            if (h)
            {
                fclose(h);
            }
            printf("%s as %s: %u bytes, wrong %u %u\n", path[f], x ? "text" : "bytes", all, bad,
                   first);
        }
    }
    U lost = 0;
    for (U b = 0; b < have; b++)
    {
        for (U i = 0; i < 262144; i += 1024)
        {
            if (fill[b][i] != b * 4099 + i)
            {
                lost++;
            }
        }
    }
    printf("the filled memory: wrong pages %u; %u ms\ndone\n", lost, GetTickCount() - t0);
    exit(0);
}
