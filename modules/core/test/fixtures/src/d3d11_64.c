/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Direct3D 11 from a 64-bit process with everything it hands over past 4 GiB: the source two
 * shaders are compiled from and their code, the descriptions and data of its buffers, the
 * lists of what it binds, a clear's colour, an update, and the out-parameters. A frame - a
 * clear and a triangle - is drawn to a texture. Each check prints a line; the exit code counts
 * the checks that failed. Written against the interfaces' slots, as d3d9_64.c is.
 */

#include "far-memory.h"

typedef unsigned long DWORD;
typedef unsigned int UINT;
typedef long HRESULT;
typedef void *HANDLE;
typedef unsigned long long SIZE_T, ULONG_PTR;

typedef struct { UINT ByteWidth, Usage, BindFlags, CPUAccessFlags, MiscFlags, Stride; } BUFFER_DESC;
typedef struct { const void *pSysMem; UINT SysMemPitch, SysMemSlicePitch; } SUBRESOURCE_DATA;
typedef struct
{
    UINT Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality, Usage;
    UINT BindFlags, CPUAccessFlags, MiscFlags;
} TEXTURE2D_DESC;
typedef struct
{
    const char *SemanticName;
    UINT SemanticIndex, Format, InputSlot, AlignedByteOffset, InputSlotClass, InstanceStep;
} INPUT_ELEMENT_DESC;
typedef struct { float TopLeftX, TopLeftY, Width, Height, MinDepth, MaxDepth; } VIEWPORT;
typedef struct { void *pData; UINT RowPitch, DepthPitch; } MAPPED;

/* What the compiler names when a program uses floating point; no runtime defines it here. */
int _fltused = 0;

__declspec(dllimport) void __stdcall ExitProcess(UINT code);
__declspec(dllimport) HANDLE __stdcall GetStdHandle(DWORD which);
__declspec(dllimport) int __stdcall WriteFile(HANDLE file, const void *bytes, DWORD count,
    DWORD *written, void *overlapped);
__declspec(dllimport) HRESULT __stdcall D3D11CreateDevice(void *adapter, UINT type, HANDLE module,
    UINT flags, const UINT *levels, UINT count, UINT version, void **device, UINT *level,
    void **context);
__declspec(dllimport) HRESULT __stdcall D3DCompile(const void *source, SIZE_T length,
    const char *name, const void *defines, void *include, const char *entry, const char *target,
    UINT flags, UINT effectFlags, void **code, void **errors);

#define METHOD(object, slot, type) ((type)((*(void ***)(object))[slot]))

/* ID3D10Blob */
#define RELEASE 2
#define GET_BUFFER_POINTER 3
#define GET_BUFFER_SIZE 4
/* ID3D11Device */
#define CREATE_BUFFER 3
#define CREATE_TEXTURE2D 5
#define CREATE_RENDER_TARGET_VIEW 9
#define CREATE_INPUT_LAYOUT 11
#define CREATE_VERTEX_SHADER 12
#define CREATE_PIXEL_SHADER 15
/* ID3D11DeviceContext */
#define VS_SET_CONSTANT_BUFFERS 7
#define PS_SET_SHADER 9
#define VS_SET_SHADER 11
#define DRAW 13
#define MAP 14
#define UNMAP 15
#define IA_SET_INPUT_LAYOUT 17
#define IA_SET_VERTEX_BUFFERS 18
#define IA_SET_PRIMITIVE_TOPOLOGY 24
#define OM_SET_RENDER_TARGETS 33
#define RS_SET_VIEWPORTS 44
#define COPY_RESOURCE 47
#define UPDATE_SUBRESOURCE 48
#define CLEAR_RENDER_TARGET_VIEW 50
#define IA_GET_VERTEX_BUFFERS 79
#define RS_GET_VIEWPORTS 95

