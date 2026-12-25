/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * An interface of the program's own crossing between processes by the proxy
 * and stub of its MIDL description (proxied_ps.h), client and server in one
 * program as in com.c. Each process registers the proxy's factory for itself, as a
 * module that brings its own proxies does. The arguments are those a proxy
 * has to walk: a structure by value, an array counted by an argument,
 * structures in an array in a structure with an interface beside them, a
 * union, a BSTR, an interface named by an IID, a pointer that may be NULL and
 * two that may be the same.
 */

#include "rt.h"
#include "com.h"
#include "midl.h"

static const GUID IID_IProxied =
    { 0x4f2a7c10, 0x6b1d, 0x4d0e, { 0x8f, 0x35, 0x9c, 0x1e, 0x2b, 0x7a, 0x5d, 0x02 } };

typedef unsigned short *BSTR;
typedef struct IProxied IProxied;
typedef struct { LONG id; wchar_t *name; double weight; } PART;
typedef struct { LONG count; PART *parts; IProxied *owner; } BOX;
typedef struct
{
    short kind;
    union { LONG number; wchar_t *text; double real; } value;
} CHOICE;
typedef struct
{
    long(__stdcall *QueryInterface)(IProxied *self, REFIID iid, void **out);
    ULONG(__stdcall *AddRef)(IProxied *self);
    ULONG(__stdcall *Release)(IProxied *self);
    long(__stdcall *Add)(IProxied *self, LONG a, LONG b, LONG *sum);
    long(__stdcall *Mix)(IProxied *self, double a, hyper b, float c, short d, double *mixed);
    long(__stdcall *Share)(IProxied *self, LONG *one, LONG *other, LONG *same);
    long(__stdcall *Fill)(IProxied *self, ULONG count, const LONG *from, LONG *to);
    long(__stdcall *Weigh)(IProxied *self, PART part, PART *into);
    long(__stdcall *Pack)(IProxied *self, LONG count, PART *parts, BOX *box);
    long(__stdcall *Spell)(IProxied *self, BSTR text, BSTR *reversed);
    long(__stdcall *Choose)(IProxied *self, CHOICE *from, CHOICE *to);
    long(__stdcall *Make)(IProxied *self, REFIID iid, void **made);
    long(__stdcall *Hand)(IProxied *self, IProxied *other, IProxied **back);
    long(__stdcall *Name)(IProxied *self, const wchar_t *text, wchar_t **reversed, PART **named);
    long(__stdcall *Fault)(IProxied *self, PART *part, LONG *where);
    long(__stdcall *Bound)(IProxied *self, PART *part, LONG value);
    ULONG(__stdcall *Count)(IProxied *self, LONG *maybe);
} IProxiedVtbl;
struct IProxied { const IProxiedVtbl *lpVtbl; };

#include "proxied_ps.h"

#ifdef _WIN64
int _fltused = 0; /* support.c has it for the 32-bit fixtures */
#endif

__declspec(dllimport) void *__stdcall CoTaskMemAlloc(__SIZE_TYPE__ size);
__declspec(dllimport) void __stdcall CoTaskMemFree(void *memory);
__declspec(dllimport) BSTR __stdcall SysAllocStringLen(const wchar_t *text, unsigned length);
__declspec(dllimport) void __stdcall SysFreeString(BSTR text);
__declspec(dllimport) unsigned __stdcall SysStringLen(BSTR text);
__declspec(dllimport) long __stdcall CoRegisterPSClsid(const GUID *iid, const GUID *clsid);

#define CLSCTX_INPROC_SERVER 1
#define RPC_E_SERVERFAULT ((long)0x80010105)
/* HRESULT_FROM_WIN32 of RPC_X_NULL_REF_POINTER and RPC_X_INVALID_BOUND. */
#define NULL_REF_POINTER ((long)0x800706f4)
#define INVALID_BOUND ((long)0x800706c6)

static const GUID CLSID_Proxies =
    { 0x4f2a7c10, 0x6b1d, 0x4d0e, { 0x8f, 0x35, 0x9c, 0x1e, 0x2b, 0x7a, 0x5d, 0x11 } };
static const GUID CLSID_Proxied =
    { 0x4f2a7c10, 0x6b1d, 0x4d0e, { 0x8f, 0x35, 0x9c, 0x1e, 0x2b, 0x7a, 0x5d, 0x12 } };
