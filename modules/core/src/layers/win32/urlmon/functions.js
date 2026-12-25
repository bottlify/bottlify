/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeAddress } from '../common/pointers.js';

/**
 * urlmon - the URL moniker library Internet Explorer ships with the system.
 *
 * A program that embeds a browser of its own, or fetches over HTTP with the
 * system's identity, links ObtainUserAgentString to learn what Internet
 * Explorer calls itself; WPF asks FindMimeFromData the type of a resource it
 * loads. A library that does not load fails the whole module
 * that imports it, whatever else the module does. The string is the one the
 * Windows being run ships its Internet Explorer with, as Microsoft documents
 * each version's (Understanding User-Agent Strings).
 */

const S_OK = 0;
const S_FALSE = 1;
const E_FAIL = 0x80004005;

/** INTERNETFEATURELIST's FEATURE_ENTRY_COUNT, as IE 8 on Windows 7 has it. */
const FEATURE_ENTRY_COUNT = 28;
const FEATURE_OBJECT_CACHING = 0;
/** SET_FEATURE_ON_THREAD through SET_FEATURE_ON_THREAD_RESTRICTED. */
const SET_FEATURE_ALL = 0xff;
const SET_FEATURE_ON_PROCESS = 0x2;
const SET_FEATURE_IN_REGISTRY = 0x4;
const E_INVALIDARG = 0x80070057;
const E_OUTOFMEMORY = 0x8007000e;

/** How many bytes of the data FindMimeFromData looks at, as urlmon does. */
/** INTERNET_MAX_URL_LENGTH characters, in bytes. */
const URL_BYTES = 2084 * 2;
const SNIFFED = 256;

/**
 * The types FindMimeFromData knows by their data, in the order it tries
 * them, with the names urlmon gives them (MIME Type Detection in Internet
 * Explorer): a signature at the start, or a test of the bytes.
 *
 * @type {ReadonlyArray<readonly [string, (text: string) => boolean]>}
 */
const SNIFFERS = Object.freeze([
    ['text/html', text=>/<(html|head|title|body|script|table|a\s+href|pre|img|plaintext)\b/i
        .test(text)],
    ['text/xml', text=>/^\s*<\?xml\b/.test(text)],
    ['text/richtext', text=>text.startsWith('{\\rtf')],
    ['image/gif', text=>text.startsWith('GIF87a') || text.startsWith('GIF89a')],
    ['image/pjpeg', text=>text.startsWith('\xff\xd8')],
    ['image/tiff', text=>text.startsWith('II*\0') || text.startsWith('MM\0*')],
    ['image/x-png', text=>text.startsWith('\x89PNG\r\n\x1a\n')],
    ['image/bmp', text=>text.startsWith('BM') && text.length >= 14],
    ['video/avi', text=>text.startsWith('RIFF') && text.startsWith('AVI ', 8)],
    ['audio/wav', text=>text.startsWith('RIFF') && text.startsWith('WAVE', 8)],
    ['application/postscript', text=>text.startsWith('%!')],
    ['application/pdf', text=>text.startsWith('%PDF')],
    ['application/x-zip-compressed', text=>text.startsWith('PK\x03\x04')],
    ['application/x-gzip-compressed', text=>text.startsWith('\x1f\x8b')],
    ['application/java', text=>text.startsWith('\xca\xfe\xba\xbe')],
    ['application/x-msdownload', text=>text.startsWith('MZ')],
]);

// Keep a single character per byte, including the C1 range. Both regular
// expressions and signatures then see the same bounded prefix.
/** @param {string} text */
const signature = text=>SNIFFERS.find(([, matches])=>matches(text))?.[0] ?? null;

/**
 * What urlmon makes of data no signature names: text when every byte is one
 * text carries (printable, or tab, line feed, form feed, carriage return,
 * escape), else a stream of bytes.
 *
 * @param {string} text
 */
function textOrBinary(text){
    for (let index = 0; index < text.length; index++)
    {
        const byte = text.charCodeAt(index);
        if (byte < 0x20 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13 && byte !== 27)
        {
            return 'application/octet-stream';
        }
    }
    return 'text/plain';
}

/** The data's type by its bytes, or null for none known. @param {Uint8Array} bytes */
export function sniffMime(bytes){
    return signature(String.fromCharCode(...bytes));
}

