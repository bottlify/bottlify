/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The exports that came with a Windows later than XP, by library and by the release that brought
 * them. A program learns where it runs by asking for a name, so on an earlier Windows neither an
 * import nor GetProcAddress finds one; the engine's own calls go by its tables and see them all.
 *
 * The releases are learn.microsoft.com's "Minimum supported client" of each function. Where that
 * page names Vista for what an XP with its service packs has (GetProcessId, SetDllDirectory), or
 * nothing is sure, the name is not here and every Windows has it. AddDllDirectory and its two
 * companions are 7's: an update brought them there.
 */

/** @param {string} text */
const names = text=>text.trim().split(/\s+/);

/** @type {Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>} */
export const EXPORTS_SINCE = Object.freeze({
    'KERNEL32.dll': {
        '6.0': names(`
        AcquireSRWLockExclusive AcquireSRWLockShared AddVectoredContinueHandler
        CallbackMayRunLong CancelIoEx CancelSynchronousIo CancelThreadpoolIo CloseThreadpool
        CloseThreadpoolCleanupGroup CloseThreadpoolCleanupGroupMembers CloseThreadpoolIo
        CloseThreadpoolTimer CloseThreadpoolWait CloseThreadpoolWork CompareStringEx
        CompareStringOrdinal ConvertThreadToFiberEx CreateEventExA CreateEventExW CreateMutexExA
        CreateMutexExW CreateSemaphoreExA CreateSemaphoreExW CreateSymbolicLinkA
        CreateSymbolicLinkW CreateThreadpool CreateThreadpoolCleanupGroup CreateThreadpoolIo
        CreateThreadpoolTimer CreateThreadpoolWait CreateThreadpoolWork CreateWaitableTimerExA
        CreateWaitableTimerExW DeleteProcThreadAttributeList
        DisassociateCurrentThreadFromCallback EnumDateFormatsExEx EnumSystemLocalesEx
        FindFirstStreamW FindNextStreamW FlsAlloc FlsFree FlsGetValue FlsSetValue
        FlushProcessWriteBuffers FreeLibraryWhenCallbackReturns GetApplicationRestartSettings
        GetCurrentProcessorNumber GetDateFormatEx GetDynamicTimeZoneInformation GetErrorMode
        GetFileInformationByHandleEx GetFileMUIInfo GetFinalPathNameByHandleA
        GetFinalPathNameByHandleW GetLargePageMinimum GetLocaleInfoEx
        GetNamedPipeClientComputerNameA GetNamedPipeClientComputerNameW
        GetNamedPipeClientProcessId GetNamedPipeClientSessionId GetNamedPipeServerProcessId
        GetNamedPipeServerSessionId GetNumberFormatEx GetProcessIdOfThread GetProductInfo
        GetQueuedCompletionStatusEx GetSystemDefaultLocaleName GetSystemPreferredUILanguages
        GetThreadId GetThreadPreferredUILanguages GetThreadUILanguage GetTickCount64
        GetTimeFormatEx GetTimeZoneInformationForYear GetUserDefaultLocaleName
        GetUserPreferredUILanguages GetVolumeInformationByHandleW InitOnceBeginInitialize
        InitOnceComplete InitOnceExecuteOnce InitOnceInitialize InitializeConditionVariable
        InitializeCriticalSectionEx InitializeProcThreadAttributeList InitializeSRWLock
        IsThreadAFiber IsThreadpoolTimerSet IsValidLocaleName LCIDToLocaleName LCMapStringEx
        LeaveCriticalSectionWhenCallbackReturns LocaleNameToLCID QueryFullProcessImageNameA
        QueryFullProcessImageNameW QueryIdleProcessorCycleTime QueryProcessCycleTime
        QueryThreadCycleTime ReOpenFile RegisterApplicationRestart
        ReleaseMutexWhenCallbackReturns ReleaseSRWLockExclusive ReleaseSRWLockShared
        ReleaseSemaphoreWhenCallbackReturns RemoveVectoredContinueHandler
        SetEventWhenCallbackReturns SetFileCompletionNotificationModes
        SetFileInformationByHandle SetThreadPreferredUILanguages SetThreadStackGuarantee
        SetThreadpoolThreadMaximum SetThreadpoolThreadMinimum SetThreadpoolTimer
        SetThreadpoolWait SleepConditionVariableCS SleepConditionVariableSRW StartThreadpoolIo
        SubmitThreadpoolWork TrySubmitThreadpoolCallback UnregisterApplicationRestart
        UpdateProcThreadAttribute WaitForThreadpoolIoCallbacks WaitForThreadpoolTimerCallbacks
        WaitForThreadpoolWaitCallbacks WaitForThreadpoolWorkCallbacks WakeAllConditionVariable
        WakeConditionVariable WerGetFlags WerRegisterFile WerRegisterMemoryBlock WerSetFlags
        WerUnregisterFile WerUnregisterMemoryBlock`),
        '6.1': names(`
        AddDllDirectory CreateRemoteThreadEx CreateUmsCompletionList CreateUmsThreadContext
        DeleteUmsCompletionList DeleteUmsThreadContext DequeueUmsCompletionListItems
        EnterUmsSchedulingMode ExecuteUmsThread GetActiveProcessorCount
        GetActiveProcessorGroupCount GetCurrentProcessorNumberEx GetCurrentUmsThread
        GetLogicalProcessorInformationEx GetMaximumProcessorCount GetMaximumProcessorGroupCount
        GetNextUmsListItem GetNumaNodeProcessorMaskEx GetNumaProcessorNodeEx GetThreadErrorMode
        GetThreadGroupAffinity GetUmsCompletionListEvent K32EmptyWorkingSet
        K32EnumProcessModules K32EnumProcessModulesEx K32EnumProcesses K32GetMappedFileNameA
        K32GetMappedFileNameW K32GetModuleBaseNameA K32GetModuleBaseNameW
        K32GetModuleFileNameExA K32GetModuleFileNameExW K32GetModuleInformation
        K32GetPerformanceInfo K32GetProcessImageFileNameA K32GetProcessImageFileNameW
        K32GetProcessMemoryInfo K32QueryWorkingSetEx PowerClearRequest PowerCreateRequest
        PowerSetRequest QueryIdleProcessorCycleTimeEx QueryThreadpoolStackInformation
        QueryUmsThreadInformation QueryUnbiasedInterruptTime RemoveDllDirectory
        ResolveLocaleName SetDefaultDllDirectories SetThreadErrorMode SetThreadGroupAffinity
        SetThreadpoolStackInformation SetUmsThreadInformation SystemTimeToTzSpecificLocalTimeEx
        TryAcquireSRWLockExclusive TryAcquireSRWLockShared TzSpecificLocalTimeToSystemTimeEx
        UmsThreadYield WerRegisterRuntimeExceptionModule WerUnregisterRuntimeExceptionModule`),
        '6.2': names(`
        CreateFile2 GetCurrentPackageId GetCurrentThreadStackLimits GetFirmwareType
        GetProcessInformation GetProcessMitigationPolicy GetSystemTimePreciseAsFileTime
        PrefetchVirtualMemory SetProcessInformation SetProcessMitigationPolicy
        SetThreadInformation SetThreadpoolTimerEx`),
        '6.3': names(`
        DiscardVirtualMemory`),
        '10.0': names(`
        CompareObjectHandles GetThreadDescription IsWow64Process2 MapViewOfFile3
        SetThreadDescription UnmapViewOfFile2
        VirtualAlloc2 VirtualAlloc2FromApp`),
    },
    'USER32.dll': {
        '6.0': names(`
        ChangeWindowMessageFilter IsProcessDPIAware RegisterPowerSettingNotification
        SetProcessDPIAware UnregisterPowerSettingNotification`),
        '6.1': names(`
        ChangeWindowMessageFilterEx CloseTouchInputHandle DisplayConfigGetDeviceInfo
        GetDisplayConfigBufferSizes GetTouchInputInfo GetWindowDisplayAffinity IsTouchWindow
        QueryDisplayConfig RegisterTouchWindow SetWindowDisplayAffinity UnregisterTouchWindow`),
        '6.2': names(`
        GetPointerDevices RegisterPointerDeviceNotifications RegisterSuspendResumeNotification
        UnregisterSuspendResumeNotification`),
        '10.0': names(`
        AreDpiAwarenessContextsEqual GetAwarenessFromDpiAwarenessContext GetDpiForSystem
        GetDpiForWindow GetDpiFromDpiAwarenessContext GetThreadDpiAwarenessContext
        GetWindowDpiAwarenessContext IsValidDpiAwarenessContext SetProcessDpiAwarenessContext
        SetThreadDpiAwarenessContext`),
    },
    'ADVAPI32.dll': {
        '6.0': names(`
        AddMandatoryAce CreateProcessWithTokenW EventActivityIdControl EventRegister
        EventUnregister EventWrite EventWriteString EventWriteTransfer
        NotifyServiceStatusChangeW PerfCreateInstance PerfDeleteInstance PerfSetCounterRefValue
        PerfSetCounterSetInfo PerfSetULongCounterValue PerfSetULongLongCounterValue
        PerfStartProvider PerfStartProviderEx PerfStopProvider RegCopyTreeA RegCopyTreeW
        RegDeleteKeyExA RegDeleteKeyExW RegDeleteKeyValueA RegDeleteKeyValueW RegDeleteTreeA
        RegDeleteTreeW RegDisablePredefinedCacheEx RegDisableReflectionKey
        RegEnableReflectionKey RegGetValueA RegGetValueW RegLoadAppKeyA RegLoadAppKeyW
        RegQueryReflectionKey RegRenameKey RegSetKeyValueA RegSetKeyValueW`),
        '6.1': names(`
        EnableTraceEx2`),
        '6.2': names(`
        EnumDynamicTimeZoneInformation EventSetInformation`),
        '10.0': names(`
        PerfAddCounters PerfCloseQueryHandle PerfOpenQueryHandle PerfQueryCounterData`),
    },
    'SHELL32.dll': {
        '6.0': names(`
        SHBindToObject SHCreateItemFromIDList SHCreateItemFromParsingName
        SHCreateItemFromRelativeName SHGetIDListFromObject SHGetKnownFolderIDList
        SHGetKnownFolderPath SHGetStockIconInfo`),
        '6.1': names(`
        GetCurrentProcessExplicitAppUserModelID SHGetItemFromObject SHGetPropertyStoreForWindow
        SetCurrentProcessExplicitAppUserModelID`),
    },
    'ole32.dll': {
        '6.1': names(`
        CoGetApartmentType`),
    },
    'SHLWAPI.dll': {
        '6.0': names(`
        IStream_Write PathCreateFromUrlAlloc PathMatchSpecExA PathMatchSpecExW
        StrFormatByteSizeEx StrStrNIW StrStrNW`),
        '6.1': names(`
        SHGlobalCounterDecrement SHGlobalCounterGetValue SHGlobalCounterIncrement`),
    },
    'WS2_32.dll': {
        '6.0': names(`
        InetNtopW InetPtonW WSAPoll WSASendMsg inet_ntop inet_pton`),
        '6.2': names(`
        GetHostNameW`),
    },
    'IPHLPAPI.dll': {
        '6.0': names(`
        CancelMibChangeNotify2 ConvertInterfaceAliasToLuid ConvertInterfaceGuidToLuid
        ConvertInterfaceIndexToLuid ConvertInterfaceLuidToAlias ConvertInterfaceLuidToGuid
        ConvertInterfaceLuidToIndex ConvertInterfaceLuidToNameA ConvertInterfaceLuidToNameW
        ConvertInterfaceNameToLuidA ConvertInterfaceNameToLuidW ConvertLengthToIpv4Mask
        CreateSortedAddressPairs FreeMibTable GetBestRoute2 GetIfEntry2 GetIfTable2
        GetIfTable2Ex GetIpForwardTable2 GetIpInterfaceEntry GetIpInterfaceTable GetIpNetTable2
        GetTcp6Table GetUdp6Table GetUnicastIpAddressEntry GetUnicastIpAddressTable
        NotifyIpInterfaceChange NotifyRouteChange2 NotifyUnicastIpAddressChange if_indextoname
        if_nametoindex`),
    },
    'bcrypt.dll': {
        '6.0': names(`
        BCryptCloseAlgorithmProvider BCryptCreateHash BCryptDecrypt BCryptDeriveKey
        BCryptDestroyHash BCryptDestroyKey BCryptDestroySecret BCryptDuplicateHash
        BCryptDuplicateKey BCryptEncrypt BCryptExportKey BCryptFinalizeKeyPair BCryptFinishHash
        BCryptGenRandom BCryptGenerateKeyPair BCryptGenerateSymmetricKey
        BCryptGetFipsAlgorithmMode BCryptGetProperty BCryptHashData BCryptImportKey
        BCryptImportKeyPair BCryptOpenAlgorithmProvider BCryptSecretAgreement BCryptSetProperty`),
    },
});

/** kernelbase.dll holds what kernel32.dll forwards to it. */
const HELD_BY = new Map([['kernelbase', 'kernel32']]);

/** Each library by the names it was asked for: a load asks after thousands of exports of a few. */
/** @type {Map<string, string>} */
const keys = new Map();

/** Each library's names to their release, `windowsNumber`'s. @type {Map<string, Map<string, number>>} */
const releases = new Map(Object.entries(EXPORTS_SINCE).map(([library, since])=>[keyOf(library),
    new Map(Object.entries(since).flatMap(([release, held])=>
        held.map(name=>[name, Number(release)])))]));

/** @param {string} library */
function keyOf(library){
    let key = keys.get(library);
    if (key === undefined)
    {
        key = library.toLowerCase().replace(/\.dll$/, '');
        keys.set(library, key);
    }
    return key;
}

/**
 * The release that brought an export of a library of Windows', as `windowsNumber` says one; 0 for
 * one every Windows here has.
 *
 * @param {string} library @param {string} name
 */
export const exportSince = (library, name)=>{
    const key = keyOf(library);
    return releases.get(HELD_BY.get(key) ?? key)?.get(name) ?? 0;
};
