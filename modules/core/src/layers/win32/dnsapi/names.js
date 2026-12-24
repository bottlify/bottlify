/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** DNS names: which are well formed, by the format they are asked in, and which are the same. */

export const ERROR_INVALID_NAME = 123;
export const DNS_ERROR_NON_RFC_NAME = 9556;
export const DNS_ERROR_INVALID_NAME_CHAR = 9560;

/** DNS_NAME_FORMAT, by its numbers. */
export const [DnsNameDomain, DnsNameDomainLabel, DnsNameHostnameFull, DnsNameHostnameLabel,
    DnsNameWildcard, DnsNameSrvRecord] = [0, 1, 2, 3, 4, 5];

/** A label's most characters, and a name's: 255 bytes with each label's length and the end. */
const LABEL_MOST = 63;
const NAME_MOST = 253;
const NOT_ALLOWED = /[\0-\x20"!#$%&'()*+,/:;<=>?@[\\\]^`{|}~\x7f]/;
/** What a host's name is written in (RFC 1123); past it a name is taken, and said to be odd. */
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

/** The labels, a full stop at the end being the root's. @param {string} name */
const labelsOf = name=>name.replace(/\.$/, '').split('.');

/** @param {string} name @returns {number} */
function checkDomain(name){
    if (name === '.')
    {
        return 0;
    }
    const labels = labelsOf(name);
    if (labels.some(label=>label.length === 0 || label.length > LABEL_MOST)
        || labels.join('.').length > NAME_MOST)
    {
        return ERROR_INVALID_NAME;
    }
    return NOT_ALLOWED.test(name) ? DNS_ERROR_INVALID_NAME_CHAR
        : labels.every(label=>HOST_LABEL.test(label)) ? 0 : DNS_ERROR_NON_RFC_NAME;
}

/** A name of one label. @param {string} name */
const checkLabel = name=>(name.includes('.') ? ERROR_INVALID_NAME : checkDomain(name));

/** `*`, alone or for the first label. @param {string} name */
const checkWildcard = name=>(!name.startsWith('*') ? ERROR_INVALID_NAME
    : name === '*' ? 0
        : name[1] === '.' ? checkDomain(name.slice(2)) : DNS_ERROR_INVALID_NAME_CHAR);

/** `_service._protocol.name`: the underscores are the format's. @param {string} name */
const checkService = name=>(!name.startsWith('_') ? ERROR_INVALID_NAME
    : name === '_' ? DNS_ERROR_NON_RFC_NAME : checkDomain(name.replace(/(^|\.)_/g, '$1')));

const CHECKS = [checkDomain, checkLabel, checkDomain, checkLabel, checkWildcard, checkService];

/** DnsValidateName's answer. @param {string | null} name @param {number} format */
export const validateName = (name, format)=>(name === null || CHECKS[format] === undefined
    ? ERROR_INVALID_NAME : CHECKS[format](name));

/** A name to compare or keep by: case and the root's full stops aside. @param {string} name */
export const nameKey = name=>name.replace(/\.+$/, '').toLowerCase();