/** The extension of a URL's last path segment, with its dot, or ''. @param {string} url */
export function urlExtension(url){
    const path = url.replace(/[?#].*$/, '');
    const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
    const dot = name.lastIndexOf('.');
    return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

/**
 * What Internet Explorer calls itself on each Windows: the version shipped
 * with it - 6 SP3 on XP, 8 on 7, 11 on 10, which answers with the
 * compatibility token a legacy caller asks for - and 5.01 on 2000.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const USER_AGENTS = Object.freeze({
    win2000: 'Mozilla/4.0 (compatible; MSIE 5.01; Windows NT 5.0)',
    winxp: 'Mozilla/4.0 (compatible; MSIE 6.0; Windows NT 5.1; SV1)',
    win7: 'Mozilla/4.0 (compatible; MSIE 8.0; Windows NT 6.1; Trident/4.0)',
    win10: 'Mozilla/4.0 (compatible; MSIE 7.0; Windows NT 10.0; Trident/7.0)',
});

/**
 * @param {Object} host
 * @param {string} host.windows  the Windows being run, by name (`versions.js`)
 * @param {import('../common/guest.js').Guest} host.guest
 * @param {(bytes: number) => number} [host.allocate]  CoTaskMemAlloc's
 * @param {(extension: string) => string | null} [host.contentType]  the
 *     `Content Type` of HKEY_CLASSES_ROOT's key for an extension
 * @param {(api: string, detail: string) => void} [host.divergence]
 */
export function createUrlmonFunctions(host){
    const { windows, guest, allocate, contentType } = host;
    const agent = USER_AGENTS[windows] ?? USER_AGENTS.winxp;

    /** A string the caller frees with CoTaskMemFree, or 0. @param {string} text */
    const taskString = text=>{
        const at = wholeAddress(allocate?.((text.length + 1) * 2) ?? 0);
        if (at !== 0)
        {
            guest.writeWide(at, text);
        }
        return at;
    };

    /** The Internet features as this process set them; the defaults until then. */
    const features = new Map();
    /** Whether a setting kept beyond what was asked has been said. */
    const said = new Set();
    /** @param {string} what */
    const sayOnce = what=>{
        if (!said.has(what))
        {
            said.add(what);
            host.divergence?.('CoInternetSetFeatureEnabled', what);
        }
    };

    return {
        /**
         * A feature of Internet Explorer's controls turned on or off for the
         * process. One set for a thread, or for a zone's threads, is kept for
         * the whole process (there is one place the controls look), and one
         * asked into the registry is not written there; each is said.
         */
        CoInternetSetFeatureEnabled: {
            sig: 'HRESULT CoInternetSetFeatureEnabled(INTERNETFEATURELIST FeatureEntry, '
                + 'DWORD dwFlags, BOOL fEnable)',
            /** @param {number[]} args */
            handler: ([feature, flags, enable])=>{
                if ((feature >>> 0) >= FEATURE_ENTRY_COUNT || (flags >>> 0) === 0
                    || ((flags >>> 0) & ~SET_FEATURE_ALL) !== 0)
                {
                    return E_INVALIDARG;
                }
                if (((flags >>> 0) & ~SET_FEATURE_ON_PROCESS) & ~SET_FEATURE_IN_REGISTRY)
                {
                    sayOnce('a feature set for a thread is kept for the whole process');
                }
                if (((flags >>> 0) & SET_FEATURE_IN_REGISTRY) !== 0)
                {
                    sayOnce('a feature set in the registry is kept for this process alone');
                }
                features.set(feature >>> 0, (enable >>> 0) !== 0);
                return S_OK;
            },
        },

        /**
         * S_OK when on, S_FALSE when off: as the process set it, else as a
         * process that is not Internet Explorer starts, with object caching
         * on and the rest off.
         */
        CoInternetIsFeatureEnabled: {
            sig: 'HRESULT CoInternetIsFeatureEnabled(INTERNETFEATURELIST FeatureEntry, '
                + 'DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([feature])=>{
                if ((feature >>> 0) >= FEATURE_ENTRY_COUNT)
                {
                    return E_FAIL;
                }
                return (features.get(feature >>> 0) ?? (feature >>> 0) === FEATURE_OBJECT_CACHING)
                    ? S_OK : S_FALSE;
            },
        },

        /**
         * The data's own type when its first bytes name one; else the type
         * the caller proposed; else the one the URL's extension is registered
         * with; else, with data, text or bytes as the data looks. Without
         * data, a URL whose extension is not registered and no proposal is
         * E_FAIL. The answer is the caller's to free with CoTaskMemFree.
         */
        FindMimeFromData: {
            sig: 'HRESULT FindMimeFromData(LPBC pBC, LPCWSTR pwzUrl, LPVOID pBuffer, '
                + 'DWORD cbSize, LPCWSTR pwzMimeProposed, DWORD dwMimeFlags, '
                + 'LPWSTR *ppwzMimeOut, DWORD dwReserved)',
            /** @param {number[]} args */
            handler: ([, url, buffer, size, proposed, , out])=>{
                if (wholeAddress(out) === 0 || (wholeAddress(url) === 0
                    && wholeAddress(buffer) === 0))
                {
                    return E_INVALIDARG;
                }
                guest.setPtr(out, 0);
                const data = buffer !== 0 && (size >>> 0) !== 0
                    ? guest.foldBytes(buffer, Math.min(size >>> 0, SNIFFED),
                        (text, offset, part)=>text + String.fromCharCode(...part), '') : null;
                const offered = proposed !== 0 ? guest.wstr(proposed, URL_BYTES) : '';
                const extension = url !== 0 ? urlExtension(guest.wstr(url, URL_BYTES)) : '';
                const registered = extension ? contentType?.(extension) ?? null : null;
                const found = (data && signature(data)) || offered || registered
                    || (data ? textOrBinary(data) : null);
                if (!found)
                {
                    return E_FAIL;
                }
                const answer = taskString(found);
                if (answer === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.setPtr(out, answer);
                return S_OK;
            },
        },

        /**
         * The string and its terminator into the buffer; one too small is
         * E_OUTOFMEMORY with the size it needs written back.
         */
        ObtainUserAgentString: {
            sig: 'HRESULT ObtainUserAgentString(DWORD dwOption, LPSTR pcszUAOut, DWORD *cbSize)',
            /** @param {number[]} args */
            handler: ([, out, size])=>{
                if (wholeAddress(out) === 0 || wholeAddress(size) === 0)
                {
                    return E_INVALIDARG;
                }
                const needed = agent.length + 1;
                const room = guest.u32(size);
                guest.set32(size, needed);
                if (room < needed)
                {
                    return E_OUTOFMEMORY;
                }
                guest.writeAnsi(out, agent, needed);
                return S_OK;
            },
        },
    };
}
