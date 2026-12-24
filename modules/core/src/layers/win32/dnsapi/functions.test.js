/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The answers are what Wine's dnsapi tests (name, query, cache) have of Windows. */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DNS_CACHE_ENTRY, DNS_RECORD, createDnsapiFunctions } from './functions.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { utf16z } from '../common/utf16.js';

const [ANSWER, NAME, OTHER, SIZE] = [0x10, 0x100, 0x400, 0x20];
const [A, MX, AAAA, SRV] = [1, 15, 28, 33];
const [RECORDS, FLAT] = [1, 0];
const ascii = (/** @type {string} */ text)=>Buffer.from(`${text}\0`, 'latin1');

/**
 * @param {4 | 8} [pointerSize]
 * @param {Record<string, number[]> | null} [zone]  what the resolver has; null for no network
 */
function setup(pointerSize = 4, zone = {}){
    const memory = new Uint8Array(0x8000);
    const guest = guestOver(memory, pointerSize);
    const said = /** @type {string[]} */ ([]);
    const asked = /** @type {string[]} */ ([]);
    const live = new Set();
    const state = { now: 1000, next: 0x1000, room: Infinity };
    const fns = /** @type {Record<string, { handler: (args: number[]) => any, sig: string }>} */ (
        createDnsapiFunctions({
            guest, hostName: 'bottlify', now: ()=>state.now,
            resolve: name=>{
                asked.push(name);
                return zone && Promise.resolve(zone[name] ?? []);
            },
            allocate: bytes=>{
                if (live.size >= state.room)
                {
                    return 0;
                }
                const at = state.next;
                state.next += bytes + 15 & ~15;
                live.add(at);
                return at;
            },
            free: address=>assert.ok(live.delete(address), 'a block of ours, freed once'),
            divergence: (_api, detail)=>said.push(detail),
        }));
    const R = DNS_RECORD.at(pointerSize);
    /** The records from the first on. @param {'A' | 'W' | 'UTF8'} [width] */
    const records = (width = 'W')=>{
        const out = [];
        for (let at = guest.ptr(ANSWER); at !== 0; at = guest.ptr(at + R.pNext))
        {
            const name = guest.ptr(at + R.pName);
            const length = guest.u16(at + R.wDataLength);
            out.push({ name: width === 'W' ? guest.W.read(name) : guest.A.read(name),
                type: guest.u16(at + R.wType), flags: guest.u32(at + R.Flags),
                ttl: guest.u32(at + R.dwTtl),
                data: [...guest.snapshot(at + R.Data, length)] });
        }
        return out;
    };
    /** @param {string} name @param {number} [type] @param {number} [options] */
    const query = (name, type = A, options = 0)=>{
        guest.setBytes(NAME, utf16z(name));
        guest.setPtr(ANSWER, 0xdead);
        return fns.DnsQuery_W.handler([NAME, type, options, 0, ANSWER, 0]);
    };
    return { fns, guest, said, asked, live, state, records, query };
}

testAtWidths('a literal address is its own record, for a week', async pointerSize=>{
    const { fns, guest, records, query, live, asked } = setup(pointerSize);
    assert.equal(query('192.168.111.11'), 0);
    // Flags: section 0, DnsCharSetUnicode, 0x20 reserved.
    assert.deepEqual(records(), [{ name: '192.168.111.11', type: A, flags: 0x2008, ttl: 604800,
        data: [192, 168, 111, 11] }]);
    fns.DnsRecordListFree.handler([guest.ptr(ANSWER), RECORDS]);
    assert.equal(query('2001:db8:3333:4444:5555:6666:7777:8888', AAAA), 0);
    assert.deepEqual(records()[0].data, [0x20, 1, 0x0d, 0xb8, 0x33, 0x33, 0x44, 0x44, 0x55, 0x55,
        0x66, 0x66, 0x77, 0x77, 0x88, 0x88]);
    fns.DnsFree.handler([guest.ptr(ANSWER), RECORDS]);
    assert.equal(live.size, 0);
    assert.equal(query('192.168.111.11', AAAA), 9003, 'no zone has a name of numbers');
    assert.deepEqual(asked, []);
});

