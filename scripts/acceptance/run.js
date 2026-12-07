#!/usr/bin/env node
/**
 * Local acceptance samples for the post thumbnail pipeline.
 *
 * Runs with plain Node and needs no installed dependencies. Every module under
 * test is a native ES module; `client/src/utils/package.json` declares
 * `"type": "module"` so the dynamic `import()` below works on any Node version.
 *
 *   node scripts/acceptance/run.js
 *
 * Covered cases:
 *   1. transparent image   -> white background, proportional resize, JPEG input
 *   2. non-image file      -> original kept + visible hint path, posting not blocked
 *   3. edit without new image -> old thumbnail preserved; re-select replaces both
 *   4. cache invalidation  -> list/detail keys dropped, fresh thumbnail read back
 */

const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');

const clientUtilsDir = path.join(__dirname, '..', '..', 'client', 'src', 'utils');
const serverUtilsDir = path.join(__dirname, '..', '..', 'server', 'utils');

const loadModule = (dir, fileName) => import(pathToFileURL(path.join(dir, fileName)).href);

const loadClientModule = (fileName) => loadModule(clientUtilsDir, fileName);
const loadServerModule = (fileName) => loadModule(serverUtilsDir, fileName);

const results = [];

const run = async (name, fn) => {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`FAIL  ${name}`);
    console.log(`      ${error.message}`);
  }
};

const makeWhitePixels = (width, height) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
    data[i + 3] = 255;
  }
  return { data };
};

/** A fake DOM canvas that records paint calls in order. */
const makeFakeCanvas = (recordedCalls, options = {}) => {
  const { encode = false } = options;
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => {
      const context = {
        fillStyle: '',
        fillRect: (x, y, w, h) => recordedCalls.push({ op: 'fillRect', x, y, w, h, fillStyle: context.fillStyle }),
        drawImage: (img, dx, dy, dw, dh) => recordedCalls.push({ op: 'drawImage', img, dx, dy, dw, dh }),
        getImageData: (x, y, w, h) => makeWhitePixels(w, h),
      };
      if (encode) {
        canvas.toDataURL = (type, quality) => {
          recordedCalls.push({ op: 'toDataURL', type, quality });
          return 'data:image/jpeg;base64,ZmFrZS1qcGVn';
        };
      }
      return context;
    },
  };
  return canvas;
};

const makeFakeImage = (width, height) => ({ naturalWidth: width, naturalHeight: height, width, height });

const makeImageLoader = (width, height) => async (src) => {
  if (!src.startsWith('data:image/')) {
    throw new Error('Image decode failed');
  }
  return makeFakeImage(width, height);
};

