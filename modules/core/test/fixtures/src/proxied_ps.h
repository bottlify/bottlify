/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * The proxy and stub of proxied.c's interface as MIDL describes one (-Oicf),
 * written by hand from the documentation of its format strings: what each
 * procedure's arguments are and where they lie on the stack, and what each
 * type is. A description refers to another by the distance between them, which
 * offsetof has. A structure with a pointer in it is flat at 32 bits, its
 * pointers named, and a list of members at 64: W(32-bit, 64-bit) and the two
 * descriptions under _WIN64.
 */

#pragma once

#ifdef _WIN64
#define W(narrow, wide) (wide)
#else
#define W(narrow, wide) (narrow)
#endif
#define offsetof __builtin_offsetof

#define SHORT(value) (unsigned char)((value) & 0xff), (unsigned char)((value) >> 8 & 0xff)
#define LONGWORD(value) SHORT((value) & 0xffff), SHORT((unsigned)(value) >> 16)

/* Format characters. */
enum
{
    FC_BYTE = 0x01, FC_SHORT = 0x06, FC_LONG = 0x08, FC_ULONG = 0x09, FC_FLOAT = 0x0a,
    FC_HYPER = 0x0b, FC_DOUBLE = 0x0c, FC_RP = 0x11, FC_UP = 0x12, FC_FP = 0x14,
    FC_STRUCT = 0x15, FC_PSTRUCT = 0x16, FC_CSTRUCT = 0x17, FC_BOGUS_STRUCT = 0x1a,
    FC_CARRAY = 0x1b, FC_BOGUS_ARRAY = 0x21, FC_C_WSTRING = 0x25, FC_ENCAPSULATED_UNION = 0x2a,
    FC_IP = 0x2f, FC_AUTO_HANDLE = 0x33, FC_POINTER = 0x36, FC_ALIGNM8 = 0x39,
    FC_NO_REPEAT = 0x46, FC_VARIABLE_REPEAT = 0x48, FC_FIXED_OFFSET = 0x49, FC_PP = 0x4b,
    FC_EMBEDDED_COMPLEX = 0x4c, FC_CONSTANT_IID = 0x5a, FC_END = 0x5b, FC_PAD = 0x5c,
    FC_USER_MARSHAL = 0xb4, FC_RANGE = 0xb7,
};
/* A pointer's attributes, and where a count is: an argument, or a field beside the pointer. */
enum { ON_STACK = 0x04, SIMPLE = 0x08, DEREF = 0x10, ARGUMENT = 0x20, FIELD = 0x10 };

/* An argument's place on the stack: its dword at 32 bits, `this` the first; its slot at 64. */
#define AT(dword, slot) SHORT(W((dword) * 4, (slot) * 8))

typedef struct
{
    unsigned char unused[2];
    unsigned char text[2], textAt[4], textOut[4];
    unsigned char longs[10];
    unsigned char part[W(24, 18)], partAt[4], partOut[4];
    unsigned char parts[W(33, 18)], boxed[W(33, 18)], box[W(18, 18)], boxedAt[4];
    unsigned char self[18], selfOut[4], named[6], namedOut[4], iid[16];
    unsigned char choice[26];
    unsigned char fullLong[4], uniqueLong[4], tenAtMost[10];
    unsigned char bstr[10], blobAt[4], blob[9], blobText[10];
} Types;

/* The distance from byte `at` of one description to another. */
#define TO(from, at, target) \
    SHORT((int)offsetof(Types, target) - (int)offsetof(Types, from) - (at))

