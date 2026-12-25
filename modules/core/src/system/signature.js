/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Win32 signature as its comment writes it (`RET Name(params)` in a doc
 * comment over a spec), read once for every tool and layer that needs its
 * types: each parameter's kind (`KINDS`, `parametersOf`), the 32-bit stack
 * layout the handlers are written in (`layoutOf`), the dwords that hold an
 * address (`pointersOf`, which tools/checks/check-pointer-arguments.mjs
 * writes into layers/win32/common/pointer-arguments.js), the pointers out
 * (`outsOf`) and how a result widens into RAX (`resultOf`, `resultKindOf`).
 * Plain text in, plain data out: nothing here reads a file.
 */

import { signatureOfName } from './undname.js';

/** Integers of eight bytes, unsigned and signed. */
const U64 = ['ULONGLONG', 'UINT64', 'DWORDLONG', 'DWORD64', 'ULONG64', 'uint64_t', 'QWORD',
    'ULARGE_INTEGER', 'REGHANDLE', 'TRACEHANDLE', 'PROCESSTRACE_HANDLE', 'uint64',
    // Steam's: an API call's handle, a Steam ID and a game ID are 64-bit integers by value.
    'SteamAPICall_t', 'CSteamID', 'CGameID', 'VkDeviceSize', 'GLuint64',
    // Vulkan's handles that are not dispatchable: eight bytes on either Windows.
    'VkBuffer', 'VkBufferView', 'VkCommandPool', 'VkDescriptorPool', 'VkDescriptorSetLayout',
    'VkDeviceMemory', 'VkEvent', 'VkFence', 'VkFramebuffer', 'VkImage', 'VkImageView',
    'VkPipeline', 'VkPipelineCache', 'VkPipelineLayout', 'VkQueryPool', 'VkRenderPass',
    'VkSampler', 'VkSemaphore', 'VkShaderModule', 'VkSurfaceKHR', 'VkSwapchainKHR'];
const I64 = ['LONGLONG', 'INT64', 'LONG64', '__int64', 'int64_t', 'LARGE_INTEGER',
    'REFERENCE_TIME', 'MFTIME', 'USN', 'CY', 'CURRENCY', 'int64', '__time64_t', 'GROUPID'];
/** What one slot holds whole of eight bytes: an integer, or a structure of two dwords. */
const QUAD = new Set([...U64, ...I64, 'FILETIME', 'LUID', 'POINT', 'POINTL', 'SIZE', 'SIZEL']);
/** Floating types of eight bytes. */
const DOUBLE = new Set(['double', 'DOUBLE', 'DATE', 'GLdouble', 'GLclampd', 'REFTIME']);
/** Floating types of four bytes. */
const SINGLE = new Set(['float', 'FLOAT', 'D3DVALUE', 'REAL', 'GLfloat', 'GLclampf']);
const [SPACE, OPEN, CLOSE, COMMA] = [0x20, 0x28, 0x29, 0x2c];
const [STAR, SLASH, UNDERLINE, SMALL_A, SMALL_Z] = [0x2a, 0x2f, 0x5f, 0x61, 0x7a];
/** Structures wider than eight bytes, by their size in dwords: a pointer to a copy on x86-64. */
const STRUCT = new Map([['VARIANT', 4], ['VARIANTARG', 4], ['DECIMAL', 4], ['GUID', 4],
    ['CLSID', 4], ['IID', 4], ['RECT', 4], ['D3DVECTOR', 3], ['D3DXVECTOR3', 3],
    ['D3DXVECTOR4', 4], ['D3DXCOLOR', 4], ['D3DCOLORVALUE', 4], ['D2D1_COLOR_F', 4],
    ['PROPVARIANT', 4], ['_complex', 4], ['MSG', 7], ['Quality', 6]]);

/**
 * @typedef {Object} Layout
 * @property {number[]} quad  Each eight-byte integer's first dword.
 * @property {Record<number, 'f32' | 'f64'>} floats  Each float's first dword.
 * @property {Record<number, number>} slots  Each float's x64 slot, by its first dword.
 * @property {Record<number, number>} structs  Each wide structure's first dword and size.
 */

/**
 * The parameters of a list, split at the commas outside any parentheses: a routine's own
 * parameters (`int (*compare)(const void *, const void *)`) are no parameters of this one.
 *
 * @param {string} list
 * @returns {string[]}
 */
const splitParams = list=>{
    /** @type {string[]} */
    const parts = [];
    let depth = 0;
    let from = 0;
    for (let at = 0; at < list.length; at++)
    {
        const char = list[at];
        depth += char === '(' ? 1 : char === ')' ? -1 : 0;
        if (char === ',' && depth === 0)
        {
            parts.push(list.slice(from, at));
            from = at + 1;
        }
    }
    parts.push(list.slice(from));
    return parts;
};

/**
 * A parameter list's parameters, each type written for both forms of a
 * function (`LPCSTR/LPCWSTR`, `LOCALE_ENUMPROCA/W`) taken as its first: the
 * two spellings are the same size and kind. A pointer named bare after a
 * typed one (`GLdouble *objX, *objY`), and a bare name after a float
 * (`GLdouble winX, winY`, `REAL dstx, dsty`), are of that type, as C declares
 * them. Any other bare word is a parameter left unnamed or untyped (`HANDLE`,
 * `int`, `dwFlags` after `LPCWSTR szDescription` in a comment that types only
 * some): what it was is not guessed.
 *
 * @param {string} list
 */
export const paramsOf = list=>{
    /** @type {string[]} */
    const params = [];
    /** The last parameter that said its type. */
    let typed = '';
    const parts = splitParams(list);
    for (let i = 0; i < parts.length; i++)
    {
        let param = parts[i].trim();
        param = param.includes('/') ? param.replace(/(\w)(?:\/\w+)+/g, '$1') : param;
        if (!param)
        {
            continue;
        }
        const base = typed !== '' && mayBeBare(param) ? baseOf(typed) : '';
        const bare = base ? /^(\**)\s*([a-z_]\w*)$/.exec(param) : null;
        const type = bare ? lastWord(base) : '';
        const float = DOUBLE.has(type) || SINGLE.has(type);
        if (bare && (bare[1] || (float && !C_TYPES.test(bare[2]))))
        {
            param = `${base} ${bare[1]}${bare[2]}`;
        }
        else
        {
            typed = param;
        }
        params.push(param);
    }
    return params;
};

/** Whether a parameter begins as one named bare does: a star, a small letter or a line under.
 * @param {string} param */
const mayBeBare = param=>{
    const code = param.charCodeAt(0);
    return code === STAR || code === UNDERLINE || code >= SMALL_A && code <= SMALL_Z;
};

/** The type a parameter gives those named bare after it; none where it is unnamed itself.
 * @param {string} param */
const baseOf = param=>{
    const typed = /^(.*?[\w\]])\s*\**\s*[A-Za-z_]\w*(?:\s*\[[^\]]*\])?$/.exec(param);
    return typed && /\s|\*/.test(param.slice(typed[1].length)) ? typed[1] : '';
};

/** The characters a function's name is of, a C++ one's among them. */
const NAME_CODES = Uint8Array.from({ length: 128 },
    (_, code)=>(/[\w$:~]/.test(String.fromCharCode(code)) ? 1 : 0));

/** The lowercase words of C that are a type, not a parameter's name. */
const C_TYPES = /^(?:void|int|char|short|long|float|double|unsigned|signed|bool|va_list|\w+_t)$/;

