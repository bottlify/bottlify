/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Records: the installer's one container for a row, a message or a set of
 * parameters -- fields numbered from zero, each null, an integer, a string
 * or a stream.
 *
 * What a field reads back as depends on what it holds, not on what is asked:
 * an integer asked for as a string is its decimal digits, and a string asked
 * for as an integer is one only if it is nothing but digits behind an
 * optional minus sign. An empty string is not stored; it makes the field
 * null. A stream is read from where the last read stopped, and asking its
 * size starts it over.
 */

/** What MsiRecordGetInteger answers for a field that holds no integer. */
export const MSI_NULL_INTEGER = 0x80000000 | 0;

/** The most fields a record may have. */
export const MAX_FIELDS = 0xffff;

/**
 * @typedef {Object} StreamSource
 * @property {number} size
 * @property {string} [name]  Stream in the active database for a remote fetch.
 * @property {(offset: number, length: number, use: (bytes: Uint8Array) => void)
 *     => void | Promise<void>} read  Lend the bytes to the caller until use returns.
 * @property {() => void} [release]  Gives back what holds it (a heap block) when its
 *     field is given another value or its record is closed.
 */

/**
 * @typedef {null | number | string | { stream: StreamSource, position: number }} Field
 * @typedef {{ fields: Field[] }} Record   `fields[0]` through `fields[count]`.
 */

/** @param {number} count @returns {Record} */
export const createRecord = count=>({ fields: new Array(count + 1).fill(null) });

/** @param {Record} record */
export const fieldCount = record=>record.fields.length - 1;

/**
 * A string as an integer the way a record reads one: digits behind an
 * optional minus sign and nothing else, wrapping at 32 bits as the
 * multiplication does.
 *
 * @param {string} text @returns {number | null}
 */
function integerOf(text){
    if (!/^-?[0-9]*$/.test(text) || text === '')
    {
        return null;
    }
    let value = 0;
    for (const digit of text.replace(/^-/, ''))
    {
        value = Math.imul(value, 10) + (digit.charCodeAt(0) - 48) | 0;
    }
    return text.startsWith('-') ? -value | 0 : value;
}

/** @param {Record} record @param {number} index */
export const isNull = (record, index)=>index < 0 || index >= record.fields.length
    || record.fields[index] === null;

/** @param {Record} record @param {number} index @returns {number} */
export function getInteger(record, index){
    const field = record.fields[index] ?? null;
    if (typeof field === 'number')
    {
        return field;
    }
    if (typeof field === 'string')
    {
        return integerOf(field) ?? MSI_NULL_INTEGER;
    }
    return MSI_NULL_INTEGER;
}

/**
 * The field as text: an integer's digits, a string as it is, '' for null.
 * A stream has no text.
 *
 * @param {Record} record @param {number} index @returns {string}
 */
export function fieldText(record, index){
    const field = record.fields[index] ?? null;
    if (typeof field === 'number')
    {
        return String(field);
    }
    return typeof field === 'string' ? field : '';
}

/**
 * What MsiRecordDataSize answers: a string's length, four for an integer,
 * a stream's size, nothing for null.
 *
 * @param {Record} record @param {number} index
 */
export function dataSize(record, index){
    const field = record.fields[index] ?? null;
    if (typeof field === 'number')
    {
        return 4;
    }
    if (typeof field === 'string')
    {
        return field.length;
    }
    return field === null ? 0 : field.stream.size;
}

/**
 * @param {Record} record @param {number} index @param {number} value
 * @returns {boolean} false when the field is out of range
 */
export function setInteger(record, index, value){
    if (index < 0 || index >= record.fields.length)
    {
        return false;
    }
    put(record, index, value === MSI_NULL_INTEGER ? null : value | 0);
    return true;
}

/**
 * @param {Record} record @param {number} index @param {string | null} value
 * @returns {boolean} false when the field is out of range
 */
export function setString(record, index, value){
    if (index < 0 || index >= record.fields.length)
    {
        return false;
    }
    put(record, index, value === null || value === '' ? null : value);
    return true;
}

/**
 * @param {Record} record @param {number} index @param {StreamSource} stream
 * @returns {boolean} false for field 0, which takes no stream, or out of range
 */
export function setStream(record, index, stream){
    if (index < 1 || index >= record.fields.length)
    {
        return false;
    }
    put(record, index, { stream, position: 0 });
    return true;
}

/** @param {Record} record */
export function clearRecord(record){
    record.fields.forEach((_, index)=>put(record, index, null));
}

/**
 * A field given a value, a stream it held given back first.
 *
 * @param {Record} record @param {number} index @param {Field} value
 */
function put(record, index, value){
    const field = record.fields[index];
    if (field !== null && typeof field === 'object')
    {
        field.stream.release?.();
    }
    record.fields[index] = value;
}

/**
 * A closed record's streams given back, its other fields as they were: a
 * record handed to a program is still its maker's once the handle goes.
 *
 * @param {Record} record
 */
export function releaseStreams(record){
    record.fields.forEach((field, index)=>{
        if (field !== null && typeof field === 'object' && field.stream.release)
        {
            put(record, index, null);
        }
    });
}
