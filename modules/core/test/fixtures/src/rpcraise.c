/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * An RPC status raised by a call that waited: a client's NdrSendReceive to an
 * endpoint nobody listens on, as MIDL's stubs make it, taken by the caller's
 * own __except with its registers and its stack as they were.
 */

#include "rt.h"

__declspec(dllimport) long __stdcall RpcBindingFromStringBindingA(const char *text, void **binding);
__declspec(dllimport) void __stdcall NdrClientInitializeNew(void *rpc, void *message,
    const void *descriptor, unsigned procedure);
__declspec(dllimport) unsigned char *__stdcall NdrGetBuffer(void *message, unsigned long length,
    void *binding);
__declspec(dllimport) unsigned char *__stdcall NdrSendReceive(void *message, unsigned char *end);
__declspec(dllimport) void __stdcall NdrFreeBuffer(void *message);
unsigned long __cdecl _exception_code(void);

#define RPC_S_SERVER_UNAVAILABLE 1722

/* RPC_CLIENT_INTERFACE as far as a transport reads it: its length, its UUID and version. */
static const unsigned interfaceSpec[24] = { sizeof(void *) == 8 ? 96 : 68, 0x4f2a7c10, 0x4d0e6b1d,
    0x1e9c358f, 0x205d7a2b, 1 };
/* A MIDL_STUB_DESC, its interface the one field a transport reads. */
static const void *descriptor[20] = { interfaceSpec };

/* The messages, larger than any header's. */
static __declspec(align(16)) unsigned char rpc[128], message[512];

__declspec(noinline) static unsigned send(void *binding, int depth)
{
    volatile int kept = depth * 3;
    unsigned status = 0;
    __try
    {
        NdrClientInitializeNew(rpc, message, descriptor, 0);
        unsigned char *buffer = NdrGetBuffer(message, 4, binding);
        NdrSendReceive(message, buffer + 4);
    }
    __except ((status = _exception_code()), 1)
    {
        NdrFreeBuffer(message);
    }
    return kept == depth * 3 ? status : 0;
}

int mainCRTStartup(void)
{
    void *binding = 0;
    check("a binding to an endpoint nobody has",
        RpcBindingFromStringBindingA("ncalrpc:[nobody_listens]", &binding) == 0 && binding);
    int taken = 0;
    for (int at = 1; at <= 20; at++)
    {
        taken += send(binding, at) == RPC_S_SERVER_UNAVAILABLE;
    }
    check("each send raises RPC_S_SERVER_UNAVAILABLE where it was called", taken == 20);
    ExitProcess(failures);
    return 0;
}
