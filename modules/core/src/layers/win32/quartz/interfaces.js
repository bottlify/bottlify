/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * quartz.dll's identifiers and vtable layouts, transcribed from the published
 * `strmif.h` and `control.odl` declarations.
 *
 * Nothing here decides anything: an interface's method order is a fact about
 * the binaries a program was compiled against, and a slot in the wrong place
 * calls the wrong function with the wrong arguments -- a failure that shows up
 * as a crash somewhere else entirely. So every slot is listed, including the
 * ones nothing implements, and a slot that is not implemented answers E_NOTIMPL
 * rather than being left out.
 *
 * Most of these interfaces derive from IDispatch, not from IUnknown: they are
 * the Automation half of DirectShow, so their own methods begin at slot seven,
 * after IUnknown's three and IDispatch's four. IGraphBuilder is the exception:
 * it derives from IFilterGraph, which derives from IUnknown, and its own
 * methods begin at slot three.
 */

import { struct } from '../../../system/layout.js';

/** The class a program asks CoCreateInstance for to get a filter graph. */
export const CLSID_FILTER_GRAPH = '{E436EBB3-524F-11CE-9F53-0020AF0BA770}';

/** The same object without quartz's own worker thread; the ABI is identical. */
export const CLSID_FILTER_GRAPH_NO_THREAD = '{E436EBB8-524F-11CE-9F53-0020AF0BA770}';

/** Where a filter DLL's DllRegisterServer goes to announce itself. */
export const CLSID_FILTER_MAPPER2 = '{CDA42200-BD88-11D0-BD4E-00A0C911CE86}';
/** The first filter mapper, which the SDK's registration falls back to without the second. */
export const CLSID_FILTER_MAPPER = '{E436EBB2-524F-11CE-9F53-0020AF0BA770}';
export const IID_IFILTER_MAPPER = '{56A868A3-0AD4-11CE-B03A-0020AF0BA770}';