static const Types types = {
    .text = { FC_C_WSTRING, FC_PAD },
    .textAt = { FC_UP, SIMPLE, FC_C_WSTRING, FC_PAD },
    .textOut = { FC_RP, ON_STACK | DEREF, TO(textOut, 2, textAt) },
    /* long[count], count the first argument */
    .longs = { FC_CARRAY, 3, SHORT(4), ARGUMENT | FC_ULONG, 0, AT(1, 1), FC_LONG, FC_END },
    /* struct { long id; [unique, string] wchar_t *name; double weight; } */
#ifdef _WIN64
    .part = { FC_BOGUS_STRUCT, 7, SHORT(24), SHORT(0), SHORT(8), FC_LONG, FC_ALIGNM8, FC_POINTER,
        FC_DOUBLE, FC_PAD, FC_END, FC_UP, SIMPLE, FC_C_WSTRING, FC_PAD },
#else
    .part = { FC_PSTRUCT, 7, SHORT(16), FC_PP, FC_PAD, FC_NO_REPEAT, FC_PAD, SHORT(4), SHORT(4),
        FC_UP, SIMPLE, FC_C_WSTRING, FC_PAD, FC_END, FC_LONG, FC_LONG, FC_DOUBLE, FC_PAD, FC_END },
#endif
    .partAt = { FC_UP, 0, TO(partAt, 2, part) },
    .partOut = { FC_RP, ON_STACK | DEREF, TO(partOut, 2, partAt) },
    /* PART[count], count the first argument; and one counted by the field at 0 */
#ifdef _WIN64
    .parts = { FC_BOGUS_ARRAY, 7, SHORT(0), ARGUMENT | FC_LONG, 0, AT(1, 1), LONGWORD(0xffffffff),
        FC_EMBEDDED_COMPLEX, 0, TO(parts, 14, part), FC_PAD, FC_END },
#else
    .parts = { FC_CARRAY, 7, SHORT(16), ARGUMENT | FC_LONG, 0, AT(1, 1), FC_PP, FC_PAD,
        FC_VARIABLE_REPEAT, FC_FIXED_OFFSET, SHORT(16), SHORT(0), SHORT(1), SHORT(4), SHORT(4),
        FC_UP, SIMPLE, FC_C_WSTRING, FC_PAD, FC_END, FC_EMBEDDED_COMPLEX, 0, TO(parts, 29, part),
        FC_PAD, FC_END },
#endif
#ifdef _WIN64
    .boxed = { FC_BOGUS_ARRAY, 7, SHORT(0), FIELD | FC_LONG, 0, SHORT(0), LONGWORD(0xffffffff),
        FC_EMBEDDED_COMPLEX, 0, TO(boxed, 14, part), FC_PAD, FC_END },
#else
    .boxed = { FC_CARRAY, 7, SHORT(16), FIELD | FC_LONG, 0, SHORT(0), FC_PP, FC_PAD,
        FC_VARIABLE_REPEAT, FC_FIXED_OFFSET, SHORT(16), SHORT(0), SHORT(1), SHORT(4), SHORT(4),
        FC_UP, SIMPLE, FC_C_WSTRING, FC_PAD, FC_END, FC_EMBEDDED_COMPLEX, 0, TO(boxed, 29, part),
        FC_PAD, FC_END },
#endif
    /* struct { long count; [size_is(count)] PART *parts; IProxied *owner; } */
#ifdef _WIN64
    .box = { FC_BOGUS_STRUCT, 7, SHORT(24), SHORT(0), TO(box, 6, boxedAt), FC_LONG, FC_ALIGNM8,
        FC_POINTER, FC_EMBEDDED_COMPLEX, 0, TO(box, 13, self), FC_END },
#else
    .box = { FC_BOGUS_STRUCT, 3, SHORT(12), SHORT(0), TO(box, 6, boxedAt), FC_LONG, FC_POINTER,
        FC_EMBEDDED_COMPLEX, 0, TO(box, 12, self), FC_PAD, FC_END },
#endif
    .boxedAt = { FC_UP, 0, TO(boxedAt, 2, boxed) },
    .self = { FC_IP, FC_CONSTANT_IID, LONGWORD(0x4f2a7c10), SHORT(0x6b1d), SHORT(0x4d0e),
        0x8f, 0x35, 0x9c, 0x1e, 0x2b, 0x7a, 0x5d, 0x02 },
    .selfOut = { FC_RP, DEREF, TO(selfOut, 2, self) },
    /* [iid_is(the first argument)] */
    .named = { FC_IP, FC_PAD, ARGUMENT | W(FC_LONG, FC_HYPER), 0, AT(1, 1) },
    .namedOut = { FC_RP, ON_STACK | DEREF, TO(namedOut, 2, named) },
    .iid = { FC_STRUCT, 3, SHORT(16), FC_LONG, FC_SHORT, FC_SHORT, FC_BYTE, FC_BYTE, FC_BYTE,
        FC_BYTE, FC_BYTE, FC_BYTE, FC_BYTE, FC_BYTE, FC_END },
    /* union switch (short), the arms 8 bytes past it: 1 a long, 2 a string, 3 a double */
    .choice = { FC_ENCAPSULATED_UNION, 8 << 4 | FC_SHORT, SHORT(8), SHORT(3),
        LONGWORD(1), SHORT(0x8000 | FC_LONG), LONGWORD(2), TO(choice, 16, textAt),
        LONGWORD(3), SHORT(0x8000 | FC_DOUBLE), SHORT(0xffff) },
    .fullLong = { FC_FP, SIMPLE, FC_LONG, FC_PAD },
    .uniqueLong = { FC_UP, SIMPLE, FC_LONG, FC_PAD },
    .tenAtMost = { FC_RANGE, FC_LONG, LONGWORD(0), LONGWORD(10) },
    /* BSTR: a unique user-marshal type, routines 0, sent as a FLAGGED_WORD_BLOB */
    .bstr = { FC_USER_MARSHAL, 0x83, SHORT(0), SHORT(W(4, 8)), SHORT(0), TO(bstr, 8, blobAt) },
    .blobAt = { FC_UP, 0, TO(blobAt, 2, blob) },
    .blob = { FC_CSTRUCT, 3, SHORT(8), TO(blob, 4, blobText), FC_LONG, FC_LONG, FC_END },
    .blobText = { FC_CARRAY, 1, SHORT(2), FC_ULONG, 0, SHORT(-4), FC_SHORT, FC_END },
};

