/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The exports of GDI+ this build does not do, each answering
 * NotImplemented - a Status a program checks - and said once as a
 * divergence, instead of a missing import a program dies on.
 */

import { Status } from './kit.js';
import { partsOf } from '../../../system/signature.js';

/**
 * The exports not done here, by why.
 *
 * @type {Record<string, string[]>}
 */
const NOT_DONE = {
    'no metafile is recorded, played or read': [
        'Status GdipConvertToEmfPlus(const GpGraphics *refGraphics, GpMetafile *metafile, '
            + 'BOOL *conversionSuccess, EmfType emfType, const WCHAR *description, '
            + 'GpMetafile **out_metafile)',
        'Status GdipConvertToEmfPlusToFile(const GpGraphics *refGraphics, GpMetafile *metafile, '
            + 'BOOL *conversionSuccess, const WCHAR *filename, EmfType emfType, '
            + 'const WCHAR *description, GpMetafile **out_metafile)',
        'Status GdipCreateMetafileFromEmf(HENHMETAFILE hEmf, BOOL deleteEmf, '
            + 'GpMetafile **metafile)',
        'Status GdipCreateMetafileFromFile(const WCHAR *file, GpMetafile **metafile)',
        'Status GdipCreateMetafileFromStream(IStream *stream, GpMetafile **metafile)',
        'Status GdipCreateMetafileFromWmf(HMETAFILE hWmf, BOOL deleteWmf, '
            + 'const WmfPlaceableFileHeader *wmfPlaceableFileHeader, GpMetafile **metafile)',
        'Status GdipCreateMetafileFromWmfFile(const WCHAR *file, '
            + 'const WmfPlaceableFileHeader *wmfPlaceableFileHeader, GpMetafile **metafile)',
        'Status GdipEnumerateMetafileDestPoint(GpGraphics *graphics, const GpMetafile *metafile, '
            + 'const PointF &destPoint, EnumerateMetafileProc callback, VOID *callbackData, '
            + 'const GpImageAttributes *imageAttributes)',
        'Status GdipEnumerateMetafileDestPointI(GpGraphics *graphics, const GpMetafile *metafile, '
            + 'const Point &destPoint, EnumerateMetafileProc callback, VOID *callbackData, '
            + 'const GpImageAttributes *imageAttributes)',
        'Status GdipEnumerateMetafileDestRect(GpGraphics *graphics, const GpMetafile *metafile, '
            + 'const RectF &destRect, EnumerateMetafileProc callback, VOID *callbackData, '
            + 'const GpImageAttributes *imageAttributes)',
        'Status GdipEnumerateMetafileDestRectI(GpGraphics *graphics, const GpMetafile *metafile, '
            + 'const Rect &destRect, EnumerateMetafileProc callback, VOID *callbackData, '
            + 'const GpImageAttributes *imageAttributes)',
        'Status GdipEnumerateMetafileSrcRectDestPoints(GpGraphics *graphics, '
            + 'const GpMetafile *metafile, const PointF *destPoints, INT count, '
            + 'const RectF &srcRect, Unit srcUnit, EnumerateMetafileProc callback, '
            + 'VOID *callbackData, const GpImageAttributes *imageAttributes)',
        'Status GdipEnumerateMetafileSrcRectDestRect(GpGraphics *graphics, '
            + 'const GpMetafile *metafile, const RectF &destRect, const RectF &srcRect, '
            + 'Unit srcUnit, EnumerateMetafileProc callback, VOID *callbackData, '
            + 'const GpImageAttributes *imageAttributes)',
        'Status GdipEnumerateMetafileSrcRectDestRectI(GpGraphics *graphics, '
            + 'const GpMetafile *metafile, const Rect &destRect, const Rect &srcRect, '
            + 'Unit srcUnit, EnumerateMetafileProc callback, VOID *callbackData, '
            + 'const GpImageAttributes *imageAttributes)',
        'UINT GdipEmfToWmfBits(HENHMETAFILE hemf, UINT cbData16, LPBYTE pData16, INT iMapMode, '
            + 'INT eFlags)',
        'Status GdipGetHemfFromMetafile(GpMetafile *metafile, HENHMETAFILE *hEmf)',
        'Status GdipGetMetafileDownLevelRasterizationLimit(const GpMetafile *metafile, '
            + 'UINT *metafileRasterizationLimitDpi)',
        'Status GdipGetMetafileHeaderFromEmf(HENHMETAFILE hEmf, MetafileHeader *header)',
        'Status GdipGetMetafileHeaderFromFile(const WCHAR *filename, MetafileHeader *header)',
        'Status GdipGetMetafileHeaderFromMetafile(GpMetafile *metafile, MetafileHeader *header)',
        'Status GdipGetMetafileHeaderFromStream(IStream *stream, MetafileHeader *header)',
        'Status GdipGetMetafileHeaderFromWmf(HMETAFILE hWmf, '
            + 'const WmfPlaceableFileHeader *wmfPlaceableFileHeader, MetafileHeader *header)',
        'Status GdipPlayMetafileRecord(const GpMetafile *metafile, EmfPlusRecordType recordType, '
            + 'UINT flags, UINT dataSize, const BYTE *data)',
        'Status GdipRecordMetafile(HDC referenceHdc, EmfType type, const GpRectF *frameRect, '
            + 'MetafileFrameUnit frameUnit, const WCHAR *description, GpMetafile **metafile)',
        'Status GdipRecordMetafileFileName(const WCHAR *fileName, HDC referenceHdc, EmfType type, '
            + 'const GpRectF *frameRect, MetafileFrameUnit frameUnit, const WCHAR *description, '
            + 'GpMetafile **metafile)',
        'Status GdipRecordMetafileFileNameI(const WCHAR *fileName, HDC referenceHdc, '
            + 'EmfType type, const GpRect *frameRect, MetafileFrameUnit frameUnit, '
            + 'const WCHAR *description, GpMetafile **metafile)',
        'Status GdipRecordMetafileI(HDC referenceHdc, EmfType type, const GpRect *frameRect, '
            + 'MetafileFrameUnit frameUnit, const WCHAR *description, GpMetafile **metafile)',
        'Status GdipRecordMetafileStream(IStream *stream, HDC referenceHdc, EmfType type, '
            + 'const GpRectF *frameRect, MetafileFrameUnit frameUnit, const WCHAR *description, '
            + 'GpMetafile **metafile)',
        'Status GdipRecordMetafileStreamI(IStream *stream, HDC referenceHdc, EmfType type, '
            + 'const GpRect *frameRect, MetafileFrameUnit frameUnit, const WCHAR *description, '
            + 'GpMetafile **metafile)',
        'Status GdipSetMetafileDownLevelRasterizationLimit(GpMetafile *metafile, '
            + 'UINT metafileRasterizationLimitDpi)',
    ],
    'no image effect is applied': [
        'Status GdipBitmapApplyEffect(GpBitmap *bitmap, CGpEffect *effect, RECT *roi, '
            + 'BOOL useAuxData, VOID **auxData, INT *auxDataSize)',
        'Status GdipBitmapCreateApplyEffect(GpBitmap **inputBitmaps, INT numInputs, '
            + 'CGpEffect *effect, RECT *roi, RECT *outputRect, GpBitmap **outputBitmap, '
            + 'BOOL useAuxData, VOID **auxData, INT *auxDataSize)',
        'Status GdipCreateEffect(const GUID guid, CGpEffect **effect)',
        'Status GdipDeleteEffect(CGpEffect *effect)',
        'Status GdipGetEffectParameterSize(CGpEffect *effect, UINT *size)',
        'Status GdipGetEffectParameters(CGpEffect *effect, UINT *size, VOID *params)',
        'Status GdipSetEffectParameters(CGpEffect *effect, const VOID *params, const UINT size)',
    ],
    'no glyph outline is made a path': [
        'Status GdipAddPathString(GpPath *path, const WCHAR *string, INT length, '
            + 'const GpFontFamily *family, INT style, REAL emSize, const RectF *layoutRect, '
            + 'const GpStringFormat *format)',
        'Status GdipAddPathStringI(GpPath *path, const WCHAR *string, INT length, '
            + 'const GpFontFamily *family, INT style, REAL emSize, const Rect *layoutRect, '
            + 'const GpStringFormat *format)',
        'Status GdipWindingModeOutline(GpPath *path, GpMatrix *matrix, REAL flatness)',
    ],
    'an image is saved one frame to a file': [
        'Status GdipSaveAdd(GpImage *image, const EncoderParameters *encoderParams)',
        'Status GdipSaveAddImage(GpImage *image, GpImage *newImage, '
            + 'const EncoderParameters *encoderParams)',
    ],
    'not provided': [
        'Status GdipCreateStreamOnFile(const WCHAR *filename, UINT access, IStream **stream)',
        'Status GdipFindFirstImageItem(GpImage *image, ImageItemData *item)',
        'Status GdipGetImageItemData(GpImage *image, ImageItemData *item)',
        'Status GdipSetPathGradientPath(GpPathGradient *brush, const GpPath *path)',
        'Status GdipTestControl(GpTestControlEnum control, void *param)',
    ],
};

/**
 * @param {{ divergence?: (api: string, detail: string, kind?: string) => void }} host
 * @param {Record<string, unknown>} done  the exports the families have
 */
export function createUnsupportedFunctions(host, done){
    /** @type {Set<string>} */
    const said = new Set();
    return Object.fromEntries(Object.entries(NOT_DONE).flatMap(([why, sigs])=>sigs
        .map(sig=>({ sig, name: partsOf(sig).name })).filter(({ name })=>!(name in done))
        .map(({ sig, name })=>[name, {
            sig,
            handler: ()=>{
                if (!said.has(name))
                {
                    said.add(name);
                    host.divergence?.(name, why);
                }
                return Status.NotImplemented;
            },
        }])));
}