static const GUID IID_IPSFactoryBuffer =
    { 0xd5f569d0, 0x593b, 0x101a, { 0xb5, 0x69, 0x08, 0x00, 0x2b, 0x2d, 0xbf, 0x7a } };

/* The proxies, served to this process's COM by the program itself. */
static void registerProxies(void)
{
    static const ExtendedProxyFileInfo *files[] = { &proxyFile, 0 };
    void *factory = 0;
    unsigned cookie;
    check("the proxies' factory", NdrDllGetClassObject(&CLSID_Proxies, &IID_IPSFactoryBuffer,
        &factory, files, &CLSID_Proxies, &gPFactory) == S_OK && factory
        && CoRegisterClassObject(&CLSID_Proxies, factory, CLSCTX_INPROC_SERVER,
            REGCLS_MULTIPLEUSE, &cookie) == S_OK
        && CoRegisterPSClsid(&IID_IProxied, &CLSID_Proxies) == S_OK);
}

static int equal(const wchar_t *text, const char *expected)
{
    while (*expected && *text == (wchar_t)*expected)
    {
        text++;
        expected++;
    }
    return *text == (wchar_t)*expected;
}
static unsigned length(const wchar_t *text)
{
    unsigned count = 0;
    while (text[count])
    {
        count++;
    }
    return count;
}
/* A copy the caller frees, backwards. */
static wchar_t *backwards(const wchar_t *text)
{
    unsigned count = length(text);
    wchar_t *made = CoTaskMemAlloc((count + 1) * sizeof *made);
    for (unsigned at = 0; at < count; at++)
    {
        made[at] = text[count - 1 - at];
    }
    made[count] = 0;
    return made;
}

/* The object: one for each process, the server's last release ending it. */
static int serving;
static unsigned references, added;

