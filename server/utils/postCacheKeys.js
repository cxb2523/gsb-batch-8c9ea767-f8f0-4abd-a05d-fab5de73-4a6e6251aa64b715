/**
 * Cache key helpers for post thumbnail related invalidation.
 *
 * List responses are cached under `-<title>-<message>-<tags>-<currentPage>`
 * (see `getPosts`), so every pagination/search variant shares the leading `-`
 * prefix: `-*` invalidates all of them without inventing a new key shape.
 * Detail responses are cached under the bare post id.
 *
 * Kept dependency free so it can be imported by the local acceptance runner.
 */

export const LIST_CACHE_PREFIX_PATTERN = '-*';

export const detailCacheKey = (id) => id;

/**
 * Creating a post changes the total count, therefore every list page is stale.
 */
export const getCreateInvalidationPatterns = () => [LIST_CACHE_PREFIX_PATTERN];

/**
 * Updating a post may change its thumbnail, so all pagination variants and the
 * by-id detail entry must be dropped. `-*` matches the existing list keys
 * (they all start with `-`) while detail keys (ObjectId hex) do not.
 */
export const getUpdateInvalidationPatterns = (id) => {
  const patterns = [LIST_CACHE_PREFIX_PATTERN];
  if (id) {
    patterns.push(detailCacheKey(id));
  }
  return patterns;
};

/**
 * Deleting a post also changes the total count and page contents.
 */
export const getDeleteInvalidationPatterns = (id) => {
  const patterns = [LIST_CACHE_PREFIX_PATTERN];
  if (id) {
    patterns.push(detailCacheKey(id));
  }
  return patterns;
};