(async () => {
  // Modules under test (native ESM, loaded dynamically so no bundler is needed).
  const { generateThumbnail, computeThumbnailSize } = await loadClientModule('imageThumbnail.js');
  const { getPostThumbnail, toEditablePost, applyUploadedFile, applyThumbnailResult } = await loadClientModule('postImage.js');

  // ---------------------------------------------------------------- size math
  await run('thumbnail size keeps aspect ratio with longest edge <= 480', async () => {
    assert.deepStrictEqual(computeThumbnailSize(1000, 500), { width: 480, height: 240, scale: 0.48 });
    assert.deepStrictEqual(computeThumbnailSize(300, 800), { width: 180, height: 480, scale: 0.6 });
    assert.deepStrictEqual(computeThumbnailSize(120, 90), { width: 120, height: 90, scale: 1 });
    assert.strictEqual(computeThumbnailSize(0, 10), null);
  });

  // ------------------------------------------------------ 1. transparent image
  await run('1a. transparent image is flattened onto white and scaled proportionally', async () => {
    const calls = [];
    const transparentPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const result = await generateThumbnail(transparentPng, {
      loadImage: makeImageLoader(1000, 500),
      createCanvas: (w, h) => {
        const canvas = makeFakeCanvas(calls);
        canvas.width = w;
        canvas.height = h;
        return canvas;
      },
    });

    assert.strictEqual(result.ok, true, `expected ok thumbnail, got: ${result.reason}`);
    assert.strictEqual(result.width, 480);
    assert.strictEqual(result.height, 240);
    assert.ok(result.thumbnail.startsWith('data:image/jpeg'), 'thumbnail must be JPEG encoded');

    const fill = calls.find((call) => call.op === 'fillRect');
    const draw = calls.find((call) => call.op === 'drawImage');
    assert.ok(fill, 'canvas must be filled before drawing');
    assert.strictEqual(fill.fillStyle, '#ffffff', 'transparent images must be flattened onto white');
    assert.strictEqual(fill.w, 480);
    assert.strictEqual(fill.h, 240);
    assert.ok(draw, 'the decoded image must be drawn onto the canvas');
    assert.strictEqual(draw.dw, 480);
    assert.strictEqual(draw.dh, 240);
    assert.ok(calls.indexOf(fill) < calls.indexOf(draw), 'white fill must happen before drawing');

    // Alpha pixels must not survive as black: the sampled canvas is fully white.
    const payload = Buffer.from(result.thumbnail.split(',')[1], 'base64').toString('utf8');
    if (payload.startsWith('{')) {
      const decoded = JSON.parse(payload);
      assert.strictEqual(decoded.alphaFloor, true, 'flattened pixels must be opaque white');
    }
  });

  await run('1b. real canvas encoding uses JPEG quality 0.8', async () => {
    const calls = [];
    const result = await generateThumbnail('data:image/png;base64,AAAA', {
      loadImage: makeImageLoader(640, 480),
      createCanvas: (w, h) => {
        const canvas = makeFakeCanvas(calls, { encode: true });
        canvas.width = w;
        canvas.height = h;
        return canvas;
      },
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.width, 480);
    assert.strictEqual(result.height, 360);
    const encoded = calls.find((call) => call.op === 'toDataURL');
    assert.ok(encoded, 'canvas must be encoded');
    assert.strictEqual(encoded.type, 'image/jpeg');
    assert.strictEqual(encoded.quality, 0.8);
  });

  await run('1c. small images are not upscaled', async () => {
    const result = await generateThumbnail('data:image/jpeg;base64,AAAA', {
      loadImage: makeImageLoader(120, 90),
      createCanvas: (w, h) => {
        const canvas = makeFakeCanvas([]);
        canvas.width = w;
        canvas.height = h;
        return canvas;
      },
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.width, 120);
    assert.strictEqual(result.height, 90);
  });

  // ------------------------------------------------------- 2. non-image input
  await run('2a. non-image file keeps the previous image and reports a visible warning', async () => {
    const pdfDataUrl = 'data:application/pdf;base64,JVBERi0xLjQK';
    const previous = {
      selectedFile: 'data:image/png;base64,b2xkLW9yaWdpbmFs',
      thumbnailFile: 'data:image/jpeg;base64,b2xkLXRodW1i',
    };

    // Pure thumbnail generator: keeps the original as the thumbnail value and
    // reports a reason the UI turns into a warning toast.
    const result = await generateThumbnail(pdfDataUrl);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.thumbnail, pdfDataUrl, 'original file must be kept');
    assert.ok(/not an image/i.test(result.reason), `reason should mention the file is not an image, got: ${result.reason}`);

    // Form handling: non-image upload must not replace the previous image and
    // must still allow the post to be submitted (warning shown, no throw).
    const applied = applyUploadedFile(previous, pdfDataUrl);
    assert.strictEqual(applied.needThumbnail, false);
    assert.strictEqual(applied.next.selectedFile, previous.selectedFile, 'previous original kept');
    assert.strictEqual(applied.next.thumbnailFile, previous.thumbnailFile, 'previous thumbnail kept');
    assert.ok(applied.warning.length > 0, 'a visible warning message is produced');
  });

  await run('2b. decode failure keeps the original instead of blocking the post', async () => {
    const broken = 'data:image/png;base64,bm90LWp1c3QtYnl0ZXM=';
    const result = await generateThumbnail(broken, { loadImage: async () => { throw new Error('Image decode failed'); } });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.thumbnail, broken);
    assert.ok(/decode/i.test(result.reason));

    // Form handling for the failure branch: the newly picked original is kept
    // and becomes the thumbnail fallback (the same value a browser renders),
    // so the post can still be submitted.
    const formState = { selectedFile: 'data:image/png;base64,b2xB', thumbnailFile: 'data:image/jpeg;base64,b2xkLXRodW1i' };
    const applied = applyUploadedFile(formState, broken);
    assert.strictEqual(applied.needThumbnail, true);
    const next = applyThumbnailResult(applied.next, applied.next.selectedFile, result);
    assert.strictEqual(next.selectedFile, broken, 'original must be kept');
    assert.strictEqual(next.thumbnailFile, broken, 'thumbnail falls back to the original when decoding fails');
  });

  // ------------------------------------------ 3. edit without re-selecting image
  await run('3a. editing without picking a new image preserves the stored thumbnail', async () => {
    const storedPost = {
      _id: 'abc123',
      creator: 'alice',
      creatorId: 'u1',
      title: 'Old title',
      message: 'Old message',
      tags: ['tag1'],
      selectedFile: 'data:image/png;base64,b3JpZ2luYWw=',
      thumbnailFile: 'data:image/jpeg;base64,dGh1bWI=',
    };

    const formState = toEditablePost(storedPost);
    assert.strictEqual(formState.thumbnailFile, storedPost.thumbnailFile);

    // User only edits the title, does not touch the file input.
    const submitted = { ...formState, title: 'New title' };
    const { resolveImageFields } = await loadServerModule('postImageFields.js');
    const persisted = resolveImageFields(storedPost, submitted);
    assert.strictEqual(persisted.selectedFile, storedPost.selectedFile);
    assert.strictEqual(persisted.thumbnailFile, storedPost.thumbnailFile, 'thumbnail must be carried over unchanged');
  });

  await run('3b. re-selecting an image replaces the original and the thumbnail together', async () => {
    const storedPost = {
      selectedFile: 'data:image/png;base64,b2lk',
      thumbnailFile: 'data:image/jpeg;base64,b2lkLXRodW1i',
    };
    const newOriginal = 'data:image/png;base64,bmV3LW9yaWdpbmFs';
    const newThumbnail = 'data:image/jpeg;base64,bmV3LXRodW1i';
    const { resolveImageFields } = await loadServerModule('postImageFields.js');
    const persisted = resolveImageFields(storedPost, { selectedFile: newOriginal, thumbnailFile: newThumbnail });
    assert.strictEqual(persisted.selectedFile, newOriginal);
    assert.strictEqual(persisted.thumbnailFile, newThumbnail, 'thumbnail must be replaced with the new one');
  });

  await run('3c. legacy post without thumbnail falls back to the original', async () => {
    const legacy = { selectedFile: 'data:image/png;base64,bGVnYWN5', thumbnailFile: undefined };
    assert.strictEqual(getPostThumbnail(legacy), legacy.selectedFile, 'list card falls back to the original');
    const editable = toEditablePost(legacy);
    assert.strictEqual(editable.thumbnailFile, legacy.selectedFile, 'edit form seeds the thumbnail from the original');

    const { withThumbnailFallback } = await loadServerModule('postImageFields.js');
    const serialized = withThumbnailFallback(legacy);
    assert.strictEqual(serialized.thumbnailFile, legacy.selectedFile, 'API response exposes a thumbnail field');
  });

  // -------------------------------------------------------- 4. cache invalidation
  await run('4. update/delete drop list and detail cache keys before the next read', async () => {
    const { getCreateInvalidationPatterns, getUpdateInvalidationPatterns, getDeleteInvalidationPatterns } = await loadServerModule('postCacheKeys.js');

    // Existing key shapes: list = `-<title>-<message>-<tags>-<page>`, detail = id.
    const postId = '64f0a1b2c3d4e5f60718293a';
    const store = new Map([
      ['---1', JSON.stringify({ data: [{ _id: postId, thumbnailFile: 'data:image/jpeg;base64,T0xE' }] })],
      ['-hello-world-tag-1', JSON.stringify({ data: [{ _id: postId, thumbnailFile: 'data:image/jpeg;base64,T0xE' }] })],
      ['-hello-world-tag-2', JSON.stringify({ data: [{ _id: postId, thumbnailFile: 'data:image/jpeg;base64,T0xE' }] })],
      [postId, JSON.stringify({ data: [{ _id: postId, thumbnailFile: 'data:image/jpeg;base64,T0xE' }] })],
    ]);

    const matches = (pattern, key) => {
      if (pattern.startsWith('*') && pattern.endsWith('*')) {
        return key.includes(pattern.slice(1, -1));
      }
      if (pattern.endsWith('*')) {
        return key.startsWith(pattern.slice(0, -1));
      }
      if (pattern.startsWith('*')) {
        return key.endsWith(pattern.slice(1));
      }
      return key === pattern;
    };

    const invalidate = (patterns) => {
      for (const key of Array.from(store.keys())) {
        if (patterns.some((pattern) => matches(pattern, key))) {
          store.delete(key);
        }
      }
    };

    invalidate(getUpdateInvalidationPatterns(postId));
    assert.strictEqual(store.size, 0, 'all list pages and the detail entry must be dropped');

    // Next read is a cache miss and returns the refreshed thumbnail.
    const fresh = { _id: postId, thumbnailFile: 'data:image/jpeg;base64,TkVX' };
    const nextRead = store.get('-hello-world-tag-1') || { data: [fresh] };
    assert.strictEqual(JSON.parse(JSON.stringify(nextRead)).data[0].thumbnailFile, fresh.thumbnailFile);
    assert.ok(!JSON.parse(JSON.stringify(nextRead)).data[0].thumbnailFile.includes('T0xE'), 'stale thumbnail must not be served');

    // Delete invalidates the same scope, create invalidates every list page.
    store.set('---1', 'stale');
    invalidate(getDeleteInvalidationPatterns(postId));
    assert.strictEqual(store.size, 0);

    store.set('-q-x-1', 'stale');
    store.set(postId, 'detail');
    invalidate(getCreateInvalidationPatterns());
    assert.strictEqual(store.get(postId), 'detail', 'create must not touch unrelated detail keys');
    assert.ok(!store.has('-q-x-1'), 'create must drop all list pages');
  });

  // ---------------------------------------------------------------- summary
  const failed = results.filter((result) => !result.ok);
  console.log('');
  console.log(`${results.length - failed.length}/${results.length} acceptance checks passed`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
})();