export const IID_IFILTER_GRAPH = '{56A8689F-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IGRAPH_BUILDER = '{56A868A9-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IMEDIA_CONTROL = '{56A868B1-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IMEDIA_POSITION = '{56A868B2-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IBASIC_AUDIO = '{56A868B3-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IVIDEO_WINDOW = '{56A868B4-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IBASIC_VIDEO = '{56A868B5-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IMEDIA_EVENT = '{56A868B6-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IMEDIA_EVENT_EX = '{56A868C0-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IMEDIA_SEEKING = '{36B73880-C2C8-11CF-8B46-00805F6CEF60}';
export const IID_IAM_FILTER_MISC_FLAGS = '{2DD74950-A890-11D1-ABE8-00A0C905F375}';
export const IID_IFILTER_MAPPER2 = '{B79BB0B0-33C1-11D1-ABE1-00A0C905F375}';

/**
 * IDispatch, which every dual interface below carries between IUnknown's three
 * and its own.
 */
const IDISPATCH_SLOTS = [
    'HRESULT GetTypeInfoCount(UINT *pctinfo)',
    'HRESULT GetTypeInfo(UINT iTInfo, LCID lcid, ITypeInfo **ppTInfo)',
    'HRESULT GetIDsOfNames(REFIID riid, LPOLESTR *rgszNames, UINT cNames, LCID lcid, DISPID '
        + '*rgDispId)',
    'HRESULT Invoke(DISPID dispIdMember, REFIID riid, LCID lcid, WORD wFlags, DISPPARAMS '
        + '*pDispParams, VARIANT *pVarResult, EXCEPINFO *pExcepInfo, UINT *puArgErr)',
];

/** IFilterGraph, which IGraphBuilder extends. IUnknown-derived. */
export const IFILTER_GRAPH_SLOTS = [
    'HRESULT AddFilter(IBaseFilter *pFilter, LPCWSTR pName)',
    'HRESULT RemoveFilter(IBaseFilter *pFilter)',
    'HRESULT EnumFilters(IEnumFilters **ppEnum)',
    'HRESULT FindFilterByName(LPCWSTR pName, IBaseFilter **ppFilter)',
    'HRESULT ConnectDirect(IPin *ppinOut, IPin *ppinIn, const AM_MEDIA_TYPE *pmt)',
    'HRESULT Reconnect(IPin *ppin)',
    'HRESULT Disconnect(IPin *ppin)',
    'HRESULT SetDefaultSyncSource(void)',
];

export const IGRAPH_BUILDER_SLOTS = [
    ...IFILTER_GRAPH_SLOTS,
    'HRESULT Connect(IPin *ppinOut, IPin *ppinIn)',
    'HRESULT Render(IPin *ppinOut)',
    'HRESULT RenderFile(LPCWSTR lpcwstrFile, LPCWSTR lpcwstrPlayList)',
    'HRESULT AddSourceFilter(LPCWSTR lpcwstrFileName, LPCWSTR lpcwstrFilterName, IBaseFilter '
        + '**ppFilter)',
    'HRESULT SetLogFile(DWORD_PTR hFile)',
    'HRESULT Abort(void)',
    'HRESULT ShouldOperationContinue(void)',
];

export const IMEDIA_CONTROL_SLOTS = [
    ...IDISPATCH_SLOTS,
    'HRESULT Run(void)',
    'HRESULT Pause(void)',
    'HRESULT Stop(void)',
    'HRESULT GetState(LONG msTimeout, OAFilterState *pfs)',
    'HRESULT RenderFile(BSTR strFilename)',
    'HRESULT AddSourceFilter(BSTR strFilename, IDispatch **ppUnk)',
    'HRESULT get_FilterCollection(IDispatch **ppUnk)',
    'HRESULT get_RegFilterCollection(IDispatch **ppUnk)',
    'HRESULT StopWhenReady(void)',
];

export const IMEDIA_EVENT_SLOTS = [
    ...IDISPATCH_SLOTS,
    'HRESULT GetEventHandle(OAEVENT *hEvent)',
    'HRESULT GetEvent(long *lEventCode, LONG_PTR *lParam1, LONG_PTR *lParam2, long msTimeout)',
    'HRESULT WaitForCompletion(long msTimeout, long *pEvCode)',
    'HRESULT CancelDefaultHandling(long lEvCode)',
    'HRESULT RestoreDefaultHandling(long lEvCode)',
    'HRESULT FreeEventParams(long lEvCode, LONG_PTR lParam1, LONG_PTR lParam2)',
];

export const IMEDIA_EVENT_EX_SLOTS = [
    ...IMEDIA_EVENT_SLOTS,
    'HRESULT SetNotifyWindow(OAHWND hwnd, long lMsg, LONG_PTR lInstanceData)',
    'HRESULT SetNotifyFlags(long lNoNotifyFlags)',
    'HRESULT GetNotifyFlags(long *lplNoNotifyFlags)',
];

/**
 * IVideoWindow.
 *
 * The put/get pairs are declared put-first throughout except for BorderColor
 * and FullScreenMode, which are declared get-first. That looks like a
 * transcription slip and is not: it is the order in `control.odl`, and the
 * order in `control.odl` is the vtable.
 */
export const IVIDEO_WINDOW_SLOTS = [
    ...IDISPATCH_SLOTS,
    'HRESULT put_Caption(BSTR strCaption)',
    'HRESULT get_Caption(BSTR *strCaption)',
    'HRESULT put_WindowStyle(long WindowStyle)',
    'HRESULT get_WindowStyle(long *pWindowStyle)',
    'HRESULT put_WindowStyleEx(long WindowStyleEx)',
    'HRESULT get_WindowStyleEx(long *pWindowStyleEx)',
    'HRESULT put_AutoShow(long AutoShow)',
    'HRESULT get_AutoShow(long *pAutoShow)',
    'HRESULT put_WindowState(long WindowState)',
    'HRESULT get_WindowState(long *pWindowState)',
    'HRESULT put_BackgroundPalette(long BackgroundPalette)',
    'HRESULT get_BackgroundPalette(long *pBackgroundPalette)',
    'HRESULT put_Visible(long Visible)',
    'HRESULT get_Visible(long *pVisible)',
    'HRESULT put_Left(long Left)',
    'HRESULT get_Left(long *pLeft)',
    'HRESULT put_Width(long Width)',
    'HRESULT get_Width(long *pWidth)',
    'HRESULT put_Top(long Top)',
    'HRESULT get_Top(long *pTop)',
    'HRESULT put_Height(long Height)',
    'HRESULT get_Height(long *pHeight)',
    'HRESULT put_Owner(OAHWND Owner)',
    'HRESULT get_Owner(OAHWND *Owner)',
    'HRESULT put_MessageDrain(OAHWND Drain)',
    'HRESULT get_MessageDrain(OAHWND *Drain)',
    'HRESULT get_BorderColor(long *pBorderColor)',
    'HRESULT put_BorderColor(long BorderColor)',
    'HRESULT get_FullScreenMode(long *pFullScreenMode)',
    'HRESULT put_FullScreenMode(long FullScreenMode)',
    'HRESULT SetWindowForeground(long Focus)',
    'HRESULT NotifyOwnerMessage(OAHWND hwnd, long uMsg, LONG_PTR wParam, LONG_PTR lParam)',
    'HRESULT SetWindowPosition(long Left, long Top, long Width, long Height)',
    'HRESULT GetWindowPosition(long *pLeft, long *pTop, long *pWidth, long *pHeight)',
    'HRESULT GetMinIdealImageSize(long *pWidth, long *pHeight)',
    'HRESULT GetMaxIdealImageSize(long *pWidth, long *pHeight)',
    'HRESULT GetRestorePosition(long *pLeft, long *pTop, long *pWidth, long *pHeight)',
    'HRESULT HideCursor(long HideCursor)',
    'HRESULT IsCursorHidden(long *CursorHidden)',
];

export const IBASIC_VIDEO_SLOTS = [
    ...IDISPATCH_SLOTS,
    'HRESULT get_AvgTimePerFrame(REFTIME *pAvgTimePerFrame)',
    'HRESULT get_BitRate(long *pBitRate)',
    'HRESULT get_BitErrorRate(long *pBitErrorRate)',
    'HRESULT get_VideoWidth(long *pVideoWidth)',
    'HRESULT get_VideoHeight(long *pVideoHeight)',
    'HRESULT put_SourceLeft(long SourceLeft)',
    'HRESULT get_SourceLeft(long *pSourceLeft)',
    'HRESULT put_SourceWidth(long SourceWidth)',
    'HRESULT get_SourceWidth(long *pSourceWidth)',
    'HRESULT put_SourceTop(long SourceTop)',
    'HRESULT get_SourceTop(long *pSourceTop)',
    'HRESULT put_SourceHeight(long SourceHeight)',
    'HRESULT get_SourceHeight(long *pSourceHeight)',
    'HRESULT put_DestinationLeft(long DestinationLeft)',
    'HRESULT get_DestinationLeft(long *pDestinationLeft)',
    'HRESULT put_DestinationWidth(long DestinationWidth)',
    'HRESULT get_DestinationWidth(long *pDestinationWidth)',
    'HRESULT put_DestinationTop(long DestinationTop)',
    'HRESULT get_DestinationTop(long *pDestinationTop)',
    'HRESULT put_DestinationHeight(long DestinationHeight)',
    'HRESULT get_DestinationHeight(long *pDestinationHeight)',
    'HRESULT SetSourcePosition(long Left, long Top, long Width, long Height)',
    'HRESULT GetSourcePosition(long *pLeft, long *pTop, long *pWidth, long *pHeight)',
    'HRESULT SetDefaultSourcePosition(void)',
    'HRESULT SetDestinationPosition(long Left, long Top, long Width, long Height)',
    'HRESULT GetDestinationPosition(long *pLeft, long *pTop, long *pWidth, long *pHeight)',
    'HRESULT SetDefaultDestinationPosition(void)',
    'HRESULT GetVideoSize(long *pWidth, long *pHeight)',
    'HRESULT GetVideoPaletteEntries(long StartIndex, long Entries, long *pRetrieved, long '
        + '*pPalette)',
    'HRESULT GetCurrentImage(long *pBufferSize, long *pDIBImage)',
    'HRESULT IsUsingDefaultSource(void)',
    'HRESULT IsUsingDefaultDestination(void)',
];

export const IBASIC_AUDIO_SLOTS = [
    ...IDISPATCH_SLOTS,
    'HRESULT put_Volume(long Volume)',
    'HRESULT get_Volume(long *pVolume)',
    'HRESULT put_Balance(long Balance)',
    'HRESULT get_Balance(long *pBalance)',
];

/**
 * IMediaPosition. Every REFTIME and every `double` here is two words, which is
 * why the setters count two and the getters -- which take a pointer -- count one.
 */
export const IMEDIA_POSITION_SLOTS = [
    ...IDISPATCH_SLOTS,
    'HRESULT get_Duration(REFTIME *plength)',
    'HRESULT put_CurrentPosition(REFTIME llTime)',
    'HRESULT get_CurrentPosition(REFTIME *pllTime)',
    'HRESULT get_StopTime(REFTIME *pllTime)',
    'HRESULT put_StopTime(REFTIME llTime)',
    'HRESULT get_PrerollTime(REFTIME *pllTime)',
    'HRESULT put_PrerollTime(REFTIME llTime)',
    'HRESULT put_Rate(double dRate)',
    'HRESULT get_Rate(double *pdRate)',
    'HRESULT CanSeekForward(LONG *pCanSeekForward)',
    'HRESULT CanSeekBackward(LONG *pCanSeekBackward)',
];

/**
 * IMediaSeeking. The odd one out among the seeking interfaces: it derives
 * straight from IUnknown, so its methods begin at slot three and there is no
 * IDispatch block. LONGLONG positions travel by pointer, except the one
 * `ConvertTimeFormat` takes by value; `SetRate` takes a double by value.
 */
export const IMEDIA_SEEKING_SLOTS = [
    'HRESULT GetCapabilities(DWORD *pCapabilities)',
    'HRESULT CheckCapabilities(DWORD *pCapabilities)',
    'HRESULT IsFormatSupported(const GUID *pFormat)',
    'HRESULT QueryPreferredFormat(GUID *pFormat)',
    'HRESULT GetTimeFormat(GUID *pFormat)',
    'HRESULT IsUsingTimeFormat(const GUID *pFormat)',
    'HRESULT SetTimeFormat(const GUID *pFormat)',
    'HRESULT GetDuration(LONGLONG *pDuration)',
    'HRESULT GetStopPosition(LONGLONG *pStop)',
    'HRESULT GetCurrentPosition(LONGLONG *pCurrent)',
    'HRESULT ConvertTimeFormat(LONGLONG *pTarget, const GUID *pTargetFormat, LONGLONG Source, '
        + 'const GUID *pSourceFormat)',
    'HRESULT SetPositions(LONGLONG *pCurrent, DWORD dwCurrentFlags, LONGLONG *pStop, DWORD '
        + 'dwStopFlags)',
    'HRESULT GetPositions(LONGLONG *pCurrent, LONGLONG *pStop)',
    'HRESULT GetAvailable(LONGLONG *pEarliest, LONGLONG *pLatest)',
    'HRESULT SetRate(double dRate)',
    'HRESULT GetRate(double *pdRate)',
    'HRESULT GetPreroll(LONGLONG *pllPreroll)',
];

/**
 * IFilterMapper, which is IUnknown-derived. A CLSID it takes by value is four
 * dwords on the stack.
 */
export const IFILTER_MAPPER_SLOTS = [
    'HRESULT RegisterFilter(CLSID clsid, LPCWSTR Name, DWORD dwMerit)',
    'HRESULT RegisterFilterInstance(CLSID clsid, LPCWSTR Name, CLSID *MRId)',
    'HRESULT RegisterPin(CLSID Filter, LPCWSTR Name, BOOL bRendered, BOOL bOutput, BOOL bZero, '
        + 'BOOL bMany, CLSID ConnectsToFilter, LPCWSTR ConnectsToPin)',
    'HRESULT RegisterPinType(CLSID clsFilter, LPCWSTR strName, CLSID clsMajorType, CLSID '
        + 'clsSubType)',
    'HRESULT UnregisterFilter(CLSID Filter)',
    'HRESULT UnregisterFilterInstance(CLSID MRId)',
    'HRESULT UnregisterPin(CLSID Filter, LPCWSTR Name)',
    'HRESULT EnumMatchingFilters(IEnumRegFilters **ppEnum, DWORD dwMerit, BOOL bInputNeeded, '
        + 'CLSID clsInMaj, CLSID clsInSub, BOOL bRender, BOOL bOututNeeded, CLSID clsOutMaj, '
        + 'CLSID clsOutSub)',
];

/** IFilterMapper2, which is IUnknown-derived. */
export const IFILTER_MAPPER2_SLOTS = [
    'HRESULT CreateCategory(REFCLSID clsidCategory, DWORD dwCategoryMerit, LPCWSTR Description)',
    'HRESULT UnregisterFilter(const CLSID *pclsidCategory, LPCOLESTR szInstance, REFCLSID '
        + 'Filter)',
    'HRESULT RegisterFilter(REFCLSID clsidFilter, LPCWSTR Name, IMoniker **ppMoniker, const '
        + 'CLSID *pclsidCategory, LPCOLESTR szInstance, const REGFILTER2 *prf2)',
    'HRESULT EnumMatchingFilters(IEnumMoniker **ppEnum, DWORD dwFlags, BOOL bExactMatch, DWORD '
        + 'dwMerit, BOOL bInputNeeded, DWORD cInputTypes, const GUID *pInputTypes, const '
        + 'REGPINMEDIUM *pMedIn, const CLSID *pPinCategoryIn, BOOL bRender, BOOL bOutputNeeded, '
        + 'DWORD cOutputTypes, const GUID *pOutputTypes, const REGPINMEDIUM *pMedOut, const '
        + 'CLSID *pPinCategoryOut)',
];

/** The filter graph's other faces, as quartz's graph answers QueryInterface for them. */
export const IID_IFILTER_GRAPH2 = '{36B73882-C2C8-11CF-8B46-00805F6CEF60}';
export const IID_IBASIC_VIDEO2 = '{329BB360-F6EA-11D1-9038-00A0C9697298}';
export const IID_IFILTER_MAPPER3 = '{B79BB0B1-33C1-11D1-ABE1-00A0C905F375}';
export const IID_IGRAPH_CONFIG = '{03A1EB8E-32BF-4245-8502-114D08A9CB88}';
export const IID_IGRAPH_VERSION = '{56A868AB-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IOBJECT_WITH_SITE = '{FC4801A3-2BA9-11CF-A229-00AA003D7352}';
export const IID_IVIDEO_FRAME_STEP = '{E46A9787-2B71-444D-A4B5-1FAB7B708D6A}';

/** IFilterGraph2: IGraphBuilder and three more. */
export const IFILTER_GRAPH2_SLOTS = [
    ...IGRAPH_BUILDER_SLOTS,
    'HRESULT AddSourceFilterForMoniker(IMoniker *pMoniker, IBindCtx *pCtx, LPCWSTR '
        + 'lpcwstrFilterName, IBaseFilter **ppFilter)',
    'HRESULT ReconnectEx(IPin *ppin, const AM_MEDIA_TYPE *pmt)',
    'HRESULT RenderEx(IPin *pPinOut, DWORD dwFlags, DWORD *pvContext)',
];

/** IBasicVideo2: IBasicVideo and its preferred aspect ratio. */
export const IBASIC_VIDEO2_SLOTS = [
    ...IBASIC_VIDEO_SLOTS,
    'HRESULT GetPreferredAspectRatio(long *plAspectX, long *plAspectY)',
];

/** IFilterMapper3: IFilterMapper2 and the device enumerator it uses. */
export const IFILTER_MAPPER3_SLOTS = [
    ...IFILTER_MAPPER2_SLOTS,
    'HRESULT GetICreateDevEnum(ICreateDevEnum **ppEnum)',
];

/** IGraphConfig, the dynamic reconnection of a running graph. */
export const IGRAPH_CONFIG_SLOTS = [
    'HRESULT Reconnect(IPin *pOutputPin, IPin *pInputPin, const AM_MEDIA_TYPE '
        + '*pmtFirstConnection, IBaseFilter *pUsingFilter, HANDLE hAbortEvent, DWORD dwFlags)',
    'HRESULT Reconfigure(IGraphConfigCallback *pCallback, PVOID pvContext, DWORD dwFlags, HANDLE '
        + 'hAbortEvent)',
    'HRESULT AddFilterToCache(IBaseFilter *pFilter)',
    'HRESULT EnumCacheFilter(IEnumFilters **pEnum)',
    'HRESULT RemoveFilterFromCache(IBaseFilter *pFilter)',
    'HRESULT GetStartTime(REFERENCE_TIME *prtStart)',
    'HRESULT PushThroughData(IPin *pOutputPin, IPinConnection *pConnection, HANDLE hEventAbort)',
    'HRESULT SetFilterFlags(IBaseFilter *pFilter, DWORD dwFlags)',
    'HRESULT GetFilterFlags(IBaseFilter *pFilter, DWORD *pdwFlags)',
    'HRESULT RemoveFilterEx(IBaseFilter *pFilter, DWORD Flags)',
];

/** IGraphVersion. */
export const IGRAPH_VERSION_SLOTS = [
    'HRESULT QueryVersion(LONG *pVersion)',
];

/** IObjectWithSite. */
export const IOBJECT_WITH_SITE_SLOTS = [
    'HRESULT SetSite(IUnknown *pUnkSite)',
    'HRESULT GetSite(REFIID riid, void **ppvSite)',
];

/** IVideoFrameStep. */
export const IVIDEO_FRAME_STEP_SLOTS = [
    'HRESULT Step(DWORD dwFrames, IUnknown *pStepObject)',
    'HRESULT CanStep(long bMultiple, IUnknown *pStepObject)',
    'HRESULT CancelStep(void)',
];

/*
 * The streaming half: the interfaces a filter a program wrote itself -- a
 * renderer that copies frames into a texture, built on the SDK's base classes
 * -- is joined to a graph and fed through. All IUnknown-derived.
 */

export const IID_IPERSIST = '{0000010C-0000-0000-C000-000000000046}';
export const IID_IMEDIA_FILTER = '{56A86899-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IBASE_FILTER = '{56A86895-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IPIN = '{56A86891-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IMEM_INPUT_PIN = '{56A8689D-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IMEM_ALLOCATOR = '{56A8689C-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IMEDIA_SAMPLE = '{56A8689A-0AD4-11CE-B03A-0020AF0BA770}';
export const IID_IMEDIA_EVENT_SINK = '{56A868A2-0AD4-11CE-B03A-0020AF0BA770}';

/** The class this file's source filter reports from IPersist::GetClassID: File Source (Async.). */
export const CLSID_ASYNC_READER = '{E436EBB5-524F-11CE-9F53-0020AF0BA770}';

/** IMediaFilter, which IBaseFilter extends after IPersist's one. `Run` takes a REFERENCE_TIME. */
export const IMEDIA_FILTER_SLOTS = [
    'HRESULT GetClassID(CLSID *pClassID)',
    'HRESULT Stop(void)',
    'HRESULT Pause(void)',
    'HRESULT Run(REFERENCE_TIME tStart)',
    'HRESULT GetState(DWORD dwMilliSecsTimeout, FILTER_STATE *State)',
    'HRESULT SetSyncSource(IReferenceClock *pClock)',
    'HRESULT GetSyncSource(IReferenceClock **pClock)',
];

export const IBASE_FILTER_SLOTS = [
    ...IMEDIA_FILTER_SLOTS,
    'HRESULT EnumPins(IEnumPins **ppEnum)',
    'HRESULT FindPin(LPCWSTR Id, IPin **ppPin)',
    'HRESULT QueryFilterInfo(FILTER_INFO *pInfo)',
    'HRESULT JoinFilterGraph(IFilterGraph *pGraph, LPCWSTR pName)',
    'HRESULT QueryVendorInfo(LPWSTR *pVendorInfo)',
];

/** IPin. `NewSegment` takes two REFERENCE_TIMEs and a double: six words. */
export const IPIN_SLOTS = [
    'HRESULT Connect(IPin *pReceivePin, const AM_MEDIA_TYPE *pmt)',
    'HRESULT ReceiveConnection(IPin *pConnector, const AM_MEDIA_TYPE *pmt)',
    'HRESULT Disconnect(void)',
    'HRESULT ConnectedTo(IPin **pPin)',
    'HRESULT ConnectionMediaType(AM_MEDIA_TYPE *pmt)',
    'HRESULT QueryPinInfo(PIN_INFO *pInfo)',
    'HRESULT QueryDirection(PIN_DIRECTION *pPinDir)',
    'HRESULT QueryId(LPWSTR *Id)',
    'HRESULT QueryAccept(const AM_MEDIA_TYPE *pmt)',
    'HRESULT EnumMediaTypes(IEnumMediaTypes **ppEnum)',
    'HRESULT QueryInternalConnections(IPin **apPin, ULONG *nPin)',
    'HRESULT EndOfStream(void)',
    'HRESULT BeginFlush(void)',
    'HRESULT EndFlush(void)',
    'HRESULT NewSegment(REFERENCE_TIME tStart, REFERENCE_TIME tStop, double dRate)',
];

/** FILTER_INFO and PIN_INFO hold their names inline, this many wide characters. */
export const MAX_NAME = 128;
export const FILTER_INFO = struct([['achName', 'u16', MAX_NAME], ['pGraph', 'ptr']]);
export const PIN_INFO = struct([['pFilter', 'ptr'], ['dir', 'u32'], ['achName', 'u16', MAX_NAME]]);

/** Slot numbers in a vtable, IUnknown's three counted, for calling a program's own objects. */
export const VTABLE = {
    AddRef: 1,
    Release: 2,
    QueryInterface: 0,
    /** IReferenceClock */
    ClockGetTime: 3,
    /** IAMFilterMiscFlags */
    GetMiscFlags: 3,
    /** IMediaSeeking */
    SeekingGetCapabilities: 3,
    SeekingGetDuration: 10,
    SeekingGetStopPosition: 11,
    SeekingSetPositions: 14,
    /** IFilterGraph, IFilterMapper2 and IMoniker */
    GraphAddFilter: 3,
    GraphRemoveFilter: 4,
    MapperEnumMatchingFilters: 6,
    MonikerBindToObject: 8,
    /** IBaseFilter */
    FilterStop: 4,
    FilterPause: 5,
    FilterRun: 6,
    FilterSetSyncSource: 8,
    FilterEnumPins: 10,
    FilterQueryInfo: 12,
    FilterJoinGraph: 13,
    /** IEnumPins */
    EnumNext: 3,
    /** IPin */
    PinConnect: 3,
    PinReceiveConnection: 4,
    PinDisconnect: 5,
    PinConnectedTo: 6,
    PinQueryPinInfo: 8,
    PinQueryDirection: 9,
    PinEnumMediaTypes: 12,
    PinEndOfStream: 14,
    PinBeginFlush: 15,
    PinEndFlush: 16,
    /** IMemInputPin */
    MemNotifyAllocator: 4,
    MemReceive: 6,
};

export const IMEM_ALLOCATOR_SLOTS = [
    'HRESULT SetProperties(ALLOCATOR_PROPERTIES *pRequest, ALLOCATOR_PROPERTIES *pActual)',
    'HRESULT GetProperties(ALLOCATOR_PROPERTIES *pProps)',
    'HRESULT Commit(void)',
    'HRESULT Decommit(void)',
    'HRESULT GetBuffer(IMediaSample **ppBuffer, REFERENCE_TIME *pStartTime, REFERENCE_TIME '
        + '*pEndTime, DWORD dwFlags)',
    'HRESULT ReleaseBuffer(IMediaSample *pBuffer)',
];

/**
 * IMediaSample. `GetSize` and `GetActualDataLength` answer the number itself
 * rather than an HRESULT, which is how the header declares them.
 */
export const IMEDIA_SAMPLE_SLOTS = [
    'HRESULT GetPointer(BYTE **ppBuffer)',
    'long GetSize(void)',
    'HRESULT GetTime(REFERENCE_TIME *pTimeStart, REFERENCE_TIME *pTimeEnd)',
    'HRESULT SetTime(REFERENCE_TIME *pTimeStart, REFERENCE_TIME *pTimeEnd)',
    'HRESULT IsSyncPoint(void)',
    'HRESULT SetSyncPoint(BOOL bIsSyncPoint)',
    'HRESULT IsPreroll(void)',
    'HRESULT SetPreroll(BOOL bIsPreroll)',
    'long GetActualDataLength(void)',
    'HRESULT SetActualDataLength(long length)',
    'HRESULT GetMediaType(AM_MEDIA_TYPE **ppMediaType)',
    'HRESULT SetMediaType(AM_MEDIA_TYPE *pMediaType)',
    'HRESULT IsDiscontinuity(void)',
    'HRESULT SetDiscontinuity(BOOL bDiscontinuity)',
    'HRESULT GetMediaTime(LONGLONG *pTimeStart, LONGLONG *pTimeEnd)',
    'HRESULT SetMediaTime(LONGLONG *pTimeStart, LONGLONG *pTimeEnd)',
];

/** The allocator two pins agree on when neither brings its own. */
export const CLSID_MEMORY_ALLOCATOR = '{1E651CC0-B199-11D0-8212-00C04FC32C45}';
export const IID_IMEDIA_SAMPLE2 = '{36B73884-C2C8-11CF-8B46-00805F6CEF60}';

/** IMediaSample2: IMediaSample's slots, then the properties block both ways. */
export const IMEDIA_SAMPLE2_SLOTS = [
    ...IMEDIA_SAMPLE_SLOTS,
    'HRESULT GetProperties(DWORD cbProperties, BYTE *pbProperties)',
    'HRESULT SetProperties(DWORD cbProperties, const BYTE *pbProperties)',
];

/** quartz's own reference clock, the one a graph runs on when no renderer offers one. */
export const CLSID_SYSTEM_CLOCK = '{E436EBB1-524F-11CE-9F53-0020AF0BA770}';
export const IID_IREFERENCE_CLOCK = '{56A86897-0AD4-11CE-B03A-0020AF0BA770}';

/**
 * IReferenceClock. The two Advise methods take two REFERENCE_TIMEs by value:
 * six words each, the handle and the cookie's address after them.
 */
export const IREFERENCE_CLOCK_SLOTS = [
    'HRESULT GetTime(REFERENCE_TIME *pTime)',
    'HRESULT AdviseTime(REFERENCE_TIME baseTime, REFERENCE_TIME streamTime, HEVENT hEvent, '
        + 'DWORD_PTR *pdwAdviseCookie)',
    'HRESULT AdvisePeriodic(REFERENCE_TIME startTime, REFERENCE_TIME periodTime, HSEMAPHORE '
        + 'hSemaphore, DWORD_PTR *pdwAdviseCookie)',
    'HRESULT Unadvise(DWORD_PTR dwAdviseCookie)',
];

/** What a filter tells its graph through: `Notify(EventCode, Param1, Param2)`. */
export const IMEDIA_EVENT_SINK_SLOTS = [
    'HRESULT Notify(long EventCode, LONG_PTR EventParam1, LONG_PTR EventParam2)',
];
