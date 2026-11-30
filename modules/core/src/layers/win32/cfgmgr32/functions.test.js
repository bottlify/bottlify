/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { CR, ROOT_DEVNODE, createCfgmgrFunctions } from './functions.js';
import { argBytesOf } from '../../../system/signature.js';

const make = (/** @type {Record<number, string>} */ strings = {}, /** @type {4 | 8} */ width = 4)=>{
    const memory = new Uint8Array(128).fill(0xcc);
    const guest = guestOver(memory, width);
    Object.entries(strings).forEach(([at, text])=>guest.writeAnsi(Number(at), text));
    const fns = createCfgmgrFunctions({ guest });
    const dword = (/** @type {number} */ at)=>new DataView(memory.buffer).getUint32(at, true);
    return { fns, dword };
};

test('the root is found with no ID or its own, and nothing else is there', ()=>{
    const { fns, dword } = make({ 64: 'htree\\root\\0', 96: 'PCI\\VEN_8086' });
    assert.equal(fns.CM_Locate_DevNodeA.handler([4, 0, 0]), CR.SUCCESS);
    assert.equal(dword(4), ROOT_DEVNODE);
    assert.equal(fns.CM_Locate_DevNodeA.handler([8, 64, 0]), CR.SUCCESS);
    assert.equal(dword(8), ROOT_DEVNODE);
    assert.equal(fns.CM_Locate_DevNodeA.handler([12, 96, 0]), CR.NO_SUCH_DEVNODE);
    assert.equal(dword(12), 0, 'the handle is cleared on a miss');
    assert.equal(fns.CM_Locate_DevNodeA.handler([0, 0, 0]), CR.INVALID_POINTER);
    assert.equal(fns.CM_Locate_DevNodeA.handler([16, 0, 0x100]), CR.INVALID_FLAG);
});

test('a resource walk ends at its first step with "no more"', ()=>{
    const { fns, dword } = make();
    assert.equal(fns.CM_Get_First_Log_Conf.handler([4, ROOT_DEVNODE, 0]), CR.NO_MORE_LOG_CONF);
    assert.equal(dword(4), 0);
    assert.equal(fns.CM_Get_First_Log_Conf.handler([0, ROOT_DEVNODE, 2]), CR.NO_MORE_LOG_CONF);
    assert.equal(fns.CM_Get_First_Log_Conf.handler([4, 77, 0]), CR.INVALID_DEVNODE);
    assert.equal(fns.CM_Get_Next_Res_Des.handler([8, 0, 0, 0, 0]), CR.INVALID_LOG_CONF);
    assert.equal(dword(8), 0);
    assert.equal(fns.CM_Get_Res_Des_Data_Size.handler([12, 5, 0]), CR.INVALID_RES_DES);
    assert.equal(fns.CM_Get_Res_Des_Data.handler([5, 16, 4, 0]), CR.INVALID_RES_DES);
    assert.equal(fns.CM_Get_Res_Des_Data.handler([5, 0, 4, 0]), CR.INVALID_POINTER);
    assert.equal(fns.CM_Free_Log_Conf_Handle.handler(), CR.INVALID_LOG_CONF);
});

test('each entry pops its stdcall arguments', ()=>{
    const { fns } = make();
    const popped = Object.entries(fns).map(([name, fn])=>[name, argBytesOf(fn)]);
    assert.deepEqual(Object.fromEntries(popped), {
        CM_Locate_DevNodeA: 12,
        CM_Get_First_Log_Conf: 12,
        CM_Get_Next_Res_Des: 20,
        CM_Get_Res_Des_Data_Size: 12,
        CM_Get_Res_Des_Data: 16,
        CM_Get_DevNode_Status: 16,
        CM_Get_Parent: 12,
        CM_Get_Child: 12,
        CM_Get_Sibling: 12,
        CM_Get_Device_IDA: 16,
        CM_Get_Device_IDW: 16,
        CM_Free_Log_Conf_Handle: 4,
    });
});

test('the root is up, alone in its tree, and spells its ID in both widths', ()=>{
    const { fns, dword } = make();
    assert.equal(fns.CM_Get_DevNode_Status.handler([4, 8, ROOT_DEVNODE, 0]), CR.SUCCESS);
    assert.equal(dword(4), 0xa, 'DN_DRIVER_LOADED | DN_STARTED');
    assert.equal(dword(8), 0);
    assert.equal(fns.CM_Get_DevNode_Status.handler([4, 8, 9, 0]), CR.INVALID_DEVNODE);
    assert.equal(fns.CM_Get_DevNode_Status.handler([0, 8, ROOT_DEVNODE, 0]), CR.INVALID_POINTER);
    for (const relative of [fns.CM_Get_Parent, fns.CM_Get_Child, fns.CM_Get_Sibling])
    {
        assert.equal(relative.handler([12, ROOT_DEVNODE, 0]), CR.NO_SUCH_DEVNODE);
        assert.equal(dword(12), 0);
    }
    assert.equal(fns.CM_Get_Device_IDA.handler([ROOT_DEVNODE, 16, 20, 0]), CR.SUCCESS);
    assert.equal(fns.CM_Get_Device_IDA.handler([ROOT_DEVNODE, 16, 4, 0]), CR.BUFFER_SMALL);
    assert.equal(fns.CM_Get_Device_IDW.handler([ROOT_DEVNODE, 16, 20, 0]), CR.SUCCESS);
    assert.equal(dword(16) & 0xffff, 'H'.charCodeAt(0));
    assert.equal(dword(16) >>> 16, 'T'.charCodeAt(0), 'two bytes a character');
});

test('in a 64-bit process a LOG_CONF and a RES_DES are cleared at eight bytes', ()=>{
    const { fns, dword } = make({}, 8);
    assert.equal(fns.CM_Get_First_Log_Conf.handler([8, ROOT_DEVNODE, 0]), CR.NO_MORE_LOG_CONF);
    assert.equal(dword(12), 0, 'LOG_CONF, its upper dword');
    assert.equal(fns.CM_Get_Next_Res_Des.handler([16, 0, 0, 0, 0]), CR.INVALID_LOG_CONF);
    assert.equal(dword(20), 0, 'RES_DES, its upper dword');
});
