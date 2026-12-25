/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WMI, as far as a program asking about its machine goes: CLSID_WbemLocator,
 * the namespace it connects to, and the instances of the classes programs read
 * to size themselves or to describe the machine in a report --
 * Win32_ComputerSystem, Win32_VideoController, Win32_SoundDevice,
 * Win32_Processor, Win32_BIOS, Win32_BaseBoard, the physical memory and its
 * array, a slot and a disk. Every figure is the one the machine gives the
 * same program another way: the processor's CPUID and
 * speed, the physical memory GlobalMemoryStatus reports, the video memory
 * Direct3D's GetAvailableTextureMem reports, the computer's name.
 *
 * A program that is refused the locator does not fail; it assumes the least
 * hardware it supports and chooses its settings for that, quietly. Every other
 * class enumerates empty and every other method is refused, each through the
 * divergence reporter, so a program that asks for more says what it asked.
 */

import { createComObject } from './objects.js';
import { DESCRIPTOR_PREFIX, FADF_HAVEVARTYPE } from '../oleaut32/vartypes.js';
import { COMPUTER_NAME } from '../kernel32/drives.js';
import { USER_NAME } from '../advapi32/tokens.js';
import { CPUID, PROCESSOR, PROCESSOR_IDENTIFIER } from '../kernel32/processor.js';
import { SOUND_ADAPTER_NAME, VIDEO_ADAPTER_NAME, videoCard, videoDeviceId } from '../devices.js';
import { safeArrayLayout } from '../common/safearray.js';
import { VARIANT } from '../common/variant.js';
import { partsOf } from '../../../system/signature.js';

export const CLSID_WBEM_LOCATOR = '{4590F811-1D3A-11D0-891F-00AA004B2E24}';
export const IID_IWBEM_LOCATOR = '{DC12A687-737F-11CF-884D-00AA004B2E24}';
export const IID_IWBEM_SERVICES = '{9556DC99-828C-11CF-A37E-00AA003240C7}';
export const IID_IENUM_WBEM_CLASS_OBJECT = '{027947E1-D731-11CE-A357-000000000001}';
export const IID_IWBEM_CLASS_OBJECT = '{DC12A681-737F-11CF-884D-00AA004B2E24}';

const S_OK = 0;
const WBEM_S_FALSE = 1;
const E_OUTOFMEMORY = 0x8007000e | 0;
const WBEM_E_INVALID_PARAMETER = 0x80041008 | 0;
const WBEM_E_NOT_SUPPORTED = 0x8004100c | 0;
const WBEM_E_INVALID_NAMESPACE = 0x8004100e | 0;
const WBEM_E_INVALID_QUERY_TYPE = 0x80041038 | 0;

const WBEM_E_NOT_FOUND = 0x80041002 | 0;

const VT_I4 = 3;
const VT_NULL = 1;
const VT_BSTR = 8;
const VT_BOOL = 11;
const VT_ARRAY = 0x2000;
const CIM_STRING = 8;
const CIM_BOOLEAN = 11;
const CIM_UINT16 = 18;
const CIM_UINT32 = 19;
const CIM_UINT64 = 21;
const CIM_DATETIME = 101;
const CIM_REFERENCE = 102;
const CIM_FLAG_ARRAY = 0x2000;

/** How far a namespace, class name or query is read. */
const MAX_WBEM_STRING = 1024;

/**
 * A property: its CIM type and its value. WMI hands every integer of 32 bits
 * or less over as VT_I4, a 64-bit one as a string, an array as a SAFEARRAY of
 * VT_I4, a boolean as VT_BOOL.
 *
 * @typedef {[number, number | string | boolean | number[]]} WbemProperty
 */

/** CIM_ManagedSystemElement's properties, which every class below has. */
const ELEMENT = ['Caption', 'Description', 'InstallDate', 'Name', 'Status'];
/** CIM_LogicalDevice's, a device's. */
const DEVICE = [...ELEMENT, 'Availability', 'ConfigManagerErrorCode', 'ConfigManagerUserConfig',
    'CreationClassName', 'DeviceID', 'ErrorCleared', 'ErrorDescription', 'LastErrorCode',
    'PNPDeviceID', 'PowerManagementCapabilities', 'PowerManagementSupported', 'StatusInfo',
    'SystemCreationClassName', 'SystemName'];
/** CIM_PhysicalElement's, a piece of hardware's. */
const PHYSICAL = [...ELEMENT, 'CreationClassName', 'Manufacturer', 'Model', 'OtherIdentifyingInfo',
    'PartNumber', 'PoweredOn', 'SerialNumber', 'SKU', 'Tag', 'Version'];
/** CIM_PhysicalPackage's, hardware that holds other hardware. */
const PACKAGE = [...PHYSICAL, 'Depth', 'Height', 'HotSwappable', 'Removable', 'Replaceable',
    'Weight', 'Width'];

/**
 * The properties each kept class has in Windows XP's WMI. Get of one that
 * this build keeps no value for reads as VT_NULL, as a property without a
 * value does; of a name the class does not have, WBEM_E_NOT_FOUND, as Windows
 * answers -- a program that asks a class for what it may not have checks the
 * answer, and one that reads every property it knows reads them unchecked.
 * ponytail: the system properties (__CLASS, __PATH and the rest) are not
 * kept; add them when a program asks for one.
 *
 * @type {Record<string, Set<string>>}
 */