test('DNS_RECORD is windns.h\'s at each width', ()=>{
    const [four, eight] = [DNS_RECORD.at(4), DNS_RECORD.at(8)];
    assert.deepEqual([four.pName, four.wType, four.Flags, four.dwTtl, four.Data, four.SIZE],
        [4, 8, 12, 16, 24, 64]);
    assert.deepEqual([eight.pName, eight.wType, eight.Flags, eight.dwTtl, eight.Data, eight.SIZE],
        [8, 16, 20, 24, 32, 88]);
});

testAtWidths('a name is asked of the resolver, a record an address, freed as one list',
    async pointerSize=>{
        const { fns, guest, records, query, live, asked } = setup(pointerSize,
            { 'example.org': [0x01020304, 0xfffefdfc] });
        assert.equal(await query('Example.org.'), 0);
        assert.deepEqual(asked, ['example.org']);
        assert.deepEqual(records(), [[1, 2, 3, 4], [255, 254, 253, 252]].map(data=>(
            { name: 'Example.org.', type: A, flags: 0x2009, ttl: 60, data })));
        const second = guest.ptr(guest.ptr(ANSWER) + DNS_RECORD.at(pointerSize).pNext);
        fns.DnsFree.handler([guest.ptr(ANSWER), RECORDS]);
        assert.equal(live.size, 0);
        fns.DnsFree.handler([second, RECORDS]);
        fns.DnsFree.handler([0x7000, FLAT]);
    });

test('the three widths of a name are one query, each answered in its own', async()=>{
    const { fns, guest, records } = setup(4, { 'b\u00fccher.example': [0x01010101] });
    const utf8 = Buffer.from('b\u00fccher.example\0', 'utf8');
    for (const [width, bytes, charset] of /** @type {const} */ ([
        ['A', ascii('b\u00fccher.example'), 3], ['UTF8', utf8, 2],
        ['W', utf16z('b\u00fccher.example'), 1]]))
    {
        guest.setBytes(NAME, bytes);
        assert.equal(await fns[`DnsQuery_${width}`].handler([NAME, A, 0, 0, ANSWER, 0]), 0, width);
        const name = guest.ptr(guest.ptr(ANSWER) + DNS_RECORD.at(4).pName);
        assert.deepEqual([...guest.snapshot(name, bytes.length)], [...bytes], width);
        assert.equal(records(width)[0].flags >>> 3 & 3, charset, width);
    }
});

test('what cannot be answered has its own code, and no record', async()=>{
    const { fns, guest, query, said, asked } = setup(4, {});
    assert.equal(await query('nobody.example'), 9003, 'DNS_ERROR_RCODE_NAME_ERROR');
    assert.equal(guest.ptr(ANSWER), 0, 'the answer is set to none');
    for (const name of [' 192.168.111.11', '192.168.111.11 '])
    {
        assert.equal(query(name), 9560, 'DNS_ERROR_INVALID_NAME_CHAR');
    }
    assert.equal(query('', SRV), 123, 'ERROR_INVALID_NAME');
    assert.deepEqual([said, asked], [[], ['nobody.example']]);
    // Not "no such name": there may well be one.
    assert.equal(query('_ldap._tcp.example.org', SRV), 9004, 'DNS_ERROR_RCODE_NOT_IMPLEMENTED');
    assert.equal(query('example.org', MX), 9004);
    assert.equal(said.length, 2);
    assert.match(said[0], /type 33/);
    assert.equal(fns.DnsQuery_W.handler([0, A, 0, 0, ANSWER, 0]), 87);
    assert.equal(fns.DnsQuery_W.handler([NAME, A, 0, 0, 0, 0]), 87);
    assert.equal(setup(4, null).query('example.org'), 9852, 'DNS_ERROR_NO_DNS_SERVERS');
});

test('the servers and the message a program asks for beside the records are said', async()=>{
    const { fns, guest, said } = setup(4, { 'example.org': [0x01010101] });
    guest.setBytes(NAME, ascii('example.org'));
    guest.setPtr(OTHER, 0xdead);
    assert.equal(await fns.DnsQuery_A.handler([NAME, A, 0x200, 0x300, ANSWER, OTHER]), 0);
    assert.equal(guest.ptr(OTHER), 0);
    assert.deepEqual(said.map(one=>/servers|message/.exec(one)?.[0]), ['servers', 'message']);
});

