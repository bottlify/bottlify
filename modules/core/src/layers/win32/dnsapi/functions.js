/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * dnsapi.dll: the DNS client. A name is asked of the network's resolver, the one the sockets'
 * lookups ask, which answers IPv4 addresses and nothing else; a literal address and this
 * machine's own names are answered here. An answer is kept a while, as the client service
 * keeps it for every program, and `DnsGetCacheDataTable` lists what is kept.
 */

import { paired } from '../common/text.js';
import { DNS_ERROR_NON_RFC_NAME, DnsNameDomain, nameKey, validateName } from './names.js';
import { isThisMachine } from '../wsock32/names.js';
import { parseIpv4Text, parseIpv6Text } from '../wsock32/inet.js';
import { INADDR_LOOPBACK } from '../wsock32/constants.js';
import { struct, union } from '../../../system/layout.js';
import { bufferPort } from '../../../system/port.js';
import { utf8 } from '../../../system/text.js';

const ERROR_OUTOFMEMORY = 14;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_MORE_DATA = 234;
const DNS_ERROR_RCODE_NAME_ERROR = 9003;
const DNS_ERROR_RCODE_NOT_IMPLEMENTED = 9004;
const DNS_INFO_NO_RECORDS = 9501;
const DNS_ERROR_RECORD_DOES_NOT_EXIST = 9701;
const DNS_ERROR_NO_DNS_SERVERS = 9852;

const DNS_TYPE_A = 1;
const DNS_TYPE_AAAA = 28;
const DNS_QUERY_BYPASS_CACHE = 0x8;
const DNS_QUERY_NO_WIRE_QUERY = 0x10;
const DNS_QUERY_NO_LOCAL_NAME = 0x20;
const DNS_QUERY_WIRE_ONLY = 0x100;
const DNS_QUERY_RETURN_MESSAGE = 0x200;
const DNS_CONFIG_FLAG_ALLOC = 1;
/** DNS_CONFIG_TYPE: three texts of each name, W, A and UTF-8, and the lists of servers. */
const CONFIG_NAMES = new Map([[0, 'domain'], [3, 'domain'], [12, 'host'], [15, 'host']]);
const DnsConfigDnsServerList = 6;
const DnsConfigDnsServersUnspec = 4144;
const DnsConfigDnsServersIpv6 = 4146;
/** DNS_FREE_TYPE: a block alone, or a list of records from this one on. */
const DnsFreeRecordList = 1;
/** DNS_RECORD_FLAGS: the section in the low two bits, the charset from bit 3, and what Windows
 * has in its reserved ones. */
const DnsSectionAnswer = 1;
const CHARSET_SHIFT = 3;
const FLAGS_RESERVED = 0x2000;
/** The seconds a literal address is good for, a week, and an answer of the resolver, which
 * says none of its own (`roadmap/decisions.md` A323). */
const LITERAL_TTL = 604_800;
const RESOLVED_TTL = 60;

/** windns.h's DNS_TKEY_DATA, the widest of a record's data. */
const TKEY_DATA = struct([['pNameAlgorithm', 'ptr'], ['pAlgorithmPacket', 'ptr'], ['pKey', 'ptr'],
    ['pOtherData', 'ptr'], ['dwCreateTime', 'u32'], ['dwExpireTime', 'u32'], ['wMode', 'u16'],
    ['wError', 'u16'], ['wKeyLength', 'u16'], ['wOtherLength', 'u16'], ['cAlgNameLength', 'u8'],
    ['bPacketPointers', 'i32']]);
/** windns.h's DNS_RECORD, its data an address or the widest there is. */
export const DNS_RECORD = struct([['pNext', 'ptr'], ['pName', 'ptr'], ['wType', 'u16'],
    ['wDataLength', 'u16'], ['Flags', 'u32'], ['dwTtl', 'u32'], ['dwReserved', 'u32'],
    ['Data', union([['Address', 'u8', 16], ['TKEY', TKEY_DATA]])]]);
/** DNS_CACHE_ENTRY, which windns.h does not have and `ipconfig /displaydns` reads. */
export const DNS_CACHE_ENTRY = struct([['Next', 'ptr'], ['Name', 'ptr'], ['Type', 'u16'],
    ['DataLength', 'u16'], ['Flags', 'u32']]);

/** An address as it lies in a record. @param {number} address  host order */
const addressBytes = address=>Uint8Array.of(address >>> 24, address >>> 16, address >>> 8, address);

