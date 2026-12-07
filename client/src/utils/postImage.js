/**
 * Helpers shared by the post list, the recommendation strip and the edit form
 * when choosing which image field to use.
 *
 * New posts persist both `selectedFile` (original) and `thumbnailFile`
 * (browser generated thumbnail). Posts created before thumbnails existed only
 * have `selectedFile`, so every read path falls back to the original.
 */

// Explicit extension: webpack accepts it and native Node ESM requires it, which
// keeps this module importable by the plain-Node acceptance runner.
import { isImageDataUrl } from './imageThumbnail.js';

export const getPostThumbnail = (post) => (post && (post.thumbnailFile || post.selectedFile)) || '';

export const getPostOriginalImage = (post) => (post && post.selectedFile) || '';

/**
 * Normalize a post fetched from the server into the editable form state.
 * Keeping `thumbnailFile` here is what makes "edit without picking a new
 * image" preserve the previously stored thumbnail.
 */
export const toEditablePost = (post) => ({
  creator: (post && post.creator) || '',
  creatorId: (post && post.creatorId) || '',
  title: (post && post.title) || '',
  message: (post && post.message) || '',
  tags: Array.isArray(post && post.tags) ? post.tags.slice() : [],
  selectedFile: (post && post.selectedFile) || '',
  thumbnailFile: (post && (post.thumbnailFile || post.selectedFile)) || '',
});

/**
 * Decide what a freshly picked file should do to the form state.
 *
 * Returns `{ next, warning, needThumbnail }`:
 * - unsupported type  -> `next` is unchanged (the previous original and
 *   thumbnail survive) and `warning` is set;
 * - valid image       -> `next.selectedFile` is replaced and `needThumbnail`
 *   tells the caller to regenerate the thumbnail.
 */
export const applyUploadedFile = (postData, fileBase64) => {
  const current = postData || {};
  const selectedFile = typeof fileBase64 === 'string' ? fileBase64.trim() : '';

  if (!selectedFile || !isImageDataUrl(selectedFile)) {
    return {
      next: { ...current },
      warning: 'This file is not a supported image. The previous image was kept and the post can still be submitted.',
      needThumbnail: false,
    };
  }

  return {
    next: { ...current, selectedFile },
    warning: '',
    needThumbnail: true,
  };
};

/**
 * Apply the result of `generateThumbnail`.
 *
 * On failure the original image is kept as the thumbnail value, which is the
 * same fallback used for legacy posts without a thumbnail: the list then shows
 * the original instead of a stale thumbnail that belongs to a previous image.
 */
export const applyThumbnailResult = (postData, selectedFile, result) => {
  const current = postData || {};
  if (result && result.ok) {
    return { ...current, selectedFile, thumbnailFile: result.thumbnail };
  }
  return { ...current, selectedFile, thumbnailFile: selectedFile };
};
