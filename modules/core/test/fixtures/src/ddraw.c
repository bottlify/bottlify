/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * DirectDraw 7 from one source at both widths: a full-screen window, a primary with a back
 * buffer, a surface over the program's own memory (past 4 GiB in a 64-bit process), the back
 * buffer filled and blitted into, flipped, and the primary read back. The picture has to be
 * the same at both (ddraw-widths.itest.js). And d3d8.dll, which Windows has for 32-bit
 * programs alone. Each check prints a line; the exit code counts the checks that failed.
 *
 * Written against the interfaces' slots rather than ddraw.h, which this build does not have.
 */

#ifdef _WIN64
#include "far-memory.h"
#else
__declspec(dllimport) void *__stdcall VirtualAlloc(void *address, unsigned int size,
    unsigned long type, unsigned long protect);
#endif

typedef unsigned long DWORD;
typedef unsigned int UINT;
typedef long HRESULT;
typedef void *HANDLE;
#ifdef _WIN64
typedef unsigned long long WPARAM;
typedef long long LPARAM;
#else
typedef unsigned int WPARAM;
typedef int LPARAM;
#endif
#define API __stdcall
#define IMPORT __declspec(dllimport)
typedef LPARAM(API *WNDPROC)(HANDLE, UINT, WPARAM, LPARAM);

typedef struct
{
    UINT style;
    WNDPROC lpfnWndProc;
    int cbClsExtra, cbWndExtra;
    HANDLE hInstance, hIcon, hCursor, hbrBackground;
    const char *lpszMenuName, *lpszClassName;
} WNDCLASSA;

typedef struct { long left, top, right, bottom; } RECT;
typedef struct { DWORD low, high; } DDCOLORKEY;
typedef struct { DWORD dwSize, dwFlags, dwFourCC, dwRGBBitCount, r, g, b, a; } DDPIXELFORMAT;
typedef struct
{
    DWORD dwSize, dwFlags, dwHeight, dwWidth, lPitch, dwBackBufferCount, dwMipMapCount;
    DWORD dwAlphaBitDepth, dwReserved;
    void *lpSurface;
    DDCOLORKEY keys[4];
    DDPIXELFORMAT format;
    DWORD dwCaps, dwCaps2, dwCaps3, dwCaps4, dwTextureStage;
} DDSURFACEDESC2;
typedef union { DWORD value; void *surface; } CONSTANT;
typedef struct
{
    DWORD dwSize, dwDDFX, dwROP, words[7];
    CONSTANT z;
    DWORD depth1;
    CONSTANT source;
    DWORD words2[4];
    CONSTANT alpha1;
    DWORD depth2;
    CONSTANT alpha2, fill;
    DDCOLORKEY keys[2];
} DDBLTFX;

IMPORT void API ExitProcess(UINT code);
IMPORT HANDLE API GetStdHandle(DWORD which);
IMPORT int API WriteFile(HANDLE file, const void *data, DWORD length, DWORD *written, void *over);
IMPORT HANDLE API GetModuleHandleA(const char *name);
IMPORT HANDLE API LoadLibraryA(const char *name);
IMPORT DWORD API GetLastError(void);
IMPORT unsigned short API RegisterClassA(const WNDCLASSA *cls);
IMPORT HANDLE API CreateWindowExA(DWORD ex, const char *cls, const char *title, DWORD style, int x,
    int y, int width, int height, HANDLE parent, HANDLE menu, HANDLE instance, void *param);
IMPORT LPARAM API DefWindowProcA(HANDLE window, UINT message, WPARAM wParam, LPARAM lParam);
IMPORT HRESULT API DirectDrawCreateEx(void *guid, void **out, const void *id, void *outer);

#define METHOD(object, slot, type) ((type)(*(void ***)(object))[slot])
/* IDirectDraw7 */
#define CREATE_SURFACE 6
#define SET_COOPERATIVE_LEVEL 20
#define SET_DISPLAY_MODE 21
/* IDirectDrawSurface7 */
#define BLT 5
#define FLIP 11
#define GET_ATTACHED_SURFACE 12
#define LOCK 25
#define UNLOCK 32

