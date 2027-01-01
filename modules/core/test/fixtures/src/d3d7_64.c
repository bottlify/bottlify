/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Direct3D 7 from a 64-bit program: a device on a flipping primary's back buffer, a clear, and
 * triangles from the program's own memory past 4 GiB, by order and by indices, with a texture it
 * writes through Lock, and from a vertex buffer ProcessVertices fills from another. Each check
 * prints a line; the exit code counts the checks that failed.
 *
 * Written against the interfaces' slots rather than d3d.h, which this build does not have.
 */

#include "far-memory.h"

typedef unsigned long DWORD;
typedef unsigned int UINT;
typedef long HRESULT;
typedef void *HANDLE;
typedef unsigned long long WPARAM;
typedef long long LPARAM;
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
typedef struct { DWORD dwSize, dwCaps, dwFVF, dwNumVertices; } D3DVERTEXBUFFERDESC;
typedef struct { DWORD x, y, width, height; float low, high; } D3DVIEWPORT7;
typedef struct { float x, y, z, rhw; DWORD colour; float u, v; } VERTEX;
typedef struct { float x, y, z; DWORD colour; float u, v; } PLACED;
typedef struct { DWORD a; unsigned short b, c; unsigned char d[8]; } GUID;

IMPORT void API ExitProcess(UINT code);
IMPORT HANDLE API GetStdHandle(DWORD which);
IMPORT int API WriteFile(HANDLE file, const void *data, DWORD length, DWORD *written, void *over);
IMPORT HANDLE API GetModuleHandleA(const char *name);
IMPORT unsigned short API RegisterClassA(const WNDCLASSA *cls);
IMPORT HANDLE API CreateWindowExA(DWORD ex, const char *cls, const char *title, DWORD style, int x,
    int y, int width, int height, HANDLE parent, HANDLE menu, HANDLE instance, void *param);
IMPORT LPARAM API DefWindowProcA(HANDLE window, UINT message, WPARAM wParam, LPARAM lParam);
IMPORT HRESULT API DirectDrawCreateEx(void *guid, void **out, const void *id, void *outer);

#define METHOD(object, slot, type) ((type)(*(void ***)(object))[slot])
#define WIDTH 640
#define HEIGHT 480
#define SIDE 16
#define FAR(at) ((unsigned long long)(at) >> 32 != 0)
/* XYZRHW | DIFFUSE | TEX1, and XYZ for what is processed into it. */
#define FVF_DRAWN 0x144
#define FVF_PLACED 0x142
#define TRIANGLES 4

static const GUID IID_IDirectDraw7 = {
    0x15e65ec0, 0x3b9c, 0x11d2, { 0xb9, 0x2f, 0x00, 0x60, 0x97, 0x97, 0xea, 0x5b } };
static const GUID IID_IDirectDraw4 = {
    0x9c59509a, 0x39bd, 0x11d1, { 0x8c, 0x4a, 0x00, 0xc0, 0x4f, 0xd9, 0x30, 0xc5 } };
static const GUID IID_IDirectDrawSurface7 = {
    0x06675a80, 0x3b9b, 0x11d2, { 0xb9, 0x2f, 0x00, 0x60, 0x97, 0x97, 0xea, 0x5b } };
static const GUID IID_IDirect3D7 = {
    0xf5049e77, 0x4861, 0x11d2, { 0xa4, 0x07, 0x00, 0xa0, 0xc9, 0x06, 0x29, 0xa8 } };
static const GUID IID_IDirect3DHALDevice = {
    0x84e63de0, 0x46aa, 0x11cf, { 0x81, 0x6f, 0x00, 0x00, 0xc0, 0x20, 0x15, 0x6e } };

static void say(const char *text)
{
    DWORD length = 0, written;
    while (text[length])
    {
        length++;
    }
    WriteFile(GetStdHandle((DWORD)-11), text, length, &written, 0);
}

/* What the compiler names where a program uses floats and no C runtime is linked. */
int _fltused = 0;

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

/* A triangle whose first vertex is at `x`, which nothing else here has. */
static void triangle(VERTEX *to, float x)
{
    for (int k = 0; k < 3; k++)
    {
        to[k].x = k == 1 ? x + 64 : x;
        to[k].y = k == 2 ? 72.0f : 8.0f;
        to[k].z = 0.5f;
        to[k].rhw = 1;
        to[k].colour = 0xffffffff;
        to[k].u = k == 1;
        to[k].v = k == 2;
    }
}

/* Of the image itself, which a program that may not be moved has past 4 GiB as well. */
static VERTEX own[3];

