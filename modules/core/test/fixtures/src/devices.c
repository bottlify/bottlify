/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Devices made, drawn with and let go of, ROUNDS of each of Direct3D 8, 9 and 11, the next made
 * at once: in the memory the one before gave back. Each draws a triangle, and in 8 and 9 with a
 * texture and from a buffer, of bytes no other round has, lets go of them at once and is released
 * with its calls in its ring; in 11 a texture is made of memory freed as soon as it is. `device-rounds.itest.js` looks for every round's bytes at the GPU. A device and its
 * resources are released to 0, and the program says in how many places the devices lay.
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

typedef struct
{
    UINT Width, Height, Format, Count, MultiSampleType, SwapEffect;
    HANDLE hDeviceWindow;
    int Windowed, EnableAutoDepthStencil;
    UINT AutoDepthStencilFormat;
    DWORD Flags;
    UINT RefreshRate, Interval;
} PRESENT8;

typedef struct { int Pitch; void *pBits; } LOCKED_RECT;
typedef struct { float x, y, z, rhw; DWORD color; } VERTEX;

typedef struct { UINT ByteWidth, Usage, BindFlags, CPUAccessFlags, MiscFlags, Stride; } BUFFER_DESC;
typedef struct
{
    UINT Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality, Usage,
        BindFlags, CPUAccessFlags, MiscFlags;
} TEXTURE2D_DESC;
typedef struct
{
    const char *SemanticName;
    UINT SemanticIndex, Format, InputSlot, AlignedByteOffset, InputSlotClass, StepRate;
} INPUT_ELEMENT_DESC;
typedef struct { float TopLeftX, TopLeftY, Width, Height, MinDepth, MaxDepth; } VIEWPORT;

#ifdef _WIN64
/* What the compiler names when a program uses floating point; no runtime defines it here. */
int _fltused = 0;
#endif

IMPORT void API ExitProcess(UINT code);
IMPORT void API Sleep(DWORD ms);
IMPORT void *API VirtualAlloc(void *at, SIZE_T size, DWORD type, DWORD protect);
IMPORT int API VirtualFree(void *at, SIZE_T size, DWORD type);
IMPORT HANDLE API GetStdHandle(DWORD which);
IMPORT int API WriteFile(HANDLE file, const void *data, DWORD length, DWORD *written, void *over);
IMPORT HANDLE API GetModuleHandleA(const char *name);
IMPORT unsigned short API RegisterClassA(const WNDCLASSA *cls);
IMPORT HANDLE API CreateWindowExA(DWORD ex, const char *cls, const char *title, DWORD style, int x,
    int y, int width, int height, HANDLE parent, HANDLE menu, HANDLE instance, void *param);
IMPORT LPARAM API DefWindowProcA(HANDLE window, UINT message, WPARAM wParam, LPARAM lParam);
#ifndef _WIN64
IMPORT void *API Direct3DCreate8(UINT version);
#endif
IMPORT void *API Direct3DCreate9(UINT version);
IMPORT HRESULT API D3D11CreateDevice(void *adapter, UINT type, HANDLE software, UINT flags,
    const UINT *levels, UINT count, UINT sdk, void **device, UINT *level, void **context);
IMPORT HRESULT API D3DCompile(const void *source, SIZE_T length, const char *name,
    const void *defines, void *include, const char *entry, const char *target, UINT flags1,
    UINT flags2, void **code, void **errors);

#define METHOD(object, slot, type) ((type)(*(void ***)(object))[slot])
#define RELEASE(object) METHOD(object, 2, DWORD(API *)(void *))(object)
#define ROUNDS 24
#define SIDE 16
/* A texture past what is copied into a call: lent where it lies. */
#define TEXELS 256
/* And a buffer: triangles, the first at its start and the last at its end looked for. */
#define VERTICES 6552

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
    if (!ok)
    {
        say("FAIL ");
        say(what);
        say("\r\n");
        failures++;
    }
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

/* Where the devices' own memory lay: one word past an interface pointer, where a real one keeps
 * what is its own business. Said, not checked: what the next takes is the heap's to choose. */
static void *places[3 * ROUNDS];
static int placed = 0;
static void note(void *device)
{
    void *at = ((void **)device)[1];
    for (int i = 0; i < placed; i++)
    {
        if (places[i] == at)
        {
            return;
        }
    }
    places[placed++] = at;
}

/* A vertex's number: no other round's, version's or place's. */
static float value(int version, int round, int at)
{
    return (float)(version * 1000 + round * 16 + at);
}