export const WBEM_SCHEMAS = Object.fromEntries(Object.entries({
    Win32_OperatingSystem: [...ELEMENT, 'BootDevice', 'BuildNumber', 'BuildType', 'CodeSet',
        'CountryCode', 'CreationClassName', 'CSCreationClassName', 'CSDVersion', 'CSName',
        'CurrentTimeZone', 'DataExecutionPrevention_32BitApplications',
        'DataExecutionPrevention_Available', 'DataExecutionPrevention_Drivers',
        'DataExecutionPrevention_SupportPolicy', 'Debug', 'Distributed', 'EncryptionLevel',
        'ForegroundApplicationBoost', 'FreePhysicalMemory', 'FreeSpaceInPagingFiles',
        'FreeVirtualMemory', 'LargeSystemCache', 'LastBootUpTime', 'LocalDateTime', 'Locale',
        'Manufacturer', 'MaxNumberOfProcesses', 'MaxProcessMemorySize', 'NumberOfLicensedUsers',
        'NumberOfProcesses', 'NumberOfUsers', 'Organization', 'OSLanguage', 'OSProductSuite',
        'OSType', 'OtherTypeDescription', 'PlusProductID', 'PlusVersionNumber', 'Primary',
        'ProductType', 'QuantumLength', 'QuantumType', 'RegisteredUser', 'SerialNumber',
        'ServicePackMajorVersion', 'ServicePackMinorVersion', 'SizeStoredInPagingFiles',
        'SuiteMask', 'SystemDevice', 'SystemDirectory', 'SystemDrive', 'TotalSwapSpaceSize',
        'TotalVirtualMemorySize', 'TotalVisibleMemorySize', 'Version', 'WindowsDirectory'],
    // NumberOfLogicalProcessors came with XP's third service pack.
    Win32_ComputerSystem: [...ELEMENT, 'AdminPasswordStatus', 'AutomaticResetBootOption',
        'AutomaticResetCapability', 'BootOptionOnLimit', 'BootOptionOnWatchDog',
        'BootROMSupported', 'BootupState', 'ChassisBootupState', 'CreationClassName',
        'CurrentTimeZone', 'DaylightInEffect', 'DNSHostName', 'Domain', 'DomainRole',
        'EnableDaylightSavingsTime', 'FrontPanelResetStatus', 'InfraredSupported',
        'InitialLoadInfo', 'KeyboardPasswordStatus', 'LastLoadInfo', 'Manufacturer', 'Model',
        'NameFormat', 'NetworkServerModeEnabled', 'NumberOfLogicalProcessors',
        'NumberOfProcessors', 'OEMLogoBitmap', 'OEMStringArray', 'PartOfDomain', 'PauseAfterReset',
        'PowerManagementCapabilities', 'PowerManagementSupported', 'PowerOnPasswordStatus',
        'PowerState', 'PowerSupplyState', 'PrimaryOwnerContact', 'PrimaryOwnerName',
        'ResetCapability', 'ResetCount', 'ResetLimit', 'Roles', 'SupportContactDescription',
        'SystemStartupDelay', 'SystemStartupOptions', 'SystemStartupSetting', 'SystemType',
        'ThermalState', 'TotalPhysicalMemory', 'UserName', 'WakeUpType', 'Workgroup'],
    Win32_VideoController: [...DEVICE, 'AcceleratorCapabilities', 'AdapterCompatibility',
        'AdapterDACType', 'AdapterRAM', 'CapabilityDescriptions', 'ColorTableEntries',
        'CurrentBitsPerPixel', 'CurrentHorizontalResolution', 'CurrentNumberOfColors',
        'CurrentNumberOfColumns', 'CurrentNumberOfRows', 'CurrentRefreshRate', 'CurrentScanMode',
        'CurrentVerticalResolution', 'DeviceSpecificPens', 'DitherType', 'DriverDate',
        'DriverVersion', 'ICMIntent', 'ICMMethod', 'InfFilename', 'InfSection',
        'InstalledDisplayDrivers', 'MaxMemorySupported', 'MaxNumberControlled', 'MaxRefreshRate',
        'MinRefreshRate', 'Monochrome', 'NumberOfColorPlanes', 'NumberOfVideoPages',
        'ProtocolSupported', 'ReservedSystemPaletteEntries', 'SpecificationVersion',
        'SystemPaletteEntries', 'TimeOfLastReset', 'VideoArchitecture', 'VideoMemoryType',
        'VideoMode', 'VideoModeDescription', 'VideoProcessor'],
    Win32_SoundDevice: [...DEVICE, 'DMABufferSize', 'Manufacturer', 'MPU401Address',
        'ProductName'],
    // The two counts came with XP's third service pack.
    Win32_Processor: [...DEVICE, 'AddressWidth', 'Architecture', 'CpuStatus', 'CurrentClockSpeed',
        'CurrentVoltage', 'DataWidth', 'ExtClock', 'Family', 'L2CacheSize', 'L2CacheSpeed',
        'Level', 'LoadPercentage', 'Manufacturer', 'MaxClockSpeed', 'NumberOfCores',
        'NumberOfLogicalProcessors', 'OtherFamilyDescription', 'ProcessorId', 'ProcessorType',
        'Revision', 'Role', 'SocketDesignation', 'Stepping', 'UniqueId', 'UpgradeMethod',
        'Version', 'VoltageCaps'],
    Win32_BIOS: [...ELEMENT, 'BiosCharacteristics', 'BIOSVersion', 'BuildNumber', 'CodeSet',
        'CurrentLanguage', 'IdentificationCode', 'InstallableLanguages', 'LanguageEdition',
        'ListOfLanguages', 'Manufacturer', 'OtherTargetOS', 'PrimaryBIOS', 'ReleaseDate',
        'SerialNumber', 'SMBIOSBIOSVersion', 'SMBIOSMajorVersion', 'SMBIOSMinorVersion',
        'SMBIOSPresent', 'SoftwareElementID', 'SoftwareElementState', 'TargetOperatingSystem',
        'Version'],
    Win32_BaseBoard: [...PACKAGE, 'ConfigOptions', 'HostingBoard', 'Product',
        'RequirementsDescription', 'RequiresDaughterBoard', 'SlotLayout', 'SpecialRequirements'],
    Win32_PhysicalMemoryArray: [...PACKAGE, 'Location', 'MaxCapacity', 'MemoryDevices',
        'MemoryErrorCorrection', 'Use'],
    Win32_PhysicalMemory: [...PHYSICAL, 'BankLabel', 'Capacity', 'DataWidth', 'DeviceLocator',
        'FormFactor', 'HotSwappable', 'InterleaveDataDepth', 'InterleavePosition', 'MemoryType',
        'PositionInRow', 'Removable', 'Replaceable', 'Speed', 'TotalWidth', 'TypeDetail'],
    // An association: its two ends and nothing else.
    Win32_MemoryDeviceLocation: ['Antecedent', 'Dependent'],
    Win32_SystemSlot: [...PHYSICAL, 'ConnectorPinout', 'ConnectorType', 'CurrentUsage',
        'HeightAllowed', 'LengthAllowed', 'MaxDataWidth', 'Number', 'PMESignal',
        'PurposeDescription', 'Shared', 'SlotDesignation', 'SpecialPurpose', 'SupportsHotPlug',
        'ThermalRating', 'VccMixedVoltageSupport', 'VppMixedVoltageSupport'],
    Win32_DiskDrive: [...DEVICE, 'BytesPerSector', 'Capabilities', 'CapabilityDescriptions',
        'CompressionMethod', 'DefaultBlockSize', 'Index', 'InterfaceType', 'Manufacturer',
        'MaxBlockSize', 'MaxMediaSize', 'MediaLoaded', 'MediaType', 'MinBlockSize', 'Model',
        'NeedsCleaning', 'NumberOfMediaSupported', 'Partitions', 'SCSIBus', 'SCSILogicalUnit',
        'SCSIPort', 'SCSITargetId', 'SectorsPerTrack', 'Signature', 'Size', 'TotalCylinders',
        'TotalHeads', 'TotalSectors', 'TotalTracks', 'TracksPerCylinder'],
}).map(([name, properties])=>[name.toLowerCase(),
    new Set(properties.map(property=>property.toLowerCase()))]));