/* A procedure's arguments' attributes. */
enum
{
    MUST_SIZE = 0x01, MUST_FREE = 0x02, IN = 0x08, OUT = 0x10, RETURNED = 0x20, BASE = 0x40,
    BY_VALUE = 0x80, SIMPLE_REF = 0x100, WALKED = MUST_SIZE | MUST_FREE,
};
#define NUMBER(attributes, dword, slot, character) \
    SHORT((attributes) | BASE), AT(dword, slot), character, 0
#define TYPED(attributes, dword, slot, type) \
    SHORT((attributes) | WALKED), AT(dword, slot), SHORT(offsetof(Types, type))
#define ANSWER(dword, slot, character) NUMBER(OUT | RETURNED, dword, slot, character)

/*
 * A procedure: an object's method of the second interpreter, its number, the
 * stack with the answer's place on it, buffer sizes left to the runtime, both
 * sides to be sized, an answer, and the extension, empty.
 */
#define HEAD W(24, 26)
#define PROCEDURE(number, count, dwords, slots) \
    FC_AUTO_HANDLE, 0x6c, LONGWORD(0), SHORT(number), AT(dwords, slots), SHORT(0), SHORT(0), \
    0x47, count, W(8, 10), 0, SHORT(0), SHORT(0), SHORT(0)
#ifdef _WIN64
#define EXTENDED SHORT(0),
#else
#define EXTENDED
#endif
#define METHOD(name, count) unsigned char name[HEAD + 6 * (count)]

typedef struct
{
    METHOD(add, 4);
    METHOD(mix, 6);
    METHOD(share, 4);
    METHOD(fill, 4);
    METHOD(weigh, 3);
    METHOD(pack, 4);
    METHOD(spell, 3);
    METHOD(choose, 3);
    METHOD(make, 3);
    METHOD(hand, 3);
    METHOD(name, 4);
    METHOD(fault, 3);
    METHOD(bound, 3);
    METHOD(count, 2);
} Procedures;