/**
 * The functions a signature names, where one comment is written for several
 * (`EnumSystemLocalesA/W`, `GetTextExtentExPointA/W/I`, `Get/SetConsoleCursorInfo`,
 * `Read/WriteConsoleOutputA/W`, `Module32First/Module32FirstW`): each by its
 * own name, the one comment theirs alike. A trailing single letter is another
 * form's last letter; a leading single word another verb of the name after it.
 *
 * @param {string} written
 * @returns {string[]}
 */
export function namesOf(written){
    const pieces = written.split('/');
    let last = pieces.length;
    while (last > 1 && /^[A-Z]$/.test(pieces[last - 1]))
    {
        last--;
    }
    const letters = pieces.slice(last);
    /** @type {string[]} */
    const names = [];
    /** @type {string[]} */
    let verbs = [];
    pieces.slice(0, last).forEach((piece, index)=>{
        const lead = /^[A-Z][a-z]+/.exec(piece)?.[0] ?? '';
        if (lead === piece && index < last - 1)
        {
            verbs.push(piece);
            return;
        }
        names.push(...verbs.map(verb=>`${verb}${piece.slice(lead.length)}`), piece);
        verbs = [];
    });
    return names.flatMap(name=>[name, ...letters.map(letter=>`${name.slice(0, -1)}${letter}`)]);
}

/** @param {string} text */
const firstWord = text=>{
    const end = text.search(/\s/);
    return end < 0 ? text : text.slice(0, end);
};

/** @param {string} text */
const lastWord = text=>{
    let at = text.length;
    while (at > 0 && !/\s/.test(text[at - 1]))
    {
        at--;
    }
    return text.slice(at);
};

