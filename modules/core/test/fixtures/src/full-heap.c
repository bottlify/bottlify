/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A program that lets go of more than its memory holds: textures of 16 MB, each written, drawn
 * with once and released, one after another and no frame shown. What a graphics worker has not
 * read yet has to come back before the next is refused (`full-heap.itest.js`). It says how many
 * of them it was given.
 *
 * Written against the interfaces' slots rather than the headers, which this build does not have.
 */

typedef unsigned long DWORD;
typedef unsigned int UINT;
typedef long HRESULT;
typedef void *HANDLE;
#ifdef _WIN64
typedef unsigned long long WPARAM, SIZE_T;
typedef long long LPARAM;
#else
typedef unsigned int WPARAM, SIZE_T;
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

typedef struct
{
    UINT Width, Height, Format, Count, MultiSampleType;
    DWORD MultiSampleQuality;
    UINT SwapEffect;
    HANDLE hDeviceWindow;
    int Windowed, EnableAutoDepthStencil;
    UINT AutoDepthStencilFormat;
    DWORD Flags;
    UINT RefreshRate, Interval;
} PRESENT9;

typedef struct { int Pitch; void *pBits; } LOCKED_RECT;
typedef struct { float x, y, z, rhw; DWORD color; } VERTEX;

#ifdef _WIN64
/* What the compiler names when a program uses floating point; no runtime defines it here. */
int _fltused = 0;
#endif

IMPORT void API ExitProcess(UINT code);
IMPORT HANDLE API GetStdHandle(DWORD which);
IMPORT int API WriteFile(HANDLE file, const void *data, DWORD length, DWORD *written, void *over);
IMPORT HANDLE API GetModuleHandleA(const char *name);
IMPORT unsigned short API RegisterClassA(const WNDCLASSA *cls);
IMPORT HANDLE API CreateWindowExA(DWORD ex, const char *cls, const char *title, DWORD style, int x,
    int y, int width, int height, HANDLE parent, HANDLE menu, HANDLE instance, void *param);
IMPORT LPARAM API DefWindowProcA(HANDLE window, UINT message, WPARAM wParam, LPARAM lParam);
IMPORT void *API Direct3DCreate9(UINT version);

#define METHOD(object, slot, type) ((type)(*(void ***)(object))[slot])
#define RELEASE(object) METHOD(object, 2, DWORD(API *)(void *))(object)
#define TEXTURES 40
#define SIDE 2048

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

int mainCRTStartup(void)
{
    WNDCLASSA cls;
    clear(&cls, sizeof cls);
    cls.lpfnWndProc = window_procedure;
    cls.hInstance = GetModuleHandleA(0);
    cls.lpszClassName = "FULL";
    RegisterClassA(&cls);
    HANDLE window = CreateWindowExA(0, "FULL", "full", 0x90000000 /* POPUP | VISIBLE */, 0, 0, 64,
        64, 0, 0, cls.hInstance, 0);
    PRESENT9 how;
    clear(&how, sizeof how);
    how.Width = how.Height = 64;
    how.Format = 22; /* X8R8G8B8 */
    how.SwapEffect = how.Windowed = 1;
    how.hDeviceWindow = window;
    void *root = Direct3DCreate9(32), *device = 0;
    if (METHOD(root, 16, HRESULT(API *)(void *, UINT, UINT, HANDLE, DWORD, void *, void **))(root,
        0, 1, window, 0x20, &how, &device) != 0)
    {
        ExitProcess(100);
    }
    METHOD(device, 89, HRESULT(API *)(void *, DWORD))(device, 0x44 /* XYZRHW | DIFFUSE */);
    VERTEX vertices[3];
    clear(vertices, sizeof vertices);
    vertices[1].x = vertices[2].y = 64.0f;
    vertices[0].rhw = vertices[1].rhw = vertices[2].rhw = 1.0f;
    int given = 0;
    for (int at = 0; at < TEXTURES; at++)
    {
        void *texture = 0;
        LOCKED_RECT locked;
        if (METHOD(device, 23, HRESULT(API *)(void *, UINT, UINT, UINT, DWORD, UINT, UINT, void **,
                HANDLE *))(device, SIDE, SIDE, 1, 0, 21 /* A8R8G8B8 */, 1 /* MANAGED */, &texture,
                0) != 0
            || METHOD(texture, 19, HRESULT(API *)(void *, UINT, LOCKED_RECT *, void *, DWORD))(
                texture, 0, &locked, 0, 0) != 0)
        {
            continue;
        }
        given++;
        for (int row = 0; row < SIDE; row++)
        {
            *(DWORD *)((char *)locked.pBits + row * locked.Pitch) = (DWORD)at;
        }
        METHOD(texture, 20, HRESULT(API *)(void *, UINT))(texture, 0);
        typedef HRESULT(API * SET_TEXTURE)(void *, DWORD, void *);
        METHOD(device, 65, SET_TEXTURE)(device, 0, texture);
        METHOD(device, 41, HRESULT(API *)(void *))(device);
        METHOD(device, 83, HRESULT(API *)(void *, UINT, UINT, const void *, UINT))(device,
            4 /* TRIANGLELIST */, 1, vertices, sizeof(VERTEX));
        METHOD(device, 42, HRESULT(API *)(void *))(device);
        METHOD(device, 65, SET_TEXTURE)(device, 0, 0);
        RELEASE(texture);
    }
    char said[] = "given 00\r\n";
    said[6] += (char)(given / 10);
    said[7] += (char)(given % 10);
    DWORD written;
    WriteFile(GetStdHandle((DWORD)-11), said, sizeof said - 1, &written, 0);
    ExitProcess(0);
    return 0;
}
