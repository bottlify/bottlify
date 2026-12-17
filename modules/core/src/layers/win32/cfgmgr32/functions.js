/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/**
 * cfgmgr32 - the Configuration Manager's user-mode client: the device tree and
 * the hardware resources (ports, interrupts, memory ranges) each device was
 * given.
 *
 * A program that reports on the machine walks a device's logical
 * configurations and their resource descriptors. This machine's devices are
 * the browser's, with no bus resources to show, so the tree holds its root
 * alone and the root has no configuration: every walk ends at its first step,
 * with the code that says "no more" rather than an error. A program linked
 * against the library at load time only needs it present and answering so.
 */

import { signed } from '../../../system/signature.js';

/** CONFIGRET codes, cfgmgr32.h. */
export const CR = Object.freeze({
    SUCCESS: 0x00,
    INVALID_POINTER: 0x03,
    INVALID_FLAG: 0x04,
    INVALID_DEVNODE: 0x05,
    INVALID_RES_DES: 0x06,
    INVALID_LOG_CONF: 0x07,
    NO_SUCH_DEVNODE: 0x0d,
    NO_MORE_LOG_CONF: 0x0e,
    NO_MORE_RES_DES: 0x0f,
    BUFFER_SMALL: 0x1a,
});

/** CM_Get_DevNode_Status's bits for a node that is up: DN_DRIVER_LOADED | DN_STARTED. */
const STARTED = 0x2 | 0x8;

/** The device instance handle of the tree's root, the only node there is. */
export const ROOT_DEVNODE = 1;
/** The root's instance ID, which locating it by name spells. */
const ROOT_ID = 'HTREE\\ROOT\\0';

/** CM_LOCATE_DEVNODE_BITS: NORMAL, PHANTOM, CANCELREMOVE, NOVALIDATION. */
const LOCATE_FLAGS = 0x7;
/** BASIC_LOG_CONF ... BOOT_LOG_CONF, and LOG_CONF_BITS of CM_Get_First_Log_Conf. */
const LOG_CONF_FLAGS = 0x7;

const MAX_DEVICE_ID_LEN = 200;

/**
 * @typedef {Object} CfgmgrHost
 * @property {import('../common/guest.js').Guest} guest
 */

/**
 * @param {CfgmgrHost} host
 */