/**
 * @typedef {{ status: number, addresses?: Uint8Array[], ttl?: number, section?: number }} Answer
 * @typedef {import('../common/text.js').Text} Text
 * @typedef {Pick<Text, 'optional' | 'encode'> & { charset: number }} Written
 *     a text of the call's width, and what a record says of it (DNS_CHARSET)
 */

/**
 * @param {{ guest: import('../common/guest.js').Guest, hostName: string,
 *     resolve: (name: string) => Promise<number[]> | null, now: () => number,
 *     allocate: (bytes: number) => number, free: (address: number) => void,
 *     divergence?: (api: string, detail: string) => void }} host
 *     `resolve`: null where there is no network; `now` in milliseconds; `allocate` answers
 *     zeroed memory, or 0
 */
export function createDnsapiFunctions(host){
    const { guest } = host;
    const { pointerSize } = guest;
    const RECORD = DNS_RECORD.at(pointerSize);
    const ENTRY = DNS_CACHE_ENTRY.at(pointerSize);

    /** @type {Written} */
    const wide = { ...guest.W, charset: 1 };
    /** @type {Written} */
    const utf8Text = { charset: 2,
        optional: address=>(address === 0 ? null
            : utf8.decode(guest.view(address, guest.A.span(address)))),
        encode: (text, terminated = false)=>utf8.encode(terminated ? `${text}\0` : text) };
    /** @type {Written} */
    const ansi = { ...guest.A, charset: 3 };
    /** The three in the order DNS_CONFIG_TYPE has them. */
    const WRITTEN = [wide, ansi, utf8Text];

    /** What this library handed out, so that it frees nothing else. @type {Set<number>} */
    const made = new Set();
    /** @param {Uint8Array} bytes @param {(address: number) => void} [placed]  before it is written */
    const hand = (bytes, placed = ()=>{})=>{
        const address = host.allocate(bytes.length);
        if (address !== 0)
        {
            made.add(address);
            placed(address);
            guest.setBytes(address, bytes);
        }
        return address;
    };
    /** @param {number} address */
    const release = address=>{
        if (made.delete(address))
        {
            host.free(address);
        }
    };

    /** What was resolved, by name. @type {Map<string, { name: string, addresses: Uint8Array[],
     *     until: number }>} */
    const cache = new Map();
    /** @param {string} name */
    const cached = name=>{
        const kept = cache.get(nameKey(name));
        if (kept && kept.until <= host.now())
        {
            cache.delete(nameKey(name));
            return undefined;
        }
        return kept;
    };

    /**
     * The answer to a question, at once where nobody need be asked.
     *
     * @param {string} name @param {number} type @param {number} options
     * @returns {Answer | Promise<Answer>}
     */
    const ask = (name, type, options)=>{
        const four = parseIpv4Text(name);
        const literal = four ?? parseIpv6Text(name);
        if (literal)
        {
            // A name of numbers alone is in no zone.
            return type === (four ? DNS_TYPE_A : DNS_TYPE_AAAA)
                ? { status: 0, addresses: [literal], ttl: LITERAL_TTL, section: 0 }
                : { status: DNS_ERROR_RCODE_NAME_ERROR };
        }
        const wrong = validateName(name, DnsNameDomain);
        if (wrong !== 0 && wrong !== DNS_ERROR_NON_RFC_NAME)
        {
            return { status: wrong };
        }
        const wireOnly = (options & DNS_QUERY_WIRE_ONLY) !== 0;
        const local = !wireOnly && (options & DNS_QUERY_NO_LOCAL_NAME) === 0;
        if (local && isThisMachine(nameKey(name)))
        {
            return type === DNS_TYPE_A
                ? { status: 0, addresses: [addressBytes(INADDR_LOOPBACK)], ttl: LITERAL_TTL }
                : { status: DNS_INFO_NO_RECORDS };
        }
        if (type !== DNS_TYPE_A)
        {
            host.divergence?.('DnsQuery', `records of type ${type} are not asked for: the network's`
                + ' resolver answers IPv4 addresses alone');
            return { status: DNS_ERROR_RCODE_NOT_IMPLEMENTED };
        }
        const kept = wireOnly || (options & DNS_QUERY_BYPASS_CACHE) !== 0 ? undefined
            : cached(name);
        if (kept)
        {
            return { status: 0, addresses: kept.addresses,
                ttl: Math.ceil((kept.until - host.now()) / 1000) };
        }
        if ((options & DNS_QUERY_NO_WIRE_QUERY) !== 0)
        {
            return { status: DNS_ERROR_RECORD_DOES_NOT_EXIST };
        }
        const asked = host.resolve(nameKey(name));
        if (!asked)
        {
            return { status: DNS_ERROR_NO_DNS_SERVERS };
        }
        return asked.then(found=>{
            if (found.length === 0)
            {
                return { status: DNS_ERROR_RCODE_NAME_ERROR };
            }
            const addresses = found.map(addressBytes);
            // What has run out goes as another comes: a name asked once is asked for no more.
            for (const one of cache.values())
            {
                cached(one.name);
            }
            cache.set(nameKey(name), { name, addresses, until: host.now() + RESOLVED_TTL * 1000 });
            return { status: 0, addresses, ttl: RESOLVED_TTL };
        });
    };

    /**
     * The records of an answer, a block each with its name after it; the first, or 0 where
     * there is no memory for them all.
     *
     * @param {string} name @param {number} type @param {Answer} answer @param {Written} text
     */
    const writeRecords = (name, type, { addresses = [], ttl = 0, section = DnsSectionAnswer },
        text)=>
    {
        const nameBytes = text.encode(name, true);
        let next = 0;
        for (let index = addresses.length - 1; index >= 0; index--)
        {
            const address = addresses[index];
            const record = new Uint8Array(RECORD.SIZE + nameBytes.length);
            const port = bufferPort(record, pointerSize);
            port.setPtr(RECORD.pNext, next);
            port.set16(RECORD.wType, type);
            port.set16(RECORD.wDataLength, address.length);
            port.set32(RECORD.Flags, FLAGS_RESERVED | text.charset << CHARSET_SHIFT | section);
            port.set32(RECORD.dwTtl, ttl);
            record.set(address, RECORD.Data);
            record.set(nameBytes, RECORD.SIZE);
            const at = hand(record, own=>port.setPtr(RECORD.pName, own + RECORD.SIZE));
            if (at === 0)
            {
                freeRecords(next);
                return 0;
            }
            next = at;
        }
        return next;
    };

    /** A list of records from `record` on. @param {number} record */
    const freeRecords = record=>{
        for (let at = record; made.has(at);)
        {
            const next = guest.ptr(at + RECORD.pNext);
            release(at);
            at = next;
        }
    };

    /** @param {number[]} args @param {Written} text */
    const query = ([namePointer, type, options, servers, results, message], text)=>{
        const name = text.optional(namePointer);
        if (name === null || results === 0)
        {
            return ERROR_INVALID_PARAMETER;
        }
        guest.setPtr(results, 0);
        if (servers !== 0)
        {
            host.divergence?.('DnsQuery',
                'the servers named are not asked, the network\'s resolver is');
        }
        if (message !== 0 && (options & DNS_QUERY_RETURN_MESSAGE) !== 0)
        {
            guest.setPtr(message, 0);
            host.divergence?.('DnsQuery',
                'the server\'s message is not handed out, only its records');
        }
        /** @param {Answer} answer */
        const reply = answer=>{
            if (answer.status !== 0)
            {
                return answer.status;
            }
            const first = writeRecords(name, type & 0xffff, answer, text);
            guest.setPtr(results, first);
            return first === 0 ? ERROR_OUTOFMEMORY : 0;
        };
        const answer = ask(name, type & 0xffff, options);
        return answer instanceof Promise ? answer.then(reply) : reply(answer);
    };

    /** @param {number[]} args */
    const free = ([address, how])=>{
        if (how === DnsFreeRecordList)
        {
            freeRecords(address);
        }
        else
        {
            release(address);
        }
        return 0;
    };

    /** @param {number[]} args @param {Written} text */
    const flushOne = ([namePointer], text)=>{
        const name = text.optional(namePointer);
        cache.delete(nameKey(name ?? ''));
        return name === null ? 0 : 1;
    };

    /** @param {number[]} args @param {Written} text */
    const validate = ([namePointer, format], text)=>
        validateName(text.optional(namePointer), format);

    const QUERY = '(PCTSTR pszName, WORD wType, DWORD Options, PVOID pExtra, '
        + 'PVOID *ppQueryResults, PVOID *pReserved)';
    const VALIDATE = '(PCTSTR pszName, DWORD Format)';
    /** Windows' third width of a name, UTF-8, beside the pair's two. @param {string} types */
    const utf8Types = types=>types.replace('PCTSTR', 'PCSTR');

    return {
        ...paired(/** @type {any} */ ({ A: ansi, W: wide }), {
            DnsQuery_: { text: true, sig: `DNS_STATUS DnsQuery_${QUERY}`,
                handler: /** @type {any} */ (query) },
            DnsFlushResolverCacheEntry_: { text: true,
                sig: 'BOOL DnsFlushResolverCacheEntry_(PCTSTR pszName)',
                handler: /** @type {any} */ (flushOne) },
            DnsValidateName_: { text: true, sig: `DNS_STATUS DnsValidateName_${VALIDATE}`,
                handler: /** @type {any} */ (validate) },
            /** Whether two names are the same; two that are not there are. */
            DnsNameCompare_: { text: true,
                sig: 'BOOL DnsNameCompare_(PCTSTR pName1, PCTSTR pName2)',
                handler: ([one, other], text)=>{
                    const [first, second] = [text.optional(one), text.optional(other)];
                    return Number(first === null || second === null ? first === second
                        : nameKey(first) === nameKey(second));
                } },
        }),
        DnsQuery_UTF8: { sig: `DNS_STATUS DnsQuery_UTF8${utf8Types(QUERY)}`,
            handler: (/** @type {number[]} */ args)=>query(args, utf8Text) },
        DnsFlushResolverCacheEntry_UTF8: {
            sig: 'BOOL DnsFlushResolverCacheEntry_UTF8(PCSTR pszName)',
            handler: (/** @type {number[]} */ args)=>flushOne(args, utf8Text) },
        DnsValidateName_UTF8: { sig: `DNS_STATUS DnsValidateName_UTF8${utf8Types(VALIDATE)}`,
            handler: (/** @type {number[]} */ args)=>validate(args, utf8Text) },

        DnsFree: { sig: 'void DnsFree(PVOID pData, DWORD FreeType)', handler: free },
        DnsRecordListFree: { sig: 'void DnsRecordListFree(PVOID pRecordList, DWORD FreeType)',
            handler: free },

        DnsFlushResolverCache: { sig: 'BOOL DnsFlushResolverCache(void)',
            handler: ()=>{
                cache.clear();
                return 1;
            } },

        /**
         * What is kept, an entry a name. Each entry and each name is a block of its own,
         * freed by DnsFree one at a time, as the programs that list a cache do.
         */
        DnsGetCacheDataTable: { sig: 'BOOL DnsGetCacheDataTable(PVOID *ppEntry)',
            /** @param {number[]} args */
            handler: ([out])=>{
                if (out === 0)
                {
                    return 0;
                }
                let next = 0;
                // The last resolved is the first of the list.
                for (const { name } of [...cache.values()].filter(one=>cached(one.name)))
                {
                    const entry = new Uint8Array(ENTRY.SIZE);
                    const port = bufferPort(entry, pointerSize);
                    port.setPtr(ENTRY.Next, next);
                    port.setPtr(ENTRY.Name, hand(wide.encode(name, true)));
                    port.set16(ENTRY.Type, DNS_TYPE_A);
                    port.set16(ENTRY.DataLength, 4);
                    next = hand(entry);
                }
                guest.setPtr(out, next);
                return Number(next !== 0);
            } },

        /**
         * The machine's names and its servers, of which it has none to name: the network's
         * resolver has no address here, as the adapter's list says (GetAdaptersAddresses).
         */
        DnsQueryConfig: {
            sig: 'DNS_STATUS DnsQueryConfig(DWORD Config, DWORD Flag, PCWSTR pwsAdapterName, '
                + 'PVOID pReserved, PVOID pBuffer, PDWORD pBufLen)',
            /** @param {number[]} args */
            handler: ([config, flag, , , buffer, size])=>{
                if (config === DnsConfigDnsServerList || (config >= DnsConfigDnsServersUnspec
                    && config <= DnsConfigDnsServersIpv6))
                {
                    return DNS_ERROR_NO_DNS_SERVERS;
                }
                const kind = CONFIG_NAMES.get(config - config % 3);
                if (kind === undefined || size === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const name = WRITTEN[config % 3].encode(kind === 'host' ? host.hostName : '', true);
                const room = guest.u32(size);
                guest.set32(size, name.length);
                if (buffer === 0)
                {
                    return 0;
                }
                if ((flag & DNS_CONFIG_FLAG_ALLOC) !== 0)
                {
                    // The caller's to free, by LocalFree.
                    const block = host.allocate(name.length);
                    if (block === 0)
                    {
                        return ERROR_OUTOFMEMORY;
                    }
                    guest.setBytes(block, name);
                    guest.setPtr(buffer, block);
                    return 0;
                }
                if (room < name.length)
                {
                    return ERROR_MORE_DATA;
                }
                guest.setBytes(buffer, name);
                return 0;
            },
        },
    };
}