static long __stdcall QueryInterface(IProxied *self, REFIID iid, void **out)
{
    if (same(iid, &IID_IUnknown) || same(iid, &IID_IProxied))
    {
        *out = self;
        references++;
        return S_OK;
    }
    *out = 0;
    return E_NOINTERFACE;
}
static ULONG __stdcall AddRef(IProxied *self) { (void)self; return ++references; }
static ULONG __stdcall Release(IProxied *self)
{
    (void)self;
    if (--references == 0 && serving)
    {
        PostQuitMessage(0);
    }
    return references;
}
static long __stdcall Add(IProxied *self, LONG a, LONG b, LONG *sum)
{
    (void)self;
    added++;
    *sum = a + b;
    return S_OK;
}
static long __stdcall Mix(IProxied *self, double a, hyper b, float c, short d, double *mixed)
{
    (void)self;
    *mixed = a + (b == 0x123456789abcLL ? 100 : 0) + 10 * c + 1000 * d;
    return S_OK;
}
/* Two full pointers to one place are one pointer here too. */
static long __stdcall Share(IProxied *self, LONG *one, LONG *other, LONG *same)
{
    (void)self;
    *same = one == other ? *one : -1;
    return S_OK;
}
static long __stdcall Name(IProxied *self, const wchar_t *text, wchar_t **reversed, PART **named)
{
    (void)self;
    *reversed = backwards(text);
    *named = CoTaskMemAlloc(sizeof **named);
    (*named)->id = (LONG)length(text);
    (*named)->name = backwards(text);
    (*named)->weight = 0.5;
    return S_OK;
}
static long __stdcall Spell(IProxied *self, BSTR text, BSTR *reversed)
{
    (void)self;
    wchar_t *made = backwards(text);
    *reversed = SysAllocStringLen(made, SysStringLen(text));
    CoTaskMemFree(made);
    return S_OK;
}
static long __stdcall Fill(IProxied *self, ULONG count, const LONG *from, LONG *to)
{
    (void)self;
    for (ULONG at = 0; at < count; at++)
    {
        to[at] = from[count - 1 - at] * 2;
    }
    return S_OK;
}
static long __stdcall Weigh(IProxied *self, PART part, PART *into)
{
    (void)self;
    into->weight += part.weight;
    into->id = part.id + (into->name ? 1000 : 0);
    into->name = part.name ? backwards(part.name) : 0;
    return S_OK;
}
static long __stdcall Pack(IProxied *self, LONG count, PART *parts, BOX *box)
{
    box->count = count;
    box->parts = CoTaskMemAlloc(count * sizeof *box->parts);
    for (LONG at = 0; at < count; at++)
    {
        box->parts[at].id = parts[at].id * 10;
        box->parts[at].name = parts[at].name ? backwards(parts[at].name) : 0;
        box->parts[at].weight = parts[at].weight / 2;
    }
    box->owner = self;
    AddRef(self);
    return S_OK;
}
static long __stdcall Choose(IProxied *self, CHOICE *from, CHOICE *to)
{
    (void)self;
    if (from->kind == 1)
    {
        to->kind = 3;
        to->value.real = from->value.number / 4.0;
    }
    else if (from->kind == 2)
    {
        to->kind = 1;
        to->value.number = (LONG)length(from->value.text);
    }
    else
    {
        static const wchar_t whole[] = { 'e', 'l', 'o', 'h', 'w', 0 };
        to->kind = 2;
        to->value.text = backwards(whole);
    }
    return S_OK;
}
static long __stdcall Make(IProxied *self, REFIID iid, void **made)
{
    return QueryInterface(self, iid, made);
}
/* Calls the caller's object while the caller waits, and hands it back. */
static long __stdcall Hand(IProxied *self, IProxied *other, IProxied **back)
{
    LONG sum = 0;
    (void)self;
    long hr = other->lpVtbl->Add(other, 20, 22, &sum);
    if (hr < 0 || sum != 42)
    {
        return hr < 0 ? hr : E_NOINTERFACE;
    }
    other->lpVtbl->AddRef(other);
    *back = other;
    return S_OK;
}
/* Faults with its arguments laid out, one of them allocated. */
static long __stdcall Fault(IProxied *self, PART *part, LONG *where)
{
    (void)self;
    return *(volatile long *)(__SIZE_TYPE__)*where + part->id;
}
static long __stdcall Bound(IProxied *self, PART *part, LONG value)
{
    (void)self; (void)part;
    return value >= 0 && value <= 10 ? S_OK : E_NOINTERFACE;
}
static ULONG __stdcall Count(IProxied *self, LONG *maybe)
{
    (void)self;
    return maybe ? (ULONG)*maybe + 1 : 0xfffffff0u;
}
static const IProxiedVtbl proxiedVtbl = { QueryInterface, AddRef, Release, Add, Mix, Share,
    Fill, Weigh, Pack, Spell, Choose, Make, Hand, Name, Fault, Bound, Count };
static IProxied object = { &proxiedVtbl };

static long create(const GUID *iid, void **out)
{
    return QueryInterface(&object, iid, out);
}

static const wchar_t bolt[] = { 'b', 'o', 'l', 't', 0 }, nut[] = { 'n', 'u', 't', 0 };

