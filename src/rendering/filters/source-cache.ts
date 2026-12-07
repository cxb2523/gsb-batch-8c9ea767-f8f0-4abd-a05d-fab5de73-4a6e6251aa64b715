/**
 * The MIT License (MIT)
 *
 * Igor Zinken 2026 - https://www.igorski.nl
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
 * FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
 * COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
 * IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
 * CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

/**
 * Cache of source ImageData objects persisted inside the filter Worker,
 * keyed by the Layer id (which guarantees each Layer reads its own source).
 *
 * A new reservation for an existing id replaces the previously reserved
 * source (as layer sources can be replaced). When a Layer is deleted its
 * reservation is released, ensuring a subsequent render can never reuse the
 * retired source.
 */
const persistedSources: Map<string, ImageData> = new Map();

/**
 * Persists given ImageData for the given Layer id, replacing any previously
 * reserved source for that id.
 */
export const reserveSource = ( sourceId: string, imageData: ImageData ): void => {
    persistedSources.set( sourceId, imageData );
};

/**
 * Retrieves the reserved source for the given Layer id, or undefined when
 * no (current) source has been reserved (e.g. it was released upon deletion).
 */
export const getReservedSource = ( sourceId?: string ): ImageData | undefined =>
    sourceId ? persistedSources.get( sourceId ) : undefined;

/**
 * Whether a source is currently reserved for the given Layer id.
 */
export const hasReservedSource = ( sourceId: string ): boolean => persistedSources.has( sourceId );

/**
 * Releases the reserved source for the given Layer id, so it will never be
 * reused after the Layer has been deleted.
 */
export const releaseSource = ( sourceId: string ): void => {
    persistedSources.delete( sourceId );
};

/**
 * Clears all reserved sources.
 */
export const clearSources = (): void => {
    persistedSources.clear();
};
