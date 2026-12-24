/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** This machine's names, which the sockets' lookups and the DNS client answer by themselves. */

/** The name this host answers to. */
export const HOSTNAME = 'bottlify';

/** Whether a name is this machine's, in any case, as names are compared. @param {string} name */
export const isThisMachine = name=>[HOSTNAME, 'localhost'].includes(name.toLowerCase());
