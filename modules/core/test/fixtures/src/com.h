/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What a program that is a class's client and, started with -Embedding, its
 * server needs of COM: the class object, the message loop, the registry.
 */

#pragma once

typedef struct { unsigned a; unsigned short b, c; unsigned char d[8]; } GUID;

/* WPARAM and LPARAM are pointer-sized, so the one source builds for either width. */
typedef struct { void *window; unsigned message; __SIZE_TYPE__ wParam; __INTPTR_TYPE__ lParam;
    unsigned time, x, y; } MSG;

__declspec(dllimport) char *__stdcall GetCommandLineA(void);
__declspec(dllimport) long __stdcall RegCreateKeyExA(void *key, const char *path, unsigned reserved,
    char *className, unsigned options, unsigned access, void *security, void **result,
    unsigned *disposition);
__declspec(dllimport) long __stdcall RegSetValueExA(void *key, const char *name, unsigned reserved,
    unsigned type, const void *data, unsigned size);
__declspec(dllimport) long __stdcall RegCloseKey(void *key);
__declspec(dllimport) long __stdcall CoInitialize(void *reserved);
__declspec(dllimport) void __stdcall CoUninitialize(void);
__declspec(dllimport) long __stdcall CoRegisterClassObject(const GUID *clsid, void *factory,
    unsigned context, unsigned flags, unsigned *cookie);
__declspec(dllimport) long __stdcall CoRevokeClassObject(unsigned cookie);
__declspec(dllimport) long __stdcall CoCreateInstance(const GUID *clsid, void *outer,
    unsigned context, const GUID *iid, void **out);
__declspec(dllimport) int __stdcall GetMessageA(MSG *message, void *window, unsigned first,
    unsigned last);
__declspec(dllimport) int __stdcall TranslateMessage(const MSG *message);
__declspec(dllimport) long __stdcall DispatchMessageA(const MSG *message);
__declspec(dllimport) void __stdcall PostQuitMessage(int code);

#define S_OK 0
#define E_NOINTERFACE ((long)0x80004002)
#define CLASS_E_NOAGGREGATION ((long)0x80040110)
#define CLSCTX_LOCAL_SERVER 4
#define REGCLS_MULTIPLEUSE 1
#define HKEY_CLASSES_ROOT ((void *)(__SIZE_TYPE__)0x80000000)
#define KEY_WRITE 0x20006
#define REG_SZ 1

static const GUID IID_IUnknown =
    { 0x00000000, 0, 0, { 0xc0, 0, 0, 0, 0, 0, 0, 0x46 } };
static const GUID IID_IClassFactory =
    { 0x00000001, 0, 0, { 0xc0, 0, 0, 0, 0, 0, 0, 0x46 } };

static int same(const GUID *a, const GUID *b)
{
    const unsigned char *x = (const unsigned char *)a, *y = (const unsigned char *)b;
    for (int i = 0; i < 16; i++)
    {
        if (x[i] != y[i])
        {
            return 0;
        }
    }
    return 1;
}

/* A string value under HKEY_CLASSES_ROOT, in the process's own view of it. */
static void setKey(const char *path, const char *name, const char *value)
{
    void *key;
    unsigned size = 0;
    while (value[size++])
    {
    }
    RegCreateKeyExA(HKEY_CLASSES_ROOT, path, 0, 0, 0, KEY_WRITE, 0, &key, 0);
    RegSetValueExA(key, name, 0, REG_SZ, value, size);
    RegCloseKey(key);
}

/* The class object: lives as long as the server, and makes what `create` answers. */
typedef struct Factory Factory;
typedef struct
{
    long(__stdcall *QueryInterface)(Factory *self, const GUID *iid, void **out);
    unsigned(__stdcall *AddRef)(Factory *self);
    unsigned(__stdcall *Release)(Factory *self);
    long(__stdcall *CreateInstance)(Factory *self, void *outer, const GUID *iid, void **out);
    long(__stdcall *LockServer)(Factory *self, int lock);
} FactoryVtbl;
struct Factory { const FactoryVtbl *vtbl; long (*create)(const GUID *iid, void **out); };

static long __stdcall FactoryQueryInterface(Factory *self, const GUID *iid, void **out)
{
    *out = same(iid, &IID_IUnknown) || same(iid, &IID_IClassFactory) ? self : 0;
    return *out ? S_OK : E_NOINTERFACE;
}
static unsigned __stdcall FactoryAddRef(Factory *self) { (void)self; return 2; }
static unsigned __stdcall FactoryRelease(Factory *self) { (void)self; return 1; }
static long __stdcall FactoryCreateInstance(Factory *self, void *outer, const GUID *iid,
    void **out)
{
    return outer ? CLASS_E_NOAGGREGATION : self->create(iid, out);
}
static long __stdcall FactoryLockServer(Factory *self, int lock)
{
    (void)self; (void)lock;
    return S_OK;
}
static const FactoryVtbl factoryVtbl = { FactoryQueryInterface, FactoryAddRef, FactoryRelease,
    FactoryCreateInstance, FactoryLockServer };

/* Whether COM started this process as a class's server. */
static int embedded(void)
{
    for (const char *at = GetCommandLineA(); *at; at++)
    {
        if (at[0] == '-' && at[1] == 'E' && at[2] == 'm' && at[3] == 'b')
        {
            return 1;
        }
    }
    return 0;
}

/* What a process does in its apartment before it serves or asks for anything, if set. */
static void (*prepare)(void);

/* Serves a class until something posts WM_QUIT: the last object's release. */
static int serve(const GUID *clsid, long (*create)(const GUID *iid, void **out))
{
    Factory factory = { &factoryVtbl, create };
    unsigned cookie = 0;
    MSG message;
    CoInitialize(0);
    if (prepare)
    {
        prepare();
    }
    check("server: class object registered", CoRegisterClassObject(clsid, &factory,
        CLSCTX_LOCAL_SERVER, REGCLS_MULTIPLEUSE, &cookie) == S_OK);
    while (GetMessageA(&message, 0, 0, 0) > 0)
    {
        TranslateMessage(&message);
        DispatchMessageA(&message);
    }
    CoRevokeClassObject(cookie);
    CoUninitialize();
    return failures;
}

/* The client's checks, in a single-threaded apartment. */
static int client(void (*use)(void))
{
    CoInitialize(0);
    if (prepare)
    {
        prepare();
    }
    use();
    CoUninitialize();
    return failures;
}