/* A buffer's three vertices from `first`, of numbers past a triangle's of its own. */
static void triangle(VERTEX *vertices, int version, int round, int first)
{
    for (int at = 0; at < 3; at++)
    {
        vertices[at].x = value(version, round, 6 + first + at * 2) + 0.25f;
        vertices[at].y = value(version, round, 7 + first + at * 2) + 0.25f;
        vertices[at].z = 0.5f;
        vertices[at].rhw = 1.0f;
        vertices[at].color = 0xffffffff;
    }
}

/* A vertex buffer filled, drawn from, unbound and released at once. */
static void drawBuffer(void *device, int nine, int version, int round)
{
    void *buffer = 0;
    UINT length = VERTICES * sizeof(VERTEX);
    HRESULT made = nine
        ? METHOD(device, 26, HRESULT(API *)(void *, UINT, DWORD, DWORD, UINT, void **, HANDLE *))(
            device, length, 0, 0x44, 1 /* MANAGED */, &buffer, 0)
        : METHOD(device, 23, HRESULT(API *)(void *, UINT, DWORD, DWORD, UINT, void **))(device,
            length, 0, 0x44, 1, &buffer);
    check("a vertex buffer", made == 0 && buffer);
    VERTEX *vertices = 0;
    check("its lock", METHOD(buffer, 11, HRESULT(API *)(void *, UINT, UINT, void **, DWORD))(
        buffer, 0, 0, (void **)&vertices, 0) == 0 && vertices);
    clear(vertices, length);
    triangle(vertices, version, round, 0);
    triangle(vertices + VERTICES - 3, version, round, 4);
    METHOD(buffer, 12, HRESULT(API *)(void *))(buffer);
    if (nine)
    {
        typedef HRESULT(API * STREAM)(void *, UINT, void *, UINT, UINT);
        METHOD(device, 100, STREAM)(device, 0, buffer, 0, sizeof(VERTEX));
        METHOD(device, 81, HRESULT(API *)(void *, UINT, UINT, UINT))(device, 4, 0, VERTICES / 3);
        METHOD(device, 100, STREAM)(device, 0, 0, 0, 0);
    }
    else
    {
        typedef HRESULT(API * STREAM)(void *, UINT, void *, UINT);
        METHOD(device, 83, STREAM)(device, 0, buffer, sizeof(VERTEX));
        METHOD(device, 70, HRESULT(API *)(void *, UINT, UINT, UINT))(device, 4, 0, VERTICES / 3);
        METHOD(device, 83, STREAM)(device, 0, 0, 0);
    }
    RELEASE(buffer);
}

static void draw8or9(void *device, int version, int round)
{
    int nine = version == 9;
    void *texture = 0;
    HRESULT made = nine
        ? METHOD(device, 23, HRESULT(API *)(void *, UINT, UINT, UINT, DWORD, UINT, UINT, void **,
            HANDLE *))(device, TEXELS, TEXELS, 1, 0, 21 /* A8R8G8B8 */, 1 /* MANAGED */, &texture, 0)
        : METHOD(device, 20, HRESULT(API *)(void *, UINT, UINT, UINT, DWORD, UINT, UINT, void **))(
            device, TEXELS, TEXELS, 1, 0, 21, 1, &texture);
    check("a texture", made == 0 && texture);
    LOCKED_RECT locked;
    typedef HRESULT(API * LOCK)(void *, UINT, LOCKED_RECT *, void *, DWORD);
    check("locked", METHOD(texture, nine ? 19 : 16, LOCK)(texture, 0, &locked, 0, 0) == 0);
    for (int at = 0; at < TEXELS * TEXELS; at++)
    {
        ((DWORD *)((char *)locked.pBits + at / TEXELS * locked.Pitch))[at % TEXELS]
            = (DWORD)(version * 1000 + round) << 16 | (DWORD)at;
    }
    METHOD(texture, nine ? 20 : 17, HRESULT(API *)(void *, UINT))(texture, 0);
    METHOD(device, nine ? 65 : 61, HRESULT(API *)(void *, DWORD, void *))(device, 0, texture);
    /* Bound yet: the device is what holds it from here. A release plays the ring: before the
     * calls that are in it as the device goes. */
    RELEASE(texture);
    METHOD(device, nine ? 89 : 76, HRESULT(API *)(void *, DWORD))(device,
        0x44 /* XYZRHW | DIFFUSE */);
    METHOD(device, nine ? 41 : 34, HRESULT(API *)(void *))(device);
    VERTEX vertices[3];
    for (int at = 0; at < 3; at++)
    {
        vertices[at].x = value(version, round, at * 2);
        vertices[at].y = value(version, round, at * 2 + 1);
        vertices[at].z = 0.5f;
        vertices[at].rhw = 1.0f;
        vertices[at].color = 0xffffffff;
    }
    check("drawn", METHOD(device, nine ? 83 : 72, HRESULT(API *)(void *, UINT, UINT, const void *,
        UINT))(device, 4 /* TRIANGLELIST */, 1, vertices, sizeof(VERTEX)) == 0);
    drawBuffer(device, nine, version, round);
    METHOD(device, nine ? 42 : 35, HRESULT(API *)(void *))(device);
    if (round % 2)
    {
        check("presented", METHOD(device, nine ? 17 : 15, HRESULT(API *)(void *, void *, void *,
            HANDLE, void *))(device, 0, 0, 0, 0) == 0);
    }
    /* Every other round leaves it bound as the device goes. */
    if (round / 2 % 2)
    {
        METHOD(device, nine ? 65 : 61, HRESULT(API *)(void *, DWORD, void *))(device, 0, 0);
    }
    check("the device let go of whole", RELEASE(device) == 0);
}

