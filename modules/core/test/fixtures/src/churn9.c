/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What a Direct3D 9 program that makes and releases resources as it plays costs
 * the tab: 20 s of rest, then six scenes of 35 s, 200 draws a frame in each,
 * then rest for good. 1: the same draws. 2: states and textures changed between.
 * 3: 16 vertex buffers of 2.7 KB made, filled and drawn a frame. 4: 16 textures
 * of 64x64 with their seven levels so. 5: both. 6: as 4, a level asked for as its
 * texture goes, and let go of before it and after it by turns. What was made 64
 * frames ago is released, so from its start to its end the program holds 1,024 of each. Each
 * scene's number and the frames so far go to OutputDebugString.
 *
 *     node tools/run/webkit.mjs modules/core/test/fixtures/churn9.exe --seconds 250
 *
 * Written against the interfaces' slots rather than d3d9.h, which this build
 * does not have: METHOD(object, slot, type) is the slot's function.
 */

typedef unsigned long DWORD;
typedef unsigned int UINT;
typedef long HRESULT;
typedef void *HANDLE;
typedef long (__stdcall *WNDPROC)(HANDLE, UINT, UINT, long);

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
    HANDLE hwnd;
    UINT message, wParam;
    long lParam;
    DWORD time;
    long x, y;
} MSG;

typedef struct
{
    UINT BackBufferWidth, BackBufferHeight, BackBufferFormat, BackBufferCount;
    UINT MultiSampleType;
    DWORD MultiSampleQuality;
    UINT SwapEffect;
    HANDLE hDeviceWindow;
    int Windowed, EnableAutoDepthStencil;
    UINT AutoDepthStencilFormat;
    DWORD Flags;
    UINT FullScreen_RefreshRateInHz, PresentationInterval;
} D3DPRESENT_PARAMETERS;

typedef struct { int Pitch; void *pBits; } D3DLOCKED_RECT;
typedef struct { float x, y, z, rhw; DWORD color; float u, v; } VERTEX;

__declspec(dllimport) void __stdcall ExitProcess(UINT code);
__declspec(dllimport) HANDLE __stdcall GetModuleHandleA(const char *name);
__declspec(dllimport) DWORD __stdcall GetTickCount(void);
__declspec(dllimport) void __stdcall OutputDebugStringA(const char *text);
__declspec(dllimport) unsigned short __stdcall RegisterClassA(const WNDCLASSA *cls);
__declspec(dllimport) HANDLE __stdcall CreateWindowExA(DWORD exStyle, const char *className,
    const char *title, DWORD style, int x, int y, int width, int height, HANDLE parent,
    HANDLE menu, HANDLE instance, void *parameter);
__declspec(dllimport) long __stdcall DefWindowProcA(HANDLE, UINT, UINT, long);
__declspec(dllimport) int __stdcall PeekMessageA(MSG *msg, HANDLE window, UINT first, UINT last,
    UINT remove);
__declspec(dllimport) long __stdcall DispatchMessageA(const MSG *msg);
__declspec(dllimport) void *__stdcall Direct3DCreate9(UINT version);

#define METHOD(object, slot, type) ((type)((*(void ***)(object))[slot]))

#define RELEASE 2
/* IDirect3D9 */
#define CREATE_DEVICE 16
/* IDirect3DDevice9 */
#define PRESENT 17
#define CREATE_TEXTURE 23
#define CREATE_VERTEX_BUFFER 26
#define BEGIN_SCENE 41
#define END_SCENE 42
#define CLEAR 43
#define SET_RENDER_STATE 57
#define SET_TEXTURE 65
#define DRAW_PRIMITIVE 81
#define SET_FVF 89
#define SET_STREAM_SOURCE 100
/* IDirect3DVertexBuffer9 */
#define BUFFER_LOCK 11
#define BUFFER_UNLOCK 12
/* IDirect3DTexture9 */
#define GET_SURFACE_LEVEL 18
#define LOCK_RECT 19
#define UNLOCK_RECT 20

#define FVF 0x144 /* XYZRHW, DIFFUSE, TEX1 */
#define KEPT 1024
#define MADE 16
#define DRAWS 200
#define VERTICES 96
#define SIDE 64
#define LEVELS 7
#define REST_S 20
#define SCENE_S 35
#define SCENES 6

