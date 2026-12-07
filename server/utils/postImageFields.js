/**
 * Pure helpers describing how the original image and the thumbnail relate to
 * each other on the server. Dependency free so the local acceptance runner can
 * import it without mongoose/redis being installed.
 */

/**
 * Resolve the image fields to persist on create/update.
 *
 * - a new original image replaces the thumbnail as well (client sends both);
 * - editing without re-selecting an image keeps the existing thumbnail;
 * - old posts with only `selectedFile` fall back to the original for the
 *   thumbnail value.
 */
export const resolveImageFields = (existingPost = {}, incoming = {}) => {
    const source = existingPost || {};
    const body = incoming || {};
    const selectedFile = body.selectedFile || source.selectedFile || '';
    const thumbnailFile = body.thumbnailFile || source.thumbnailFile || selectedFile;

    return { selectedFile, thumbnailFile };
};

/**
 * Make sure a serialized post always exposes `thumbnailFile`. Posts stored
 * before thumbnails existed only have `selectedFile`; duplicating it keeps the
 * API contract uniform while the client still falls back on its own.
 */
export const withThumbnailFallback = (post) => {
    if (!post) {
        return post;
    }

    const thumbnailFile = post.thumbnailFile || post.selectedFile || '';
    if (!thumbnailFile) {
        return post;
    }

    return { ...post, thumbnailFile };
};