static const char VERTEX_SOURCE[] =
    "float4 main(float4 at : POSITION) : SV_POSITION { return at; }\n";
static const char PIXEL_SOURCE[] = "float4 main() : SV_TARGET { return float4(1, 1, 1, 1); }\n";

typedef HRESULT(API *CREATE)(void *, const void *, const void *, void **);

static void *blobs[2];
static void draw11(int round)
{
    void *device = 0, *context = 0, *shaders[2], *layout = 0, *buffer = 0, *target = 0, *view = 0;
    UINT level;
    check("a Direct3D 11 device", D3D11CreateDevice(0, 1, 0, 0, 0, 0, 7, &device, &level, &context)
        == 0);
    note(device);
    SIZE_T sizes[2];
    void *codes[2];
    for (int which = 0; which < 2; which++)
    {
        codes[which] = METHOD(blobs[which], 3, void *(API *)(void *))(blobs[which]);
        sizes[which] = METHOD(blobs[which], 4, SIZE_T(API *)(void *))(blobs[which]);
        check("a shader", METHOD(device, which ? 15 : 12, HRESULT(API *)(void *, const void *,
            SIZE_T, void *, void **))(device, codes[which], sizes[which], 0, &shaders[which])
            == 0);
    }
    INPUT_ELEMENT_DESC element;
    clear(&element, sizeof element);
    element.SemanticName = "POSITION";
    element.Format = 2; /* R32G32B32A32_FLOAT */
    METHOD(device, 11, HRESULT(API *)(void *, const void *, UINT, const void *, SIZE_T, void **))(
        device, &element, 1, codes[0], sizes[0], &layout);
    BUFFER_DESC desc;
    clear(&desc, sizeof desc);
    desc.ByteWidth = 48;
    desc.BindFlags = 1; /* VERTEX_BUFFER */
    check("a buffer", METHOD(device, 3, CREATE)(device, &desc, 0, &buffer) == 0);
    TEXTURE2D_DESC texture;
    clear(&texture, sizeof texture);
    texture.Width = texture.Height = SIDE;
    texture.MipLevels = texture.ArraySize = texture.SampleCount = 1;
    texture.Format = 28; /* R8G8B8A8_UNORM */
    texture.BindFlags = 32; /* RENDER_TARGET */
    METHOD(device, 5, CREATE)(device, &texture, 0, &target);
    METHOD(device, 9, CREATE)(device, target, 0, &view);

    /* A texture made from memory the program frees as soon as it has it. */
    DWORD *texels = VirtualAlloc(0, TEXELS * TEXELS * 4, 0x3000 /* COMMIT | RESERVE */,
        4 /* PAGE_READWRITE */);
    for (int at = 0; at < TEXELS * TEXELS; at++)
    {
        texels[at] = (DWORD)(11000 + round) << 16 | (DWORD)at;
    }
    texture.Width = texture.Height = TEXELS;
    texture.BindFlags = 8; /* SHADER_RESOURCE */
    struct { const void *at; UINT pitch, slice; } data = { texels, TEXELS * 4, 0 };
    void *picture = 0;
    check("a texture of given bytes", METHOD(device, 5, CREATE)(device, &texture, &data, &picture)
        == 0);
    VirtualFree(texels, 0, 0x8000 /* RELEASE */);
    RELEASE(picture);

    float vertices[12];
    for (int at = 0; at < 12; at++)
    {
        vertices[at] = value(11, round, at);
    }
    METHOD(context, 48, void(API *)(void *, void *, UINT, const void *, const void *, UINT, UINT))(
        context, buffer, 0, 0, vertices, 0, 0);
    VIEWPORT viewport = { 0, 0, SIDE, SIDE, 0, 1 };
    UINT stride = 16, offset = 0;
    METHOD(context, 33, void(API *)(void *, UINT, void **, void *))(context, 1, &view, 0);
    METHOD(context, 44, void(API *)(void *, UINT, const void *))(context, 1, &viewport);
    METHOD(context, 17, void(API *)(void *, void *))(context, layout);
    METHOD(context, 24, void(API *)(void *, UINT))(context, 4 /* TRIANGLELIST */);
    METHOD(context, 18, void(API *)(void *, UINT, UINT, void **, const UINT *, const UINT *))(
        context, 0, 1, &buffer, &stride, &offset);
    METHOD(context, 11, void(API *)(void *, void *, void **, UINT))(context, shaders[0], 0, 0);
    METHOD(context, 9, void(API *)(void *, void *, void **, UINT))(context, shaders[1], 0, 0);
    METHOD(context, 13, void(API *)(void *, UINT, UINT))(context, 3, 0);
    if (round % 2)
    {
        METHOD(context, 111, void(API *)(void *))(context); /* Flush */
    }

    void *all[] = { shaders[0], shaders[1], layout, buffer, target, view };
    for (int at = 0; at < 6; at++)
    {
        RELEASE(all[at]);
    }
    /* The context's last reference or the device's: either way round. */
    void *order[2] = { round % 4 < 2 ? device : context, round % 4 < 2 ? context : device };
    RELEASE(order[0]);
    check("the device and its context let go of whole", RELEASE(order[1]) == 0);
}

