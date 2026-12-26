/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A game that saves in a full bottle: memory filled with a pattern, then four files of 26 MB
 * written at once by four threads - fwrite, _write, fprintf as text, WriteFile - in sizes by lot,
 * a part in the middle written over and one more made longer at its end. Every byte of every file
 * is read back, and the filled memory with it. A write refused with nothing written leaves that
 * part of the file, as a game would.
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
F(H, CreateFileA, (const char *, U, U, void *, U, U, H));
F(int, WriteFile, (H, const void *, U, U *, void *));
F(int, ReadFile, (H, void *, U, U *, void *));
F(U, SetFilePointer, (H, int, int *, U));
F(int, CloseHandle, (H));
F(char *, GetCommandLineA, (void));
F(U, GetFileSize, (H, U *));
F(U, GetLastError, (void));
F(U, GetTickCount, (void));
C(H, fopen, (const char *, const char *));
C(P, fwrite, (const void *, P, P, H));
C(int, fclose, (H));
C(int, fseek, (H, int, int));
C(int, fprintf, (H, const char *, ...));
C(int, fflush, (H));
C(int, _open, (const char *, int, int));
C(int, _write, (int, const void *, U));
C(int, _close, (int));
C(int, _lseek, (int, int, int));
C(int *, _errno, (void));
#define SIZE (26u << 20)
#define FROM (9u << 20)
#define OVER (5u << 20)
static unsigned char at(U f, U v, U i)
{
    U x = (i ^ f * 0x9e3779b9u) * 2654435761u + v * 77;
    return (unsigned char)(x >> 13 ^ i);
}
static U ver(U i)
{
    return i >= FROM && i < FROM + OVER ? 2 : 1;
}
static unsigned char out[4][262144];
static volatile int refused, lasterr, short_;
static const char *path[] = {"C:\\s0.bin", "C:\\s1.bin", "C:\\s2.txt", "C:\\s3.bin"};
static U lines, lines2;
static U put(U f, H h, int fd, U from, U n, U v, U *s)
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
            out[f][j] = at(f, v, i + j);
        }
        U w = 0;
        if (f == 0)
        {
            w = (U)fwrite(out[f], 1, k, h);
        }
        else if (f == 1)
        {
            int r = _write(fd, out[f], k);
            w = r < 0 ? 0 : r;
        }
        else
        {
            WriteFile(h, out[f], k, &w, 0);
        }
        if (w != k)
        {
            __sync_fetch_and_add(&refused, 1);
            lasterr = f == 3 ? GetLastError() : *_errno();
            if (!w)
            {
                return 0;
            }
            __sync_fetch_and_add(&short_, 1);
        }
        i += w;
    }
    return 1;
}
static U __stdcall run(void *a)
{
    U f = (U)(P)a, s = f * 3331 + 7;
    if (f == 0)
    {
        H h = fopen(path[0], "wb");
        if (!h)
        {
            return 1;
        }
        put(0, h, 0, 0, SIZE - 1000000, 1, &s);
        fseek(h, FROM, 0);
        put(0, h, 0, FROM, OVER, 2, &s);
        if (fclose(h))
        {
            __sync_fetch_and_add(&refused, 1);
        }
        h = fopen(path[0], "ab");
        put(0, h, 0, SIZE - 1000000, 1000000, 1, &s);
        if (fclose(h))
        {
            __sync_fetch_and_add(&refused, 1);
        }
    }
    else if (f == 1)
    {
        int fd = _open(path[1], 0x8301, 0x180);
        if (fd < 0)
        {
            return 1;
        }
        put(1, 0, fd, 0, SIZE, 1, &s);
        _lseek(fd, FROM, 0);
        put(1, 0, fd, FROM, OVER, 2, &s);
        if (_close(fd))
        {
            __sync_fetch_and_add(&refused, 1);
        }
    }
    else if (f == 2)
    {
        H h = fopen(path[2], "wt");
        if (!h)
        {
            return 1;
        }
        for (U i = 0, n = 0; n < SIZE; i++)
        {
            int k = fprintf(h, "line %08x of a save, value %u and %s\n", i, i * 2654435761u,
                            i & 1 ? "odd" : "even, a little longer");
            if (k < 0)
            {
                __sync_fetch_and_add(&refused, 1);
                lasterr = *_errno();
                break;
            }
            n += k + 1;
            lines = i + 1;
        }
        if (fclose(h))
        {
            __sync_fetch_and_add(&refused, 1);
        }
    }
    else
    {
        H h = CreateFileA(path[3], 0xc0000000, 0, 0, 2, 0x80, 0);
        put(3, h, 0, 0, SIZE, 1, &s);
        SetFilePointer(h, FROM, 0, 0);
        put(3, h, 0, FROM, OVER, 2, &s);
        CloseHandle(h);
    }
    return 0;
}
static char want[256];
static U text(U i)
{
    char *p = want;
    const char *a = "line ";
    while (*a)
    {
        *p++ = *a++;
    }
    for (int k = 28; k >= 0; k -= 4)
    {
        *p++ = "0123456789abcdef"[i >> k & 15];
    }
    a = " of a save, value ";
    while (*a)
    {
        *p++ = *a++;
    }
    char d[12];
    int n = 0;
    U x = i * 2654435761u;
    do
    {
        d[n++] = 48 + x % 10;
    } while (x /= 10);
    while (n)
    {
        *p++ = d[--n];
    }
    a = " and ";
    while (*a)
    {
        *p++ = *a++;
    }
    a = i & 1 ? "odd" : "even, a little longer";
    while (*a)
    {
        *p++ = *a++;
    }
    *p++ = '\r';
    *p++ = '\n';
    return (U)(p - want);
}
void mainCRTStartup(void)
{
    H k = LoadLibraryA("kernel32.dll"), m = LoadLibraryA("msvcrt.dll");
#define G(l, n) n = (void *)GetProcAddress(l, #n);
    G(k, CreateThread)
    G(k, WaitForSingleObject) G(k, VirtualAlloc) G(k, CreateFileA) G(k, WriteFile) G(k, ReadFile)
        G(k, SetFilePointer) G(k, CloseHandle) G(k, GetCommandLineA) G(k, GetFileSize)
            G(k, GetLastError) G(k, GetTickCount) G(m, fopen) G(m, fwrite) G(m, fclose) G(m, fseek)
                G(m, fprintf) G(m, fflush) G(m, _open) G(m, _write) G(m, _close) G(m, _lseek)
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
    H t[4];
    for (U i = 0; i < 4; i++)
    {
        t[i] = CreateThread(0, 0, run, (void *)(P)i, 0, 0);
    }
    for (U i = 0; i < 4; i++)
    {
        WaitForSingleObject(t[i], 0xffffffff);
    }
    printf("filled %u MB; writes refused %d (error %d), cut short %d\n", have, refused, lasterr,
           short_);
    for (U f = 0; f < 4; f++)
    {
        H h = CreateFileA(path[f], 0x80000000, 1, 0, 3, 0x80, 0);
        U size = GetFileSize(h, 0), bad = 0, first = 0, i = 0, r, ln = 0, lp = 0, ll = text(0);
        while (ReadFile(h, out[0], 262144, &r, 0) && r)
        {
            for (U j = 0; j < r; j++, i++)
            {
                unsigned char w;
                if (f == 2)
                {
                    w = want[lp++];
                    if (lp == ll)
                    {
                        ln++;
                        lp = 0;
                        ll = text(ln);
                    }
                }
                else
                {
                    w = at(f, ver(i), i);
                }
                if (out[0][j] != w && !bad++)
                {
                    first = i;
                }
            }
        }
        if (f == 2 ? ln != lines || lp : i != SIZE)
        {
            bad += 1000000000;
        }
        CloseHandle(h);
        printf("%s: %u bytes, wrong %u%s%u\n", path[f], size, bad, bad ? ", first at " : " ",
               first);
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