typedef HRESULT (__stdcall *PLAIN)(void *);

static void *device, *buffers[KEPT], *textures[KEPT], *still;

static void fail(const char *what)
{
    OutputDebugStringA(what);
    ExitProcess(3);
}

static void *makeBuffer(int seed)
{
    void *made = 0;
    VERTEX *at;
    int i;
    /* DYNAMIC and WRITEONLY, in the default pool; locked with DISCARD. */
    if (METHOD(device, CREATE_VERTEX_BUFFER, HRESULT (__stdcall *)(void *, UINT, DWORD, DWORD,
        UINT, void **, HANDLE *))(device, VERTICES * sizeof(VERTEX), 0x208, FVF, 0, &made, 0))
    {
        fail("no vertex buffer");
    }
    if (METHOD(made, BUFFER_LOCK, HRESULT (__stdcall *)(void *, UINT, UINT, void **, DWORD))(made,
        0, 0, (void **)&at, 0x2000))
    {
        fail("no lock of a vertex buffer");
    }
    for (i = 0; i < VERTICES; i++)
    {
        at[i].x = (float)((seed * 37 + i * 11) % 600);
        at[i].y = (float)((seed * 53 + i * 29) % 440);
        at[i].z = 0.5f;
        at[i].rhw = 1;
        at[i].color = 0xff000000 | (DWORD)(seed * 7919 + i);
        at[i].u = (float)(i & 1);
        at[i].v = (float)(i >> 1 & 1);
    }
    METHOD(made, BUFFER_UNLOCK, PLAIN)(made);
    return made;
}

static void *makeTexture(int seed)
{
    void *made = 0;
    int level, x, y;
    /* A8R8G8B8 in the managed pool. */
    if (METHOD(device, CREATE_TEXTURE, HRESULT (__stdcall *)(void *, UINT, UINT, UINT, DWORD,
        UINT, UINT, void **, HANDLE *))(device, SIDE, SIDE, LEVELS, 0, 21, 1, &made, 0))
    {
        fail("no texture");
    }
    for (level = 0; level < LEVELS; level++)
    {
        D3DLOCKED_RECT rect;
        if (METHOD(made, LOCK_RECT, HRESULT (__stdcall *)(void *, UINT, D3DLOCKED_RECT *, void *,
            DWORD))(made, level, &rect, 0, 0))
        {
            fail("no lock of a texture");
        }
        for (y = 0; y < SIDE >> level; y++)
        {
            DWORD *row = (DWORD *)((char *)rect.pBits + y * rect.Pitch);
            for (x = 0; x < SIDE >> level; x++)
            {
                row[x] = 0xff000000 | (DWORD)(x * y * 257 + seed * 4099);
            }
        }
        METHOD(made, UNLOCK_RECT, HRESULT (__stdcall *)(void *, UINT))(made, level);
    }
    return made;
}

static void setTexture(void *texture)
{
    METHOD(device, SET_TEXTURE, HRESULT (__stdcall *)(void *, DWORD, void *))(device, 0, texture);
}

static void setState(DWORD state, DWORD value)
{
    METHOD(device, SET_RENDER_STATE, HRESULT (__stdcall *)(void *, DWORD, DWORD))(device, state,
        value);
}

static void draw(void *buffer, int at)
{
    METHOD(device, SET_STREAM_SOURCE, HRESULT (__stdcall *)(void *, UINT, void *, UINT, UINT))(
        device, 0, buffer, 0, sizeof(VERTEX));
    METHOD(device, DRAW_PRIMITIVE, HRESULT (__stdcall *)(void *, UINT, UINT, UINT))(device, 4,
        at % 30 * 3, 2);
}

static void release(void *object)
{
    METHOD(object, RELEASE, DWORD (__stdcall *)(void *))(object);
}

/* A texture goes with a level of it held: the level before it, or it before the level. */
static void releaseBeside(void *texture, int levelFirst)
{
    void *level = 0;
    if (METHOD(texture, GET_SURFACE_LEVEL, HRESULT (__stdcall *)(void *, UINT, void **))(texture,
        1, &level))
    {
        fail("no level of a texture");
    }
    release(levelFirst ? level : texture);
    release(levelFirst ? texture : level);
}