/**
 * Each kept class's instances, each instance its properties keyed in lower
 * case, as WMI matches names without regard to it.
 *
 * @param {{ physicalMemory?: number, processors?: number, processorMhz?: number,
 *     windows?: import('../kernel32/versions.js').WindowsVersion,
 *     card?: import('../devices.js').VideoCard }} machine
 *     `processors`: how many the machine has, all of them cores of the one
 *     package Win32_Processor describes; absent, one. `processorMhz` the rate
 *     the time-stamp counter runs at, as the registry's `~MHz` says it: a
 *     program turns rdtsc deltas into seconds with either
 * @returns {Record<string, Record<string, WbemProperty>[]>}
 */
export function machineClasses(
    { physicalMemory = 0, processors = 1, processorMhz = PROCESSOR.mhz, windows,
        card = videoCard() },
)
{
    const hex = (/** @type {number} */ value)=>(value >>> 0).toString(16).toUpperCase()
        .padStart(8, '0');
    // A reference names its instance by the computer, the namespace, the
    // class and its key, as an association's ends are written.
    const reference = (/** @type {string} */ path)=>`\\\\${COMPUTER_NAME}\\root\\cimv2:${path}`;
    const memory = Math.max(physicalMemory, 0);
    // The one operating system, as the process is told it is elsewhere --
    // GetVersionEx, the registry's ProductName: a program reads it without
    // asking whether there is one, since there always is.
    /** @type {Record<string, Record<string, WbemProperty>[]>} */
    const system = windows ? {
        win32_operatingsystem: [{
            caption: [CIM_STRING, windows.productName.startsWith('Microsoft')
                ? `${windows.productName}${windows.major === 5 ? ' Professional' : ''}`
                : `Microsoft ${windows.productName}`],
            version: [CIM_STRING, `${windows.major}.${windows.minor}.${windows.build}`],
            buildnumber: [CIM_STRING, String(windows.build)],
            csdversion: [CIM_STRING, windows.csdVersion],
            servicepackmajorversion: [CIM_UINT16, windows.servicePackMajor],
            servicepackminorversion: [CIM_UINT16, windows.servicePackMinor],
            manufacturer: [CIM_STRING, 'Microsoft Corporation'],
            ostype: [CIM_UINT16, 18], // WINNT
            producttype: [CIM_UINT32, windows.productType],
            systemdirectory: [CIM_STRING, 'C:\\WINDOWS\\system32'],
            windowsdirectory: [CIM_STRING, 'C:\\WINDOWS'],
            systemdrive: [CIM_STRING, 'C:'],
            csname: [CIM_STRING, COMPUTER_NAME],
            oslanguage: [CIM_UINT32, 1033],
            countrycode: [CIM_STRING, '1'],
            locale: [CIM_STRING, '0409'],
            codeset: [CIM_STRING, '1252'],
            totalvisiblememorysize: [CIM_UINT64, String(Math.floor(memory / 1024))],
            freephysicalmemory: [CIM_UINT64, String(Math.floor(memory / 2048))],
            numberofprocesses: [CIM_UINT32, 1],
            numberofusers: [CIM_UINT32, 1],
            primary: [CIM_BOOLEAN, true],
            status: [CIM_STRING, 'OK'],
        }],
    } : {};
    return {
        ...system,
        // The machine itself, as the computer's name, the memory and the
        // processors are given elsewhere: one package Win32_Processor
        // describes, a workgroup's workstation, the one user signed in.
        win32_computersystem: [{
            name: [CIM_STRING, COMPUTER_NAME],
            caption: [CIM_STRING, COMPUTER_NAME],
            description: [CIM_STRING, 'AT/AT COMPATIBLE'],
            dnshostname: [CIM_STRING, COMPUTER_NAME],
            creationclassname: [CIM_STRING, 'Win32_ComputerSystem'],
            manufacturer: [CIM_STRING, 'Bottlify'],
            model: [CIM_STRING, 'Bottlify Virtual Machine'],
            systemtype: [CIM_STRING, 'X86-based PC'],
            numberofprocessors: [CIM_UINT32, 1],
            numberoflogicalprocessors: [CIM_UINT32, processors],
            totalphysicalmemory: [CIM_UINT64, String(memory)],
            domain: [CIM_STRING, 'WORKGROUP'],
            workgroup: [CIM_STRING, 'WORKGROUP'],
            partofdomain: [CIM_BOOLEAN, false],
            domainrole: [CIM_UINT16, 0], // a standalone workstation
            username: [CIM_STRING, `${COMPUTER_NAME}\\${USER_NAME}`],
            primaryownername: [CIM_STRING, USER_NAME],
            bootupstate: [CIM_STRING, 'Normal boot'],
            powerstate: [CIM_UINT16, 0], // unknown
            thermalstate: [CIM_UINT16, 3], // safe
            powersupplystate: [CIM_UINT16, 3], // safe
            wakeuptype: [CIM_UINT16, 6], // power switch
            status: [CIM_STRING, 'OK'],
        }],
        win32_videocontroller: [{
            adapterram: [CIM_UINT32, card.memory],
            deviceid: [CIM_STRING, 'VideoController1'],
            pnpdeviceid: [CIM_STRING, videoDeviceId(card)],
            driverversion: [CIM_STRING, card.driverVersion],
            driverdate: [CIM_DATETIME, `${card.driverDate
                .map(part=>String(part).padStart(2, '0')).join('')}000000.000000-000`],
            name: [CIM_STRING, VIDEO_ADAPTER_NAME],
            caption: [CIM_STRING, VIDEO_ADAPTER_NAME],
            description: [CIM_STRING, VIDEO_ADAPTER_NAME],
            videoprocessor: [CIM_STRING, VIDEO_ADAPTER_NAME],
        }],
        win32_sounddevice: [{
            deviceid: [CIM_STRING, 'BOTTLIFY\\SOUND\\0000'],
            name: [CIM_STRING, SOUND_ADAPTER_NAME],
            productname: [CIM_STRING, SOUND_ADAPTER_NAME],
            caption: [CIM_STRING, SOUND_ADAPTER_NAME],
            description: [CIM_STRING, SOUND_ADAPTER_NAME],
            manufacturer: [CIM_STRING, 'Bottlify'],
            status: [CIM_STRING, 'OK'],
            statusinfo: [CIM_UINT16, 3], // enabled
        }],
        win32_processor: [{
            deviceid: [CIM_STRING, 'CPU0'],
            manufacturer: [CIM_STRING, PROCESSOR.vendor],
            name: [CIM_STRING, PROCESSOR_IDENTIFIER],
            caption: [CIM_STRING, PROCESSOR_IDENTIFIER],
            description: [CIM_STRING, PROCESSOR_IDENTIFIER],
            // CPUID leaf 1's EDX, then its EAX.
            processorid: [CIM_STRING, hex(CPUID.edx) + hex(CPUID.signature)],
            maxclockspeed: [CIM_UINT32, processorMhz],
            currentclockspeed: [CIM_UINT32, processorMhz],
            // A thread a core, as CPUID's leaf 4 tells it.
            numberofcores: [CIM_UINT32, processors],
            numberoflogicalprocessors: [CIM_UINT32, processors],
            extclock: [CIM_UINT32, 100],
            processortype: [CIM_UINT16, 3], // a central processor
            upgrademethod: [CIM_UINT16, 2], // unknown
            family: [CIM_UINT16, 2], // unknown
            architecture: [CIM_UINT16, 0], // x86
            level: [CIM_UINT16, PROCESSOR.family],
            revision: [CIM_UINT16, PROCESSOR.model << 8 | PROCESSOR.stepping],
            addresswidth: [CIM_UINT16, 32],
            datawidth: [CIM_UINT16, 32],
            socketdesignation: [CIM_STRING, 'CPU 1'],
            // As Windows XP writes it; a program that reads it takes it for
            // the string every machine has.
            version: [CIM_STRING, `Model ${PROCESSOR.model}, Stepping ${PROCESSOR.stepping}`],
            stepping: [CIM_STRING, String(PROCESSOR.stepping)],
            role: [CIM_STRING, 'CPU'],
            status: [CIM_STRING, 'OK'],
            cpustatus: [CIM_UINT16, 1], // enabled
            availability: [CIM_UINT16, 3], // running at full power
            creationclassname: [CIM_STRING, 'Win32_Processor'],
            systemcreationclassname: [CIM_STRING, 'Win32_ComputerSystem'],
            systemname: [CIM_STRING, COMPUTER_NAME],
        }],
        win32_bios: [{
            manufacturer: [CIM_STRING, 'Bottlify'],
            name: [CIM_STRING, 'Bottlify BIOS'],
            version: [CIM_STRING, 'BTLFY - 1'],
            smbiosbiosversion: [CIM_STRING, '1.0'],
            serialnumber: [CIM_STRING, '0'],
            releasedate: [CIM_DATETIME, '20260101000000.000000+000'],
            // PCI, plug and play, upgradeable, shadowing, boot from CD,
            // selectable boot, EDD, the floppy and print services.
            bioscharacteristics: [CIM_UINT16 | CIM_FLAG_ARRAY,
                [7, 9, 11, 12, 15, 16, 19, 26, 27, 28, 29, 30, 32, 33]],
        }],
        win32_baseboard: [{
            tag: [CIM_STRING, 'Base Board'],
            manufacturer: [CIM_STRING, 'Bottlify'],
            product: [CIM_STRING, 'Bottlify Board'],
            version: [CIM_STRING, '1.0'],
            serialnumber: [CIM_STRING, '0'],
        }],
        win32_physicalmemoryarray: [{
            tag: [CIM_STRING, 'Physical Memory Array 0'],
            name: [CIM_STRING, 'Physical Memory Array'],
            caption: [CIM_STRING, 'Physical Memory Array'],
            description: [CIM_STRING, 'Physical Memory Array'],
            creationclassname: [CIM_STRING, 'Win32_PhysicalMemoryArray'],
            location: [CIM_UINT16, 3], // the system board
            use: [CIM_UINT16, 3], // system memory
            memoryerrorcorrection: [CIM_UINT16, 3], // none
            maxcapacity: [CIM_UINT32, Math.floor(memory / 1024)],
            memorydevices: [CIM_UINT16, 1],
        }],
        win32_physicalmemory: [{
            tag: [CIM_STRING, 'Physical Memory 0'],
            // A module's maker, part and serial are strings on every machine
            // whose SMBIOS lists its memory: a program reads them unchecked.
            manufacturer: [CIM_STRING, 'Bottlify'],
            partnumber: [CIM_STRING, 'BTLFY-DIMM'],
            serialnumber: [CIM_STRING, '00000000'],
            name: [CIM_STRING, 'Physical Memory'],
            caption: [CIM_STRING, 'Physical Memory'],
            description: [CIM_STRING, 'Physical Memory'],
            creationclassname: [CIM_STRING, 'Win32_PhysicalMemory'],
            capacity: [CIM_UINT64, String(memory)],
            devicelocator: [CIM_STRING, 'DIMM 1'],
            banklabel: [CIM_STRING, 'BANK 0'],
            datawidth: [CIM_UINT16, 64],
            totalwidth: [CIM_UINT16, 64],
            formfactor: [CIM_UINT16, 8], // a DIMM
            memorytype: [CIM_UINT16, 17], // SDRAM
            typedetail: [CIM_UINT16, 128], // synchronous
            speed: [CIM_UINT32, 133],
        }],
        win32_memorydevicelocation: [{
            antecedent: [CIM_REFERENCE,
                reference('Win32_PhysicalMemoryArray.Tag="Physical Memory Array 0"')],
            dependent: [CIM_REFERENCE, reference('Win32_PhysicalMemory.Tag="Physical Memory 0"')],
        }],
        win32_systemslot: [{
            tag: [CIM_STRING, 'System Slot 0'],
            slotdesignation: [CIM_STRING, 'AGP'],
            currentusage: [CIM_UINT16, 5], // in use
            maxdatawidth: [CIM_UINT16, 2], // 32 bits
            supportshotplug: [CIM_BOOLEAN, false],
            shared: [CIM_BOOLEAN, false],
            connectortype: [CIM_UINT16 | CIM_FLAG_ARRAY, [2]], // other
        }],
        win32_diskdrive: [{
            deviceid: [CIM_STRING, '\\\\.\\PHYSICALDRIVE0'],
            index: [CIM_UINT32, 0],
            model: [CIM_STRING, 'Bottlify Virtual Disk'],
            caption: [CIM_STRING, 'Bottlify Virtual Disk'],
            manufacturer: [CIM_STRING, '(Standard disk drives)'],
            interfacetype: [CIM_STRING, 'IDE'],
            mediatype: [CIM_STRING, 'Fixed hard disk media'],
            size: [CIM_UINT64, String(64 * 1024 ** 3)],
            bytespersector: [CIM_UINT32, 512],
            partitions: [CIM_UINT32, 1],
        }],
    };
}