static void use(void)
{
    IProxied *served = 0;
    setKey("CLSID\\{4F2A7C10-6B1D-4D0E-8F35-9C1E2B7A5D12}\\LocalServer32", 0,
        "C:\\App\\server.exe");
    check("client: an instance by the interface its proxy carries",
        CoCreateInstance(&CLSID_Proxied, 0, CLSCTX_LOCAL_SERVER, &IID_IProxied, (void **)&served)
            == S_OK && served);
    if (!served)
    {
        return;
    }
    const IProxiedVtbl *call = served->lpVtbl;

    LONG sum = 0;
    check("client: two integers and their sum", call->Add(served, 40, -2, &sum) == S_OK
        && sum == 38);
    double mixed = 0;
    check("client: a double, a hyper, a float third and a short",
        call->Mix(served, 1.5, 0x123456789abcLL, 2.5f, -4, &mixed) == S_OK
            && mixed == 1.5 + 100 + 25 - 4000);

    LONG shared = 31, equalToo = 31, one = 0, two = 0;
    check("client: full pointers, the same twice and two that only hold the same",
        call->Share(served, &shared, &shared, &one) == S_OK && one == 31
            && call->Share(served, &shared, &equalToo, &two) == S_OK && two == -1);

    /* An [out] variable holds nothing of the call's. */
    wchar_t *reversed = (wchar_t *)8;
    PART *named = (PART *)8;
    check("client: a string in, a string and a structure the server allocated out",
        call->Name(served, bolt, &reversed, &named) == S_OK && reversed && named
            && equal(reversed, "tlob") && named->id == 4 && named->weight == 0.5
            && equal(named->name, "tlob"));
    CoTaskMemFree(reversed);
    CoTaskMemFree(named->name);
    CoTaskMemFree(named);

    BSTR text = SysAllocStringLen(bolt, 4), spelled = 0;
    check("client: a BSTR in, one out", call->Spell(served, text, &spelled) == S_OK
        && SysStringLen(spelled) == 4 && equal(spelled, "tlob"));
    SysFreeString(text);
    SysFreeString(spelled);

    LONG from[5] = { 1, 2, 3, 4, 5 }, to[6] = { 0, 0, 0, 0, 0, 77 };
    check("client: arrays counted by an argument", call->Fill(served, 5, from, to) == S_OK
        && to[0] == 10 && to[4] == 2 && to[5] == 77);

    PART part = { 7, (wchar_t *)nut, 1.25 }, into = { 1, 0, 2.5 };
    check("client: a structure by value, one in and out",
        call->Weigh(served, part, &into) == S_OK && into.id == 7 && into.weight == 3.75
            && equal(into.name, "tun"));
    CoTaskMemFree(into.name);

    PART parts[3] = { { 1, (wchar_t *)bolt, 3 }, { 2, 0, 5 }, { 3, (wchar_t *)nut, 9 } };
    BOX box;
    check("client: structures in an array in a structure, an interface beside them",
        call->Pack(served, 3, parts, &box) == S_OK && box.count == 3 && box.parts[0].id == 10
            && equal(box.parts[0].name, "tlob") && box.parts[1].name == 0
            && box.parts[1].weight == 2.5 && equal(box.parts[2].name, "tun")
            && box.parts[2].weight == 4.5 && box.owner == served);
    box.owner->lpVtbl->Release(box.owner);
    CoTaskMemFree(box.parts[0].name);
    CoTaskMemFree(box.parts[2].name);
    CoTaskMemFree(box.parts);

    CHOICE given = { 1 }, got;
    given.value.number = 10;
    int chosen = call->Choose(served, &given, &got) == S_OK && got.kind == 3
        && got.value.real == 2.5;
    given.kind = 2;
    given.value.text = (wchar_t *)bolt;
    chosen = chosen && call->Choose(served, &given, &got) == S_OK && got.kind == 1
        && got.value.number == 4;
    given.kind = 3;
    given.value.real = 0;
    chosen = chosen && call->Choose(served, &given, &got) == S_OK && got.kind == 2
        && equal(got.value.text, "whole");
    check("client: a union, each arm in and each out", chosen);
    CoTaskMemFree(got.value.text);

    IUnknown *made = 0;
    check("client: an interface named by an IID", call->Make(served, &IID_IUnknown,
        (void **)&made) == S_OK && made);
    made->lpVtbl->Release(made);
    check("client: an interface the object has not", call->Make(served, &IID_IPSFactoryBuffer,
        (void **)&made) == E_NOINTERFACE && !made);

    IProxied *back = 0;
    added = 0;
    check("client: its own object called by the server while it waits, and handed back",
        call->Hand(served, &object, &back) == S_OK && back == &object && added == 1);
    back->lpVtbl->Release(back);

    LONG nine = 9, zero = 0;
    check("client: a pointer that is NULL, one that is not, and an answer that is no HRESULT",
        call->Count(served, 0) == 0xfffffff0u && call->Count(served, &nine) == 10);
    check("client: a reference that is NULL is refused here", call->Add(served, 1, 2, 0)
        == NULL_REF_POINTER);
    check("client: a method that faults in the server is answered RPC_E_SERVERFAULT",
        call->Fault(served, &part, &zero) == RPC_E_SERVERFAULT);
    check("client: an argument the stub refuses past one it has allocated",
        call->Bound(served, &part, 10) == S_OK && call->Bound(served, &part, 11) == INVALID_BOUND);
    check("client: and the server goes on serving", call->Add(served, 1, 2, &sum) == S_OK
        && sum == 3);
    call->Release(served);
}

int mainCRTStartup(void)
{
    prepare = registerProxies;
    serving = embedded();
    ExitProcess(serving ? serve(&CLSID_Proxied, create) : client(use));
    return 0;
}
