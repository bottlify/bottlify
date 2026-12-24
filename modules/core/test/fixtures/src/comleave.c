/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * A client that goes without releasing what it holds of a server. Started with
 * "+" and the letter of a way to go, it starts a client, which takes an object
 * of a server and goes that way; the server leaves when the object's last
 * reference is given back, and the first program ends with 0 once it has. A
 * second letter, 'p', has the client start the server as a program of its own,
 * as an installer starts its helper, rather than COM start the class's.
 */

#include "rt.h"
#include "com.h"

typedef struct Object Object;
typedef struct
{
    long(__stdcall *QueryInterface)(Object *self, const GUID *iid, void **out);
    unsigned(__stdcall *AddRef)(Object *self);
    unsigned(__stdcall *Release)(Object *self);
    long(__stdcall *GetTypeInfoCount)(Object *self, unsigned *count);
} Vtbl;
struct Object { const Vtbl *vtbl; };
typedef struct
{
    unsigned size;
    void *reserved, *desktop, *title;
    unsigned x, y, width, height, columns, rows, fill, flags;
    unsigned short show, more;
    void *bytes, *input, *output, *error;
} STARTUPINFOA;
typedef struct { void *process, *thread; unsigned processId, threadId; } PROCESS_INFORMATION;

__declspec(dllimport) int __stdcall CreateProcessA(const char *image, char *line, void *security,
    void *threadSecurity, int inherit, unsigned flags, void *environment, const char *directory,
    STARTUPINFOA *startup, PROCESS_INFORMATION *made);
__declspec(dllimport) void *__stdcall CreateEventA(void *security, int manual, int initial,
    const char *name);
__declspec(dllimport) int __stdcall SetEvent(void *event);
__declspec(dllimport) unsigned __stdcall WaitForSingleObject(void *handle, unsigned ms);
__declspec(dllimport) int __stdcall TerminateProcess(void *process, unsigned code);
__declspec(dllimport) void *__stdcall GetCurrentProcess(void);
__declspec(dllimport) void *__stdcall CreateThread(void *security, __SIZE_TYPE__ stack,
    unsigned(__stdcall *entry)(void *), void *parameter, unsigned flags, unsigned *id);
__declspec(dllimport) void __stdcall Sleep(unsigned ms);

#define FOREVER 0xffffffff

static const GUID CLSID_Left =
    { 0x5b0de3a1, 0x24c7, 0x4d11, { 0x9a, 0x36, 0x0f, 0x71, 0xc2, 0x88, 0x4e, 0x1d } };
static const GUID IID_IDispatch = { 0x20400, 0, 0, { 0xc0, 0, 0, 0, 0, 0, 0, 0x46 } };

static unsigned references;
/* Set as the client holds its object, and as its call is in the server. */
static void *held, *called;

static unsigned __stdcall ObjectAddRef(Object *self)
{
    (void)self;
    return ++references;
}
static long __stdcall ObjectQueryInterface(Object *self, const GUID *iid, void **out)
{
    *out = same(iid, &IID_IUnknown) || same(iid, &IID_IDispatch) ? self : 0;
    if (!*out)
    {
        return E_NOINTERFACE;
    }
    ObjectAddRef(self);
    return S_OK;
}
static unsigned __stdcall ObjectRelease(Object *self)
{
    (void)self;
    if (--references == 0)
    {
        PostQuitMessage(0);
    }
    return references;
}
/* A call its client does not live to see the end of. */
static long __stdcall ObjectGetTypeInfoCount(Object *self, unsigned *count)
{
    (void)self;
    *count = 0;
    SetEvent(called);
    Sleep(300);
    return S_OK;
}
static const Vtbl objectVtbl = {
    ObjectQueryInterface, ObjectAddRef, ObjectRelease, ObjectGetTypeInfoCount,
};
static Object object = { &objectVtbl };

static long create(const GUID *iid, void **out)
{
    return ObjectQueryInterface(&object, iid, out);
}

static void *start(const char *line)
{
    static STARTUPINFOA startup;
    PROCESS_INFORMATION made;
    char written[80];
    unsigned at = 0;
    while ((written[at] = line[at]))
    {
        at++;
    }
    startup.size = sizeof startup;
    return CreateProcessA(0, written, 0, 0, 0, 0, 0, 0, &startup, &made) ? made.process : 0;
}

static Object *take(void)
{
    Object *made = 0;
    CoInitialize(0);
    /* One started as a program is there once it has registered its class. */
    for (int tries = 0; tries < 500 && !made; tries++)
    {
        if (CoCreateInstance(&CLSID_Left, 0, CLSCTX_LOCAL_SERVER, &IID_IDispatch,
                (void **)&made) != S_OK)
        {
            Sleep(10);
        }
    }
    SetEvent(held);
    return made;
}
static unsigned __stdcall call(void *unused)
{
    unsigned count;
    Object *made = take();
    (void)unused;
    made->vtbl->GetTypeInfoCount(made, &count);
    return 0;
}

static void leave(char way)
{
    if (way == 'c')
    {
        CreateThread(0, 0, call, 0, 0, 0);
        WaitForSingleObject(called, FOREVER);
        ExitProcess(1);
    }
    Object *made = take();
    switch (way)
    {
        case 'r':
            made->vtbl->Release(made);
            CoUninitialize();
            break;
        case 'u':
            CoUninitialize();
            break;
        case 't':
            TerminateProcess(GetCurrentProcess(), 1);
            break;
        case 'k':
            Sleep(FOREVER);
            break;
        case 'f':
            *(volatile int *)16 = 1;
            break;
    }
    ExitProcess(1);
}

int mainCRTStartup(void)
{
    const char *at = GetCommandLineA();
    void *left = CreateEventA(0, 1, 0, "comleave left");
    held = CreateEventA(0, 1, 0, "comleave held");
    called = CreateEventA(0, 1, 0, "comleave called");
    if (embedded())
    {
        serve(&CLSID_Left, create);
        SetEvent(left);
        ExitProcess(0);
    }
    while (*at != '+' && *at != '=')
    {
        at++;
    }
    if (*at == '=')
    {
        if (at[2] == 'p')
        {
            start("C:\\App\\comleave.exe -Embedding");
        }
        leave(at[1]);
    }
    if (at[2] != 'p')
    {
        setKey("CLSID\\{5B0DE3A1-24C7-4D11-9A36-0F71C2884E1D}\\LocalServer32", 0,
            "C:\\App\\comleave.exe");
    }
    char line[] = "C:\\App\\comleave.exe =xx";
    line[sizeof line - 3] = at[1];
    line[sizeof line - 2] = at[2] == 'p' ? 'p' : ' ';
    void *client = start(line);
    if (at[1] == 'k')
    {
        WaitForSingleObject(held, FOREVER);
        TerminateProcess(client, 1);
    }
    WaitForSingleObject(client, FOREVER);
    ExitProcess(WaitForSingleObject(left, 30000));
    return 0;
}
