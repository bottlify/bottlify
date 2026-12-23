/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * An interface of the program's own crossing between processes by its type
 * library (typed.idl), client and server in one program as in com.c. Each
 * process registers the interface for its own width, as an installer of either
 * width does: HKCR\Interface is not shared between them. The arguments are
 * those whose place depends on the width: floats and doubles in registers and
 * on the stack, strings, a VARIANT by value, an array, and an object of the
 * client's that the server calls back while the client waits.
 */

#include "rt.h"
#include "com.h"

#ifdef _WIN64
int _fltused = 0; /* support.c has it for the 32-bit fixtures */
#endif

/* The first eight bytes name what the rest holds: 16 bytes in a 32-bit process, 24 in a 64-bit. */
typedef struct
{
    unsigned short vt, reserved[3];
    union { long l; double d; unsigned short *bstr; struct { void *a, *b; } record; } u;
} VARIANT;

__declspec(dllimport) unsigned short *__stdcall SysAllocStringLen(const unsigned short *text,
    unsigned length);
__declspec(dllimport) void __stdcall SysFreeString(unsigned short *text);
__declspec(dllimport) unsigned __stdcall SysStringLen(unsigned short *text);
__declspec(dllimport) void *__stdcall SafeArrayCreateVector(unsigned short type, long lower,
    unsigned count);
__declspec(dllimport) long __stdcall SafeArrayDestroy(void *array);
__declspec(dllimport) long __stdcall SafeArrayGetElement(void *array, long *index, void *out);
__declspec(dllimport) long __stdcall SafeArrayPutElement(void *array, long *index, void *value);
__declspec(dllimport) long __stdcall SafeArrayGetUBound(void *array, unsigned dimension,
    long *bound);

#define VT_I4 3
#define VT_R8 5
#define VT_BSTR 8
#define E_INVALIDARG ((long)0x80070057)

static const GUID IID_ITyped =
    { 0x4f2a7c10, 0x6b1d, 0x4d0e, { 0x8f, 0x35, 0x9c, 0x1e, 0x2b, 0x7a, 0x5d, 0x01 } };
static const GUID CLSID_Typed =
    { 0x4f2a7c10, 0x6b1d, 0x4d0e, { 0x8f, 0x35, 0x9c, 0x1e, 0x2b, 0x7a, 0x5d, 0x10 } };

typedef struct ITyped ITyped;
typedef struct
{
    long(__stdcall *QueryInterface)(ITyped *self, const GUID *iid, void **out);
    unsigned(__stdcall *AddRef)(ITyped *self);
    unsigned(__stdcall *Release)(ITyped *self);
    long(__stdcall *Scale)(ITyped *self, double factor, long value, double *result);
    long(__stdcall *Blend)(ITyped *self, float a, double b, float c, long d, double e,
        double *result);
    long(__stdcall *Join)(ITyped *self, unsigned short *left, unsigned short **right);
    long(__stdcall *Turn)(ITyped *self, VARIANT value, VARIANT *result);
    long(__stdcall *Sum)(ITyped *self, void *values, long *total);
    long(__stdcall *Peer)(ITyped *self, ITyped *other, ITyped **same);
} TypedVtbl;
struct ITyped { const TypedVtbl *vtbl; unsigned references; };

/* Whether the last object's end ends the process: the server's, not the client's. */
static int serving;
static unsigned scaled;

static long __stdcall TypedQueryInterface(ITyped *self, const GUID *iid, void **out)
{
    if (same(iid, &IID_IUnknown) || same(iid, &IID_ITyped))
    {
        *out = self;
        self->references++;
        return S_OK;
    }
    *out = 0;
    return E_NOINTERFACE;
}
static unsigned __stdcall TypedAddRef(ITyped *self) { return ++self->references; }
static unsigned __stdcall TypedRelease(ITyped *self)
{
    if (--self->references == 0 && serving)
    {
        PostQuitMessage(0);
    }
    return self->references;
}
static long __stdcall Scale(ITyped *self, double factor, long value, double *result)
{
    (void)self;
    scaled++;
    *result = factor * value;
    return S_OK;
}
static long __stdcall Blend(ITyped *self, float a, double b, float c, long d, double e,
    double *result)
{
    (void)self;
    *result = a + 10 * b + 100 * c + 1000 * d + 10000 * e;
    return S_OK;
}
/* right becomes left followed by what right held. */
static long __stdcall Join(ITyped *self, unsigned short *left, unsigned short **right)
{
    unsigned short text[64];
    unsigned count = 0;
    (void)self;
    for (unsigned at = 0; at < SysStringLen(left); at++)
    {
        text[count++] = left[at];
    }
    for (unsigned at = 0; at < SysStringLen(*right); at++)
    {
        text[count++] = (*right)[at];
    }
    SysFreeString(*right);
    *right = SysAllocStringLen(text, count);
    return S_OK;
}
/* A number becomes half of itself, a string its length. */
static long __stdcall Turn(ITyped *self, VARIANT value, VARIANT *result)
{
    (void)self;
    if (value.vt == VT_I4)
    {
        result->vt = VT_R8;
        result->u.d = value.u.l / 2.0;
        return S_OK;
    }
    if (value.vt == VT_BSTR)
    {
        result->vt = VT_I4;
        result->u.l = (long)SysStringLen(value.u.bstr);
        return S_OK;
    }
    return E_INVALIDARG;
}
static long __stdcall Sum(ITyped *self, void *values, long *total)
{
    long upper = -1;
    (void)self;
    *total = 0;
    SafeArrayGetUBound(values, 1, &upper);
    for (long at = 0; at <= upper; at++)
    {
        long value = 0;
        SafeArrayGetElement(values, &at, &value);
        *total += value;
    }
    return S_OK;
}
/* Calls the caller's object while the caller waits, and hands it back. */
static long __stdcall Peer(ITyped *self, ITyped *other, ITyped **back)
{
    double got = 0;
    (void)self;
    long hr = other->vtbl->Scale(other, 0.5, 9, &got);
    if (hr < 0 || got != 4.5)
    {
        return hr < 0 ? hr : E_INVALIDARG;
    }
    other->vtbl->AddRef(other);
    *back = other;
    return S_OK;
}
static const TypedVtbl typedVtbl = { TypedQueryInterface, TypedAddRef, TypedRelease, Scale, Blend,
    Join, Turn, Sum, Peer };
