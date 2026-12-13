/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The identifiers WASAPI's ABI is made of (mmdeviceapi.h, audioclient.h,
 * audiopolicy.h, ksmedia.h). A wrong IID is an interface a program is told does
 * not exist, so each is written once here and referenced.
 */

export const CLSID_MMDEVICEENUMERATOR = '{BCDE0395-E52F-467C-8E3D-C4579291692E}';
export const IID_IMMDEVICEENUMERATOR = '{A95664D2-9614-4F35-A746-DE8DB63617E6}';
export const IID_IMMDEVICE = '{D666063F-1587-4E43-81F1-B948E807363F}';
export const IID_IMMDEVICECOLLECTION = '{0BD7A1BE-7A1A-44DB-8397-CC5392387B5E}';
export const IID_IAUDIOCLIENT = '{1CB9AD4C-DBFA-4C32-B178-C2F568A703B2}';
export const IID_IAUDIORENDERCLIENT = '{F294ACFC-3146-4483-A7BF-ADDCA7C260E2}';
export const IID_IAUDIOCLOCK = '{CD63314F-3FBA-4A1B-812C-EF96358728E7}';
export const IID_ISIMPLEAUDIOVOLUME = '{87CE5498-68D6-44E5-9215-6DA47EF883D8}';

/** KSDATAFORMAT_SUBTYPE_PCM and _IEEE_FLOAT, the sub-format of a WAVEFORMATEXTENSIBLE. */
export const SUBTYPE_PCM = '{00000001-0000-0010-8000-00AA00389B71}';
export const SUBTYPE_IEEE_FLOAT = '{00000003-0000-0010-8000-00AA00389B71}';

export const WAVE_FORMAT_PCM = 1;
export const WAVE_FORMAT_IEEE_FLOAT = 3;
export const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/** EDataFlow. */
export const E_RENDER = 0;
export const E_CAPTURE = 1;
export const DEVICE_STATE_ACTIVE = 1;

/** AUDCLNT_SHAREMODE_*, AUDCLNT_STREAMFLAGS_* and AUDCLNT_BUFFERFLAGS_*. */
export const SHAREMODE_SHARED = 0;
export const SHAREMODE_EXCLUSIVE = 1;
export const STREAMFLAGS_EVENTCALLBACK = 0x00040000;
export const BUFFERFLAGS_SILENT = 2;

/** HRESULTs (audioclient.h, winerror.h). */
export const S_OK = 0;
export const S_FALSE = 1;
export const E_NOTIMPL = 0x80004001 | 0;
export const E_NOINTERFACE = 0x80004002 | 0;
export const E_POINTER = 0x80004003 | 0;
export const E_INVALIDARG = 0x80070057 | 0;
export const E_NOTFOUND = 0x80070490 | 0;
export const E_OUTOFMEMORY = 0x8007000e | 0;
export const CLASS_E_NOAGGREGATION = 0x80040110 | 0;
export const AUDCLNT_E_NOT_INITIALIZED = 0x88890001 | 0;
export const AUDCLNT_E_ALREADY_INITIALIZED = 0x88890002 | 0;
export const AUDCLNT_E_NOT_STOPPED = 0x88890005 | 0;
export const AUDCLNT_E_BUFFER_TOO_LARGE = 0x88890006 | 0;
export const AUDCLNT_E_OUT_OF_ORDER = 0x88890007 | 0;
export const AUDCLNT_E_UNSUPPORTED_FORMAT = 0x88890008 | 0;
export const AUDCLNT_E_INVALID_SIZE = 0x88890009 | 0;
export const AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED = 0x8889000e | 0;
export const AUDCLNT_E_BUFFER_OPERATION_PENDING = 0x88890018 | 0;
export const AUDCLNT_E_EVENTHANDLE_NOT_SET = 0x88890020 | 0;
export const AUDCLNT_E_INCORRECT_BUFFER_SIZE = 0x88890021 | 0;
