/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A program that draws from blocks it committed by the page, as most do: each lies
 * in a 64 KB unit of address space with pages beside it that were never committed.
 * Through OpenGL a texture, read back, and a draw of its arrays by its indices;
 * through Direct3D 9 two draws of its own memory, by order and by indices, larger
 * than a call's copy. Each check prints a line; the exit code counts the failures.
 * Built for a 32-bit process and a 64-bit one.
 */

typedef unsigned long DWORD;
typedef unsigned int UINT;
typedef unsigned short WORD;
typedef unsigned char BYTE;
typedef __UINTPTR_TYPE__ SIZE_T;
typedef void *HANDLE;
#define IMPORT __declspec(dllimport)

typedef struct
{
    UINT style;
    void *procedure;
    int classExtra, windowExtra;
    HANDLE instance, icon, cursor, background;
    const char *menu, *name;
} WNDCLASSA;

typedef struct
{
    WORD nSize, nVersion;
    DWORD dwFlags;
    BYTE iPixelType, cColorBits, other[12], cDepthBits, rest[4];
    DWORD masks[3];
} PIXELFORMATDESCRIPTOR;

typedef struct
{
    UINT width, height, format, count, multisample;
    DWORD quality;
    UINT swap;
    HANDLE window;
    int windowed, depth;
    UINT depthFormat;
    DWORD flags;
    UINT refresh, interval;
} D3DPRESENT_PARAMETERS;

typedef struct { float x, y, z, rhw; DWORD color; } VERTEX;

IMPORT void __stdcall ExitProcess(UINT code);
IMPORT void __stdcall Sleep(DWORD ms);
IMPORT HANDLE __stdcall GetStdHandle(DWORD which);
IMPORT int __stdcall WriteFile(HANDLE file, const void *bytes, DWORD count, DWORD *written,
    void *overlapped);
IMPORT void *__stdcall VirtualAlloc(void *address, SIZE_T size, DWORD type, DWORD protect);
IMPORT HANDLE __stdcall GetModuleHandleA(const char *name);
IMPORT WORD __stdcall RegisterClassA(const WNDCLASSA *cls);
IMPORT HANDLE __stdcall CreateWindowExA(DWORD exStyle, const char *className, const char *title,
    DWORD style, int x, int y, int width, int height, HANDLE parent, HANDLE menu,
    HANDLE instance, void *parameter);
IMPORT SIZE_T __stdcall DefWindowProcA(HANDLE window, UINT message, SIZE_T wParam,
    SIZE_T lParam);
IMPORT HANDLE __stdcall GetDC(HANDLE window);
IMPORT int __stdcall ChoosePixelFormat(HANDLE dc, const PIXELFORMATDESCRIPTOR *format);
IMPORT int __stdcall SetPixelFormat(HANDLE dc, int index, const PIXELFORMATDESCRIPTOR *format);
IMPORT int __stdcall SwapBuffers(HANDLE dc);
IMPORT HANDLE __stdcall wglCreateContext(HANDLE dc);
IMPORT int __stdcall wglMakeCurrent(HANDLE dc, HANDLE context);
IMPORT int __stdcall wglDeleteContext(HANDLE context);
IMPORT void __stdcall glGenTextures(int count, UINT *names);
IMPORT void __stdcall glBindTexture(UINT target, UINT name);
IMPORT void __stdcall glTexImage2D(UINT target, int level, int internal, int width, int height,
    int border, UINT format, UINT type, const void *texels);
IMPORT void __stdcall glGetTexImage(UINT target, int level, UINT format, UINT type, void *texels);
IMPORT void __stdcall glEnableClientState(UINT array);
IMPORT void __stdcall glVertexPointer(int size, UINT type, int stride, const void *pointer);
IMPORT void __stdcall glDrawElements(UINT mode, int count, UINT type, const void *indices);
IMPORT UINT __stdcall glGetError(void);
IMPORT void *__stdcall Direct3DCreate9(UINT version);

#define METHOD(object, slot, type) ((type)((*(void ***)(object))[slot]))
#define RELEASE 2
#define CREATE_DEVICE 16
#define PRESENT 17
#define BEGIN_SCENE 41
#define END_SCENE 42
#define DRAW_PRIMITIVE_UP 83
#define DRAW_INDEXED_PRIMITIVE_UP 84
#define SET_FVF 89

#define GL_TEXTURE_2D 0x0DE1
#define GL_RGBA 0x1908
#define GL_UNSIGNED_BYTE 0x1401
#define GL_UNSIGNED_SHORT 0x1403
#define GL_FLOAT 0x1406
#define GL_VERTEX_ARRAY 0x8074
#define GL_TRIANGLES 4
#define D3DPT_TRIANGLELIST 4
#define D3DFMT_X8R8G8B8 22
#define D3DFMT_INDEX16 101

#ifdef _WIN64
/* What the compiler names in a program of floating point; support.c has it at 32 bits. */
int _fltused = 0;
#endif

static int failures = 0;
static void check(const char *what, int ok)
{
    char line[120] = "FAIL ";
    DWORD length = 5, written;
    if (ok)
    {
        line[0] = 'o', line[1] = 'k', line[2] = ' ', line[3] = ' ';
    }
    for (int i = 0; what[i]; i++)
    {
        line[length++] = what[i];
    }
    line[length++] = '\r';
    line[length++] = '\n';
    WriteFile(GetStdHandle((DWORD)-11), line, length, &written, 0);
    failures += !ok;
}