#define WIDTH 640
#define HEIGHT 480
#define SIDE 64
#define BACKGROUND 0x00204060
#define PAGE 0x1000
#define INVALIDARG ((HRESULT)0x80070057)
/* A pixel of the picture blitted: each its own. */
#define PIXEL(x, y) (0x00800000 | (DWORD)(x) << 8 | (DWORD)(y))

static const struct { DWORD a; unsigned short b, c; unsigned char d[8]; } IID_IDirectDraw7 = {
    0x15e65ec0, 0x3b9c, 0x11d2, { 0xb9, 0x2f, 0x00, 0x60, 0x97, 0x97, 0xea, 0x5b } };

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
static void check(const char *what, int ok)
{
    say(ok ? "ok   " : "FAIL ");
    say(what);
    say("\r\n");
    failures += !ok;
}

static void clear(void *at, UINT bytes)
{
    for (volatile char *byte = at; bytes; bytes--)
    {
        *byte++ = 0;
    }
}

static LPARAM API window_procedure(HANDLE window, UINT message, WPARAM wParam, LPARAM lParam)
{
    return DefWindowProcA(window, message, wParam, lParam);
}

static DWORD own[SIDE * SIDE];

int mainCRTStartup(void)
{
    WNDCLASSA cls;
    clear(&cls, sizeof cls);
    cls.lpfnWndProc = window_procedure;
    cls.hInstance = GetModuleHandleA(0);
    cls.lpszClassName = "DDRAW";
    RegisterClassA(&cls);
    HANDLE window = CreateWindowExA(0, "DDRAW", "picture", 0x90000000 /* POPUP | VISIBLE */, 0, 0,
        WIDTH, HEIGHT, 0, 0, cls.hInstance, 0);

    void *ddraw = 0;
    check("DirectDrawCreateEx hands out an IDirectDraw7",
        DirectDrawCreateEx(0, &ddraw, &IID_IDirectDraw7, 0) == 0 && ddraw);
    if (!ddraw)
    {
        ExitProcess(100);
    }
    check("the level and the mode are set",
        METHOD(ddraw, SET_COOPERATIVE_LEVEL, HRESULT(API *)(void *, HANDLE, DWORD))(ddraw, window,
            0x11 /* EXCLUSIVE | FULLSCREEN */) == 0
        && METHOD(ddraw, SET_DISPLAY_MODE, HRESULT(API *)(void *, DWORD, DWORD, DWORD, DWORD,
            DWORD))(ddraw, WIDTH, HEIGHT, 32, 0, 0) == 0);

    typedef HRESULT(API * CREATE)(void *, DDSURFACEDESC2 *, void **, void *);
    typedef HRESULT(API * BLIT)(void *, RECT *, void *, RECT *, DWORD, DDBLTFX *);
    DDSURFACEDESC2 desc;
    clear(&desc, sizeof desc);
    desc.dwSize = sizeof desc;
    desc.dwFlags = 0x21; /* CAPS | BACKBUFFERCOUNT */
    desc.dwBackBufferCount = 1;
    desc.dwCaps = 0x218; /* PRIMARYSURFACE | FLIP | COMPLEX */
    void *primary = 0, *back = 0, *picture = 0;
    check("a primary with a back buffer is made",
        METHOD(ddraw, CREATE_SURFACE, CREATE)(ddraw, &desc, &primary, 0) == 0 && primary);
    if (!primary)
    {
        ExitProcess(100);
    }
    DWORD caps[4] = { 4 /* BACKBUFFER */, 0, 0, 0 };
    check("and the back buffer is attached to it",
        METHOD(primary, GET_ATTACHED_SURFACE, HRESULT(API *)(void *, DWORD *, void **))(primary,
            caps, &back) == 0 && back);

    DWORD *pixels = own;
#ifdef _WIN64
    pixels = far_memory(sizeof own);
    check("the picture's memory lies past 4 GiB", (unsigned long long)pixels >> 32 != 0);
#endif
    for (int at = 0; at < SIDE * SIDE; at++)
    {
        pixels[at] = PIXEL(at % SIDE, at / SIDE);
    }
    clear(&desc, sizeof desc);
    desc.dwSize = sizeof desc;
    desc.dwFlags = 0x180f; /* CAPS | HEIGHT | WIDTH | PITCH | LPSURFACE | PIXELFORMAT */
    desc.dwWidth = desc.dwHeight = SIDE;
    desc.lPitch = SIDE * 4;
    desc.lpSurface = pixels;
    desc.dwCaps = 0x840; /* OFFSCREENPLAIN | SYSTEMMEMORY */
    desc.format.dwSize = sizeof desc.format;
    desc.format.dwFlags = 0x40; /* RGB */
    desc.format.dwRGBBitCount = 32;
    desc.format.r = 0xff0000;
    desc.format.g = 0xff00;
    desc.format.b = 0xff;
    check("a surface is made over the program's own memory",
        METHOD(ddraw, CREATE_SURFACE, CREATE)(ddraw, &desc, &picture, 0) == 0 && picture);

    /* A pointer for the surface that cannot be written: E_INVALIDARG, and nothing touched. */
    CREATE create = METHOD(ddraw, CREATE_SURFACE, CREATE);
    check("a surface handed to no memory is refused",
        create(ddraw, &desc, (void **)0xdeadbeef, 0) == INVALIDARG);
    check("and to a page only read",
        create(ddraw, &desc, VirtualAlloc(0, PAGE, 0x3000 /* COMMIT | RESERVE */,
            2 /* PAGE_READONLY */), 0) == INVALIDARG);
    char *two = VirtualAlloc(0, 2 * PAGE, 0x2000 /* MEM_RESERVE */, 4 /* PAGE_READWRITE */);
    VirtualAlloc(two, PAGE, 0x1000 /* MEM_COMMIT */, 4);
    check("and to the last bytes before a page not committed",
        create(ddraw, &desc, (void **)(two + PAGE - sizeof(void *) / 2), 0) == INVALIDARG);
    void **last = (void **)(two + PAGE) - 1;
    check("but not to a whole pointer there", create(ddraw, &desc, last, 0) == 0 && *last);
#ifdef _WIN64
    void **far = far_memory(PAGE);
    check("nor past 4 GiB", (unsigned long long)far >> 32 && create(ddraw, &desc, far, 0) == 0
        && *far);
#endif

    DDBLTFX effects;
    clear(&effects, sizeof effects);
    effects.dwSize = sizeof effects;
    effects.fill.value = BACKGROUND;
    check("the back buffer is filled", METHOD(back, BLT, BLIT)(back, 0, 0, 0,
        0x01000400 /* WAIT | COLORFILL */, &effects) == 0);
    RECT to = { 100, 50, 100 + SIDE, 50 + SIDE };
    check("and the picture blitted into it", METHOD(back, BLT, BLIT)(back, &to, picture, 0,
        0x01000000 /* WAIT */, 0) == 0);
    check("which is flipped to", METHOD(primary, FLIP, HRESULT(API *)(void *, void *, DWORD))(
        primary, 0, 1 /* WAIT */) == 0);

    clear(&desc, sizeof desc);
    desc.dwSize = sizeof desc;
    HRESULT locked = METHOD(primary, LOCK, HRESULT(API *)(void *, RECT *, DDSURFACEDESC2 *, DWORD,
        HANDLE))(primary, 0, &desc, 1 /* WAIT */, 0);
    check("the primary is locked", locked == 0 && desc.lpSurface && desc.dwWidth == WIDTH);
    int same = locked == 0;
    for (int y = 0; same && y < HEIGHT; y++)
    {
        DWORD *row = (DWORD *)((char *)desc.lpSurface + y * desc.lPitch);
        for (int x = 0; x < WIDTH; x++)
        {
            int inside = x >= to.left && x < to.right && y >= to.top && y < to.bottom;
            same &= (row[x] & 0xffffff)
                == (inside ? PIXEL(x - to.left, y - to.top) : BACKGROUND);
        }
    }
    check("and holds the fill and the picture", same);
    METHOD(primary, UNLOCK, HRESULT(API *)(void *, RECT *))(primary, 0);

    HANDLE direct3d8 = LoadLibraryA("d3d8.dll");
#ifdef _WIN64
    check("a 64-bit program finds no d3d8.dll", !direct3d8 && GetLastError() == 126);
#else
    check("a 32-bit program finds d3d8.dll", direct3d8 != 0);
#endif
    ExitProcess(failures);
    return 0;
}