/** The interfaces' methods after IUnknown's three, as wbemcli.h declares them. */
const SERVICES = Object.freeze([
    'HRESULT OpenNamespace(const BSTR strNamespace, long lFlags, IWbemContext *pCtx, '
        + 'IWbemServices **ppWorkingNamespace, IWbemCallResult **ppResult)',
    'HRESULT CancelAsyncCall(IWbemObjectSink *pSink)',
    'HRESULT QueryObjectSink(long lFlags, IWbemObjectSink **ppResponseHandler)',
    'HRESULT GetObject(const BSTR strObjectPath, long lFlags, IWbemContext *pCtx, '
        + 'IWbemClassObject **ppObject, IWbemCallResult **ppCallResult)',
    'HRESULT GetObjectAsync(const BSTR strObjectPath, long lFlags, IWbemContext *pCtx, '
        + 'IWbemObjectSink *pResponseHandler)',
    'HRESULT PutClass(IWbemClassObject *pObject, long lFlags, IWbemContext *pCtx, '
        + 'IWbemCallResult **ppCallResult)',
    'HRESULT PutClassAsync(IWbemClassObject *pObject, long lFlags, IWbemContext *pCtx, '
        + 'IWbemObjectSink *pResponseHandler)',
    'HRESULT DeleteClass(const BSTR strClass, long lFlags, IWbemContext *pCtx, '
        + 'IWbemCallResult **ppCallResult)',
    'HRESULT DeleteClassAsync(const BSTR strClass, long lFlags, IWbemContext *pCtx, '
        + 'IWbemObjectSink *pResponseHandler)',
    'HRESULT CreateClassEnum(const BSTR strSuperclass, long lFlags, IWbemContext *pCtx, '
        + 'IEnumWbemClassObject **ppEnum)',
    'HRESULT CreateClassEnumAsync(const BSTR strSuperclass, long lFlags, IWbemContext *pCtx, '
        + 'IWbemObjectSink *pResponseHandler)',
    'HRESULT PutInstance(IWbemClassObject *pInst, long lFlags, IWbemContext *pCtx, '
        + 'IWbemCallResult **ppCallResult)',
    'HRESULT PutInstanceAsync(IWbemClassObject *pInst, long lFlags, IWbemContext *pCtx, '
        + 'IWbemObjectSink *pResponseHandler)',
    'HRESULT DeleteInstance(const BSTR strObjectPath, long lFlags, IWbemContext *pCtx, '
        + 'IWbemCallResult **ppCallResult)',
    'HRESULT DeleteInstanceAsync(const BSTR strObjectPath, long lFlags, IWbemContext *pCtx, '
        + 'IWbemObjectSink *pResponseHandler)',
    'HRESULT CreateInstanceEnum(const BSTR strFilter, long lFlags, IWbemContext *pCtx, '
        + 'IEnumWbemClassObject **ppEnum)',
    'HRESULT CreateInstanceEnumAsync(const BSTR strFilter, long lFlags, IWbemContext *pCtx, '
        + 'IWbemObjectSink *pResponseHandler)',
    'HRESULT ExecQuery(const BSTR strQueryLanguage, const BSTR strQuery, long lFlags, '
        + 'IWbemContext *pCtx, IEnumWbemClassObject **ppEnum)',
    'HRESULT ExecQueryAsync(const BSTR strQueryLanguage, const BSTR strQuery, long lFlags, '
        + 'IWbemContext *pCtx, IWbemObjectSink *pResponseHandler)',
    'HRESULT ExecNotificationQuery(const BSTR strQueryLanguage, const BSTR strQuery, '
        + 'long lFlags, IWbemContext *pCtx, IEnumWbemClassObject **ppEnum)',
    'HRESULT ExecNotificationQueryAsync(const BSTR strQueryLanguage, const BSTR strQuery, '
        + 'long lFlags, IWbemContext *pCtx, IWbemObjectSink *pResponseHandler)',
    'HRESULT ExecMethod(const BSTR strObjectPath, const BSTR strMethodName, long lFlags, '
        + 'IWbemContext *pCtx, IWbemClassObject *pInParams, IWbemClassObject **ppOutParams, '
        + 'IWbemCallResult **ppCallResult)',
    'HRESULT ExecMethodAsync(const BSTR strObjectPath, const BSTR strMethodName, long lFlags, '
        + 'IWbemContext *pCtx, IWbemClassObject *pInParams, IWbemObjectSink *pResponseHandler)',
]);
const ENUMERATOR = Object.freeze([
    'HRESULT Reset(void)',
    'HRESULT Next(long lTimeout, ULONG uCount, IWbemClassObject **apObjects, ULONG *puReturned)',
    'HRESULT NextAsync(ULONG uCount, IWbemObjectSink *pSink)',
    'HRESULT Clone(IEnumWbemClassObject **ppEnum)',
    'HRESULT Skip(long lTimeout, ULONG nCount)',
]);
const CLASS_OBJECT = Object.freeze([
    'HRESULT GetQualifierSet(IWbemQualifierSet **ppQualSet)',
    'HRESULT Get(LPCWSTR wszName, long lFlags, VARIANT *pVal, CIMTYPE *pType, long *plFlavor)',
    'HRESULT Put(LPCWSTR wszName, long lFlags, VARIANT *pVal, CIMTYPE Type)',
    'HRESULT Delete(LPCWSTR wszName)',
    'HRESULT GetNames(LPCWSTR wszQualifierName, long lFlags, VARIANT *pQualifierVal, '
        + 'SAFEARRAY **pNames)',
    'HRESULT BeginEnumeration(long lEnumFlags)',
    'HRESULT Next(long lFlags, BSTR *strName, VARIANT *pVal, CIMTYPE *pType, long *plFlavor)',
    'HRESULT EndEnumeration(void)',
    'HRESULT GetPropertyQualifierSet(LPCWSTR wszProperty, IWbemQualifierSet **ppQualSet)',
    'HRESULT Clone(IWbemClassObject **ppCopy)',
    'HRESULT GetObjectText(long lFlags, BSTR *pstrObjectText)',
    'HRESULT SpawnDerivedClass(long lFlags, IWbemClassObject **ppNewClass)',
    'HRESULT SpawnInstance(long lFlags, IWbemClassObject **ppNewInstance)',
    'HRESULT CompareTo(long lFlags, IWbemClassObject *pCompareTo)',
    'HRESULT GetPropertyOrigin(LPCWSTR wszName, BSTR *pstrClassName)',
    'HRESULT InheritsFrom(LPCWSTR strAncestor)',
    'HRESULT GetMethod(LPCWSTR wszName, long lFlags, IWbemClassObject **ppInSignature, '
        + 'IWbemClassObject **ppOutSignature)',
    'HRESULT PutMethod(LPCWSTR wszName, long lFlags, IWbemClassObject *pInSignature, '
        + 'IWbemClassObject *pOutSignature)',
    'HRESULT DeleteMethod(LPCWSTR wszName)',
    'HRESULT BeginMethodEnumeration(long lEnumFlags)',
    'HRESULT NextMethod(long lFlags, BSTR *pstrName, IWbemClassObject **ppInSignature, '
        + 'IWbemClassObject **ppOutSignature)',
    'HRESULT EndMethodEnumeration(void)',
    'HRESULT GetMethodQualifierSet(LPCWSTR wszMethod, IWbemQualifierSet **ppQualSet)',
    'HRESULT GetMethodOrigin(LPCWSTR wszMethodName, BSTR *pstrClassName)',
]);
const LOCATOR = Object.freeze([
    'HRESULT ConnectServer(const BSTR strNetworkResource, const BSTR strUser, '
        + 'const BSTR strPassword, const BSTR strLocale, long lSecurityFlags, '
        + 'const BSTR strAuthority, IWbemContext *pCtx, IWbemServices **ppNamespace)',
]);