/* A unit of address space of its own, only the pages asked for committed. */
static void *pages(int count)
{
    void *unit = VirtualAlloc(0, 0x10000, 0x2000 /* MEM_RESERVE */, 4 /* PAGE_READWRITE */);
    return VirtualAlloc(unit, count * 0x1000, 0x1000 /* MEM_COMMIT */, 4);
}

static void opengl(HANDLE dc)
{
    PIXELFORMATDESCRIPTOR wanted = { 0 };
    wanted.nSize = sizeof wanted;
    wanted.nVersion = 1;
    wanted.dwFlags = 0x25; /* draw to window, support OpenGL, double buffer */
    wanted.cColorBits = 32;
    wanted.cDepthBits = 24;
    int format = ChoosePixelFormat(dc, &wanted);
    SetPixelFormat(dc, format, &wanted);
    HANDLE context = wglCreateContext(dc);
    check("an OpenGL context", context && wglMakeCurrent(dc, context));

    BYTE *texels = pages(1);
    for (int i = 0; i < 64; i++)
    {
        texels[i] = (BYTE)(i * 3 + 7);
    }
    UINT name = 0;
    glGenTextures(1, &name);
    glBindTexture(GL_TEXTURE_2D, name);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, 4, 4, 0, GL_RGBA, GL_UNSIGNED_BYTE, texels);
    BYTE *back = pages(1);
    glGetTexImage(GL_TEXTURE_2D, 0, GL_RGBA, GL_UNSIGNED_BYTE, back);
    int same = 1;
    for (int i = 0; i < 64; i++)
    {
        same = same && back[i] == texels[i];
    }
    check("a texture comes back as it was given", same);

    float *corners = pages(1);
    WORD *indices = pages(1);
    for (int i = 0; i < 12; i++)
    {
        corners[i * 2] = (float)(i % 3) * 0.5f - 0.375f;
        corners[i * 2 + 1] = (float)(i % 4) * 0.25f - 0.4375f;
        indices[i] = (WORD)(11 - i);
    }
    glEnableClientState(GL_VERTEX_ARRAY);
    glVertexPointer(2, GL_FLOAT, 0, corners);
    glDrawElements(GL_TRIANGLES, 12, GL_UNSIGNED_SHORT, indices);
    check("a draw of arrays by indices, shown", glGetError() == 0 && SwapBuffers(dc));
    wglMakeCurrent(0, 0);
    wglDeleteContext(context);
}

static void direct3d(HANDLE window)
{
    void *d3d = Direct3DCreate9(32), *device = 0;
    D3DPRESENT_PARAMETERS present = { 0 };
    present.width = 64;
    present.height = 48;
    present.format = D3DFMT_X8R8G8B8;
    present.count = 1;
    present.swap = 1;
    present.window = window;
    present.windowed = 1;
    METHOD(d3d, CREATE_DEVICE, long (__stdcall *)(void *, UINT, UINT, HANDLE, DWORD,
        D3DPRESENT_PARAMETERS *, void **))(d3d, 0, 1, window, 0x20, &present, &device);
    check("a Direct3D 9 device", device != 0);
    if (!device)
    {
        return;
    }
    /* 20000 bytes each: more than a call's copy, in the first five pages of sixteen. */
    VERTEX *ordered = pages(5), *indexed = pages(5);
    WORD *indices = pages(5);
    for (int i = 0; i < 999; i++)
    {
        VERTEX one = { (float)i, (float)(i % 44), 0.5f, 1.0f, 0xff000000u + i };
        ordered[i] = one;
        one.x += 1000.0f;
        indexed[i] = one;
    }
    for (int i = 0; i < 9990; i++)
    {
        indices[i] = (WORD)(i * 7 % 999);
    }
    /* A few frames, as the first waits for its pipelines. */
    long drawn = 0;
    for (int frame = 0; frame < 4; frame++)
    {
        METHOD(device, BEGIN_SCENE, long (__stdcall *)(void *))(device);
        METHOD(device, SET_FVF, long (__stdcall *)(void *, DWORD))(device, 0x44);
        drawn |= METHOD(device, DRAW_PRIMITIVE_UP, long (__stdcall *)(void *, UINT, UINT,
            const void *, UINT))(device, D3DPT_TRIANGLELIST, 333, ordered, sizeof(VERTEX));
        drawn |= METHOD(device, DRAW_INDEXED_PRIMITIVE_UP, long (__stdcall *)(void *, UINT,
            UINT, UINT, UINT, const void *, UINT, const void *, UINT))(device,
            D3DPT_TRIANGLELIST, 0, 999, 3330, indices, D3DFMT_INDEX16, indexed, sizeof(VERTEX));
        METHOD(device, END_SCENE, long (__stdcall *)(void *))(device);
        drawn |= METHOD(device, PRESENT, long (__stdcall *)(void *, const void *, const void *,
            HANDLE, const void *))(device, 0, 0, 0, 0);
        Sleep(50);
    }
    check("frames drawn from the program's memory", drawn == 0);
    METHOD(device, RELEASE, DWORD (__stdcall *)(void *))(device);
    METHOD(d3d, RELEASE, DWORD (__stdcall *)(void *))(d3d);
}

int mainCRTStartup(void)
{
    WNDCLASSA cls = { 0 };
    cls.procedure = (void *)DefWindowProcA;
    cls.instance = GetModuleHandleA(0);
    cls.name = "Pages";
    RegisterClassA(&cls);
    HANDLE windows[2];
    for (int i = 0; i < 2; i++)
    {
        windows[i] = CreateWindowExA(0, "Pages", "pages", 0x00cf0000, 0, 0, 160, 120, 0, 0,
            cls.instance, 0);
    }
    opengl(GetDC(windows[0]));
    direct3d(windows[1]);
    ExitProcess(failures);
    return 0;
}