test('this machine is found by its names, in any case, without a resolver', ()=>{
    const { records, query, asked } = setup();
    for (const name of ['bottlify', 'LocalHost'])
    {
        assert.equal(query(name), 0);
        assert.deepEqual(records().map(one=>[one.name, one.data]), [[name, [127, 0, 0, 1]]]);
    }
    assert.equal(query('localhost', AAAA), 9501, 'DNS_INFO_NO_RECORDS: it is IPv4 alone');
    assert.deepEqual(asked, []);
});

testAtWidths('an answer is kept a minute, listed, and let go of when asked', async pointerSize=>{
    const { fns, guest, query, asked, state, records, live } = setup(pointerSize,
        { 'one.example': [1], 'two.example': [2] });
    const E = DNS_CACHE_ENTRY.at(pointerSize);
    /** The names listed, each block let go of alone as `ipconfig` does. */
    const listed = ()=>{
        const names = [];
        const there = fns.DnsGetCacheDataTable.handler([ANSWER]);
        for (let at = guest.ptr(ANSWER); at !== 0;)
        {
            const [name, next] = [guest.ptr(at + E.Name), guest.ptr(at + E.Next)];
            names.push(guest.W.read(name));
            assert.equal(guest.u16(at + E.Type), A);
            fns.DnsFree.handler([name, FLAT]);
            fns.DnsFree.handler([at, FLAT]);
            at = next;
        }
        assert.equal(there, Number(names.length > 0));
        return names.sort();
    };
    assert.equal(fns.DnsGetCacheDataTable.handler([0]), 0);
    assert.equal(query('one.example', A, 0x10), 9701, 'only what is kept, and nothing is');
    await query('one.example');
    await query('two.example');
    fns.DnsFree.handler([guest.ptr(ANSWER), RECORDS]);
    state.now += 20_000;
    assert.equal(query('ONE.example', A, 0x10), 0);
    assert.equal(records()[0].ttl, 40, 'what is left of it');
    assert.equal(asked.length, 2);
    await query('one.example', A, 0x8);
    assert.equal(asked.length, 3, 'DNS_QUERY_BYPASS_CACHE asks');
    const before = live.size;
    assert.deepEqual(listed(), ['one.example', 'two.example']);
    assert.equal(live.size, before);

    guest.setBytes(NAME, ascii('Two.example'));
    assert.equal(fns.DnsFlushResolverCacheEntry_A.handler([NAME]), 1);
    assert.deepEqual(listed(), ['one.example']);
    assert.equal(fns.DnsFlushResolverCacheEntry_A.handler([0]), 0);
    state.now += 60_000;
    assert.deepEqual(listed(), [], 'its minute is over');
    await query('one.example');
    assert.equal(fns.DnsFlushResolverCache.handler([]), 1);
    assert.deepEqual(listed(), []);
});

test('no memory for all the records is no records', async()=>{
    const { guest, query, state, live } = setup(4, { 'example.org': [1, 2, 3] });
    state.room = 2;
    assert.equal(await query('example.org'), 14, 'ERROR_OUTOFMEMORY');
    assert.deepEqual([guest.ptr(ANSWER), live.size], [0, 0]);
});

testAtWidths('the configuration has the machine\'s name and no server', pointerSize=>{
    const { fns, guest, live } = setup(pointerSize);
    /** @param {number} config @param {number} room @param {number} [flag] */
    const ask = (config, room, flag = 0)=>{
        guest.set32(SIZE, room);
        return [fns.DnsQueryConfig.handler([config, flag, 0, 0, OTHER, SIZE]), guest.u32(SIZE)];
    };
    assert.deepEqual(ask(12, 100), [0, 18]);
    assert.equal(guest.W.read(OTHER), 'bottlify');
    assert.deepEqual(ask(13, 9), [0, 9], 'DnsConfigHostName_A');
    assert.equal(guest.A.read(OTHER), 'bottlify');
    assert.deepEqual(ask(13, 8), [234, 9], 'ERROR_MORE_DATA');
    assert.deepEqual(ask(0, 100), [0, 2], 'in no domain');
    assert.equal(fns.DnsQueryConfig.handler([14, 0, 0, 0, 0, SIZE]), 0, 'its size alone');
    assert.equal(guest.u32(SIZE), 9);
    assert.equal(ask(14, 0, 1)[0], 0, 'DNS_CONFIG_FLAG_ALLOC');
    assert.equal(guest.A.read(guest.ptr(OTHER)), 'bottlify');
    assert.equal(live.size, 1, 'the caller\'s to free');
    assert.deepEqual([6, 4144, 4145, 4146].map(config=>ask(config, 100)[0]), Array(4).fill(9852));
    assert.equal(ask(8, 100)[0], 87);
});