/** A pointer takes one word whatever its pointee's layout. @param {string} param */
const valueType = param=>/[*&[]/.test(param) ? '' : firstWord(param
    .replace(/\b(const|CONST|struct|enum|unsigned|signed|IN|OUT|OPTIONAL)\b|_In\w*_|_Out\w*_/g, ' ')
    .trim());

/** @param {string} type */
const wordCount = type=>QUAD.has(type) || DOUBLE.has(type) ? 2 : STRUCT.get(type) ?? 1;

/**
 * A signature's parameters as the 32-bit layout has them.
 *
 * @param {string} list  The text between the parentheses.
 * @returns {Layout}
 */
export function layoutOf(list){
    return parameterLayout(paramsOf(list)).layout;
}

/** @param {string[]} params */
function parameterLayout(params){
    /** @type {Layout} */
    const layout = { quad: [], floats: {}, slots: {}, structs: {} };
    if (params.length === 1 && /^void$/i.test(params[0]))
    {
        return { layout, words: 0 };
    }
    let word = 0;
    let slot = 0;
    for (const param of params)
    {
        if (param === '...')
        {
            break;
        }
        const at = slot++;
        const type = valueType(param);
        const size = STRUCT.get(type);
        if (QUAD.has(type))
        {
            layout.quad.push(word);
        }
        else if (DOUBLE.has(type) || SINGLE.has(type))
        {
            layout.floats[word] = DOUBLE.has(type) ? 'f64' : 'f32';
            layout.slots[word] = at;
        }
        else if (size)
        {
            layout.structs[word] = size;
        }
        word += wordCount(type);
    }
    return { layout, words: word };
}

/** The enumerations passed by value, a C int each: a name with a P or an H first is none. */
const ENUMS = [
    'ACL_INFORMATION_CLASS', 'APTTYPE', 'ASIRESULT', 'ASSOCKEY', 'ASSOCSTR',
    'ATOM_INFORMATION_CLASS', 'AVRT_PRIORITY', 'AsyncContentLoadedState', 'BP_BUFFERFORMAT',
    'CALLCONV', 'COMPUTER_NAME_FORMAT', 'CRED_MARSHAL_TYPE', 'ColorAdjustType',
    'ColorChannelFlags', 'ColorMatrixFlags', 'CombineMode', 'CompositingMode',
    'CompositingQuality', 'D3D10_DEVICE_STATE_TYPES', 'D3D10_DRIVER_TYPE',
    'D3D10_FEATURE_LEVEL1', 'D3DFORMAT', 'D3DPOOL', 'D3DX10_IMAGE_FILE_FORMAT',
    'D3DX11_IMAGE_FILE_FORMAT', 'D3DXCLEANTYPE', 'D3DXIMAGE_FILEFORMAT', 'D3D_BLOB_PART',
    'D3D_DRIVER_TYPE', 'DEBUGOBJECTINFOCLASS', 'DEP_SYSTEM_POLICY_TYPE', 'DI_FUNCTION',
    'DPI_AWARENESS', 'DWRITE_FACTORY_TYPE', 'DWRITE_FONT_SIMULATIONS', 'DWRITE_FONT_STRETCH',
    'DWRITE_FONT_STYLE', 'DWRITE_FONT_WEIGHT', 'DWRITE_PIXEL_GEOMETRY', 'DWRITE_RENDERING_MODE',
    'DitherType', 'EAllocationType', 'EFaultRepRetVal', 'EVENT_INFORMATION_CLASS',
    'EVENT_INFO_CLASS', 'EVENT_TYPE', 'EXCEPTION_DISPOSITION', 'EXTENDED_NAME_FORMAT',
    'EmfPlusRecordType', 'EmfType', 'FILE_INFORMATION_CLASS', 'FILE_INFO_BY_HANDLE_CLASS',
    'FINDEX_INFO_LEVELS', 'FINDEX_SEARCH_OPS', 'FS_INFORMATION_CLASS', 'FlushIntention',
    'GET_FILEEX_INFO_LEVELS', 'GpCoordinateSpace', 'GpDashCap', 'GpDashStyle', 'GpFillMode',
    'GpHatchStyle', 'GpLineCap', 'GpLineJoin', 'GpMatrixOrder', 'GpPenAlignment',
    'GpTestControlEnum', 'GpUnit', 'GpWrapMode', 'HEAP_INFORMATION_CLASS',
    'HTTP_SERVICE_CONFIG_ID', 'HistogramFormat', 'INSTALLMESSAGE', 'INSTALLSTATE',
    'INSTALLTYPE', 'INSTALLUILEVEL', 'INTERNETFEATURELIST', 'IO_COMPLETION_INFORMATION_CLASS',
    'InterpolationMode', 'JOBOBJECTINFOCLASS', 'KEY_INFORMATION_CLASS',
    'KEY_VALUE_INFORMATION_CLASS', 'LOGICAL_PROCESSOR_RELATIONSHIP', 'LinearGradientMode',
    'LogSeverity', 'MC_COLOR_TEMPERATURE', 'MC_DRIVE_TYPE', 'MC_GAIN_TYPE', 'MC_POSITION_TYPE',
    'MC_SIZE_TYPE', 'MEMORY_INFORMATION_CLASS', 'MEMORY_RESERVE_TYPE',
    'MEMORY_RESOURCE_NOTIFICATION_TYPE', 'MF_FILE_ACCESSMODE', 'MF_FILE_FLAGS',
    'MF_FILE_OPENMODE', 'MIB_IF_TABLE_LEVEL', 'MINIDUMP_TYPE', 'MONITOR_DPI_TYPE', 'MSICOLINFO',
    'MSICONDITION', 'MSICOSTTREE', 'MSIDBERROR', 'MSIDBSTATE', 'MSIINSTALLCONTEXT', 'MSIMODIFY',
    'MSIRUNMODE', 'MUTANT_INFORMATION_CLASS', 'MatrixOrder', 'MediaEventType',
    'MetafileFrameUnit', 'NotificationKind', 'NotificationProcessing', 'NvAPI_Status',
    'OBJECT_INFORMATION_CLASS', 'POLICY_INFORMATION_CLASS', 'POWER_DATA_ACCESSOR',
    'POWER_INFORMATION_LEVEL', 'POWER_PLATFORM_ROLE', 'POWER_REQUEST_TYPE', 'PROCESSINFOCLASS',
    'PROCESS_DPI_AWARENESS', 'PROCESS_INFORMATION_CLASS', 'PROCESS_MITIGATION_POLICY',
    'PROPERTYID', 'PROPVAR_COMPARE_FLAGS', 'PROPVAR_COMPARE_UNIT', 'PaletteType',
    'PixelOffsetMode', 'QUEUE_USER_APC_FLAGS', 'REGKIND', 'RO_INIT_TYPE', 'RotateFlipType',
    'SC_ENUM_TYPE', 'SC_STATUS_TYPE', 'SECTION_INFORMATION_CLASS', 'SECTION_INHERIT',
    'SECURITY_IMPERSONATION_LEVEL', 'SECURITY_LOGON_TYPE', 'SEMAPHORE_INFORMATION_CLASS',
    'SE_OBJECT_TYPE', 'SFBS_FLAGS', 'SHREGDEL_FLAGS', 'SHREGENUM_FLAGS', 'SHSTOCKICONID',
    'SHUTDOWN_ACTION', 'STREAM_INFO_LEVELS', 'SYSDBG_COMMAND', 'SYSKIND',
    'SYSTEM_INFORMATION_CLASS', 'SmoothingMode', 'Status', 'StringAlignment',
    'StringDigitSubstitute', 'StringTrimming', 'StructureChangeType',
    'TCPIP_OWNER_MODULE_INFO_CLASS', 'TCP_TABLE_CLASS', 'THEMESIZE', 'THREADINFOCLASS',
    'THREAD_INFORMATION_CLASS', 'TIMER_INFORMATION_CLASS', 'TIMER_TYPE',
    'TOKEN_INFORMATION_CLASS', 'TOKEN_TYPE', 'TRUSTEE_FORM', 'TRUSTEE_TYPE',
    'TextEditChangeType', 'TextRenderingHint', 'UDP_TABLE_CLASS', 'UMS_THREAD_INFO_CLASS',
    'URLIS', 'USERINFOSTATE',
    'Unit', 'VkFilter', 'VkFormat', 'VkImageLayout', 'VkImageTiling', 'VkImageType',
    'VkIndexType', 'VkPipelineBindPoint', 'VkPipelineStageFlagBits', 'VkResult',
    'VkSampleCountFlagBits', 'VkSubpassContents', 'WAIT_TYPE', 'WELL_KNOWN_SID_TYPE',
    'WER_REGISTER_FILE_TYPE', 'WICBitmapAlphaChannelOption', 'WICBitmapCreateCacheOption',
    'WICBitmapDitherType', 'WICBitmapEncoderCacheOption', 'WICBitmapInterpolationMode',
    'WICBitmapPaletteType', 'WICBitmapTransformOptions', 'WICDecodeOptions',
    'WICSectionAccessLevel', 'WINDOWTHEMEATTRIBUTETYPE', 'WSAESETSERVICEOP', 'WTS_INFO_CLASS',
    'WarpMode', 'WrapMode', '_FP_OPERATION_CODE', '_crt_app_type', '_crt_argv_mode',
];

/**
 * Pointer-sized types whose value is an address or an unsigned size: a 64-bit
 * process's RAX holds it zero-extended. Any type written with a `*` is one too,
 * and so is every `LP...` typedef. A pointer-sized type left out -- HANDLE,
 * LRESULT, LONG_PTR, INT_PTR, LPARAM, a handle the host makes up -- is
 * sign-extended, as INVALID_HANDLE_VALUE is -1 whole; a dword type's high half
 * the caller never reads.
 */
export const POINTER_RESULTS = new Set(['PVOID', 'PSTR', 'PWSTR', 'PCSTR', 'PCWSTR', 'PTSTR',
    'size_t', 'SIZE_T', 'ULONG_PTR', 'UINT_PTR', 'DWORD_PTR', 'uintptr_t', 'WPARAM',
    'HGLOBAL', 'HLOCAL', 'HMODULE', 'HINSTANCE', 'HDPA', 'HDSA',
    'FARPROC', 'HRSRC', 'BSTR', 'PSLIST_ENTRY',
    'PCCERT_CONTEXT', 'PCCRL_CONTEXT', 'PCCTL_CONTEXT', 'PIDLIST_ABSOLUTE', 'PIDLIST_RELATIVE',
    'PITEMID_CHILD', '_invalid_parameter_handler', '_purecall_handler', '_PNH',
    'PTOP_LEVEL_EXCEPTION_FILTER',
    '_onexit_t', '_se_translator_function', '_tls_callback_type', 'terminate_function',
    'unexpected_function',
    'PRUNTIME_FUNCTION', 'PEXCEPTION_ROUTINE',
    '_locale_t', 'jmp_buf', 'DEVINSTID_A', 'LMSTR', 'RPC_CSTR', 'RPC_WSTR',
    'RPC_IF_HANDLE', 'RPC_BINDING_HANDLE', 'INSTALLUI_HANDLERA', 'INSTALLUI_HANDLERW',
    'INSTALLUI_HANDLER_RECORD', '_crt_signal_t', 'SEC_GET_KEY_FN', 'DEVINSTID_W',
    'RPC_AUTH_IDENTITY_HANDLE', 'SQLPOINTER', 'PVECTORED_EXCEPTION_HANDLER', 'va_list',
    // d3dx9: `typedef const char *D3DXHANDLE`, a name given where a handle is.
    'SNB', 'D3DXHANDLE']);

/**
 * The types of a routine of the program's by how Windows' headers name them: WNDPROC, an
 * ...ENUMPROCA, LOCALE_ENUMPROCEX, WAITORTIMERCALLBACK, ACMDRIVERENUMCB.
 */
const ROUTINE = new RegExp(String.raw`(?:PROC(?:EX)*[AW]?|[a-z]Proc|CALLBACK(?:FUNC)?`
    + '|(?:ENUM|FETCH)CB[AW]?|ImageAbort|WMIDPREQUEST|_ENUMERATOR)$');

/** Words a signature's return type may carry that are not its type. */
const NOT_TYPE = new RegExp(String.raw`\b(WINAPI|CALLBACK|APIENTRY|__stdcall|__cdecl|CDECL|`
    + String.raw`STDMETHODCALLTYPE|operator|const|CONST|struct|unsigned|signed|static|inline|`
    + String.raw`extern|NTAPI|NTSYSAPI|WINBASEAPI|WINUSERAPI)\b`, 'g');

/**
 * A size result is sign-extended (decision A278): handlers answer
 * `(size_t)-1`, `(size_t)-2` (mbrtowc's INCOMPLETE) as dwords, which only a
 * sign-extension makes the quadword a 64-bit caller compares against.
 */
const SIZE_RESULTS = new Set(['size_t', 'SIZE_T']);

/**
 * Pointer-sized integers whose meaning decides: GetClassLongPtr's value may
 * be an address, SetTimer's id may be either. A spec may declare
 * `returns: 'pointer'` or not.
 */
const EITHER_RESULTS = new Set(['ULONG_PTR', 'UINT_PTR', 'DWORD_PTR', 'uintptr_t', 'WPARAM']);

/**
 * What a signature's return type, as its comment writes it before the name,
 * is to the bridge: an address it widens with zeros, a value it sign-extends,
 * or a pointer-sized integer the spec decides by meaning.
 *
 * @param {string} written  e.g. `LPVOID`, `void *`, `size_t`, `HANDLE`
 * @returns {'address' | 'value' | 'either'}
 */
export function resultOf(written){
    const type = lastWord(written.replace(NOT_TYPE, ' ').trim());
    if (!written.includes('*') && SIZE_RESULTS.has(type))
    {
        return 'value';
    }
    if (!written.includes('*') && EITHER_RESULTS.has(type))
    {
        return 'either';
    }
    return returnsPointer(written) ? 'address' : 'value';
}

/**
 * Whether a type, as a comment writes it, is an address-sized word the
 * bridge widens with zeros (a parameter's pointer places count these too).
 *
 * @param {string} written
 */
export function returnsPointer(written){
    if (written.includes('*'))
    {
        return true;
    }
    const type = lastWord(written.replace(NOT_TYPE, ' ').trim());
    return POINTER_RESULTS.has(type) || (/^LP[A-Z]/.test(type) && !NOT_POINTERS.has(type))
        || (/^P[A-Z]/.test(type) && !NOT_POINTERS.has(type))
        // REFIID, REFCLSID, REFGUID, REFPROPVARIANT: `const X *` in the SDK's C
        // headers (a C++ reference is an address too); REFERENCE_TIME and REFTIME
        // are a count and a double by value.
        || (/^REF[A-Z]/.test(type) && !QUAD.has(type) && !DOUBLE.has(type));
}

/**
 * The `P...` typedefs that are no pointer: a `P` names a pointer type in the
 * Windows headers (PDWORD, PSID_IDENTIFIER_AUTHORITY, PTP_POOL) but for these.
 */
const NOT_POINTERS = new Set(['POINT', 'POINTL', 'POINTS', 'PROPVARIANT', 'PROPID', 'PROPERTYKEY',
    'PROCESS_DPI_AWARENESS', 'PDH_STATUS', 'LPARAM', ...ENUMS]);

/**
 * Results typed as a handle that are, in Windows as here, the address of what
 * they name in the process's memory, by function name: a heap's handle is its
 * base, a timer queue's its block. Zero-extended like any address (`returns: 'pointer'`); every
 * other handle the host makes up is sign-extended, INVALID_HANDLE_VALUE -1 whole.
 */
export const ADDRESS_HANDLES = new Map([
    ['GetProcessHeap', 'a heap\'s handle is its base'],
    ['HeapCreate', 'a heap\'s handle is its base'],
    ['_get_heap_handle', 'the CRT heap\'s handle, its base'],
    ['CreateTimerQueue', 'a timer queue is a block in the process\'s memory'],
]);

/** Pointer-sized types that are a size or a number, not an address: wide, but no pointer. */
const SIZES = new Set(['size_t', 'SIZE_T', 'ULONG_PTR', 'UINT_PTR', 'DWORD_PTR', 'uintptr_t',
    'WPARAM', 'LOG_CONF', 'RES_DES', 'NCRYPT_HANDLE', 'NCRYPT_PROV_HANDLE', 'NCRYPT_KEY_HANDLE']);

/**
 * The dwords of a signature's parameters, in the 32-bit layout, that hold an
 * address: what a 64-bit handler reads whole (`pointerArg`, the bridge's
 * `args.high`) once addresses pass 4 GiB. A wide argument before one moves it
 * as `layoutOf` counts; a by-value structure is no address.
 *
 * @param {string} list  The text between the parentheses.
 * @returns {number[]}
 */
export function pointersOf(list, { addresses = false, sizes = false } = {}){
    return pointerWords(paramsOf(list), addresses, sizes);
}

/** @param {string[]} params @param {boolean} addresses @param {boolean} sizes */
function pointerWords(params, addresses, sizes){
    if (params.length === 1 && /^void$/i.test(params[0]))
    {
        return [];
    }
    /** @type {number[]} */
    const found = [];
    let word = 0;
    for (const param of params)
    {
        if (param === '...')
        {
            break;
        }
        const type = param.replace(/\b(IN|OUT|OPTIONAL)\b|_In\w*_|_Out\w*_/g, ' ').trim();
        const named = firstWord(type.replace(NOT_TYPE, ' ').trim());
        if (sizes ? (named === 'size_t' || named === 'SIZE_T') && !type.includes('*')
            : type.includes('*') || type.includes('[')
            || (returnsPointer(named) && !(addresses && SIZES.has(named)))
            // An address to call, whole or not at all.
            || (addresses && ROUTINE.test(named)))
        {
            found.push(word);
        }
        word += wordsOf(param);
    }
    return found;
}

/**
 * The dwords of a signature's parameters, in the 32-bit layout, that are a
 * pointer out: where the callee writes a pointer (`void **`, `IUnknown **`,
 * `LPOLESTR *`, `LPSTREAM *`), eight bytes in a 64-bit process. A pointer
 * typedef with one star more is one, as is any type with two.
 *
 * @param {string} list  The text between the parentheses.
 * @returns {number[]}
 */
export function outsOf(list){
    const params = paramsOf(list);
    if (params.length === 1 && /^void$/i.test(params[0]))
    {
        return [];
    }
    /** @type {number[]} */
    const found = [];
    let word = 0;
    for (const param of params)
    {
        if (param === '...')
        {
            break;
        }
        const type = param.replace(/\b(IN|OUT|OPTIONAL)\b|_In\w*_|_Out\w*_/g, ' ').trim();
        // The type's name without its stars: `RECT*` unnamed is a RECT's address.
        const named = type.replace(NOT_TYPE, ' ').trim().split(/[\s*]+/)[0] ?? '';
        const stars = (type.match(/\*/g) ?? []).length;
        if (stars >= 2 || (stars === 1 && !SIZES.has(named) && returnsPointer(named)))
        {
            found.push(word);
        }
        word += wordsOf(param);
    }
    return found;
}

/**
 * What a parameter or a result is to the bridge, by how its value crosses:
 * `u8`..`i64` integers of that width and sign, `f32`/`f64` floats, `ptr` an
 * address (zero-extended, whole past 4 GiB), `size` an unsigned pointer-sized
 * integer, `iptr` a signed one, `handle` a pointer-sized value the host makes
 * up (sign-extended: INVALID_HANDLE_VALUE is -1 whole) and `struct` a
 * structure by value (in its slot when it is eight bytes or less, by a pointer
 * to a copy past that on x86-64).
 *
 * @typedef {'u8' | 'i8' | 'u16' | 'i16' | 'u32' | 'i32' | 'u64' | 'i64' | 'f32' | 'f64'
 *     | 'ptr' | 'size' | 'iptr' | 'handle' | 'struct'} Kind
 */

/** @type {[Kind, string[]][]} */
const KIND_TYPES = [
    ['u8', ['BYTE', 'UCHAR', 'BOOLEAN', 'uint8_t', 'UINT8', 'u_char', 'bool', 'GLboolean']],
    ['i8', ['CHAR', 'char', 'INT8', 'int8_t', 'CCHAR']],
    ['u16', ['WORD', 'USHORT', 'WCHAR', 'wchar_t', 'ATOM', 'LANGID', 'uint16_t', 'UINT16',
        'u_short', 'VARTYPE', 'wint_t', 'wctype_t', 'CLIPFORMAT', 'ADDRESS_FAMILY',
        'INTERNET_PORT', 'RTL_ATOM', 'SECURITY_DESCRIPTOR_CONTROL', 'TCOMP', 'SQLUSMALLINT']],
    ['i16', ['SHORT', 'short', 'INT16', 'int16_t', 'VARIANT_BOOL', 'SQLSMALLINT', 'SQLRETURN']],
    ['u32', ['DWORD', 'UINT', 'ULONG', 'U32', 'UINT32', 'DWORD32', 'ULONG32', 'uint32_t', 'u_int',
        'u_long', 'COLORREF', 'LCID', 'LCTYPE', 'CALID', 'ACCESS_MASK', 'REGSAM',
        'SECURITY_INFORMATION', 'MMRESULT', 'MCIERROR', 'D3DCOLOR', 'GLenum', 'GLuint',
        'GLbitfield', 'FOURCC', 'HREFTYPE', 'PROPID', 'ALG_ID', 'ARGB', 'ASSOCF',
        'CALTYPE', 'CONFIGRET', 'DEVINST', 'DEVPROPTYPE', 'EXECUTION_STATE', 'GEOCLASS', 'GEOTYPE',
        'GROUP', 'GraphicsContainer', 'HCALL', 'HLINE', 'HLINEAPP', 'GraphicsState', 'IPAddr',
        'LGRPID', 'MCIDEVICEID', 'MSIHANDLE', 'NETIO_STATUS', 'NETIOAPI_API', 'NET_API_STATUS',
        'NET_IFINDEX', 'NET_IF_COMPARTMENT_ID', 'OLE_COLOR', 'RESOURCEID', 'SFGAOF', 'SHCONTF',
        'SRRFLAGS', 'VkBool32', 'VkCommandBufferResetFlags', 'VkCommandPoolResetFlags',
        'VkDependencyFlags', 'VkDescriptorPoolResetFlags', 'VkImageCreateFlags',
        'VkImageUsageFlags', 'VkMemoryMapFlags', 'VkPipelineStageFlags', 'VkQueryControlFlags',
        'VkQueryResultFlags', 'VkShaderStageFlags', 'VkStencilFaceFlags']],
    ['i32', ['INT', 'LONG', 'BOOL', 'int', 'long', 'HRESULT', 'NTSTATUS', 'LSTATUS', 'INT32',
        'DNS_STATUS', 'LONG32', 'int32_t', 'GLint', 'GLsizei', 'errno_t', 'SCODE', 'HFILE',
        'DISPID', 'MEMBERID', 'S32', '__time32_t', 'clock_t', 'socklen_t', 'PixelFormat',
        'EVENTID', 'GEOID', 'PDH_STATUS', 'RPC_STATUS', 'SECURITY_STATUS', 'SQLINTEGER',
        'cef_thread_id_t', ...ENUMS]],
    ['u64', U64],
    ['i64', I64],
    ['f32', [...SINGLE]],
    ['f64', [...DOUBLE]],
    // Addresses whose names do not say so.
    ['ptr', ['cef_string_list_t', 'cef_string_map_t', 'cef_string_userfree_t', '_GLUfuncptr',
        'VkCommandBuffer', 'VkDevice', 'VkInstance', 'VkPhysicalDevice', 'VkQueue']],
    ['size', [...SIZES]],
    ['iptr', ['LONG_PTR', 'INT_PTR', 'LPARAM', 'LRESULT', 'intptr_t', 'SSIZE_T', 'ptrdiff_t',
        // A time_t is a pointer's width: 32 bits in the 32-bit C runtime, 64 in the 64-bit one.
        'OAHWND', 'OAEVENT', 'SHANDLE_PTR', 'time_t',
        // A union of a pointer and a LONG_PTR.
        'CLIENT_CALL_RETURN']],
    // Those the host makes up, whether a header calls them a HANDLE, a void * or a UINT_PTR.
    ['handle', ['HANDLE', 'AUTHZ_AUDIT_EVENT_HANDLE', 'AUTHZ_CLIENT_CONTEXT_HANDLE',
        'AUTHZ_RESOURCE_MANAGER_HANDLE', 'BCRYPT_ALG_HANDLE', 'BCRYPT_HANDLE', 'BCRYPT_HASH_HANDLE',
        'BCRYPT_KEY_HANDLE', 'BCRYPT_SECRET_HANDLE', 'CO_MTA_USAGE_COOKIE', 'DLL_DIRECTORY_COOKIE',
        'DPI_AWARENESS_CONTEXT', 'LSA_HANDLE', 'NvDisplayHandle', 'NvPhysicalGpuHandle',
        'SAFER_LEVEL_HANDLE', 'SC_HANDLE', 'SC_LOCK',
        'SERVICE_STATUS_HANDLE', 'SOCKET', 'SQLHANDLE', 'SQLHDBC', 'SQLHENV', 'SQLHSTMT',
        'SQLHWND', 'WSAEVENT']],
    // Eight bytes or less by value: the whole structure in one slot, as a quadword is.
    ['struct', ['FILETIME', 'LUID', 'POINT', 'POINTL', 'SIZE', 'SIZEL', 'COORD', 'BLENDFUNCTION',
        'HTTPAPI_VERSION', 'in_addr', 'div_t', 'ldiv_t', ...STRUCT.keys()]],
];

/**
 * Each typedef the table knows, by name, with its kind. A type it does not
 * know is none of these: `kindOf` says so (null) rather than guess a dword's
 * sign.
 *
 * @type {ReadonlyMap<string, Kind>}
 */
export const KINDS = new Map(KIND_TYPES.flatMap(([kind, types])=>types.map(
    type=>/** @type {[string, Kind]} */ ([type, kind]))));

/** A C integer written `unsigned`, by its type word. */
const UNSIGNED = /** @type {Record<string, Kind>} */ ({ char: 'u8', short: 'u16', int: 'u32',
    long: 'u32', __int64: 'u64' });

/**
 * A parameter's or a result's kind, as its comment writes its type: any `*`,
 * array or `LP...`/`P...`/`REF...` typedef an address (`returnsPointer`), and
 * so a routine of the program's (`...PROC`); `H...` a handle unless it is an
 * address (`HMODULE`, `HGLOBAL`); `unsigned` a C integer's sign; an enum an
 * int's.
 *
 * @param {string} written  e.g. `const WAVEFORMATEX *format`, `unsigned int n`, `HWND`
 * @returns {Kind | null}
 */
export function kindOf(written){
    const bare = written.replace(/\b(IN|OUT|OPTIONAL)\b|_In\w*_|_Out\w*_/g, ' ').trim();
    if (/[*&[]/.test(bare))
    {
        return 'ptr';
    }
    // A named parameter's type is its first word, a result's its only one.
    const type = bare.replace(NOT_TYPE, ' ').replace(/\benum\b/g, ' ').trim()
        .split(/\s+/)[0] ?? '';
    if (/\bunsigned\b/.test(bare))
    {
        return UNSIGNED[type] ?? 'u32';
    }
    const known = KINDS.get(type);
    if (known !== undefined)
    {
        return known;
    }
    if (returnsPointer(type) || ROUTINE.test(type))
    {
        return 'ptr';
    }
    if (/^H[A-Z0-9]/.test(type))
    {
        return 'handle';
    }
    return /\benum\b/.test(bare) ? 'i32' : null;
}

/**
 * One parameter as a signature writes it: its text, its kind (null a type the
 * table does not know), and how many dwords of the 32-bit stack it fills.
 *
 * @typedef {{ written: string, kind: Kind | null, words: number }} Parameter
 */

/**
 * The dwords one parameter fills in the 32-bit stack layout: two a quadword
 * or a double, a structure's size, one anything else.
 *
 * @param {string} param
 */
export function wordsOf(param){
    return wordCount(valueType(param));
}

/**
 * A signature's parameters, in order, each with its kind and its dwords. A
 * variadic tail (`...`) ends the list: its arguments have no type.
 *
 * @param {string} list  The text between the parentheses.
 * @returns {Parameter[]}
 */
export function parametersOf(list){
    const params = paramsOf(list);
    if (params.length === 1 && /^void$/i.test(params[0]))
    {
        return [];
    }
    /** @type {Parameter[]} */
    const found = [];
    for (const written of params)
    {
        if (written === '...')
        {
            break;
        }
        found.push({ written, kind: kindOf(written), words: wordsOf(written) });
    }
    return found;
}

/**
 * A result's kind, as its comment writes its type before the name: `void`
 * none, otherwise as `kindOf` reads a parameter's.
 *
 * @param {string} written
 * @returns {Kind | 'void' | null}
 */
export function resultKindOf(written){
    const bare = written.replace(NOT_TYPE, ' ').trim();
    return bare === 'void' || bare === 'VOID' ? 'void' : kindOf(bare);
}

/** The error codes a result's type carries itself, for want of memory. */
const NO_MEMORY = new Map(Object.entries({
    HRESULT: 0x8007000e, // E_OUTOFMEMORY
    NTSTATUS: 0xc0000017, // STATUS_NO_MEMORY
    MMRESULT: 7, // MMSYSERR_NOMEM
    Status: 3, // GDI+'s OutOfMemory
    RPC_STATUS: 14, // RPC_S_OUT_OF_MEMORY
    DNS_STATUS: 14, // DNS_ERROR_NO_MEMORY
    CONFIGRET: 2, // CR_OUT_OF_MEMORY
    LSTATUS: 8, // ERROR_NOT_ENOUGH_MEMORY
    NETIOAPI_API: 8,
    NETIO_STATUS: 8,
    NET_API_STATUS: 8,
    PDH_STATUS: 0xc0000bbb, // PDH_MEMORY_ALLOCATION_FAILURE
    errno_t: 12, // ENOMEM
}));
/** A handle, whose failure is NULL but for `INVALID_HANDLES` and an HFILE's, HFILE_ERROR. */
const HANDLES = /^(?:H(?!FILE$|RESULT$)[A-Z0-9_]+|SC_HANDLE)$/;
/** The functions whose failure is INVALID_HANDLE_VALUE, as their pages say, A/W and Ex off. */
const INVALID_HANDLES = new Set(['CreateFile', 'CreateFile2', 'CreateFileTransacted', 'ReOpenFile',
    'CreateNamedPipe', 'CreateMailslot', 'CreateToolhelp32Snapshot', 'CreateConsoleScreenBuffer',
    'FindFirstFile', 'FindFirstFileName', 'FindFirstStream', 'FindFirstVolume',
    'FindFirstVolumeMountPoint', 'FindFirstChangeNotification', 'GetStdHandle', 'IcmpCreateFile',
    'Icmp6CreateFile', 'CryptCATOpen', 'SetupDiGetClassDevs', 'SetupDiCreateDeviceInfoList',
    'SetupOpenInfFile']);

/**
 * What a function answers when there is no memory for what it was asked, by its result's
 * type: a code that says so, or 0 where failure is FALSE or NULL and the last error says
 * why. Null where the type does not tell (a DWORD, a LONG, an int): the function's
 * declaration says it, by `noRoom`.
 *
 * @param {string} written  the result as the signature writes it
 * @param {string} [name]  the function's
 * @returns {number | null}
 */
export function noRoomOf(written, name = ''){
    const type = lastWord(written.replace(NOT_TYPE, ' ').trim());
    if (written.includes('*') || returnsPointer(written))
    {
        return 0;
    }
    if (HANDLES.test(type))
    {
        return INVALID_HANDLES.has(name.replace(/(?:Ex)?[AW]?$/, '')) ? -1 : 0;
    }
    return NO_MEMORY.get(type)
        ?? (type === 'BOOL' || type === 'BOOLEAN' || type === 'ATOM' || type === 'D3DXHANDLE'
            ? 0 : null);
}

/**
 * What a declaration says of a call, each field of it the bridge reads
 * (`bridge/internal/dispatch.js`'s `shape`).
 *
 * @typedef {Object} Shape
 * @property {number} argBytes  The bytes of the stack the callee pops.
 * @property {number[]} quadwords  Each eight-byte integer's first dword.
 * @property {Record<number, 'f32' | 'f64'>} floats  Each float's first dword that a 64-bit
 *     caller keeps apart.
 * @property {Record<number, number>} structs  Each wide structure's first dword and size.
 * @property {number[]} addresses  The dwords that hold an address, taken whole.
 * @property {number[]} sizes  The dwords that hold a `size_t`, taken whole.
 * @property {Record<number, 'iptr' | 'uptr'>} numbers  Each other pointer-sized integer's dword
 *     (LONG_PTR, WPARAM), taken whole by its sign.
 * @property {Record<number, DwordKind>} dwords  Each dword that is not a signed one, with the kind
 *     it is taken as.
 * @property {string} [returns]  `'pointer'` where the result is an address.
 */

/** The fields of a `Shape`, as a spec may name them beside its `sig`. */
export const SHAPE_FIELDS = Object.freeze(['argBytes', 'quadwords', 'floats', 'structs',
    'addresses', 'sizes', 'numbers', 'dwords', 'returns']);

/**
 * A signature in its parts: the result's type as written, the name, and the
 * text between the parentheses (a comment's line breaks and their stars out).
 *
 * @param {string} sig  `RET Name(params)`
 * @returns {{ result: string, name: string, params: string }}
 */
export function partsOf(sig){
    const open = sig.indexOf('(');
    let depth = 0;
    let close = -1;
    for (let at = open; at >= 0 && at < sig.length; at++)
    {
        const code = sig.charCodeAt(at);
        if (code === OPEN)
        {
            depth++;
        }
        else if (code === CLOSE && --depth === 0)
        {
            close = at;
            break;
        }
    }
    let end = Math.max(open, 0);
    while (end > 0 && sig.charCodeAt(end - 1) <= SPACE)
    {
        end--;
    }
    let from = end;
    while (from > 0 && NAME_CODES[sig.charCodeAt(from - 1)] === 1)
    {
        from--;
    }
    if (from > 0 && sig.charCodeAt(from - 1) === SLASH)
    {
        // Several names for one signature: `EnumSystemLocalesA/W`.
        from = /[\w$:~]+(?:\/\w+)*$/.exec(sig.slice(0, end))?.index ?? 0;
    }
    if (close < 0 || from === end || from === 0)
    {
        throw new SyntaxError(`not a signature, \`RET Name(params)\`: ${sig}`);
    }
    return { result: sig.slice(0, from).trim(), name: sig.slice(from, end),
        params: sig.includes('\n', open) ? sig.slice(open + 1, close).replace(/\r?\n\s*\*/g, ' ')
            : sig.slice(open + 1, close) };
}

/** The pointer-sized integers that are a size: one past a dword is the largest there is. */
const COUNTS = new Set(['size_t', 'SIZE_T']);

/** @typedef {'u32' | 'handle' | 'u16' | 'i16' | 'u8' | 'i8'} DwordKind */

/** The kinds of a dword that is no signed 32-bit integer: unsigned, or narrower than its slot. */
const DWORDS = new Set(['u32', 'handle', 'u16', 'i16', 'u8', 'i8']);

/**
 * What a parameter's type says of a call's arguments. Its kind is taken where it says more than
 * a dword's 32 bits do: how much of the slot is the value - a caller leaves the rest of a WORD's
 * as it was - and by what sign (`dword`); or a pointer-sized integer that is no size, by its
 * sign: what a program keeps in one is its own and comes back as it was given (`number`).
 *
 * @typedef {{ words: number, quad: boolean, float: 'f32' | 'f64' | null, struct: number,
 *     address: boolean, size: boolean, number: 'iptr' | 'uptr' | null,
 *     dword: DwordKind | null }} Facts
 */

/** @type {Facts} */
const POINTER = Object.freeze({ words: 1, quad: false, float: null, struct: 0, address: true,
    size: false, number: null, dword: null });

/** By a type, or by a whole parameter where its name is not told from it. */
/** @type {Map<string, Facts>} */
const factsByType = new Map();
/** What a type is not said by alone: the word after it may be more of it. */
const QUALIFIERS = /\b(?:const|CONST|struct|enum|unsigned|signed|IN|OUT|OPTIONAL|_\w*)$/;

/**
 * A parameter as it is kept: without its name, where it ends in one. A process declares
 * thousands of parameters of a few hundred types.
 *
 * @param {string} param
 */
function typeIn(param){
    const at = param.lastIndexOf(' ');
    const code = param.charCodeAt(at + 1);
    if (at < 0 || code < SMALL_A || code > SMALL_Z || C_TYPES.test(param.slice(at + 1)))
    {
        return param;
    }
    const type = param.slice(0, at);
    return QUALIFIERS.test(type) ? param : type;
}

/** @param {string} param @returns {Facts} */
function factsOf(param){
    if (param.includes('*') || param.includes('['))
    {
        return POINTER;
    }
    const key = typeIn(param);
    let facts = factsByType.get(key);
    if (facts === undefined)
    {
        const type = valueType(param);
        const kind = kindOf(param);
        const one = [param];
        facts = { words: wordCount(type), quad: QUAD.has(type),
            float: DOUBLE.has(type) ? 'f64' : SINGLE.has(type) ? 'f32' : null,
            struct: STRUCT.get(type) ?? 0, address: pointerWords(one, true, false).length > 0,
            size: pointerWords(one, false, true).length > 0,
            number: kind === 'iptr' ? 'iptr' : kind === 'size' && !COUNTS.has(firstWord(
                param.replace(NOT_TYPE, ' ').trim())) ? 'uptr' : null,
            dword: kind !== null && DWORDS.has(kind) ? /** @type {DwordKind} */ (kind) : null };
        factsByType.set(key, facts);
    }
    return facts;
}

/**
 * A type of more than a dword named by value somewhere in a list. A pointer to one is a dword,
 * but for the floating types: a bare name after `GLdouble *x` is a double.
 */
const WIDE = new RegExp(`\\b(?:(?:${[...QUAD, ...STRUCT.keys()].join('|')})\\b(?!\\s*\\*)|(?:${
    [...DOUBLE].join('|')})\\b)`);

/** Whether `void` stands in a text there, in either case. @param {string} sig @param {number} at */
function saysVoid(sig, at){
    for (let i = 0; i < VOID.length; i++)
    {
        // An ASCII letter's bit 5 is its case.
        if ((sig.charCodeAt(at + i) | 0x20) !== VOID.charCodeAt(i))
        {
            return false;
        }
    }
    return true;
}
const VOID = 'void';

/**
 * The bytes a signature's arguments take of a 32-bit stack, `this` apart: `declarationOf`'s,
 * counted by the commas where no type is wider than a dword. All that placing an export needs,
 * and a process places thousands to call a few.
 *
 * @param {string} sig  `RET Name(params)`
 */
export function stackBytesOf(sig){
    if (WIDE.test(sig))
    {
        return declarationOf(sig).argBytes;
    }
    let depth = 0;
    let words = 0;
    /** Where the parameter being read began to say something, and where it last did. */
    let from = -1;
    let to = -1;
    for (let at = sig.indexOf('('); at >= 0 && at < sig.length; at++)
    {
        const code = sig.charCodeAt(at);
        const ends = code === CLOSE && depth === 1;
        if (depth === 1 && (code === COMMA || ends))
        {
            const length = to - from + 1;
            if (from >= 0 && length === 3 && sig.startsWith('...', from))
            {
                return words * 4;
            }
            words += from < 0 || (ends && words === 0 && length === 4 && saysVoid(sig, from))
                ? 0 : 1;
            from = -1;
            if (ends)
            {
                return words * 4;
            }
            continue;
        }
        depth += code === OPEN ? 1 : code === CLOSE ? -1 : 0;
        // Past white space, and the star that begins a comment's next line.
        if (code > SPACE && (depth > 1 || code !== OPEN))
        {
            from = from < 0 ? at : from;
            to = at;
        }
    }
    // Not a signature: said as it is there.
    return declarationOf(sig).argBytes;
}

/**
 * What a declared function answers for want of memory: its own `noRoom`, or what its
 * signature's type tells (`noRoomOf`); null where neither does.
 *
 * @param {{ sig?: string, noRoom?: number }} fn @returns {number | null}
 */
export function noRoomFor({ sig, noRoom }){
    if (noRoom !== undefined || sig === undefined)
    {
        return noRoom ?? null;
    }
    const { result, name } = partsOf(sig);
    return noRoomOf(result, name);
}

/** By signature: a function's, a method's and a thiscall's. */
/** @type {Map<string, Shape>[]} */
const shapes = [new Map(), new Map(), new Map()];
/** @type {Omit<Shape, 'argBytes' | 'addresses' | 'returns'>} */
const NOTHING = Object.freeze({
    quadwords: /** @type {number[]} */ (/** @type {unknown} */ (Object.freeze([]))),
    floats: Object.freeze({}), structs: Object.freeze({}),
    sizes: /** @type {number[]} */ (/** @type {unknown} */ (Object.freeze([]))),
    numbers: Object.freeze({}), dwords: Object.freeze({}) });

/** @type {string[]} */
const NO_PARAMETERS = [];

/** Whether each result, as it is written, is an address. @type {Map<string, boolean>} */
const addressed = new Map();
/** @param {string} result */
function answersAddress(result){
    let known = addressed.get(result);
    if (known === undefined)
    {
        known = resultOf(result) === 'address';
        addressed.set(result, known);
    }
    return known;
}

/**
 * An interface's methods in vtable order, each by the signature a header gives it: its name,
 * the dwords of its arguments after `this`, and the signature, from which every table that is
 * made of them (`bridge/internal/vtable.js`) reads the rest.
 *
 * @param {readonly string[]} signatures  `RET Name(params)`, without `this`
 * @returns {[name: string, words: number, sig: string][]}
 */
export const slotsOf = signatures=>signatures.map(sig=>[partsOf(sig).name,
    stackBytesOf(sig) / 4, sig]);

/**
 * A signature's call, as the 32-bit stack lays it out: what a spec declared
 * once by `sig` needs no field for. A C++ method's `this` (`method`: on the
 * stack; `thiscall`: in ECX, which the stub counts in `argBytes` as well) is
 * dword 0 and moves every parameter one dword on, and is an address as they are.
 *
 * @param {string} sig
 * @param {{ method?: boolean, thiscall?: boolean }} [form]
 * @returns {Shape}
 */
export function declarationOf(sig, { method = false, thiscall = false } = {}){
    const known = shapes[method ? 1 : thiscall ? 2 : 0];
    const before = known.get(sig);
    if (before)
    {
        return before;
    }
    const { result, params } = partsOf(sig);
    const listed = paramsOf(params);
    const args = listed.length === 1 && /^void$/i.test(listed[0]) ? NO_PARAMETERS : listed;
    // What few signatures have is one for all of them that have none.
    /** @type {{ quadwords: number[], floats: Shape['floats'], structs: Shape['structs'],
     *     sizes: number[], numbers: Shape['numbers'], dwords: Shape['dwords'] }} */
    let { quadwords, floats, structs, sizes, numbers, dwords } = NOTHING;
    const addresses = method || thiscall ? [0] : [];
    let at = addresses.length;
    const first = at;
    for (let slot = 0; slot < args.length && args[slot] !== '...'; slot++)
    {
        const facts = factsOf(args[slot]);
        const { words, float, number, dword } = facts;
        const inStruct = facts.struct !== 0;
        if (facts.quad)
        {
            quadwords = quadwords === NOTHING.quadwords ? [at] : [...quadwords, at];
        }
        else if (float !== null)
        {
            // A double is two dwords for a 64-bit caller and one slot; a float is in
            // an XMM register among the first four slots, and past them its stack
            // slot's low dword, which needs no word.
            if (float === 'f64' || slot + first < 4)
            {
                floats = floats === NOTHING.floats ? {} : floats;
                floats[at] = float;
            }
        }
        else if (inStruct)
        {
            structs = structs === NOTHING.structs ? {} : structs;
            structs[at] = facts.struct;
        }
        else if (facts.address)
        {
            addresses.push(at);
        }
        else if (facts.size)
        {
            sizes = sizes === NOTHING.sizes ? [at] : [...sizes, at];
        }
        if (number !== null)
        {
            numbers = numbers === NOTHING.numbers ? {} : numbers;
            numbers[at] = number;
        }
        if (dword !== null)
        {
            dwords = dwords === NOTHING.dwords ? {} : dwords;
            dwords[at] = dword;
        }
        at += words;
    }
    /** @type {Shape} */
    const shape = { argBytes: at * 4, quadwords, floats, structs, addresses, sizes, numbers,
        dwords };
    if (answersAddress(result))
    {
        shape.returns = 'pointer';
    }
    known.set(sig, Object.freeze(shape));
    return shape;
}

/** Whether a spec names a place among its arguments itself, beside its signature or for one.
 * @param {Record<string, unknown>} spec */
export function placesByHand(spec){
    // Asked of thousands as a process starts: a loop, as `some` would make its function for each.
    for (let i = 0; i < SHAPE_FIELDS.length; i++)
    {
        const field = SHAPE_FIELDS[i];
        if (field !== 'argBytes' && field !== 'returns' && spec[field] !== undefined)
        {
            return true;
        }
    }
    return false;
}

/** @param {Record<string, unknown>} derived @param {Record<string, unknown>} spec */
function applyFields(derived, spec){
    for (let i = 0; i < SHAPE_FIELDS.length; i++)
    {
        const field = SHAPE_FIELDS[i];
        const own = spec[field];
        if (own !== undefined)
        {
            derived[field] = own;
        }
    }
}

/**
 * The signature a spec is declared by: its own, or the one its export's decorated name states.
 *
 * @param {{ sig?: string }} spec @param {{ thiscall?: boolean, name?: string }} [form]
 * @returns {string | undefined}
 */
export const signatureIn = (spec, form)=>spec.sig ?? (form?.name?.startsWith('?')
    ? signatureOfName(form.name, form) ?? undefined : undefined);

/**
 * Whether a spec says what its arguments are, by a signature or field by field, and not only
 * how many bytes they fill.
 *
 * @param {{ sig?: string, argBytes?: number }} spec
 * @param {{ thiscall?: boolean, name?: string }} [form]
 */
export const isDeclared = (spec, form)=>signatureIn(spec, form) !== undefined
    || SHAPE_FIELDS.some(field=>field !== 'argBytes' && field in spec);

/**
 * A spec's call: its `sig`'s declaration, each field a spec names beside it
 * taking that field's place (what a signature cannot say, as a variadic's
 * count). A spec with no `sig` has only what it names.
 *
 * A C++ function's decorated name is a declaration too (`name`, read by
 * `signatureOfName`). A thiscall's `this`, its first dword, is an address.
 *
 * `wholeSizes`: a function whose size may be past 4 GiB (a reservation's, a view's) is handed it
 * whole, as any pointer-sized integer. Any other is handed the largest dword for such a size,
 * which it refuses as it refuses that many bytes.
 *
 * @param {{ sig?: string, wholeSizes?: boolean } & Partial<Shape>} spec
 * @param {{ method?: boolean, thiscall?: boolean, name?: string }} [form]
 * @returns {Partial<Shape>}
 */
export function shapeOf(spec, form){
    const sig = signatureIn(spec, form);
    /** @type {Partial<Shape>} */
    const derived = sig === undefined ? {} : { ...declarationOf(sig, form) };
    if (form?.thiscall || form?.method)
    {
        // One with no signature, a decorated name or a count, has its `this` all the same.
        derived.addresses = [...new Set([0, ...derived.addresses ?? []])];
    }
    // A spec that says its own bytes, other than its signature's, has arguments the
    // signature does not (a variadic's) or lacks some it has (a comment cut short): what the
    // signature derives past the spec's own dwords is no argument of it.
    if (spec.argBytes !== undefined && derived.argBytes !== undefined
        && spec.argBytes !== derived.argBytes)
    {
        const words = spec.argBytes >>> 2;
        derived.quadwords = derived.quadwords?.filter(at=>at + 1 < words);
        derived.floats = Object.fromEntries(Object.entries(derived.floats ?? {})
            .filter(([at, kind])=>Number(at) + (kind === 'f64' ? 1 : 0) < words));
        derived.structs = Object.fromEntries(Object.entries(derived.structs ?? {})
            .filter(([at, size])=>Number(at) + size <= words));
        derived.addresses = derived.addresses?.filter(at=>at < words);
        derived.sizes = derived.sizes?.filter(at=>at < words);
        derived.numbers = Object.fromEntries(Object.entries(derived.numbers ?? {})
            .filter(([at])=>Number(at) < words));
        derived.dwords = Object.fromEntries(Object.entries(derived.dwords ?? {})
            .filter(([at])=>Number(at) < words));
    }
    applyFields(derived, spec);
    if (spec.wholeSizes && derived.sizes)
    {
        derived.numbers = { ...derived.numbers,
            ...Object.fromEntries(derived.sizes.map(at=>[at, 'uptr'])) };
        derived.sizes = [];
    }
    return derived;
}

/**
 * The bytes of stack a spec's callee pops: its `sig`'s, or the `argBytes` it
 * names. Undefined where it has neither (a site hook).
 *
 * Typed a number, as every table of host functions that declares one is read: a spec that
 * declares neither is a site hook or data, and answers undefined.
 *
 * @param {{ sig?: string, argBytes?: number } | undefined} spec  none: nothing declared
 * @param {{ method?: boolean, thiscall?: boolean, name?: string }} [form]
 */
export const argBytesOf = (spec, form)=>{
    const sig = spec && signatureIn(spec, form);
    const declared = sig === undefined ? undefined
        : stackBytesOf(sig) + (form?.method || form?.thiscall ? 4 : 0);
    return /** @type {number} */ (spec?.argBytes ?? declared);
};

/**
 * A spec made some other way than as an object - by a helper, as another's
 * alias - given its signature. Something that is no spec is refused.
 *
 * @template {object} T
 * @param {string} sig  `RET Name(params)`
 * @param {T} spec
 * @param {number} [noRoom]  its answer for want of memory, where its type does not tell
 * @returns {T & { sig: string }}
 */
export const signed = (sig, spec, noRoom)=>{
    if (spec !== undefined && (typeof spec !== 'object' || spec === null))
    {
        throw new TypeError(`signed: ${sig} is given ${typeof spec}, not a spec`);
    }
    // An absent spec stays absent (a library that has not the function).
    return /** @type {T & { sig: string }} */ (spec === undefined ? undefined
        : { ...spec, sig, ...noRoom === undefined ? {} : { noRoom } });
};

/**
 * Every spec a helper makes at once (`...both('PathIsUNC', 4, body)`: the A and
 * the W) given the one signature.
 *
 * @template {Record<string, any>} T
 * @param {string} sig  `RET Name(params)`
 * @param {T} specs
 * @returns {T}
 */
export const signedAll = (sig, specs)=>/** @type {T} */ (Object.fromEntries(
    Object.entries(specs).map(([name, spec])=>[name, signed(sig, spec)])));