/* MADE more in the place of the oldest; `next` is the oldest's place after them. */
static int renew(void **kept, int next, void *(*make)(int), int seed, int beside)
{
    int i;
    for (i = 0; i < MADE; i++)
    {
        if (beside)
        {
            releaseBeside(kept[next], i & 1);
        }
        else
        {
            release(kept[next]);
        }
        kept[next] = make(seed + next);
        next = (next + 1) % KEPT;
    }
    return next;
}

static void say(int scene, int frames)
{
    static char text[] = "scene 0 frames 0000000";
    int at;
    text[6] = (char)('0' + scene);
    for (at = sizeof text - 2; at >= 15; at--, frames /= 10)
    {
        text[at] = (char)('0' + frames % 10);
    }
    OutputDebugStringA(text);
}

static void drawScene(int scene, int nextBuffer, int nextTexture)
{
    int i;
    for (i = 0; i < DRAWS; i++)
    {
        /* Of those just made, the newest first. */
        int back = KEPT - 1 - i % MADE;
        if (scene == 2)
        {
            setState(27, i & 1); /* ALPHABLENDENABLE */
            setState(60, 0xff000000 | i); /* TEXTUREFACTOR */
            setTexture(textures[i % 8]);
            draw(buffers[i], i);
            continue;
        }
        if (scene >= 4)
        {
            setTexture(textures[(nextTexture + back) % KEPT]);
        }
        draw(scene == 3 || scene == 5 ? buffers[(nextBuffer + back) % KEPT] : still, i);
    }
}

void __cdecl mainCRTStartup(void)
{
    WNDCLASSA cls = { 0, DefWindowProcA, 0, 0, 0, 0, 0, 0, 0, "churn9" };
    D3DPRESENT_PARAMETERS mode = { 640, 480, 22, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0 };
    void *direct3d;
    HANDLE window;
    DWORD began;
    int i, was = -1, nextBuffer = 0, nextTexture = 0, frames = 0;
    cls.hInstance = GetModuleHandleA(0);
    RegisterClassA(&cls);
    window = CreateWindowExA(0, "churn9", "churn9", 0x10cf0000, 0, 0, 640, 480, 0, 0,
        cls.hInstance, 0);
    mode.hDeviceWindow = window;
    direct3d = Direct3DCreate9(32);
    if (!direct3d || METHOD(direct3d, CREATE_DEVICE, HRESULT (__stdcall *)(void *, UINT, UINT,
        HANDLE, DWORD, D3DPRESENT_PARAMETERS *, void **))(direct3d, 0, 1, window, 0x20, &mode,
        &device))
    {
        fail("no device");
    }
    still = makeBuffer(1);
    for (i = 0; i < KEPT; i++)
    {
        buffers[i] = makeBuffer(i);
        textures[i] = makeTexture(i);
    }
    METHOD(device, SET_FVF, HRESULT (__stdcall *)(void *, DWORD))(device, FVF);
    began = GetTickCount();
    for (;;)
    {
        MSG msg;
        int second = (int)((GetTickCount() - began) / 1000);
        int scene = second < REST_S ? 0 : (second - REST_S) / SCENE_S + 1;
        scene = scene > SCENES ? 0 : scene;
        while (PeekMessageA(&msg, 0, 0, 0, 1))
        {
            DispatchMessageA(&msg);
        }
        if (scene != was)
        {
            say(scene, frames);
            was = scene;
        }
        METHOD(device, CLEAR, HRESULT (__stdcall *)(void *, DWORD, void *, DWORD, DWORD, float,
            DWORD))(device, 0, 0, 1, 0xff203040, 1.0f, 0);
        METHOD(device, BEGIN_SCENE, PLAIN)(device);
        setTexture(textures[0]);
        if (scene == 3 || scene == 5)
        {
            nextBuffer = renew(buffers, nextBuffer, makeBuffer, second, 0);
        }
        if (scene >= 4)
        {
            nextTexture = renew(textures, nextTexture, makeTexture, second, scene == 6);
        }
        if (scene > 0)
        {
            drawScene(scene, nextBuffer, nextTexture);
        }
        METHOD(device, END_SCENE, PLAIN)(device);
        METHOD(device, PRESENT, HRESULT (__stdcall *)(void *, void *, void *, HANDLE, void *))(
            device, 0, 0, 0, 0);
        frames++;
    }
}
