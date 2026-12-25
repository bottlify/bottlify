/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The structures rpcrt4 shares with MIDL's generated code, declared once as
 * rpcndr.h, rpcdcep.h and rpcproxy.h declare them and laid out at the
 * process's width: generated code of either width writes and reads them in
 * its own memory. What crosses between processes has no width: a pointer is
 * a four-byte referent ID in the buffer whoever wrote it.
 */

import { struct } from '../../../system/layout.js';

/** Little-endian integers, ASCII characters, IEEE floats: what every buffer here is in. */
export const NDR_LOCAL_DATA_REPRESENTATION = 0x10;

/** RPC_MESSAGE, and RPCOLEMESSAGE, which has the same layout. */
export const RPC_MESSAGE = struct([['HANDLE', 'ptr'], ['DATA_REPRESENTATION', 'u32'],
    ['BUFFER', 'ptr'], ['BUFFER_LENGTH', 'u32'], ['PROC_NUM', 'u32'], ['TRANSFER_SYNTAX', 'ptr'],
    ['INTERFACE_INFORMATION', 'ptr'], [null, 'ptr'], ['MANAGER_EPV', 'ptr'], [null, 'ptr'],
    ['FLAGS', 'u32']]);

/**
 * MIDL_STUB_MESSAGE, as far as it is the same in every header since NT 3.5:
 * the fields past the stub phase differ between versions, and a stub compiled
 * against an old header has no room for them on its stack.
 */
export const STUB_MESSAGE = struct([['RPC_MESSAGE', 'ptr'], ['BUFFER', 'ptr'],
    ['BUFFER_START', 'ptr'], ['BUFFER_END', 'ptr'], ['BUFFER_MARK', 'ptr'],
    ['BUFFER_LENGTH', 'u32'], ['MEMORY_SIZE', 'u32'], ['MEMORY', 'ptr'], ['IS_CLIENT', 'u8'],
    [null, 'u8'], [null, 'u16'], ['REUSE_BUFFER', 'i32'], [null, 'ptr'], [null, 'ptr'],
    ['IGNORE_EMBEDDED_POINTERS', 'i32'], [null, 'ptr'], [null, 'u8'], [null, 'u8'],
    [null, 'u16'], ['MAX_COUNT', 'ptr'], ['OFFSET', 'u32'], ['ACTUAL_COUNT', 'u32'],
    ['ALLOCATE', 'ptr'], ['FREE', 'ptr'], ['STACK_TOP', 'ptr'], [null, 'ptr'], [null, 'ptr'],
    [null, 'ptr'], ['STUB_DESC', 'ptr'], [null, 'ptr'], [null, 'u32'], [null, 'u32'],
    [null, 'u32'], ['DEST_CONTEXT', 'u32'], ['DEST_CONTEXT_POINTER', 'ptr'], [null, 'ptr'],
    [null, 'i32'], ['CHANNEL', 'ptr'], [null, 'ptr'], [null, 'ptr'], [null, 'ptr'], [null, 'ptr'],
    [null, 'ptr'], ['STUB_PHASE', 'u32']]);

/** What the newest header has past the stub phase, for a stub message made here. */
export const STUB_MESSAGE_ROOM = 256;

/** MIDL_STUB_DESC. */
export const STUB_DESC = struct([['INTERFACE_INFORMATION', 'ptr'], ['ALLOCATE', 'ptr'],
    ['FREE', 'ptr'], ['IMPLICIT_HANDLE', 'ptr'], [null, 'ptr'], [null, 'ptr'], [null, 'ptr'],
    [null, 'ptr'], ['FORMAT_TYPES', 'ptr'], [null, 'i32'], ['VERSION', 'u32'], [null, 'ptr'],
    [null, 'i32'], [null, 'ptr'], ['USER_MARSHAL_QUADRUPLES', 'ptr']]);

/** USER_MARSHAL_CB: what a user-marshal routine's first argument points at. */
export const USER_MARSHAL_CB = struct([['FLAGS', 'u32'], ['STUB_MESSAGE', 'ptr'],
    ['RESERVE', 'ptr'], ['SIGNATURE', 'u32'], ['TYPE', 'u32'], ['FORMAT', 'ptr'],
    ['TYPE_FORMAT', 'ptr']]);

/** MIDL_STUBLESS_PROXY_INFO: what a stubless proxy's vtable header points at. */
export const PROXY_INFO = struct([['STUB_DESC', 'ptr'], ['PROC_FORMAT', 'ptr'],
    ['FORMAT_OFFSETS', 'ptr']]);

/** MIDL_SERVER_INFO: the same for an interpreted stub. */
export const SERVER_INFO = struct([['STUB_DESC', 'ptr'], ['DISPATCH_TABLE', 'ptr'],
    ['PROC_FORMAT', 'ptr'], ['FORMAT_OFFSETS', 'ptr'], ['THUNK_TABLE', 'ptr']]);

/** CStdPSFactoryBuffer, in the DLL. */
export const FACTORY = struct([['VTABLE', 'ptr'], ['REFS', 'u32'], ['FILES', 'ptr'],
    [null, 'u32']]);

/** CStdProxyBuffer from its interface pointer on, its IRpcProxyBuffer vtable the pointer before. */
export const PROXY = struct([['VTABLE', 'ptr'], ['REFS', 'u32'], ['OUTER', 'ptr'],
    ['CHANNEL', 'ptr'], ['FACTORY', 'ptr']]);

/** CStdStubBuffer. */
export const STUB = struct([['VTABLE', 'ptr'], ['REFS', 'u32'], ['SERVER', 'ptr'], [null, 'ptr'],
    [null, 'ptr'], ['FACTORY', 'ptr'], [null, 'ptr']]);

/** CInterfaceStubVtbl's header; the IRpcStubBuffer vtable is after it. */
export const STUB_VTBL = struct([['IID', 'ptr'], ['SERVER_INFO', 'ptr'],
    ['DISPATCH_TABLE_COUNT', 'u32'], ['DISPATCH_TABLE', 'ptr']]);

/** ProxyFileInfo: what a DLL's dlldata.c says of one IDL file. */
export const PROXY_FILE = struct([['PROXIES', 'ptr'], ['STUBS', 'ptr'], ['NAMES', 'ptr'],
    ['DELEGATED', 'ptr'], [null, 'ptr'], ['COUNT', 'u16'], ['TABLE_VERSION', 'u16']]);

/** RPC_SERVER_INTERFACE and RPC_CLIENT_INTERFACE, a syntax a GUID and its two version words. */
export const INTERFACE = struct([['LENGTH', 'u32'], ['ID', 'u32', 5], ['TRANSFER_SYNTAX', 'u32', 5],
    ['DISPATCH_TABLE', 'ptr'], [null, 'u32'], [null, 'ptr'], ['DEFAULT_MANAGER_EPV', 'ptr'],
    ['INTERPRETER_INFO', 'ptr'], [null, 'u32']]);

/** RPC_DISPATCH_TABLE. */
export const DISPATCH_TABLE = struct([['COUNT', 'u32'], ['ROUTINES', 'ptr'], [null, 'iptr']]);