static const Procedures procedures = {
    /* HRESULT Add(long a, long b, [out] long *sum) */
    .add = { PROCEDURE(3, 4, 5, 5), EXTENDED
        NUMBER(IN, 1, 1, FC_LONG), NUMBER(IN, 2, 2, FC_LONG),
        NUMBER(OUT | SIMPLE_REF, 3, 3, FC_LONG), ANSWER(4, 4, FC_LONG) },
    /* HRESULT Mix(double a, hyper b, float c, short d, [out] double *mixed) */
    .mix = { PROCEDURE(4, 6, 9, 7), EXTENDED
        NUMBER(IN, 1, 1, FC_DOUBLE), NUMBER(IN, 3, 2, FC_HYPER), NUMBER(IN, 5, 3, FC_FLOAT),
        NUMBER(IN, 6, 4, FC_SHORT), NUMBER(OUT | SIMPLE_REF, 7, 5, FC_DOUBLE),
        ANSWER(8, 6, FC_LONG) },
    /* HRESULT Share([in, ptr] long *one, [in, ptr] long *other, [out] long *same) */
    .share = { PROCEDURE(5, 4, 5, 5), EXTENDED
        TYPED(IN, 1, 1, fullLong), TYPED(IN, 2, 2, fullLong),
        NUMBER(OUT | SIMPLE_REF, 3, 3, FC_LONG), ANSWER(4, 4, FC_LONG) },
    /* HRESULT Fill(ULONG count, [size_is(count)] const long *from, [out, size_is] long *to) */
    .fill = { PROCEDURE(6, 4, 5, 5), EXTENDED
        NUMBER(IN, 1, 1, FC_LONG), TYPED(IN | SIMPLE_REF, 2, 2, longs),
        TYPED(OUT | SIMPLE_REF, 3, 3, longs), ANSWER(4, 4, FC_LONG) },
    /* HRESULT Weigh(PART part, [in, out] PART *into): by value, a pointer to a copy at 64 bits */
    .weigh = { PROCEDURE(7, 3, 7, 4), EXTENDED
        TYPED(IN | W(BY_VALUE, SIMPLE_REF), 1, 1, part), TYPED(IN | OUT | SIMPLE_REF, 5, 2, part),
        ANSWER(6, 3, FC_LONG) },
    /* HRESULT Pack(long count, [size_is(count)] PART *parts, [out] BOX *box) */
    .pack = { PROCEDURE(8, 4, 5, 5), EXTENDED
        NUMBER(IN, 1, 1, FC_LONG), TYPED(IN | SIMPLE_REF, 2, 2, parts),
        TYPED(OUT | SIMPLE_REF, 3, 3, box), ANSWER(4, 4, FC_LONG) },
    /* HRESULT Spell(BSTR text, [out] BSTR *reversed) */
    .spell = { PROCEDURE(9, 3, 4, 4), EXTENDED
        TYPED(IN | BY_VALUE, 1, 1, bstr), TYPED(OUT | SIMPLE_REF, 2, 2, bstr),
        ANSWER(3, 3, FC_LONG) },
    /* HRESULT Choose(CHOICE *from, [out] CHOICE *to) */
    .choose = { PROCEDURE(10, 3, 4, 4), EXTENDED
        TYPED(IN | SIMPLE_REF, 1, 1, choice), TYPED(OUT | SIMPLE_REF, 2, 2, choice),
        ANSWER(3, 3, FC_LONG) },
    /* HRESULT Make(REFIID iid, [out, iid_is(iid)] void **made) */
    .make = { PROCEDURE(11, 3, 4, 4), EXTENDED
        TYPED(IN | SIMPLE_REF, 1, 1, iid), TYPED(OUT, 2, 2, namedOut), ANSWER(3, 3, FC_LONG) },
    /* HRESULT Hand(IProxied *other, [out] IProxied **back) */
    .hand = { PROCEDURE(12, 3, 4, 4), EXTENDED
        TYPED(IN, 1, 1, self), TYPED(OUT, 2, 2, selfOut), ANSWER(3, 3, FC_LONG) },
    /* HRESULT Name([string] const wchar_t *text, [out, string] wchar_t **reversed,
     *     [out] PART **part) */
    .name = { PROCEDURE(13, 4, 5, 5), EXTENDED
        TYPED(IN | SIMPLE_REF, 1, 1, text), TYPED(OUT, 2, 2, textOut), TYPED(OUT, 3, 3, partOut),
        ANSWER(4, 4, FC_LONG) },
    /* HRESULT Fault(PART *part, long *where) */
    .fault = { PROCEDURE(14, 3, 4, 4), EXTENDED
        TYPED(IN | SIMPLE_REF, 1, 1, part), NUMBER(IN | SIMPLE_REF, 2, 2, FC_LONG),
        ANSWER(3, 3, FC_LONG) },
    /* HRESULT Bound(PART *part, [range(0, 10)] long value) */
    .bound = { PROCEDURE(15, 3, 4, 4), EXTENDED
        TYPED(IN | SIMPLE_REF, 1, 1, part), TYPED(IN | BY_VALUE, 2, 2, tenAtMost),
        ANSWER(3, 3, FC_LONG) },
    /* ULONG Count([unique] long *maybe) */
    .count = { PROCEDURE(16, 2, 3, 3), EXTENDED
        TYPED(IN, 1, 1, uniqueLong), ANSWER(2, 2, FC_LONG) },
};
#define METHODS 17

