/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Windows Imaging Component's interfaces and GUIDs, as wincodec.h
 * publishes them: each interface's IID, the one it derives from and its own
 * methods' signatures in vtable order. Data, not behaviour: `objects.js`
 * gives the methods their meaning.
 */

import { slotsOf } from '../../../system/signature.js';

/** @typedef {{ iid: string, base: string, methods: ReturnType<typeof slotsOf> }} InterfaceLayout */

/** @type {Record<string, InterfaceLayout>} */
export const INTERFACES = {
    IStream: {
        iid: '{0000000C-0000-0000-C000-000000000046}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT Read(void *pv, ULONG cb, ULONG *pcbRead)',
            'HRESULT Write(const void *pv, ULONG cb, ULONG *pcbWritten)',
            'HRESULT Seek(LARGE_INTEGER dlibMove, DWORD dwOrigin, ULARGE_INTEGER *plibNewPosition)',
            'HRESULT SetSize(ULARGE_INTEGER libNewSize)',
            'HRESULT CopyTo(IStream *pstm, ULARGE_INTEGER cb, ULARGE_INTEGER *pcbRead, '
                + 'ULARGE_INTEGER *pcbWritten)',
            'HRESULT Commit(DWORD grfCommitFlags)',
            'HRESULT Revert(void)',
            'HRESULT LockRegion(ULARGE_INTEGER libOffset, ULARGE_INTEGER cb, DWORD dwLockType)',
            'HRESULT UnlockRegion(ULARGE_INTEGER libOffset, ULARGE_INTEGER cb, DWORD dwLockType)',
            'HRESULT Stat(STATSTG *pstatstg, DWORD grfStatFlag)',
            'HRESULT Clone(IStream **ppstm)',
        ]) },
    IWICColorContext: {
        iid: '{3C613A02-34B2-44EA-9A7C-45AEA9C6FD6D}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT InitializeFromFilename(LPCWSTR wzFilename)',
            'HRESULT InitializeFromMemory(const BYTE *pbBuffer, UINT cbBufferSize)',
            'HRESULT InitializeFromExifColorSpace(UINT value)',
            'HRESULT GetType(WICColorContextType *pType)',
            'HRESULT GetProfileBytes(UINT cbBuffer, BYTE *pbBuffer, UINT *pcbActual)',
            'HRESULT GetExifColorSpace(UINT *pValue)',
        ]) },
    IWICBitmapSource: {
        iid: '{00000120-A8F2-4877-BA0A-FD2B6645FB94}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT GetSize(UINT *puiWidth, UINT *puiHeight)',
            'HRESULT GetPixelFormat(WICPixelFormatGUID *pPixelFormat)',
            'HRESULT GetResolution(double *pDpiX, double *pDpiY)',
            'HRESULT CopyPalette(IWICPalette *pIPalette)',
            'HRESULT CopyPixels(const WICRect *prc, UINT cbStride, UINT cbBufferSize, '
                + 'BYTE *pbBuffer)',
        ]) },
    IWICBitmapLock: {
        iid: '{00000123-A8F2-4877-BA0A-FD2B6645FB94}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT GetSize(UINT *puiWidth, UINT *puiHeight)',
            'HRESULT GetStride(UINT *pcbStride)',
            'HRESULT GetDataPointer(UINT *pcbBufferSize, WICInProcPointer *ppbData)',
            'HRESULT GetPixelFormat(WICPixelFormatGUID *pPixelFormat)',
        ]) },
    IWICBitmapFlipRotator: {
        iid: '{5009834F-2D6A-41CE-9E1B-17C5AFF7A782}', base: 'IWICBitmapSource',
        methods: slotsOf([
            'HRESULT Initialize(IWICBitmapSource *pISource, WICBitmapTransformOptions options)',
        ]) },
    IWICBitmap: {
        iid: '{00000121-A8F2-4877-BA0A-FD2B6645FB94}', base: 'IWICBitmapSource',
        methods: slotsOf([
            'HRESULT Lock(const WICRect *prcLock, DWORD flags, IWICBitmapLock **ppILock)',
            'HRESULT SetPalette(IWICPalette *pIPalette)',
            'HRESULT SetResolution(double dpiX, double dpiY)',
        ]) },
    IWICPalette: {
        iid: '{00000040-A8F2-4877-BA0A-FD2B6645FB94}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT InitializePredefined(WICBitmapPaletteType ePaletteType, '
                + 'BOOL fAddTransparentColor)',
            'HRESULT InitializeCustom(WICColor *pColors, UINT cCount)',
            'HRESULT InitializeFromBitmap(IWICBitmapSource *pISurface, UINT cCount, '
                + 'BOOL fAddTransparentColor)',
            'HRESULT InitializeFromPalette(IWICPalette *pIPalette)',
            'HRESULT GetType(WICBitmapPaletteType *pePaletteType)',
            'HRESULT GetColorCount(UINT *pcCount)',
            'HRESULT GetColors(UINT cCount, WICColor *pColors, UINT *pcActualColors)',
            'HRESULT IsBlackWhite(BOOL *pfIsBlackWhite)',
            'HRESULT IsGrayscale(BOOL *pfIsGrayscale)',
            'HRESULT HasAlpha(BOOL *pfHasAlpha)',
        ]) },
    IWICComponentInfo: {
        iid: '{23BC3F0A-698B-4357-886B-F24D50671334}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT GetComponentType(WICComponentType *pType)',
            'HRESULT GetCLSID(CLSID *pclsid)',
            'HRESULT GetSigningStatus(DWORD *pStatus)',
            'HRESULT GetAuthor(UINT cchAuthor, WCHAR *wzAuthor, UINT *pcchActual)',
            'HRESULT GetVendorGUID(GUID *pguidVendor)',
            'HRESULT GetVersion(UINT cchVersion, WCHAR *wzVersion, UINT *pcchActual)',
            'HRESULT GetSpecVersion(UINT cchSpecVersion, WCHAR *wzSpecVersion, UINT *pcchActual)',
            'HRESULT GetFriendlyName(UINT cchFriendlyName, WCHAR *wzFriendlyName, '
                + 'UINT *pcchActual)',
        ]) },
    IWICMetadataQueryReader: {
        iid: '{30989668-E1C9-4597-B395-458EEDB808DF}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT GetContainerFormat(GUID *pguidContainerFormat)',
            'HRESULT GetLocation(UINT cchMaxLength, WCHAR *wzNamespace, UINT *pcchActualLength)',
            'HRESULT GetMetadataByName(LPCWSTR wzName, PROPVARIANT *pvarValue)',
            'HRESULT GetEnumerator(IEnumString **ppIEnumString)',
        ]) },
    IWICBitmapFrameDecode: {
        iid: '{3B16811B-6A43-4EC9-A813-3D930C13B940}', base: 'IWICBitmapSource',
        methods: slotsOf([
            'HRESULT GetMetadataQueryReader(IWICMetadataQueryReader **ppIMetadataQueryReader)',
            'HRESULT GetColorContexts(UINT cCount, IWICColorContext **ppIColorContexts, '
                + 'UINT *pcActualCount)',
            'HRESULT GetThumbnail(IWICBitmapSource **ppIThumbnail)',
        ]) },
    IWICPixelFormatInfo: {
        iid: '{E8EDA601-3D48-431A-AB44-69059BE88BBE}', base: 'IWICComponentInfo',
        methods: slotsOf([
            'HRESULT GetFormatGUID(GUID *pFormat)',
            'HRESULT GetColorContext(IWICColorContext **ppIColorContext)',
            'HRESULT GetBitsPerPixel(UINT *puiBitsPerPixel)',
            'HRESULT GetChannelCount(UINT *puiChannelCount)',
            'HRESULT GetChannelMask(UINT uiChannelIndex, UINT cbMaskBuffer, BYTE *pbMaskBuffer, '
                + 'UINT *pcbActual)',
        ]) },
    IWICPixelFormatInfo2: {
        iid: '{A9DB33A2-AF5F-43C7-B679-74F5984B5AA4}', base: 'IWICPixelFormatInfo',
        methods: slotsOf([
            'HRESULT SupportsTransparency(BOOL *pfSupportsTransparency)',
            'HRESULT GetNumericRepresentation('
                + 'WICPixelFormatNumericRepresentation *pNumericRepresentation)',
        ]) },
    IWICBitmapCodecInfo: {
        iid: '{E87A44C4-B76E-4C47-8B09-298EB12A2714}', base: 'IWICComponentInfo',
        methods: slotsOf([
            'HRESULT GetContainerFormat(GUID *pguidContainerFormat)',
            'HRESULT GetPixelFormats(UINT cFormats, GUID *pguidPixelFormats, UINT *pcActual)',
            'HRESULT GetColorManagementVersion(UINT cchColorManagementVersion, '
                + 'WCHAR *wzColorManagementVersion, UINT *pcchActual)',
            'HRESULT GetDeviceManufacturer(UINT cchDeviceManufacturer, '
                + 'WCHAR *wzDeviceManufacturer, UINT *pcchActual)',
            'HRESULT GetDeviceModels(UINT cchDeviceModels, WCHAR *wzDeviceModels, '
                + 'UINT *pcchActual)',
            'HRESULT GetMimeTypes(UINT cchMimeTypes, WCHAR *wzMimeTypes, UINT *pcchActual)',
            'HRESULT GetFileExtensions(UINT cchFileExtensions, WCHAR *wzFileExtensions, '
                + 'UINT *pcchActual)',
            'HRESULT DoesSupportAnimation(BOOL *pfSupportAnimation)',
            'HRESULT DoesSupportChromaKey(BOOL *pfSupportChromakey)',
            'HRESULT DoesSupportLossless(BOOL *pfSupportLossless)',
            'HRESULT DoesSupportMultiframe(BOOL *pfSupportMultiframe)',
            'HRESULT MatchesMimeType(LPCWSTR wzMimeType, BOOL *pfMatches)',
        ]) },
    IWICBitmapDecoderInfo: {
        iid: '{D8CD007F-D08F-4191-9BFC-236EA7F0E4B5}', base: 'IWICBitmapCodecInfo',
        methods: slotsOf([
            'HRESULT GetPatterns(UINT cbSizePatterns, WICBitmapPattern *pPatterns, '
                + 'UINT *pcPatterns, UINT *pcbPatternsActual)',
            'HRESULT MatchesPattern(IStream *pIStream, BOOL *pfMatches)',
            'HRESULT CreateInstance(IWICBitmapDecoder **ppIBitmapDecoder)',
        ]) },
    IWICBitmapDecoder: {
        iid: '{9EDDE9E7-8DEE-47EA-99DF-E6FAF2ED44BF}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT QueryCapability(IStream *pIStream, DWORD *pdwCapability)',
            'HRESULT Initialize(IStream *pIStream, WICDecodeOptions cacheOptions)',
            'HRESULT GetContainerFormat(GUID *pguidContainerFormat)',
            'HRESULT GetDecoderInfo(IWICBitmapDecoderInfo **ppIDecoderInfo)',
            'HRESULT CopyPalette(IWICPalette *pIPalette)',
            'HRESULT GetMetadataQueryReader(IWICMetadataQueryReader **ppIMetadataQueryReader)',
            'HRESULT GetPreview(IWICBitmapSource **ppIBitmapSource)',
            'HRESULT GetColorContexts(UINT cCount, IWICColorContext **ppIColorContexts, '
                + 'UINT *pcActualCount)',
            'HRESULT GetThumbnail(IWICBitmapSource **ppIThumbnail)',
            'HRESULT GetFrameCount(UINT *pCount)',
            'HRESULT GetFrame(UINT index, IWICBitmapFrameDecode **ppIBitmapFrame)',
        ]) },
    IWICBitmapFrameEncode: {
        iid: '{00000105-A8F2-4877-BA0A-FD2B6645FB94}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT Initialize(IPropertyBag2 *pIEncoderOptions)',
            'HRESULT SetSize(UINT uiWidth, UINT uiHeight)',
            'HRESULT SetResolution(double dpiX, double dpiY)',
            'HRESULT SetPixelFormat(WICPixelFormatGUID *pPixelFormat)',
            'HRESULT SetColorContexts(UINT cCount, IWICColorContext **ppIColorContext)',
            'HRESULT SetPalette(IWICPalette *pIPalette)',
            'HRESULT SetThumbnail(IWICBitmapSource *pIThumbnail)',
            'HRESULT WritePixels(UINT lineCount, UINT cbStride, UINT cbBufferSize, BYTE *pbPixels)',
            'HRESULT WriteSource(IWICBitmapSource *pIBitmapSource, WICRect *prc)',
            'HRESULT Commit(void)',
            'HRESULT GetMetadataQueryWriter(IWICMetadataQueryWriter **ppIMetadataQueryWriter)',
        ]) },
    IPropertyBag2: {
        iid: '{22F55882-280B-11D0-A8A9-00A0C90C2004}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT Read(ULONG cProperties, PROPBAG2 *pPropBag, IErrorLog *pErrLog, '
                + 'VARIANT *pvarValue, HRESULT *phrError)',
            'HRESULT Write(ULONG cProperties, PROPBAG2 *pPropBag, VARIANT *pvarValue)',
            'HRESULT CountProperties(ULONG *pcProperties)',
            'HRESULT GetPropertyInfo(ULONG iProperty, ULONG cProperties, PROPBAG2 *pPropBag, '
                + 'ULONG *pcProperties)',
            'HRESULT LoadObject(LPCOLESTR pstrName, DWORD dwHint, IUnknown *pUnkObject, '
                + 'IErrorLog *pErrLog)',
        ]) },
    IWICBitmapEncoderInfo: {
        iid: '{94C9B4EE-A09F-4F92-8A1E-4A9BCE7E76FB}', base: 'IWICBitmapCodecInfo',
        methods: slotsOf([
            'HRESULT CreateInstance(IWICBitmapEncoder **ppIBitmapEncoder)',
        ]) },
    IWICBitmapEncoder: {
        iid: '{00000103-A8F2-4877-BA0A-FD2B6645FB94}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT Initialize(IStream *pIStream, WICBitmapEncoderCacheOption cacheOption)',
            'HRESULT GetContainerFormat(GUID *pguidContainerFormat)',
            'HRESULT GetEncoderInfo(IWICBitmapEncoderInfo **ppIEncoderInfo)',
            'HRESULT SetColorContexts(UINT cCount, IWICColorContext **ppIColorContext)',
            'HRESULT SetPalette(IWICPalette *pIPalette)',
            'HRESULT SetThumbnail(IWICBitmapSource *pIThumbnail)',
            'HRESULT SetPreview(IWICBitmapSource *pIPreview)',
            'HRESULT CreateNewFrame(IWICBitmapFrameEncode **ppIFrameEncode, '
                + 'IPropertyBag2 **ppIEncoderOptions)',
            'HRESULT Commit(void)',
            'HRESULT GetMetadataQueryWriter(IWICMetadataQueryWriter **ppIMetadataQueryWriter)',
        ]) },
    IWICFormatConverter: {
        iid: '{00000301-A8F2-4877-BA0A-FD2B6645FB94}', base: 'IWICBitmapSource',
        methods: slotsOf([
            'HRESULT Initialize(IWICBitmapSource *pISource, REFWICPixelFormatGUID dstFormat, '
                + 'WICBitmapDitherType dither, IWICPalette *pIPalette, '
                + 'double alphaThresholdPercent, WICBitmapPaletteType paletteTranslate)',
            'HRESULT CanConvert(REFWICPixelFormatGUID srcPixelFormat, '
                + 'REFWICPixelFormatGUID dstPixelFormat, BOOL *pfCanConvert)',
        ]) },
    IWICFormatConverterInfo: {
        iid: '{9F34FB65-13F4-4F15-BC57-3726B5E53D9F}', base: 'IWICComponentInfo',
        methods: slotsOf([
            'HRESULT GetPixelFormats(UINT cFormats, WICPixelFormatGUID *pPixelFormatGUIDs, '
                + 'UINT *pcActual)',
            'HRESULT CreateInstance(IWICFormatConverter **ppIConverter)',
        ]) },
    IWICStream: {
        iid: '{135FF860-22B7-4DDF-B0F6-218F4F299A43}', base: 'IStream',
        methods: slotsOf([
            'HRESULT InitializeFromIStream(IStream *pIStream)',
            'HRESULT InitializeFromFilename(LPCWSTR wzFileName, DWORD dwDesiredAccess)',
            // The header's WICInProcPointer, a `BYTE *`.
            'HRESULT InitializeFromMemory(BYTE *pbBuffer, DWORD cbBufferSize)',
            'HRESULT InitializeFromIStreamRegion(IStream *pIStream, ULARGE_INTEGER ulOffset, '
                + 'ULARGE_INTEGER ulMaxSize)',
        ]) },
    IWICBitmapScaler: {
        iid: '{00000302-A8F2-4877-BA0A-FD2B6645FB94}', base: 'IWICBitmapSource',
        methods: slotsOf([
            'HRESULT Initialize(IWICBitmapSource *pISource, UINT uiWidth, UINT uiHeight, '
                + 'WICBitmapInterpolationMode mode)',
        ]) },
    IWICBitmapClipper: {
        iid: '{E4FBCF03-223D-4E81-9333-D635556DD1B5}', base: 'IWICBitmapSource',
        methods: slotsOf([
            'HRESULT Initialize(IWICBitmapSource *pISource, const WICRect *prc)',
        ]) },
    IWICColorTransform: {
        iid: '{B66F034F-D0E2-40AB-B436-6DE39E321A94}', base: 'IWICBitmapSource',
        methods: slotsOf([
            'HRESULT Initialize(IWICBitmapSource *pIBitmapSource, '
                + 'IWICColorContext *pIContextSource, IWICColorContext *pIContextDest, '
                + 'REFWICPixelFormatGUID pixelFmtDest)',
        ]) },
    IWICImagingFactory: {
        iid: '{EC5EC8A9-C395-4314-9C77-54D7A935FF70}', base: 'IUnknown',
        methods: slotsOf([
            'HRESULT CreateDecoderFromFilename(LPCWSTR wzFilename, const GUID *pguidVendor, '
                + 'DWORD dwDesiredAccess, WICDecodeOptions metadataOptions, '
                + 'IWICBitmapDecoder **ppIDecoder)',
            'HRESULT CreateDecoderFromStream(IStream *pIStream, const GUID *pguidVendor, '
                + 'WICDecodeOptions metadataOptions, IWICBitmapDecoder **ppIDecoder)',
            'HRESULT CreateDecoderFromFileHandle(ULONG_PTR hFile, const GUID *pguidVendor, '
                + 'WICDecodeOptions metadataOptions, IWICBitmapDecoder **ppIDecoder)',
            'HRESULT CreateComponentInfo(REFCLSID clsidComponent, IWICComponentInfo **ppIInfo)',
            'HRESULT CreateDecoder(REFGUID guidContainerFormat, const GUID *pguidVendor, '
                + 'IWICBitmapDecoder **ppIDecoder)',
            'HRESULT CreateEncoder(REFGUID guidContainerFormat, const GUID *pguidVendor, '
                + 'IWICBitmapEncoder **ppIEncoder)',
            'HRESULT CreatePalette(IWICPalette **ppIPalette)',
            'HRESULT CreateFormatConverter(IWICFormatConverter **ppIFormatConverter)',
            'HRESULT CreateBitmapScaler(IWICBitmapScaler **ppIBitmapScaler)',
            'HRESULT CreateBitmapClipper(IWICBitmapClipper **ppIBitmapClipper)',
            'HRESULT CreateBitmapFlipRotator(IWICBitmapFlipRotator **ppIBitmapFlipRotator)',
            'HRESULT CreateStream(IWICStream **ppIWICStream)',
            'HRESULT CreateColorContext(IWICColorContext **ppIWICColorContext)',
            'HRESULT CreateColorTransformer(IWICColorTransform **ppIWICColorTransform)',
            'HRESULT CreateBitmap(UINT uiWidth, UINT uiHeight, REFWICPixelFormatGUID pixelFormat, '
                + 'WICBitmapCreateCacheOption option, IWICBitmap **ppIBitmap)',
            'HRESULT CreateBitmapFromSource(IWICBitmapSource *pIBitmapSource, '
                + 'WICBitmapCreateCacheOption option, IWICBitmap **ppIBitmap)',
            'HRESULT CreateBitmapFromSourceRect(IWICBitmapSource *pIBitmapSource, UINT x, UINT y, '
                + 'UINT width, UINT height, IWICBitmap **ppIBitmap)',
            'HRESULT CreateBitmapFromMemory(UINT uiWidth, UINT uiHeight, '
                + 'REFWICPixelFormatGUID pixelFormat, UINT cbStride, UINT cbBufferSize, '
                + 'BYTE *pbBuffer, IWICBitmap **ppIBitmap)',
            'HRESULT CreateBitmapFromHBITMAP(HBITMAP hBitmap, HPALETTE hPalette, '
                + 'WICBitmapAlphaChannelOption options, IWICBitmap **ppIBitmap)',
            'HRESULT CreateBitmapFromHICON(HICON hIcon, IWICBitmap **ppIBitmap)',
            'HRESULT CreateComponentEnumerator(DWORD componentTypes, DWORD options, '
                + 'IEnumUnknown **ppIEnumUnknown)',
            'HRESULT CreateFastMetadataEncoderFromDecoder(IWICBitmapDecoder *pIDecoder, '
                + 'IWICFastMetadataEncoder **ppIFastEncoder)',
            'HRESULT CreateFastMetadataEncoderFromFrameDecode('
                + 'IWICBitmapFrameDecode *pIFrameDecoder, '
                + 'IWICFastMetadataEncoder **ppIFastEncoder)',
            'HRESULT CreateQueryWriter(REFGUID guidMetadataFormat, const GUID *pguidVendor, '
                + 'IWICMetadataQueryWriter **ppIQueryWriter)',
            'HRESULT CreateQueryWriterFromReader(IWICMetadataQueryReader *pIQueryReader, '
                + 'const GUID *pguidVendor, IWICMetadataQueryWriter **ppIQueryWriter)',
        ]) },
    IWICImagingFactory2: {
        iid: '{7B816B45-1996-4476-B132-DE9E247C8AF0}', base: 'IWICImagingFactory',
        methods: slotsOf([
            'HRESULT CreateImageEncoder(ID2D1Device *pD2DDevice, '
                + 'IWICImageEncoder **ppWICImageEncoder)',
        ]) },
    IWICComponentFactory: {
        iid: '{412D0C3A-9650-44FA-AF5B-DD2A06C8E8FB}', base: 'IWICImagingFactory',
        methods: slotsOf([
            'HRESULT CreateMetadataReader(REFGUID guidMetadataFormat, const GUID *pguidVendor, '
                + 'DWORD dwOptions, IStream *pIStream, IWICMetadataReader **ppIReader)',
            'HRESULT CreateMetadataReaderFromContainer(REFGUID guidContainerFormat, '
                + 'const GUID *pguidVendor, DWORD dwOptions, IStream *pIStream, '
                + 'IWICMetadataReader **ppIReader)',
            'HRESULT CreateMetadataWriter(REFGUID guidMetadataFormat, const GUID *pguidVendor, '
                + 'DWORD dwMetadataOptions, IWICMetadataWriter **ppIWriter)',
            'HRESULT CreateMetadataWriterFromReader(IWICMetadataReader *pIReader, '
                + 'const GUID *pguidVendor, IWICMetadataWriter **ppIWriter)',
            'HRESULT CreateQueryReaderFromBlockReader(IWICMetadataBlockReader *pIBlockReader, '
                + 'IWICMetadataQueryReader **ppIQueryReader)',
            'HRESULT CreateQueryWriterFromBlockWriter(IWICMetadataBlockWriter *pIBlockWriter, '
                + 'IWICMetadataQueryWriter **ppIQueryWriter)',
            'HRESULT CreateEncoderPropertyBag(PROPBAG2 *ppropOptions, UINT cCount, '
                + 'IPropertyBag2 **ppIPropertyBag)',
        ]) },
};