int mainCRTStartup(void)
{
    WNDCLASSA cls;
    clear(&cls, sizeof cls);
    cls.lpfnWndProc = window_procedure;
    cls.hInstance = GetModuleHandleA(0);
    cls.lpszClassName = "DEVICES";
    RegisterClassA(&cls);
    HANDLE window = CreateWindowExA(0, "DEVICES", "rounds", 0x90000000 /* POPUP | VISIBLE */, 0, 0,
        64, 64, 0, 0, cls.hInstance, 0);

    void *nine = Direct3DCreate9(32);
    D3DCompile(VERTEX_SOURCE, sizeof(VERTEX_SOURCE) - 1, 0, 0, 0, "main", "vs_4_0", 0, 0,
        &blobs[0], 0);
    D3DCompile(PIXEL_SOURCE, sizeof(PIXEL_SOURCE) - 1, 0, 0, 0, "main", "ps_4_0", 0, 0,
        &blobs[1], 0);
    check("the shaders", blobs[0] && blobs[1]);
#ifndef _WIN64
    void *eight = Direct3DCreate8(220);
#endif
    for (int round = 0; round < ROUNDS; round++)
    {
        void *device = 0;
#ifndef _WIN64
        PRESENT8 how8;
        clear(&how8, sizeof how8);
        how8.Width = how8.Height = 64;
        how8.Format = 22; /* X8R8G8B8 */
        how8.SwapEffect = how8.Windowed = 1;
        how8.hDeviceWindow = window;
        check("a Direct3D 8 device", METHOD(eight, 15, HRESULT(API *)(void *, UINT, UINT, HANDLE,
            DWORD, void *, void **))(eight, 0, 1, window, 0x20, &how8, &device) == 0);
        note(device);
        draw8or9(device, 8, round);
#endif
        PRESENT9 how;
        clear(&how, sizeof how);
        how.Width = how.Height = 64;
        how.Format = 22;
        how.SwapEffect = how.Windowed = 1;
        how.hDeviceWindow = window;
        check("a Direct3D 9 device", METHOD(nine, 16, HRESULT(API *)(void *, UINT, UINT, HANDLE,
            DWORD, void *, void **))(nine, 0, 1, window, 0x20, &how, &device) == 0);
        note(device);
        draw8or9(device, 9, round);
        draw11(round);
    }
    char said[] = "places 00\r\n";
    said[7] += (char)(placed / 10);
    said[8] += (char)(placed % 10);
    say(said);
    /* The last frames are the program's to see through: it ends when they are played. */
    Sleep(2000);
    ExitProcess(failures);
    return 0;
}