export function createCfgmgrFunctions(host){
    const { guest } = host;

    /** CM_Get_Parent, CM_Get_Child and CM_Get_Sibling: the root has no relative. */
    const noRelative = {
        sig: 'CONFIGRET CM_Get_Parent(PDEVINST pdnDevInst, DEVINST dnDevInst, ULONG ulFlags)',
        /** @param {number[]} args */
        handler: ([out, devnode, flags])=>{
            if (!out)
            {
                return CR.INVALID_POINTER;
            }
            guest.set32(out, 0);
            if ((flags >>> 0) !== 0)
            {
                return CR.INVALID_FLAG;
            }
            return (devnode >>> 0) === ROOT_DEVNODE ? CR.NO_SUCH_DEVNODE : CR.INVALID_DEVNODE;
        },
    };

    /** CM_Get_Device_ID in one width. @param {boolean} wide */
    const deviceId = wide=>({
        argBytes: 16,
        /** @param {number[]} args */
        handler: ([devnode, buffer, length, flags])=>{
            if (!buffer)
            {
                return CR.INVALID_POINTER;
            }
            if ((flags >>> 0) !== 0)
            {
                return CR.INVALID_FLAG;
            }
            if ((devnode >>> 0) !== ROOT_DEVNODE)
            {
                return CR.INVALID_DEVNODE;
            }
            const unit = wide ? 2 : 1;
            const bytes = new Uint8Array((ROOT_ID.length + 1) * unit);
            [...ROOT_ID].forEach((ch, at)=>{
                bytes[at * unit] = ch.charCodeAt(0);
            });
            const room = (length >>> 0) * unit;
            guest.setBytes(buffer, bytes.subarray(0, Math.min(room, bytes.length)));
            return room < bytes.length - unit ? CR.BUFFER_SMALL : CR.SUCCESS;
        },
    });

    return {
        /**
         * A null or empty ID names the root. The handle is cleared before the
         * search, so a miss leaves 0 behind.
         */
        CM_Locate_DevNodeA: {
            sig: 'CONFIGRET CM_Locate_DevNodeA(PDEVINST pdnDevInst, DEVINSTID_A pDeviceID, '
                + 'ULONG ulFlags)',
            /** @param {number[]} args */
            handler: ([out, id, flags])=>{
                if (!out)
                {
                    return CR.INVALID_POINTER;
                }
                guest.set32(out, 0);
                if (((flags >>> 0) & ~LOCATE_FLAGS) !== 0)
                {
                    return CR.INVALID_FLAG;
                }
                const name = id === 0 ? '' : guest.cstr(id, MAX_DEVICE_ID_LEN);
                if (name !== '' && name.toUpperCase() !== ROOT_ID)
                {
                    return CR.NO_SUCH_DEVNODE;
                }
                guest.set32(out, ROOT_DEVNODE);
                return CR.SUCCESS;
            },
        },

        /** The out pointer may be null, to ask only whether one exists. */
        CM_Get_First_Log_Conf: {
            sig: 'CONFIGRET CM_Get_First_Log_Conf(PLOG_CONF plcLogConf, DEVINST dnDevInst, '
                + 'ULONG ulFlags)',
            /** @param {number[]} args */
            handler: ([out, devnode, flags])=>{
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                if (((flags >>> 0) & ~LOG_CONF_FLAGS) !== 0)
                {
                    return CR.INVALID_FLAG;
                }
                return (devnode >>> 0) === ROOT_DEVNODE ? CR.NO_MORE_LOG_CONF : CR.INVALID_DEVNODE;
            },
        },

        /**
         * No configuration is ever handed out, so whatever it is asked to
         * start from is not one of ours.
         */
        CM_Get_Next_Res_Des: {
            sig: 'CONFIGRET CM_Get_Next_Res_Des(PRES_DES prdResDes, RES_DES rdResDes, '
                + 'RESOURCEID ForResource, PRESOURCEID pResourceID, ULONG ulFlags)',
            /** @param {number[]} args */
            handler: ([out])=>{
                if (!out)
                {
                    return CR.INVALID_POINTER;
                }
                guest.setPtr(out, 0);
                return CR.INVALID_LOG_CONF;
            },
        },

        CM_Get_Res_Des_Data_Size: {
            sig: 'CONFIGRET CM_Get_Res_Des_Data_Size(PULONG pulSize, RES_DES rdResDes, '
                + 'ULONG ulFlags)',
            /** @param {number[]} args */
            handler: ([out])=>{
                if (!out)
                {
                    return CR.INVALID_POINTER;
                }
                guest.set32(out, 0);
                return CR.INVALID_RES_DES;
            },
        },

        CM_Get_Res_Des_Data: {
            sig: 'CONFIGRET CM_Get_Res_Des_Data(RES_DES rdResDes, PVOID Buffer, ULONG BufferLen, '
                + 'ULONG ulFlags)',
            /** @param {number[]} args */
            handler: ([,
                buffer])=>(!buffer ? CR.INVALID_POINTER : CR.INVALID_RES_DES),
        },

        /** The root is up, its driver loaded, with no problem. */
        CM_Get_DevNode_Status: {
            sig: 'CONFIGRET CM_Get_DevNode_Status(PULONG pulStatus, PULONG pulProblemNumber, '
                + 'DEVINST dnDevInst, ULONG ulFlags)',
            /** @param {number[]} args */
            handler: ([status, problem, devnode, flags])=>{
                if (!status || !problem)
                {
                    return CR.INVALID_POINTER;
                }
                if ((flags >>> 0) !== 0)
                {
                    return CR.INVALID_FLAG;
                }
                if ((devnode >>> 0) !== ROOT_DEVNODE)
                {
                    return CR.INVALID_DEVNODE;
                }
                guest.set32(status, STARTED);
                guest.set32(problem, 0);
                return CR.SUCCESS;
            },
        },

        /**
         * CM_Get_Child and CM_Get_Sibling alike
         *
         * The root is the whole tree: it has no parent, no child and no
         * sibling, and the handle is cleared to say so.
         */
        CM_Get_Parent: noRelative,
        CM_Get_Child: noRelative,
        CM_Get_Sibling: noRelative,

        /**
         * CONFIGRET CM_Get_Device_IDA(DEVINST dnDevInst, PSTR Buffer, ULONG BufferLen,
         *     ULONG ulFlags), and the W form
         *
         * The root's ID; a buffer that cannot hold it is CR_BUFFER_SMALL
         * with as much as fits, a buffer with no room for the terminator
         * takes the ID without one.
         */
        CM_Get_Device_IDA: signed(
            'CONFIGRET CM_Get_Device_IDA(DEVINST dnDevInst, '
                + 'PSTR Buffer, ULONG BufferLen, ULONG ulFlags)',
            deviceId(false)),
        CM_Get_Device_IDW: signed(
            'CONFIGRET CM_Get_Device_IDW(DEVINST dnDevInst, '
                + 'PSTR Buffer, ULONG BufferLen, ULONG ulFlags)',
            deviceId(true)),

        CM_Free_Log_Conf_Handle: {
            sig: 'CONFIGRET CM_Free_Log_Conf_Handle(LOG_CONF lcLogConf)',
            handler: ()=>CR.INVALID_LOG_CONF,
        },
    };
}