/** The GUIDs, by their names in wincodec.h, braced and in capitals. */
export const GUID = Object.freeze({
    PixelFormatDontCare: '{6FDDC324-4E03-4BFE-B185-3D77768DC900}',
    PixelFormat1bppIndexed: '{6FDDC324-4E03-4BFE-B185-3D77768DC901}',
    PixelFormat2bppIndexed: '{6FDDC324-4E03-4BFE-B185-3D77768DC902}',
    PixelFormat4bppIndexed: '{6FDDC324-4E03-4BFE-B185-3D77768DC903}',
    PixelFormat8bppIndexed: '{6FDDC324-4E03-4BFE-B185-3D77768DC904}',
    PixelFormatBlackWhite: '{6FDDC324-4E03-4BFE-B185-3D77768DC905}',
    PixelFormat2bppGray: '{6FDDC324-4E03-4BFE-B185-3D77768DC906}',
    PixelFormat4bppGray: '{6FDDC324-4E03-4BFE-B185-3D77768DC907}',
    PixelFormat8bppGray: '{6FDDC324-4E03-4BFE-B185-3D77768DC908}',
    PixelFormat16bppGray: '{6FDDC324-4E03-4BFE-B185-3D77768DC90B}',
    PixelFormat8bppAlpha: '{E6CD0116-EEBA-4161-AA85-27DD9FB3A895}',
    PixelFormat16bppBGR555: '{6FDDC324-4E03-4BFE-B185-3D77768DC909}',
    PixelFormat16bppBGR565: '{6FDDC324-4E03-4BFE-B185-3D77768DC90A}',
    PixelFormat16bppBGRA5551: '{05EC7C2B-F1E6-4961-AD46-E1CC810A87D2}',
    PixelFormat24bppBGR: '{6FDDC324-4E03-4BFE-B185-3D77768DC90C}',
    PixelFormat24bppRGB: '{6FDDC324-4E03-4BFE-B185-3D77768DC90D}',
    PixelFormat32bppBGR: '{6FDDC324-4E03-4BFE-B185-3D77768DC90E}',
    PixelFormat32bppBGRA: '{6FDDC324-4E03-4BFE-B185-3D77768DC90F}',
    PixelFormat32bppPBGRA: '{6FDDC324-4E03-4BFE-B185-3D77768DC910}',
    PixelFormat32bppRGB: '{D98C6B95-3EFE-47D6-BB25-EB1748AB0CF1}',
    PixelFormat32bppRGBA: '{F5C7AD2D-6A8D-43DD-A7A8-A29935261AE9}',
    PixelFormat32bppPRGBA: '{3CC4A650-A527-4D37-A916-3142C7EBEDBA}',
    PixelFormat32bppGrayFloat: '{6FDDC324-4E03-4BFE-B185-3D77768DC911}',
    PixelFormat48bppRGB: '{6FDDC324-4E03-4BFE-B185-3D77768DC915}',
    PixelFormat48bppBGR: '{E605A384-B468-46CE-BB2E-36F180E64313}',
    PixelFormat64bppRGB: '{A1182111-186D-4D42-BC6A-9C8303A8DFF9}',
    PixelFormat64bppRGBA: '{6FDDC324-4E03-4BFE-B185-3D77768DC916}',
    PixelFormat64bppBGRA: '{1562FF7C-D352-46F9-979E-42976B792246}',
    PixelFormat64bppPRGBA: '{6FDDC324-4E03-4BFE-B185-3D77768DC917}',
    PixelFormat64bppPBGRA: '{8C518E8E-A4EC-468B-AE70-C9A35A9C5530}',
    PixelFormat16bppGrayFixedPoint: '{6FDDC324-4E03-4BFE-B185-3D77768DC913}',
    PixelFormat32bppBGR101010: '{6FDDC324-4E03-4BFE-B185-3D77768DC914}',
    PixelFormat48bppRGBFixedPoint: '{6FDDC324-4E03-4BFE-B185-3D77768DC912}',
    PixelFormat48bppBGRFixedPoint: '{49CA140E-CAB6-493B-9DDF-60187C37532A}',
    PixelFormat96bppRGBFixedPoint: '{6FDDC324-4E03-4BFE-B185-3D77768DC918}',
    PixelFormat96bppRGBFloat: '{E3FED78F-E8DB-4ACF-84C1-E97F6136B327}',
    PixelFormat128bppRGBAFloat: '{6FDDC324-4E03-4BFE-B185-3D77768DC919}',
    PixelFormat128bppPRGBAFloat: '{6FDDC324-4E03-4BFE-B185-3D77768DC91A}',
    PixelFormat128bppRGBFloat: '{6FDDC324-4E03-4BFE-B185-3D77768DC91B}',
    PixelFormat32bppCMYK: '{6FDDC324-4E03-4BFE-B185-3D77768DC91C}',
    PixelFormat64bppRGBAFixedPoint: '{6FDDC324-4E03-4BFE-B185-3D77768DC91D}',
    PixelFormat64bppBGRAFixedPoint: '{356DE33C-54D2-4A23-BB04-9B7BF9B1D42D}',
    PixelFormat64bppRGBFixedPoint: '{6FDDC324-4E03-4BFE-B185-3D77768DC940}',
    PixelFormat128bppRGBAFixedPoint: '{6FDDC324-4E03-4BFE-B185-3D77768DC91E}',
    PixelFormat128bppRGBFixedPoint: '{6FDDC324-4E03-4BFE-B185-3D77768DC941}',
    PixelFormat64bppRGBAHalf: '{6FDDC324-4E03-4BFE-B185-3D77768DC93A}',
    PixelFormat64bppPRGBAHalf: '{58AD26C2-C623-4D9D-B320-387E49F8C442}',
    PixelFormat64bppRGBHalf: '{6FDDC324-4E03-4BFE-B185-3D77768DC942}',
    PixelFormat48bppRGBHalf: '{6FDDC324-4E03-4BFE-B185-3D77768DC93B}',
    PixelFormat32bppRGBE: '{6FDDC324-4E03-4BFE-B185-3D77768DC93D}',
    PixelFormat16bppGrayHalf: '{6FDDC324-4E03-4BFE-B185-3D77768DC93E}',
    PixelFormat32bppGrayFixedPoint: '{6FDDC324-4E03-4BFE-B185-3D77768DC93F}',
    PixelFormat32bppRGBA1010102: '{25238D72-FCF9-4522-B514-5578E5AD55E0}',
    PixelFormat32bppRGBA1010102XR: '{00DE6B9A-C101-434B-B502-D0165EE1122C}',
    PixelFormat32bppR10G10B10A2: '{604E1BB5-8A3C-4B65-B11C-BC0B8DD75B7F}',
    PixelFormat32bppR10G10B10A2HDR10: '{9C215C5D-1ACC-4F0E-A4BC-70FB3AE8FD28}',
    PixelFormat64bppCMYK: '{6FDDC324-4E03-4BFE-B185-3D77768DC91F}',
    PixelFormat24bpp3Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC920}',
    PixelFormat32bpp4Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC921}',
    PixelFormat40bpp5Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC922}',
    PixelFormat48bpp6Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC923}',
    PixelFormat56bpp7Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC924}',
    PixelFormat64bpp8Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC925}',
    PixelFormat48bpp3Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC926}',
    PixelFormat64bpp4Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC927}',
    PixelFormat80bpp5Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC928}',
    PixelFormat96bpp6Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC929}',
    PixelFormat112bpp7Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC92A}',
    PixelFormat128bpp8Channels: '{6FDDC324-4E03-4BFE-B185-3D77768DC92B}',
    PixelFormat40bppCMYKAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC92C}',
    PixelFormat80bppCMYKAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC92D}',
    PixelFormat32bpp3ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC92E}',
    PixelFormat40bpp4ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC92F}',
    PixelFormat48bpp5ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC930}',
    PixelFormat56bpp6ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC931}',
    PixelFormat64bpp7ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC932}',
    PixelFormat72bpp8ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC933}',
    PixelFormat64bpp3ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC934}',
    PixelFormat80bpp4ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC935}',
    PixelFormat96bpp5ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC936}',
    PixelFormat112bpp6ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC937}',
    PixelFormat128bpp7ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC938}',
    PixelFormat144bpp8ChannelsAlpha: '{6FDDC324-4E03-4BFE-B185-3D77768DC939}',
    PixelFormat8bppY: '{91B4DB54-2DF9-42F0-B449-2909BB3DF88E}',
    PixelFormat8bppCb: '{1339F224-6BFE-4C3E-9302-E4F3A6D0CA2A}',
    PixelFormat8bppCr: '{B8145053-2116-49F0-8835-ED844B205C51}',
    PixelFormat16bppCbCr: '{FF95BA6E-11E0-4263-BB45-01721F3460A4}',
    PixelFormat16bppYQuantizedDctCoefficients: '{A355F433-48E8-4A42-84D8-E2AA26CA80A4}',
    PixelFormat16bppCbQuantizedDctCoefficients: '{D2C4FF61-56A5-49C2-8B5C-4C1925964837}',
    PixelFormat16bppCrQuantizedDctCoefficients: '{2FE354F0-1680-42D8-9231-E73C0565BFC1}',
    CLSID_ImagingFactory: '{CACAF262-9370-4615-A13B-9F5539DA4C0A}',
    CLSID_BmpDecoder: '{6B462062-7CBF-400D-9FDB-813DD10F2778}',
    CLSID_PngDecoder: '{389EA17B-5078-4CDE-B6EF-25C15175C751}',
    CLSID_IcoDecoder: '{C61BFCDF-2E0F-4AAD-A8D7-E06BAFEBCDFE}',
    CLSID_JpegDecoder: '{9456A480-E88B-43EA-9E73-0B2D9B71B1CA}',
    CLSID_GifDecoder: '{381DDA3C-9CE9-4834-A23E-1F98F8FC52BE}',
    CLSID_TiffDecoder: '{B54E85D9-FE23-499F-8B88-6ACEA713752B}',
    CLSID_WmpDecoder: '{A26CEC36-234C-4950-AE16-E34AACE71D0D}',
    CLSID_DdsDecoder: '{9053699F-A341-429D-9E90-EE437CF80C73}',
    CLSID_BmpEncoder: '{69BE8BB4-D66D-47C8-865A-ED1589433782}',
    CLSID_PngEncoder: '{27949969-876A-41D7-9447-568F6A35A4DC}',
    CLSID_JpegEncoder: '{1A34F5C1-4A5A-46DC-B644-1F4567E7A676}',
    CLSID_GifEncoder: '{114F5598-0B22-40A0-86A1-C83EA495ADBD}',
    CLSID_TiffEncoder: '{0131BE10-2001-4C5F-A9B0-CC88FAB64CE8}',
    CLSID_WmpEncoder: '{AC4CE3CB-E1C1-44CD-8215-5A1665509EC2}',
    CLSID_DdsEncoder: '{A61DDE94-66CE-4AC1-881B-71680588895E}',
    CLSID_AdngDecoder: '{981D9411-909E-42A7-8F5D-A747FF052EDB}',
    CLSID_JpegQualcommPhoneEncoder: '{68ED5C62-F534-4979-B2B3-686A12B2B34C}',
    CLSID_HeifDecoder: '{E9A4A80A-44FE-4DE4-8971-7150B10A5199}',
    CLSID_HeifEncoder: '{0DBECEC1-9EB3-4860-9C6F-DDBE86634575}',
    CLSID_WebpDecoder: '{7693E886-51C9-4070-8419-9F70738EC8FA}',
    CLSID_RAWDecoder: '{41945702-8302-44A6-9445-AC98E8AFA086}',
    CLSID_DefaultFormatConverter: '{1A3F11DC-B514-4B17-8C5F-2154513852F1}',
    CLSID_FormatConverterHighColor: '{AC75D454-9F37-48F8-B972-4E19BC856011}',
    CLSID_FormatConverterNChannel: '{C17CABB2-D4A3-47D7-A557-339B2EFBD4F1}',
    CLSID_FormatConverterWMPhoto: '{9CB5172B-D600-46BA-AB77-77BB7E3A00D9}',
    CLSID_PlanarFormatConverter: '{184132B8-32F8-4784-9131-DD7224B23438}',
    ContainerFormatBmp: '{0AF1D87E-FCFE-4188-BDEB-A7906471CBE3}',
    ContainerFormatPng: '{1B7CFAF4-713F-473C-BBCD-6137425FAEAF}',
    ContainerFormatIco: '{A3A860C4-338F-4C17-919A-FBA4B5628F21}',
    ContainerFormatJpeg: '{19E4A5AA-5662-4FC5-A0C0-1758028E1057}',
    ContainerFormatTiff: '{163BCC30-E2E9-4F0B-961D-A3E9FDB788A3}',
    ContainerFormatGif: '{1F8A5601-7D4D-4CBD-9C82-1BC8D4EEB9A5}',
    ContainerFormatWmp: '{57A37CAA-367A-4540-916B-F183C5093A4B}',
    ContainerFormatDds: '{9967CB95-2E85-4AC8-8CA2-83D7CCD425C9}',
    ContainerFormatAdng: '{F3FF6D0D-38C0-41C4-B1FE-1F3824F17B84}',
    ContainerFormatHeif: '{E1E62521-6787-405B-A339-500715B5763F}',
    ContainerFormatWebp: '{E094B0E2-67F2-45B3-B0EA-115337CA7CF3}',
    ContainerFormatRaw: '{FE99CE60-F19C-433C-A3AE-00ACEFA9CA21}',
    VendorMicrosoft: '{F0E749CA-EDEF-4589-A73A-EE0E626A2A2B}',
    VendorMicrosoftBuiltIn: '{257A30FD-06B6-462B-AEA4-63F70B86E533}',
    CLSID_ImagingCategories: '{FAE3D380-FEA4-4623-8C75-C6B61110B681}',
    CATID_BitmapDecoders: '{7ED96837-96F0-4812-B211-F13C24117ED3}',
    CATID_BitmapEncoders: '{AC757296-3522-4E11-9862-C17BE5A1767E}',
    CATID_FormatConverters: '{7835EAE8-BF14-49D1-93CE-533A407B2248}',
    CATID_MetadataReader: '{05AF94D8-7174-4CD2-BE4A-4124B80EE4B8}',
    CATID_MetadataWriter: '{ABE3B9A4-257D-4B97-BD1A-294AF496222E}',
    CATID_PixelFormats: '{2B46E70F-CDA7-473E-89F6-DC9630A2390B}',
});