const [DOMAIN, LABEL, HOST, HOST_LABEL, WILDCARD, SERVICE] = [0, 1, 2, 3, 4, 5];
const [BAD, ODD, CHAR] = [123, 9556, 9560];
const LONG = 'a'.repeat(64);
const WHOLE = Array(4).fill('a'.repeat(63)).join('.');

test('a name is well formed by the format it is asked in', ()=>{
    const { fns, guest } = setup();
    /** @type {[string, number, number][]} */
    const table = [
        ...[DOMAIN, HOST].flatMap(format=>/** @type {[string, number][]} */ ([['', BAD], ['.', 0],
            ['..', BAD], ['.a', BAD], ['a.', 0], ['a..', BAD], [LONG, BAD], [WHOLE, BAD],
            ['a.?', CHAR], ['a.*', CHAR], ['a ', CHAR], ['a._b', ODD], ['123', 0],
            ['123.456', 0], ['a.b', 0]]).map(([name, answer])=>
            /** @type {[string, number, number]} */ ([name, format, answer]))),
        ...[LABEL, HOST_LABEL].flatMap(format=>/** @type {[string, number][]} */ ([['', BAD],
            ['.', BAD], ['..', BAD], ['.c', BAD], ['c.', BAD], ['c..', BAD], [LONG, BAD],
            ['?', CHAR], ['*', CHAR], ['c ', CHAR], ['_c', ODD], ['456', 0], ['456.789', BAD],
            ['c.d', BAD]]).map(([name, answer])=>
            /** @type {[string, number, number]} */ ([name, format, answer]))),
        ...['', '.', '..', '.j', 'j.', 'j..', LONG, WHOLE, '?', 'i ', '_i', '123', '123.456',
            'i.j', 'i.*'].map(name=>/** @type {[string, number, number]} */ ([name, WILDCARD, BAD])),
        ['*', WILDCARD, 0], ['*j', WILDCARD, CHAR], ['*.j', WILDCARD, 0],
        ...['', '.', '..', '.k', 'k.', 'k..', LONG, WHOLE, '?', 'k ', '123', '123.456', 'k.l',
            'k._l'].map(name=>/** @type {[string, number, number]} */ ([name, SERVICE, BAD])),
        ['_k', SERVICE, 0], ['_', SERVICE, ODD], ['_k.l', SERVICE, 0],
        ['_ldap._tcp.example', SERVICE, 0],
    ];
    for (const [name, format, answer] of table)
    {
        guest.setBytes(NAME, ascii(name));
        assert.equal(fns.DnsValidateName_A.handler([NAME, format]), answer, `'${name}' ${format}`);
        guest.setBytes(NAME, utf16z(name));
        assert.equal(fns.DnsValidateName_W.handler([NAME, format]), answer, `'${name}' ${format}`);
    }
    assert.equal(fns.DnsValidateName_A.handler([0, DOMAIN]), BAD);
});

test('two names are the same in any case, the full stops at their end aside', ()=>{
    const { fns, guest } = setup();
    /** @param {string | null} one @param {string | null} other */
    const same = (one, other)=>{
        const at = [one, other].map((name, index)=>{
            guest.setBytes([NAME, OTHER][index], ascii(name ?? ''));
            return name === null ? 0 : [NAME, OTHER][index];
        });
        return fns.DnsNameCompare_A.handler(at);
    };
    for (const [one, other] of [[null, null], ['', ''], ['.', ''], ['', '.'], ['.', '..'],
        ['a', 'A'], ['a.b', 'A.B'], ['a.b.', 'a.b.'], ['a.b..', 'a.b..']])
    {
        assert.equal(same(one, other), 1, `${one} ${other}`);
    }
    for (const [one, other] of [['', null], [null, ''], ['a', 'B'], ['a.b', 'B.A'],
        ['a.b', 'a.a'], ['a.b..', 'b.a.'], ['a.b', 'b.a.']])
    {
        assert.equal(same(one, other), 0, `${one} ${other}`);
    }
});