static ITyped object = { &typedVtbl, 0 };

static long create(const GUID *iid, void **out)
{
    return TypedQueryInterface(&object, iid, out);
}

static void registerInterface(void)
{
    setKey("Interface\\{4F2A7C10-6B1D-4D0E-8F35-9C1E2B7A5D01}\\ProxyStubClsid32", 0,
        "{00020424-0000-0000-C000-000000000046}");
    setKey("Interface\\{4F2A7C10-6B1D-4D0E-8F35-9C1E2B7A5D01}\\TypeLib", 0,
        "{4F2A7C10-6B1D-4D0E-8F35-9C1E2B7A5D00}");
    setKey("Interface\\{4F2A7C10-6B1D-4D0E-8F35-9C1E2B7A5D01}\\TypeLib", "Version", "1.0");
    if (sizeof(void *) == 8)
    {
        setKey("TypeLib\\{4F2A7C10-6B1D-4D0E-8F35-9C1E2B7A5D00}\\1.0\\0\\win64", 0,
            "C:\\App\\typed64.tlb");
    }
    else
    {
        setKey("TypeLib\\{4F2A7C10-6B1D-4D0E-8F35-9C1E2B7A5D00}\\1.0\\0\\win32", 0,
            "C:\\App\\typed32.tlb");
    }
}

static const unsigned short one[] = { 'o', 'n', 'e' }, two[] = { 't', 'w', 'o' };

static void use(void)
{
    ITyped *typed = 0;
    setKey("CLSID\\{4F2A7C10-6B1D-4D0E-8F35-9C1E2B7A5D10}\\LocalServer32", 0,
        "C:\\App\\server.exe");
    check("client: an instance by the interface its type library describes",
        CoCreateInstance(&CLSID_Typed, 0, CLSCTX_LOCAL_SERVER, &IID_ITyped, (void **)&typed)
            == S_OK && typed);
    if (!typed)
    {
        return;
    }
    double result = 0;
    check("client: a double first, an integer after it",
        typed->vtbl->Scale(typed, 1.25, 6, &result) == S_OK && result == 7.5);
    result = 0;
    check("client: floats and doubles in registers and past them",
        typed->vtbl->Blend(typed, 1.5f, 2.5, -3.5f, 4, 5.5, &result) == S_OK
            && result == 1.5 + 25 - 350 + 4000 + 55000);

    unsigned short *left = SysAllocStringLen(one, 3), *right = SysAllocStringLen(two, 3);
    check("client: a string in, a string in and out",
        typed->vtbl->Join(typed, left, &right) == S_OK && SysStringLen(right) == 6
            && right[0] == 'o' && right[3] == 't' && right[5] == 'o');

    VARIANT value = { VT_I4, { 0 }, { 0 } }, turned = { 0 };
    value.u.l = 7;
    check("client: a VARIANT by value, a number in it",
        typed->vtbl->Turn(typed, value, &turned) == S_OK && turned.vt == VT_R8
            && turned.u.d == 3.5);
    value.vt = VT_BSTR;
    value.u.bstr = right;
    turned.vt = 0;
    check("client: a VARIANT by value, a string in it",
        typed->vtbl->Turn(typed, value, &turned) == S_OK && turned.vt == VT_I4
            && turned.u.l == 6);
    SysFreeString(left);
    SysFreeString(right);

    void *values = SafeArrayCreateVector(VT_I4, 0, 3);
    for (long at = 0; at < 3; at++)
    {
        long element = (at + 1) * 100;
        SafeArrayPutElement(values, &at, &element);
    }
    long total = 0;
    check("client: an array", typed->vtbl->Sum(typed, values, &total) == S_OK && total == 600);
    SafeArrayDestroy(values);

    ITyped mine = { &typedVtbl, 1 }, *back = 0;
    check("client: its own object called by the server while it waits, and handed back",
        typed->vtbl->Peer(typed, &mine, &back) == S_OK && back == &mine && scaled == 1);
    typed->vtbl->Release(typed);
}

int mainCRTStartup(void)
{
    registerInterface();
    serving = embedded();
    ExitProcess(serving ? serve(&CLSID_Typed, create) : client(use));
    return 0;
}