int mainCRTStartup(void)
{
    WNDCLASSA cls;
    clear(&cls, sizeof cls);
    cls.lpfnWndProc = window_procedure;
    cls.hInstance = GetModuleHandleA(0);
    cls.lpszClassName = "D3D7";
    RegisterClassA(&cls);
    HANDLE window = CreateWindowExA(0, "D3D7", "picture", 0x90000000 /* POPUP | VISIBLE */, 0, 0,
        WIDTH, HEIGHT, 0, 0, cls.hInstance, 0);

    void *ddraw = 0, *d3d = 0, *device = 0, *primary = 0, *back = 0, *texture = 0;
    check("DirectDraw is made", DirectDrawCreateEx(0, &ddraw, &IID_IDirectDraw7, 0) == 0 && ddraw);
    METHOD(ddraw, 20, HRESULT(API *)(void *, HANDLE, DWORD))(ddraw, window, 0x11);
    METHOD(ddraw, 21, HRESULT(API *)(void *, DWORD, DWORD, DWORD, DWORD, DWORD))(ddraw, WIDTH,
        HEIGHT, 32, 0, 0);
    typedef HRESULT(API * CREATE)(void *, DDSURFACEDESC2 *, void **, void *);
    DDSURFACEDESC2 desc;
    clear(&desc, sizeof desc);
    desc.dwSize = sizeof desc;
    desc.dwFlags = 0x21; /* CAPS | BACKBUFFERCOUNT */
    desc.dwBackBufferCount = 1;
    desc.dwCaps = 0x2218; /* 3DDEVICE | PRIMARYSURFACE | FLIP | COMPLEX */
    check("a primary that is drawn into",
        METHOD(ddraw, 6, CREATE)(ddraw, &desc, &primary, 0) == 0 && primary);
    DWORD caps[4] = { 4 /* BACKBUFFER */, 0, 0, 0 };
    check("its back buffer", METHOD(primary, 12, HRESULT(API *)(void *, DWORD *, void **))(primary,
        caps, &back) == 0 && back);
    check("Direct3D 7 of it", METHOD(ddraw, 0, HRESULT(API *)(void *, const void *, void **))(ddraw,
        &IID_IDirect3D7, &d3d) == 0 && d3d);
    check("and a device", d3d && METHOD(d3d, 4, HRESULT(API *)(void *, const void *, void *,
        void **))(d3d, &IID_IDirect3DHALDevice, back, &device) == 0 && device);
    if (!device)
    {
        ExitProcess(100);
    }

    clear(&desc, sizeof desc);
    desc.dwSize = sizeof desc;
    desc.dwFlags = 0x1007; /* CAPS | HEIGHT | WIDTH | PIXELFORMAT */
    desc.dwWidth = desc.dwHeight = SIDE;
    desc.dwCaps = 0x1000; /* TEXTURE */
    desc.dwCaps2 = 0x10; /* TEXTUREMANAGE */
    desc.format.dwSize = sizeof desc.format;
    desc.format.dwFlags = 0x40; /* RGB */
    desc.format.dwRGBBitCount = 32;
    desc.format.r = 0xff0000;
    desc.format.g = 0xff00;
    desc.format.b = 0xff;
    /* A 64-bit IDirectDraw7 makes no texture: the one before it does, and its surface is the same. */
    typedef HRESULT(API * QUERY)(void *, const void *, void **);
    void *older = 0, *made = 0;
    check("a managed texture", METHOD(ddraw, 0, QUERY)(ddraw, &IID_IDirectDraw4, &older) == 0
        && METHOD(older, 6, CREATE)(older, &desc, &made, 0) == 0
        && METHOD(made, 0, QUERY)(made, &IID_IDirectDrawSurface7, &texture) == 0 && texture);
    if (!texture)
    {
        ExitProcess(100);
    }
    clear(&desc, sizeof desc);
    desc.dwSize = sizeof desc;
    HRESULT locked = METHOD(texture, 25, HRESULT(API *)(void *, void *, DDSURFACEDESC2 *, DWORD,
        HANDLE))(texture, 0, &desc, 1 /* WAIT */, 0);
    check("is locked", locked == 0 && desc.lpSurface);
    for (int y = 0; locked == 0 && y < SIDE; y++)
    {
        for (int x = 0; x < SIDE; x++)
        {
            ((DWORD *)((char *)desc.lpSurface + y * desc.lPitch))[x] = 0xffc00000 | x << 8 | y;
        }
    }
    METHOD(texture, 32, HRESULT(API *)(void *, void *))(texture, 0);

    VERTEX *vertices = far_memory(0x1000);
    unsigned short *indices = far_memory(0x1000);
    check("the vertices and the indices lie past 4 GiB", FAR(vertices) && FAR(indices));
    triangle(vertices, 8.25f);
    triangle(vertices + 3, 8.5f);
    triangle(own, 8.75f);
    for (int k = 0; k < 3; k++)
    {
        indices[k] = (unsigned short)(3 + k);
    }

    D3DVIEWPORT7 view = { 0, 0, WIDTH, HEIGHT, 0, 1 };
    check("the viewport is set",
        METHOD(device, 13, HRESULT(API *)(void *, D3DVIEWPORT7 *))(device, &view) == 0);
    D3DVERTEXBUFFERDESC shape = { sizeof shape, 0x800 /* SYSTEMMEMORY */, FVF_PLACED, 3 };
    typedef HRESULT(API * MAKE)(void *, D3DVERTEXBUFFERDESC *, void **, DWORD);
    void *from = 0, *into = 0;
    check("a vertex buffer to process", METHOD(d3d, 5, MAKE)(d3d, &shape, &from, 0) == 0 && from);
    shape.dwCaps = 0;
    shape.dwFVF = FVF_DRAWN;
    check("and one to process into", METHOD(d3d, 5, MAKE)(d3d, &shape, &into, 0) == 0 && into);
    typedef HRESULT(API * LOCK_BUFFER)(void *, DWORD, void **, DWORD *);
    PLACED *placed = 0;
    check("the first is locked",
        METHOD(from, 3, LOCK_BUFFER)(from, 1 /* WAIT */, (void **)&placed, 0) == 0 && placed);
    for (int k = 0; placed && k < 3; k++)
    {
        /* The identity's: the middle of the screen, a quarter of it, the same to the right. */
        placed[k].x = k == 1 ? 0.5f : 0;
        placed[k].y = k == 2 ? -0.5f : 0;
        placed[k].z = 0.25f;
        placed[k].colour = 0xffffffff;
        placed[k].u = k == 1;
        placed[k].v = k == 2;
    }
    METHOD(from, 4, HRESULT(API *)(void *))(from);
    METHOD(device, 20, HRESULT(API *)(void *, DWORD, DWORD))(device, 137 /* LIGHTING */, 0);
    check("ProcessVertices fills the second", METHOD(into, 5, HRESULT(API *)(void *, DWORD, DWORD,
        DWORD, void *, DWORD, void *, DWORD))(into, 1 /* TRANSFORM */, 0, 3, from, 0, device, 0)
        == 0);
    VERTEX *done = 0;
    int whole = METHOD(into, 3, LOCK_BUFFER)(into, 0x11 /* WAIT | READONLY */, (void **)&done, 0)
        == 0 && done;
    check("with the middle of the screen", whole && done[0].x == WIDTH / 2
        && done[0].y == HEIGHT / 2 && done[0].z == 0.25f && done[0].rhw == 1
        && done[1].x == WIDTH * 3 / 4 && done[2].y == HEIGHT * 3 / 4);
    METHOD(into, 4, HRESULT(API *)(void *))(into);

    check("the back buffer is cleared", METHOD(device, 10, HRESULT(API *)(void *, DWORD, void *,
        DWORD, DWORD, float, DWORD))(device, 0, 0, 1 /* TARGET */, 0xff336699, 1, 0) == 0);
    check("the scene begins", METHOD(device, 5, HRESULT(API *)(void *))(device) == 0);
    check("the texture is set",
        METHOD(device, 35, HRESULT(API *)(void *, DWORD, void *))(device, 0, texture) == 0);
    check("a draw by order", METHOD(device, 25, HRESULT(API *)(void *, DWORD, DWORD, void *, DWORD,
        DWORD))(device, TRIANGLES, FVF_DRAWN, vertices, 3, 0) == 0);
    check("a draw by indices", METHOD(device, 26, HRESULT(API *)(void *, DWORD, DWORD, void *,
        DWORD, unsigned short *, DWORD, DWORD))(device, TRIANGLES, FVF_DRAWN, vertices, 6, indices,
        3, 0) == 0);
    check("a draw from the image's own data", METHOD(device, 25, HRESULT(API *)(void *, DWORD,
        DWORD, void *, DWORD, DWORD))(device, TRIANGLES, FVF_DRAWN, own, 3, 0) == 0);
    check("a draw of what was processed", METHOD(device, 31, HRESULT(API *)(void *, DWORD, void *,
        DWORD, DWORD, DWORD))(device, TRIANGLES, into, 0, 3, 0) == 0);
    check("the scene ends", METHOD(device, 6, HRESULT(API *)(void *))(device) == 0);
    check("and is flipped to",
        METHOD(primary, 11, HRESULT(API *)(void *, void *, DWORD))(primary, 0, 1 /* WAIT */) == 0);
    ExitProcess(failures);
    return 0;
}
