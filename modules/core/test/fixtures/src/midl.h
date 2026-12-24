/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What a MIDL proxy and stub have of the Windows SDK (rpcndr.h, rpcproxy.h,
 * unknwn.h): the tables a proxy/stub DLL is made of and the runtime's entry
 * points they name, as far as proxied_ps.h needs them, after com.h.
 */

#pragma once

typedef long LONG;
typedef unsigned long ULONG;
typedef long HRESULT;
typedef __int64 hyper;
typedef unsigned short wchar_t;
typedef GUID IID;
typedef const GUID *REFIID;

typedef struct IUnknown IUnknown;
typedef struct
{
    HRESULT(__stdcall *QueryInterface)(IUnknown *This, REFIID riid, void **out);
    ULONG(__stdcall *AddRef)(IUnknown *This);
    ULONG(__stdcall *Release)(IUnknown *This);
} IUnknownVtbl;
struct IUnknown { const IUnknownVtbl *lpVtbl; };

typedef struct IRpcChannelBuffer IRpcChannelBuffer;
typedef struct IRpcStubBuffer IRpcStubBuffer;
typedef const unsigned char *PFORMAT_STRING;

typedef struct
{
    void *RpcInterfaceInformation;
    void *(__stdcall *pfnAllocate)(__SIZE_TYPE__ size);
    void(__stdcall *pfnFree)(void *memory);
    union { void *pAutoHandle; } IMPLICIT_HANDLE_INFO;
    const void *apfnNdrRundownRoutines, *aGenericBindingRoutinePairs, *apfnExprEval,
        *aXmitQuintuple;
    const unsigned char *pFormatTypes;
    int fCheckBounds;
    unsigned long Version;
    void *pMallocFreeStruct;
    long MIDLVersion;
    const void *CommFaultOffsets, *aUserMarshalQuadruple, *NotifyRoutineTable;
    __UINTPTR_TYPE__ mFlags;
    const void *CsRoutineTables;
    void *ProxyServerInfo;
    const void *pExprInfo;
} MIDL_STUB_DESC;

typedef struct
{
    const MIDL_STUB_DESC *pStubDesc;
    PFORMAT_STRING ProcFormatString;
    const unsigned short *FormatStringOffset;
    void *pTransferSyntax;
    __UINTPTR_TYPE__ nCount;
    void *pSyntaxInfo;
} MIDL_STUBLESS_PROXY_INFO;

typedef struct
{
    const MIDL_STUB_DESC *pStubDesc;
    const void *DispatchTable;
    PFORMAT_STRING ProcString;
    const unsigned short *FmtStringOffset;
    const void *ThunkTable;
    void *pTransferSyntax;
    __UINTPTR_TYPE__ nCount;
    void *pSyntaxInfo;
} MIDL_SERVER_INFO;

typedef struct
{
    const void *pStublessProxyInfo;
    const IID *piid;
} CInterfaceProxyHeader;
#define CINTERFACE_PROXY_VTABLE(n) struct { CInterfaceProxyHeader header; void *Vtbl[n]; }
typedef CINTERFACE_PROXY_VTABLE(1) CInterfaceProxyVtbl;

typedef struct
{
    struct
    {
        const IID *piid;
        const MIDL_SERVER_INFO *pServerInfo;
        unsigned long DispatchTableCount;
        const void *pDispatchTable;
    } header;
    void *Vtbl[10];
} CInterfaceStubVtbl;

typedef const char *PCInterfaceName;
typedef const CInterfaceProxyVtbl *PCInterfaceProxyVtblList;
typedef const CInterfaceStubVtbl *PCInterfaceStubVtblList;
typedef struct
{
    const PCInterfaceProxyVtblList *pProxyVtblList;
    const PCInterfaceStubVtblList *pStubVtblList;
    const PCInterfaceName *pNamesArray;
    const IID **pDelegatedIIDs;
    int(__stdcall *pIIDLookupRtn)(const IID *iid, int *index);
    unsigned short TableSize, TableVersion;
    const IID **pAsyncIIDLookup;
    long *Filler2, *Filler3, *Filler4;
} ExtendedProxyFileInfo;

typedef struct
{
    void *lpVtbl;
    long RefCount;
    const ExtendedProxyFileInfo **pProxyFileList;
    long Filler1;
} CStdPSFactoryBuffer;

/* Its answer the CLIENT_CALL_RETURN union's integer. */
__declspec(dllimport) __INTPTR_TYPE__ __cdecl NdrClientCall2(const MIDL_STUB_DESC *descriptor,
    PFORMAT_STRING format, ...);

/* Not dllimport: their addresses are constants, in tables. */
void *__stdcall NdrOleAllocate(__SIZE_TYPE__ size);
void __stdcall NdrOleFree(void *memory);
HRESULT __stdcall NdrDllGetClassObject(const GUID *clsid, REFIID iid, void **out,
    const ExtendedProxyFileInfo **files, const GUID *own, CStdPSFactoryBuffer *factory);
ULONG __stdcall NdrCStdStubBuffer_Release(IRpcStubBuffer *This, CStdPSFactoryBuffer *factory);
HRESULT __stdcall IUnknown_QueryInterface_Proxy(IUnknown *This, REFIID iid, void **out);
ULONG __stdcall IUnknown_AddRef_Proxy(IUnknown *This);
ULONG __stdcall IUnknown_Release_Proxy(IUnknown *This);
HRESULT __stdcall CStdStubBuffer_QueryInterface(IRpcStubBuffer *This, REFIID iid, void **out);
ULONG __stdcall CStdStubBuffer_AddRef(IRpcStubBuffer *This);
HRESULT __stdcall CStdStubBuffer_Connect(IRpcStubBuffer *This, IUnknown *server);
void __stdcall CStdStubBuffer_Disconnect(IRpcStubBuffer *This);
HRESULT __stdcall CStdStubBuffer_Invoke(IRpcStubBuffer *This, void *message,
    IRpcChannelBuffer *channel);
IRpcStubBuffer *__stdcall CStdStubBuffer_IsIIDSupported(IRpcStubBuffer *This, REFIID iid);
ULONG __stdcall CStdStubBuffer_CountRefs(IRpcStubBuffer *This);
HRESULT __stdcall CStdStubBuffer_DebugServerQueryInterface(IRpcStubBuffer *This, void **out);
void __stdcall CStdStubBuffer_DebugServerRelease(IRpcStubBuffer *This, void *server);

/* What rpcproxy.h's DLLDATA macros make for a DLL: its factory, and its stubs' Release. */
static CStdPSFactoryBuffer gPFactory;
static ULONG __stdcall CStdStubBuffer_Release(IRpcStubBuffer *This)
{
    return NdrCStdStubBuffer_Release(This, &gPFactory);
}
#define CStdStubBuffer_METHODS \
    CStdStubBuffer_QueryInterface, CStdStubBuffer_AddRef, CStdStubBuffer_Release, \
    CStdStubBuffer_Connect, CStdStubBuffer_Disconnect, CStdStubBuffer_Invoke, \
    CStdStubBuffer_IsIIDSupported, CStdStubBuffer_CountRefs, \
    CStdStubBuffer_DebugServerQueryInterface, CStdStubBuffer_DebugServerRelease