#define D3D11_SDK_VERSION 7
#define DRIVER_TYPE_HARDWARE 1
#define DXGI_FORMAT_R32G32B32A32_FLOAT 2
#define DXGI_FORMAT_R8G8B8A8_UNORM 28
#define USAGE_DYNAMIC 2
#define USAGE_STAGING 3
#define BIND_VERTEX_BUFFER 1
#define BIND_CONSTANT_BUFFER 4
#define BIND_RENDER_TARGET 32
#define CPU_ACCESS_WRITE 0x10000
#define CPU_ACCESS_READ 0x20000
#define MAP_READ 1
#define MAP_WRITE_DISCARD 4
#define TOPOLOGY_TRIANGLELIST 4

/* What an out parameter holds before the call: a high half a 32-bit write leaves. */
#define STALE ((void *)0xdeadbeef00000000ull)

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

/* A pointer an out parameter was handed whole: no high half, and not null. */
static int whole(void *pointer)
{
    return pointer != 0 && ((ULONG_PTR)pointer >> 32) == 0;
}

static void copy(void *to, const void *from, SIZE_T count)
{
    for (SIZE_T i = 0; i < count; i++)
    {
        ((volatile char *)to)[i] = ((const char *)from)[i];
    }
}

static const char VERTEX_SOURCE[] =
    "cbuffer moved : register(b0) { float4 by; };\n"
    "float4 main(float4 at : POSITION) : SV_POSITION { return at + by; }\n";
static const char PIXEL_SOURCE[] =
    "float4 main() : SV_TARGET { return float4(1, 0.5, 0.25, 1); }\n";

/* The program's memory past 4 GiB. */
typedef struct
{
    char source[256], entry[8], target[8], semantic[16];
    unsigned char code[2][4096];
    BUFFER_DESC buffer;
    TEXTURE2D_DESC texture;
    SUBRESOURCE_DATA data;
    INPUT_ELEMENT_DESC element;
    VIEWPORT viewport, viewportBack;
    float vertices[12], constants[4], updated[4], colour[4];
    void *device, *context, *blob[2], *shader[2], *layout, *vertexBuffer, *constantBuffer;
    void *target2d, *view, *boundBack;
    UINT level, stride, offset, strideBack, offsetBack, count;
    MAPPED mapped;
} FAR_MEMORY;

static HRESULT compiled(FAR_MEMORY *far, int which, const char *source, SIZE_T length,
    const char *target, SIZE_T *size)
{
    copy(far->source, source, length);
    copy(far->entry, "main", 5);
    copy(far->target, target, 7);
    far->blob[which] = STALE;
    HRESULT made = D3DCompile(far->source, length - 1, 0, 0, 0, far->entry, far->target, 0, 0,
        &far->blob[which], 0);
    if (made != 0 || !whole(far->blob[which]))
    {
        return made ? made : -1;
    }
    void *blob = far->blob[which];
    *size = METHOD(blob, GET_BUFFER_SIZE, SIZE_T (*)(void *))(blob);
    if (*size > sizeof(far->code[which]))
    {
        return -1;
    }
    copy(far->code[which], METHOD(blob, GET_BUFFER_POINTER, void *(*)(void *))(blob), *size);
    METHOD(blob, RELEASE, DWORD (*)(void *))(blob);
    return 0;
}