/* Each method's procedure by its vtable slot, IUnknown's three having none. */
#define PLACE(name) (unsigned short)offsetof(Procedures, name)
static const unsigned short places[METHODS] = { 0, 0, 0, PLACE(add), PLACE(mix), PLACE(share),
    PLACE(fill), PLACE(weigh), PLACE(pack), PLACE(spell), PLACE(choose), PLACE(make), PLACE(hand),
    PLACE(name), PLACE(fault), PLACE(bound), PLACE(count) };

unsigned long __stdcall BSTR_UserSize(unsigned long *flags, unsigned long size, void *text);
unsigned char *__stdcall BSTR_UserMarshal(unsigned long *flags, unsigned char *buffer, void *text);
unsigned char *__stdcall BSTR_UserUnmarshal(unsigned long *flags, unsigned char *buffer,
    void *text);
void __stdcall BSTR_UserFree(unsigned long *flags, void *text);
static const void *const userMarshal[1][4] = { { BSTR_UserSize, BSTR_UserMarshal,
    BSTR_UserUnmarshal, BSTR_UserFree } };

static const MIDL_STUB_DESC stubDescriptor = {
    .pfnAllocate = NdrOleAllocate, .pfnFree = NdrOleFree,
    .pFormatTypes = (const unsigned char *)&types, .fCheckBounds = 1, .Version = 0x50002,
    .aUserMarshalQuadruple = userMarshal, .mFlags = 1,
};
static const MIDL_STUBLESS_PROXY_INFO proxyInfo = { &stubDescriptor,
    (const unsigned char *)&procedures, places };
static const MIDL_SERVER_INFO serverInfo = { .pStubDesc = &stubDescriptor,
    .ProcString = (const unsigned char *)&procedures, .FmtStringOffset = places };

/* A method's proxy with code of its own, as MIDL writes one past the stubless: the
 * arguments' place on a 32-bit stack, the arguments themselves at 64 bits. */
static long __stdcall FillProxy(IProxied *This, ULONG count, const LONG *from, LONG *to)
{
#ifdef _WIN64
    return (long)NdrClientCall2(&stubDescriptor, procedures.fill, This, count, from, to);
#else
    (void)count; (void)from; (void)to;
    return (long)NdrClientCall2(&stubDescriptor, procedures.fill, &This);
#endif
}

/* The proxy's vtable, every other method left to the runtime. */
#define STUBLESS ((void *)-1)
static CINTERFACE_PROXY_VTABLE(METHODS) proxyVtbl = { { &proxyInfo, &IID_IProxied },
    { IUnknown_QueryInterface_Proxy, IUnknown_AddRef_Proxy, IUnknown_Release_Proxy, STUBLESS,
        STUBLESS, STUBLESS, (void *)FillProxy, STUBLESS, STUBLESS, STUBLESS, STUBLESS, STUBLESS,
        STUBLESS, STUBLESS, STUBLESS, STUBLESS, STUBLESS } };
static const CInterfaceStubVtbl stubVtbl = { { &IID_IProxied, &serverInfo, METHODS, 0 },
    { CStdStubBuffer_METHODS } };

static const CInterfaceProxyVtbl *const proxies[] = { (const CInterfaceProxyVtbl *)&proxyVtbl, 0 };
static const CInterfaceStubVtbl *const stubs[] = { &stubVtbl, 0 };
static const char *const names[] = { "IProxied", 0 };
static const ExtendedProxyFileInfo proxyFile = { .pProxyVtblList = proxies,
    .pStubVtblList = stubs, .pNamesArray = names, .TableSize = 1, .TableVersion = 2 };