/**
 * @typedef {Object} WbemHost
 * @property {import('./objects.js').ComRegistry} registry
 * @property {{ publish: (object: import('./objects.js').ComObject,
 *              interfaceId: string) => number }} vtables
 * @property {{ allocate: (bytes: number) => number }} heap
 *           The heap SysFreeString and VariantClear free a BSTR to.
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {number} [physicalMemory]  What GlobalMemoryStatus reports as physical memory.
 * @property {number} [processors]  How many processors GetSystemInfo reports.
 * @property {number} [processorMhz]  The time-stamp counter's rate, as the registry's `~MHz`.
 * @property {import('../kernel32/versions.js').WindowsVersion} [windows]
 *           The Windows the process is told it runs on.
 * @property {import('../devices.js').VideoCard} [card]  The machine's; absent, one not known.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * Puts the locator where CoCreateInstance finds it.
 *
 * @param {WbemHost} host
 */
export function registerWbemClasses(host){
    const { guest } = host;
    const PV = VARIANT.at(guest.pointerSize);
    const SAFEARRAY = safeArrayLayout(guest.pointerSize);
    const CLASSES = machineClasses({ physicalMemory: host.physicalMemory,
        processors: host.processors, processorMhz: host.processorMhz, windows: host.windows,
        card: host.card });
    const diverge = (/** @type {string} */ api, /** @type {string} */ detail)=>
        host.divergence?.(api, detail);
    const oleText = (/** @type {number} */ address)=>
        address === 0 ? '' : guest.wstr(address, MAX_WBEM_STRING * 2);

    /**
     * An object of ours, published, its pointer written to `out`.
     *
     * @param {string} clsid
     * @param {import('./objects.js').ComClassDefinition} definition
     * @param {string} iid
     * @param {number} out
     * @returns {number} an HRESULT
     */
    const publish = (clsid, definition, iid, out)=>{
        const object = createComObject(clsid, definition);
        const pointer = host.vtables.publish(object, iid);
        if (pointer === 0)
        {
            object.release();
            return E_OUTOFMEMORY;
        }
        guest.setPtr(out, pointer);
        return S_OK;
    };

    /**
     * An interface whose named slots do something and whose others are
     * refused and reported.
     *
     * @param {string} id
     * @param {string} label
     * @param {readonly string[]} signatures
     * @param {Record<string, (args: number[]) => number>} handlers
     * @returns {import('./objects.js').ComInterfaceDescriptor}
     */
    const describe = (id, label, signatures, handlers)=>({
        id,
        methods: signatures.map(sig=>({ sig, name: partsOf(sig).name })).map(({ sig, name })=>({
            sig, name,
            invoke: (/** @type {any} */ object, /** @type {number[]} */ args)=>{
                const handler = handlers[name];
                if (handler)
                {
                    return handler(args);
                }
                diverge(`${label}::${name}`, 'not implemented; refused');
                return WBEM_E_NOT_SUPPORTED;
            },
        })),
    });

    /** @param {string} text @returns {number} a BSTR from the heap, or 0 */
    const allocateBstr = text=>{
        const block = host.heap.allocate(4 + text.length * 2 + 2);
        if (block === 0)
        {
            return 0;
        }
        const bytes = new Uint8Array(4 + text.length * 2 + 2);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, text.length * 2, true);
        for (let at = 0; at < text.length; at++)
        {
            view.setUint16(4 + at * 2, text.charCodeAt(at), true);
        }
        guest.setBytes(block, bytes);
        return block + 4;
    };

    /**
     * A SAFEARRAY of VT_I4 over the values, laid out and allocated as
     * SafeArrayCreate lays out its own -- so SafeArrayDestroy and VariantClear
     * free it -- or 0. That includes the sixteen bytes in front of the
     * descriptor, the VARTYPE last among them: SafeArrayDestroy frees the block
     * from there, and a descriptor allocated without them has it free whatever
     * block lies sixteen bytes before -- a live object's, as often as not.
     *
     * @param {number[]} values @returns {number}
     */
    const allocateArray = values=>{
        const size = DESCRIPTOR_PREFIX + SAFEARRAY.BOUNDS + 8;
        const block = host.heap.allocate(size);
        const data = host.heap.allocate(Math.max(1, values.length * 4));
        if (block === 0 || data === 0)
        {
            return 0;
        }
        const descriptor = block + DESCRIPTOR_PREFIX;
        guest.fill(block, 0, size);
        guest.set32(descriptor - 4, VT_I4);
        guest.set16(descriptor, 1); // one dimension
        guest.set16(descriptor + SAFEARRAY.FEATURES, FADF_HAVEVARTYPE);
        guest.set32(descriptor + SAFEARRAY.ELEMENT_BYTES, 4);
        guest.setPtr(descriptor + SAFEARRAY.DATA, data);
        // Its count, from a lower bound of 0.
        guest.set32(descriptor + SAFEARRAY.BOUNDS, values.length);
        guest.set32s(data, values);
        return descriptor;
    };

    /**
     * IWbemClassObject over one instance of a class: Get reads a property,
     * the rest is refused. A property of the class that this build keeps no
     * value for reads as VT_NULL, as one the machine has no value for does in
     * WMI -- a client tells a value from none by VT_NULL, and an empty VARIANT
     * reads to it as a string it was given -- and it is said; a name the
     * class does not have is WBEM_E_NOT_FOUND, its VARIANT left alone.
     *
     * @param {string} className  In lower case.
     * @param {Record<string, WbemProperty>} properties
     * @param {number} out
     */
    const publishInstance = (className, properties, out)=>publish(CLSID_WBEM_LOCATOR, {
        interfaces: [describe(IID_IWBEM_CLASS_OBJECT, 'IWbemClassObject', CLASS_OBJECT, {
            Get: ([name, , value, type, flavor])=>{
                const key = oleText(name);
                const property = properties[key.toLowerCase()];
                if (!property && !WBEM_SCHEMAS[className]?.has(key.toLowerCase()))
                {
                    return WBEM_E_NOT_FOUND;
                }
                if (!property)
                {
                    diverge('IWbemClassObject::Get', `no value kept for ${key}; it reads as NULL`);
                    if (value !== 0)
                    {
                        guest.fill(value, 0, PV.SIZE);
                        guest.set16(value, VT_NULL);
                    }
                    if (type !== 0)
                    {
                        guest.set32(type, CIM_STRING);
                    }
                    if (flavor !== 0)
                    {
                        guest.set32(flavor, 0);
                    }
                    return S_OK;
                }
                const [cimType, content] = property;
                if (value !== 0)
                {
                    const at = value + PV.value;
                    if (typeof content === 'string')
                    {
                        const bstr = allocateBstr(content);
                        if (bstr === 0)
                        {
                            return E_OUTOFMEMORY;
                        }
                        guest.fill(value, 0, PV.SIZE);
                        guest.set16(value, VT_BSTR);
                        guest.setPtr(at, bstr);
                    }
                    else if (typeof content === 'boolean')
                    {
                        guest.fill(value, 0, PV.SIZE);
                        guest.set16(value, VT_BOOL);
                        guest.set16(at, content ? 0xffff : 0);
                    }
                    else if (Array.isArray(content))
                    {
                        const array = allocateArray(content);
                        if (array === 0)
                        {
                            return E_OUTOFMEMORY;
                        }
                        guest.fill(value, 0, PV.SIZE);
                        guest.set16(value, VT_ARRAY | VT_I4);
                        guest.setPtr(at, array);
                    }
                    else
                    {
                        // WMI hands a uint32 over as VT_I4.
                        guest.fill(value, 0, PV.SIZE);
                        guest.set16(value, VT_I4);
                        guest.set32(at, content);
                    }
                }
                if (type !== 0)
                {
                    guest.set32(type, cimType);
                }
                if (flavor !== 0)
                {
                    guest.set32(flavor, 0);
                }
                return S_OK;
            },
        })],
    }, IID_IWBEM_CLASS_OBJECT, out);

    /**
     * IEnumWbemClassObject over the instances of one class.
     *
     * @param {string} className  In lower case.
     * @param {Record<string, WbemProperty>[]} instances
     * @param {number} out
     * @returns {number} an HRESULT
     */
    const publishEnumerator = (className, instances, out)=>{
        let index = 0;
        return publish(CLSID_WBEM_LOCATOR, {
            interfaces: [describe(IID_IENUM_WBEM_CLASS_OBJECT, 'IEnumWbemClassObject',
                ENUMERATOR, {
                    Reset: ()=>{
                        index = 0;
                        return S_OK;
                    },
                    Next: ([, count, objects, returned])=>{
                        if (objects === 0 || returned === 0)
                        {
                            return WBEM_E_INVALID_PARAMETER;
                        }
                        let fetched = 0;
                        while (fetched < (count >>> 0) && index < instances.length)
                        {
                            const hr = publishInstance(className, instances[index],
                                objects + fetched * guest.pointerSize);
                            if (hr !== S_OK)
                            {
                                break;
                            }
                            index++;
                            fetched++;
                        }
                        guest.set32(returned, fetched);
                        return fetched === (count >>> 0) ? S_OK : WBEM_S_FALSE;
                    },
                    Skip: ([, count])=>{
                        const left = instances.length - index;
                        index = Math.min(instances.length, index + (count >>> 0));
                        return (count >>> 0) <= left ? S_OK : WBEM_S_FALSE;
                    },
                })],
        }, IID_IENUM_WBEM_CLASS_OBJECT, out);
    };

    /**
     * The instances of a class by name; none, and said, for one not kept.
     *
     * @param {string} name
     * @param {string} api
     */
    const instancesOf = (name, api)=>{
        const instances = CLASSES[name.toLowerCase()];
        if (!instances)
        {
            diverge(api, `class ${name} has no instances here; enumerated empty`);
            return [];
        }
        return instances;
    };

    const services = describe(IID_IWBEM_SERVICES, 'IWbemServices', SERVICES, {
        CreateInstanceEnum: ([filter, , , out])=>{
            if (out === 0)
            {
                return WBEM_E_INVALID_PARAMETER;
            }
            guest.setPtr(out, 0);
            const name = oleText(filter);
            return publishEnumerator(name.toLowerCase(),
                instancesOf(name, 'IWbemServices::CreateInstanceEnum'), out);
        },
        ExecQuery: ([language, query, , , out])=>{
            if (out === 0)
            {
                return WBEM_E_INVALID_PARAMETER;
            }
            guest.setPtr(out, 0);
            if (oleText(language).toUpperCase() !== 'WQL')
            {
                return WBEM_E_INVALID_QUERY_TYPE;
            }
            const text = oleText(query);
            const from = /\bfrom\s+(\w+)/i.exec(text);
            if (!from)
            {
                diverge('IWbemServices::ExecQuery', `cannot read the class in "${text}"`);
                return WBEM_E_NOT_SUPPORTED;
            }
            if (/\bwhere\b/i.test(text))
            {
                diverge('IWbemServices::ExecQuery', `the condition in "${text}" is ignored`);
            }
            return publishEnumerator(from[1].toLowerCase(),
                instancesOf(from[1], 'IWbemServices::ExecQuery'), out);
        },
    });

    const locator = describe(IID_IWBEM_LOCATOR, 'IWbemLocator', LOCATOR, {
        ConnectServer: ([resource, , , , , , , out])=>{
            if (out === 0)
            {
                return WBEM_E_INVALID_PARAMETER;
            }
            guest.setPtr(out, 0);
            const namespace = oleText(resource);
            // `\\.\root\cimv2`, `root\cimv2` or `//./root/cimv2`: the local
            // default namespace is the only one kept.
            if (!/(^|[\\/])root[\\/]cimv2$/i.test(namespace))
            {
                diverge('IWbemLocator::ConnectServer', `no namespace ${namespace}`);
                return WBEM_E_INVALID_NAMESPACE;
            }
            return publish(CLSID_WBEM_LOCATOR, { interfaces: [services] },
                IID_IWBEM_SERVICES, out);
        },
    });

    host.registry.registerClass(CLSID_WBEM_LOCATOR, ()=>({ interfaces: [locator] }));
}