int mainCRTStartup(void)
{
    FAR_MEMORY *far = far_memory(sizeof(FAR_MEMORY));
    check("memory past 4 GiB", far != 0);
    if (!far)
    {
        ExitProcess(100);
    }
    far->device = far->context = STALE;
    HRESULT made = D3D11CreateDevice(0, DRIVER_TYPE_HARDWARE, 0, 0, 0, 0, D3D11_SDK_VERSION,
        &far->device, &far->level, &far->context);
    check("D3D11CreateDevice writes the device and its context there whole",
        made == 0 && whole(far->device) && whole(far->context) && far->level >= 0xa000);
    if (made != 0)
    {
        ExitProcess(100);
    }
    void *device = far->device, *context = far->context;

    SIZE_T size[2] = { 0, 0 };
    check("two shaders are compiled from source there",
        compiled(far, 0, VERTEX_SOURCE, sizeof(VERTEX_SOURCE), "vs_4_0", &size[0]) == 0
        && compiled(far, 1, PIXEL_SOURCE, sizeof(PIXEL_SOURCE), "ps_4_0", &size[1]) == 0);
    far->shader[0] = far->shader[1] = STALE;
    typedef HRESULT (*CREATE_SHADER)(void *, const void *, SIZE_T, void *, void **);
    HRESULT vertex = METHOD(device, CREATE_VERTEX_SHADER, CREATE_SHADER)(device, far->code[0],
        size[0], 0, &far->shader[0]);
    HRESULT pixel = METHOD(device, CREATE_PIXEL_SHADER, CREATE_SHADER)(device, far->code[1],
        size[1], 0, &far->shader[1]);
    check("and made from code there", vertex == 0 && pixel == 0 && whole(far->shader[0])
        && whole(far->shader[1]));

    copy(far->semantic, "POSITION", 9);
    far->element.SemanticName = far->semantic;
    far->element.Format = DXGI_FORMAT_R32G32B32A32_FLOAT;
    far->layout = STALE;
    check("an input layout from a description, a name and code there",
        METHOD(device, CREATE_INPUT_LAYOUT, HRESULT (*)(void *, const INPUT_ELEMENT_DESC *, UINT,
            const void *, SIZE_T, void **))(device, &far->element, 1, far->code[0], size[0],
            &far->layout) == 0 && whole(far->layout));

    static const float VERTICES[12] = { 0.0f, 0.4375f, 0.5f, 1.0f, 0.5f, -0.5f, 0.5f, 1.0f,
        -0.5f, -0.5f, 0.5f, 1.0f };
    for (int i = 0; i < 12; i++)
    {
        far->vertices[i] = VERTICES[i];
    }
    typedef HRESULT (*CREATE_RESOURCE)(void *, const void *, const SUBRESOURCE_DATA *, void **);
    far->buffer.ByteWidth = sizeof(VERTICES);
    far->buffer.BindFlags = BIND_VERTEX_BUFFER;
    far->data.pSysMem = far->vertices;
    far->vertexBuffer = STALE;
    check("a buffer from a description and data there",
        METHOD(device, CREATE_BUFFER, CREATE_RESOURCE)(device, &far->buffer, &far->data,
            &far->vertexBuffer) == 0 && whole(far->vertexBuffer));
    far->buffer.ByteWidth = 16;
    far->buffer.BindFlags = BIND_CONSTANT_BUFFER;
    far->constantBuffer = STALE;
    METHOD(device, CREATE_BUFFER, CREATE_RESOURCE)(device, &far->buffer, 0, &far->constantBuffer);
    for (int i = 0; i < 4; i++)
    {
        far->updated[i] = i == 0 ? 0.0625f : 0.0f;
        far->colour[i] = 0.2f * (float)(i + 1);
    }
    METHOD(context, UPDATE_SUBRESOURCE, void (*)(void *, void *, UINT, const void *, const void *,
        UINT, UINT))(context, far->constantBuffer, 0, 0, far->updated, 0, 0);

    far->texture.Width = far->texture.Height = 64;
    far->texture.MipLevels = far->texture.ArraySize = far->texture.SampleCount = 1;
    far->texture.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    far->texture.BindFlags = BIND_RENDER_TARGET;
    far->target2d = far->view = STALE;
    HRESULT texture = METHOD(device, CREATE_TEXTURE2D, CREATE_RESOURCE)(device, &far->texture, 0,
        &far->target2d);
    HRESULT view = texture == 0 ? METHOD(device, CREATE_RENDER_TARGET_VIEW, HRESULT (*)(void *,
        void *, const void *, void **))(device, far->target2d, 0, &far->view) : -1;
    check("a target and its view, written there", view == 0 && whole(far->view));

    far->viewport.Width = far->viewport.Height = 64.0f;
    far->viewport.MaxDepth = 1.0f;
    far->stride = 16;
    METHOD(context, OM_SET_RENDER_TARGETS, void (*)(void *, UINT, void **, void *))(context, 1,
        &far->view, 0);
    METHOD(context, RS_SET_VIEWPORTS, void (*)(void *, UINT, const VIEWPORT *))(context, 1,
        &far->viewport);
    METHOD(context, IA_SET_INPUT_LAYOUT, void (*)(void *, void *))(context, far->layout);
    METHOD(context, IA_SET_PRIMITIVE_TOPOLOGY, void (*)(void *, UINT))(context,
        TOPOLOGY_TRIANGLELIST);
    METHOD(context, IA_SET_VERTEX_BUFFERS, void (*)(void *, UINT, UINT, void **, const UINT *,
        const UINT *))(context, 0, 1, &far->vertexBuffer, &far->stride, &far->offset);
    METHOD(context, VS_SET_CONSTANT_BUFFERS, void (*)(void *, UINT, UINT, void **))(context, 0, 1,
        &far->constantBuffer);
    typedef void (*SET_SHADER)(void *, void *, void **, UINT);
    METHOD(context, VS_SET_SHADER, SET_SHADER)(context, far->shader[0], 0, 0);
    METHOD(context, PS_SET_SHADER, SET_SHADER)(context, far->shader[1], 0, 0);

    far->count = 1;
    far->boundBack = STALE;
    METHOD(context, IA_GET_VERTEX_BUFFERS, void (*)(void *, UINT, UINT, void **, UINT *, UINT *))(
        context, 0, 1, &far->boundBack, &far->strideBack, &far->offsetBack);
    METHOD(context, RS_GET_VIEWPORTS, void (*)(void *, UINT *, VIEWPORT *))(context, &far->count,
        &far->viewportBack);
    check("what is bound from lists there is read back there", far->boundBack == far->vertexBuffer
        && far->strideBack == 16 && far->offsetBack == 0 && far->viewportBack.Width == 64.0f);

    METHOD(context, CLEAR_RENDER_TARGET_VIEW, void (*)(void *, void *, const float *))(context,
        far->view, far->colour);
    METHOD(context, DRAW, void (*)(void *, UINT, UINT))(context, 3, 0);

    /* What was drawn, read back: the frame is through the GPU once it is mapped. */
    far->texture.Usage = USAGE_STAGING;
    far->texture.BindFlags = 0;
    far->texture.CPUAccessFlags = CPU_ACCESS_READ;
    void *staging = STALE;
    typedef HRESULT (*MAP_RESOURCE)(void *, void *, UINT, UINT, UINT, MAPPED *);
    far->mapped.pData = STALE;
    HRESULT read = METHOD(device, CREATE_TEXTURE2D, CREATE_RESOURCE)(device, &far->texture, 0,
        &staging);
    if (read == 0)
    {
        METHOD(context, COPY_RESOURCE, void (*)(void *, void *, void *))(context, staging,
            far->target2d);
        read = METHOD(context, MAP, MAP_RESOURCE)(context, staging, 0, MAP_READ, 0, &far->mapped);
    }
    check("the picture is read back, its map written there",
        read == 0 && whole(far->mapped.pData) && far->mapped.RowPitch >= 64 * 4);

    far->buffer.ByteWidth = 64;
    far->buffer.Usage = USAGE_DYNAMIC;
    far->buffer.CPUAccessFlags = CPU_ACCESS_WRITE;
    void *dynamic = STALE;
    METHOD(device, CREATE_BUFFER, CREATE_RESOURCE)(device, &far->buffer, 0, &dynamic);
    far->mapped.pData = STALE;
    HRESULT mapped = METHOD(context, MAP, MAP_RESOURCE)(context, dynamic, 0, MAP_WRITE_DISCARD, 0,
        &far->mapped);
    check("Map writes its answer there, the pointer whole",
        mapped == 0 && whole(far->mapped.pData) && far->mapped.RowPitch >= 64);
    if (mapped == 0)
    {
        *(volatile float *)far->mapped.pData = 1.0f;
        METHOD(context, UNMAP, void (*)(void *, void *, UINT))(context, dynamic, 0);
    }
    ExitProcess(failures);
    return 0;
}
