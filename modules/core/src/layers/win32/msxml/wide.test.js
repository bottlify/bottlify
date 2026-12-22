/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MSXML's DOM with every address past 4 GiB: no method cuts one or takes it for null.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { guestOf, methodsOf, oleEnv, slotOf } from '../ole32/wide-ole.fixture.js';
import { IID, registerMsxmlClasses } from './dom.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */
/** @typedef {(process: any, pointer: number, part: (word: number) => number) => unknown} Before */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;

const DOCUMENT30 = '{F5078F32-C551-11D3-89B9-0000F81FE221}';
const document = (/** @type {WideProcess} */ process)=>{
    const { ole } = oleEnv(process);
    if (!ole.registry.isRegistered(DOCUMENT30))
    {
        registerMsxmlClasses({ guest: guestOf(process), heap: ole.heap, registry: ole.registry,
            vtables: ole.vtables, withFile: ()=>null });
    }
    return ole.publish(ole.registry.create(DOCUMENT30), IID.DOCUMENT2);
};
/** @param {any} process @param {string} text */
const wide = (process, text)=>{
    const at = process.allocateFar(text.length * 2 + 2);
    guestOf(process).writeWide(at, text);
    return at;
};
/** What a method answers through its last argument. */
const from = async(/** @type {any} */ process, /** @type {number} */ on, /** @type {string} */ name,
    /** @type {any[]} */ ...args)=>
{
    const out = process.allocateFar(8);
    assert.equal(await process.call(on, slotOf(process, on, name), [...args, out]) | 0, 0, name);
    return guestOf(process).ptr(out);
};
const loaded = async(/** @type {WideProcess} */ process)=>{
    const made = document(process);
    await from(process, made, 'loadXML', wide(process, '<a b="1">text<c/></a>'));
    return made;
};
const root = async(/** @type {WideProcess} */ process)=>
    from(process, await loaded(process), 'get_documentElement');
/** Something reached from the element. @param {[string, ...any][]} steps */
const past = (...steps)=>async(/** @type {WideProcess} */ process)=>{
    let on = await root(process);
    for (const [name, ...args] of steps)
    {
        on = await from(process, on, name, ...args.map(one=>
            (typeof one === 'string' ? wide(process, one) : one)));
    }
    return on;
};
/** Text in the first argument's memory. @param {string} text @returns {Before} */
const named = text=>(process, _, part)=>guestOf(process).writeWide(part(0), text);
/**
 * The methods the DOM refuses, and those that take a node or name its kind in a VARIANT, which
 * dom.test.js calls: a node is told by its whole address.
 */
const LEFT_OUT = new Set(['GetTypeInfo', 'GetIDsOfNames', 'Invoke', 'get__newEnum',
    'get_implementation', 'get_definition', 'get_namespaces', 'createEntityReference', 'nodeFromID',
    'put_dataType', 'transformNode', 'transformNodeToObject', 'removeQualifiedItem',
    'putref_documentElement', 'insertBefore', 'replaceChild', 'removeChild', 'appendChild',
    'setAttributeNode', 'removeAttributeNode', 'setNamedItem', 'createNode']);
const interfaceOf = async(/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('../ole32/wide-ole.fixture.js').Calls} */ more = {})=>
{
    const one = await methodsOf(processAt(8, PAST_4_GIB), called, make, more);
    return { ...one, only: one.only.filter(name=>!LEFT_OUT.has(name)) };
};
/** A name for the element, attribute or instruction to be made. @type {Record<string, Before>} */
const NAMES = Object.fromEntries(['createElement', 'createAttribute',
    'createProcessingInstruction', 'getElementsByTagName'].map(name=>[name, named('n')]));
const INTERFACES = [
    interfaceOf('IXMLDOMDocument2', loaded, { before: { ...NAMES, selectNodes: named('a'),
        selectSingleNode: named('a'), loadXML: named('<a/>'),
        getProperty: named('SelectionLanguage') }, given: {
        load: [[8, null]] } }),
    interfaceOf('IXMLDOMElement', root, { before: { getAttribute: named('b'),
        getAttributeNode: named('b'), selectNodes: named('c'), selectSingleNode: named('c') } }),
    interfaceOf('IXMLDOMText', past(['get_firstChild'])),
    interfaceOf('IXMLDOMProcessingInstruction', async process=>from(process, await loaded(process),
        'createProcessingInstruction', wide(process, 'n'), 0)),
    interfaceOf('IXMLDOMAttribute', past(['getAttributeNode', 'b'])),
    interfaceOf('IXMLDOMNodeList', past(['get_childNodes'])),
    interfaceOf('IXMLDOMNamedNodeMap', past(['get_attributes']), {
        before: { getNamedItem: named('b'), removeNamedItem: named('b') } }),
    interfaceOf('IXMLDOMParseError', async process=>
        from(process, await loaded(process), 'get_parseError')),
];
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = {
    'IXMLDOMDocument2.cloneNode cloneRoot': 'a document is not cloned, which is said',
};

test('no method of the DOM cuts an address past 4 GiB, or takes one for null', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('a 32-bit program\'s pointers above 2 GiB are its own', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});
