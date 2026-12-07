/*
 * Headless test harness for ../app.js
 *
 * Loads the browser conversion script with stubbed DOM / pdf.js / JSZip /
 * URL APIs and verifies: multi-artboard conversion, cancel semantics,
 * session invalidation on re-entry (remove / re-select), object-URL and
 * document cleanup, resolution locking, error cards, the 50 MB guard,
 * and single / ZIP downloads.
 *
 * Run with: node test/run-tests.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const APP_PATH = path.join(__dirname, '..', 'app.js');
const appSource = fs.readFileSync(APP_PATH, 'utf8');

/* ------------------------------ stubs ------------------------------ */

class StubClassList {
  constructor() { this._set = new Set(); }
  add(...names) { names.forEach((n) => this._set.add(n)); }
  remove(...names) { names.forEach((n) => this._set.delete(n)); }
  contains(name) { return this._set.has(name); }
  _fromString(value) { this._set = new Set(String(value).split(/\s+/).filter(Boolean)); }
  toString() { return Array.from(this._set).join(' '); }
}

class StubElement {
  constructor(tagName) {
    this.tagName = (tagName || 'div').toUpperCase();
    this.children = [];
    this.style = {};
    this.textContent = '';
    this.disabled = false;
    this.value = '';
    this.files = null;
    this.classList = new StubClassList();
    this._listeners = {};
    this._innerHTML = '';
    this._button = null;
  }

  set className(value) { this.classList._fromString(value); }
  get className() { return this.classList.toString(); }

  set innerHTML(value) {
    this._innerHTML = value;
    if (value === '') this.children = [];
  }
  get innerHTML() { return this._innerHTML; }

  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    return child;
  }

  addEventListener(type, fn) {
    (this._listeners[type] = this._listeners[type] || []).push(fn);
  }

  dispatch(type, event) {
    const evt = event || {};
    evt.preventDefault = evt.preventDefault || (() => {});
    evt.stopPropagation = evt.stopPropagation || (() => {});
    (this._listeners[type] || []).forEach((fn) => fn(evt));
  }

  click() { this.dispatch('click'); }

  querySelector(selector) {
    if (selector === 'button') {
      if (!this._button) this._button = new StubElement('button');
      return this._button;
    }
    return new StubElement('div');
  }

  getContext() { return { clearRect() {} }; }

  toBlob(callback) { callback({ size: 128, type: 'image/png' }); }
}

const ELEMENT_IDS = [
  'dropzone', 'file-input', 'browse-btn', 'file-card', 'file-name',
  'file-details', 'remove-btn', 'settings', 'resolution-select',
  'convert-btn', 'cancel-btn', 'reset-btn', 'status-message',
  'progress-section', 'progress-bar', 'progress-text', 'progress-detail',
  'results-section', 'results-grid', 'download-all-btn'
];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function renderingCancelledError() {
  const error = new Error('Rendering cancelled, page 1');
  error.name = 'RenderingCancelledException';
  return error;
}

function makePage(doc, pageNumber) {
  const page = {
    pageNumber,
    cleanupCalled: false,
    getViewport({ scale }) {
      doc.viewportScales.push(scale);
      return { width: 100 * scale, height: 50 * scale };
    },
    render() {
      const d = deferred();
      const task = {
        promise: d.promise,
        cancel() { d.reject(renderingCancelledError()); }
      };
      const record = { pageNumber, task, deferred: d };
      doc.renderTasks.push(record);
      if (doc.autoRender) {
        if (doc.failPages.includes(pageNumber)) {
          queueMicrotask(() => d.reject(new Error('render exploded')));
        } else {
          queueMicrotask(() => d.resolve());
        }
      }
      return task;
    },
    cleanup() { page.cleanupCalled = true; }
  };
  return page;
}

function makeDoc(numPages, options = {}) {
  const doc = {
    numPages,
    autoRender: options.autoRender !== false,
    failPages: options.failPages || [],
    viewportScales: [],
    renderTasks: [],
    destroyed: false,
    getPage(pageNumber) {
      return Promise.resolve(makePage(doc, pageNumber));
    },
    destroy() {
      doc.destroyed = true;
      return Promise.resolve();
    }
  };
  return doc;
}

function makeFile(name, size) {
  return {
    name,
    size,
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
  };
}

function setup() {
  const elements = {};
  ELEMENT_IDS.forEach((id) => { elements[id] = new StubElement('div'); });
  elements['resolution-select'].value = '2';

  const anchorClicks = [];
  const documentStub = {
    body: new StubElement('body'),
    querySelector(selector) {
      const id = selector.replace(/^#/, '');
      if (!elements[id]) throw new Error(`Unknown selector: ${selector}`);
      return elements[id];
    },
    createElement(tag) {
      const el = new StubElement(tag);
      if (tag === 'a') {
        el.click = () => anchorClicks.push({ href: el.href, download: el.download });
      }
      return el;
    }
  };

  const urlState = { created: [], revoked: [], counter: 0 };
  const URLStub = {
    createObjectURL() {
      const url = `blob:mock-${++urlState.counter}`;
      urlState.created.push(url);
      return url;
    },
    revokeObjectURL(url) { urlState.revoked.push(url); }
  };

  const pdfjsState = { getDocumentCalls: 0, nextDoc: null };
  const pdfjsLibStub = {
    GlobalWorkerOptions: {},
    getDocument() {
      pdfjsState.getDocumentCalls += 1;
      return { promise: Promise.resolve(pdfjsState.nextDoc) };
    }
  };

  const zipState = { files: {}, generated: false };
  function JSZipStub() {
    return {
      folder() {
        return { file(name, blob) { zipState.files[name] = blob; } };
      },
      generateAsync(options, onProgress) {
        if (onProgress) { onProgress({ percent: 40 }); onProgress({ percent: 100 }); }
        zipState.generated = true;
        return Promise.resolve({ size: 512, type: 'application/zip' });
      }
    };
  }

  const windowStub = { addEventListener() {} };

  // Load app.js fresh so every test gets isolated module state.
  const loadApp = new Function(
    'pdfjsLib', 'JSZip', 'document', 'window', 'URL',
    appSource
  );
  loadApp(pdfjsLibStub, JSZipStub, documentStub, windowStub, URLStub);

  return { elements, documentStub, urlState, pdfjsState, pdfjsLibStub, zipState, anchorClicks };
}

/* ------------------------------ helpers ------------------------------ */

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function flush(rounds = 5) {
  for (let i = 0; i < rounds; i += 1) await tick();
}

async function waitFor(condition, label) {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await tick();
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

let failures = 0;
function assert(condition, message) {
  if (!condition) {
    failures += 1;
    console.error(`  ✗ ${message}`);
  } else {
    console.log(`  ✓ ${message}`);
  }
}

function selectFile(ctx, file, doc) {
  ctx.pdfjsState.nextDoc = doc;
  ctx.elements['file-input'].files = [file];
  ctx.elements['file-input'].dispatch('change');
}

/* ------------------------------ tests ------------------------------ */

async function testMultiArtboardComplete() {
  console.log('\n[1] Multi-artboard conversion completes');
  const ctx = setup();
  const doc = makeDoc(3);
  selectFile(ctx, makeFile('design.ai', 1024), doc);
  await waitFor(() => ctx.elements['file-details'].textContent.includes('3 artboards'), 'parse');

  ctx.elements['convert-btn'].click();
  await waitFor(() => ctx.elements['status-message'].textContent.includes('Conversion complete'), 'complete');

  const grid = ctx.elements['results-grid'];
  assert(grid.children.length === 3, 'three result cards appended');
  assert(grid.children[0].innerHTML.includes('design_artboard_1.png'), 'card 1 named design_artboard_1.png');
  assert(grid.children[2].innerHTML.includes('design_artboard_3.png'), 'card 3 named design_artboard_3.png');
  assert(ctx.elements['status-message'].classList.contains('success'), 'status uses success styling');
  assert(ctx.elements['download-all-btn'].disabled === false, 'ZIP button enabled');
  assert(ctx.urlState.created.length === 3, 'three object URLs created');
  assert(ctx.urlState.revoked.length === 0, 'no URLs revoked during run');
  assert(doc.viewportScales.every((s) => s === 2), 'all artboards rendered at locked 2x scale');
}

async function testCancelFlow() {
  console.log('\n[2] Cancel stops fast, keeps finished images, restart cleans up');
  const ctx = setup();
  const doc = makeDoc(3, { autoRender: false });
  selectFile(ctx, makeFile('design.ai', 1024), doc);
  await waitFor(() => ctx.elements['file-details'].textContent.includes('3 artboards'), 'parse');

  ctx.elements['convert-btn'].click();
  await waitFor(() => doc.renderTasks.length === 1, 'first render started');
  doc.renderTasks[0].deferred.resolve();
  await waitFor(() => doc.renderTasks.length === 2, 'second render started');
  await flush();

  const grid = ctx.elements['results-grid'];
  assert(grid.children.length === 1, 'one card from finished artboard before cancel');
  const finishedUrl = ctx.urlState.created[0];

  // Cancel while artboard 2 is mid-render: the in-flight render is aborted.
  ctx.elements['cancel-btn'].click();
  await waitFor(() => ctx.elements['status-message'].textContent.startsWith('Conversion cancelled'), 'cancelled status');

  assert(ctx.elements['status-message'].classList.contains('warn'), 'cancelled status uses warn styling');
  assert(ctx.elements['status-message'].textContent.includes('1 image'), 'status reports kept image count');
  assert(grid.children.length === 1, 'no further cards appended after cancel');
  assert(!ctx.urlState.revoked.includes(finishedUrl), 'finished image URL survives cancel');
  assert(ctx.elements['download-all-btn'].disabled === false, 'ZIP still available for kept images');

  // Single download of the kept image still works after cancel.
  grid.children[0]._button.click();
  assert(ctx.anchorClicks.some((a) => a.download === 'design_artboard_1.png' && a.href === finishedUrl),
    'single download works for kept image');

  // Starting a new conversion must release the previous round's results.
  doc.autoRender = true;
  ctx.elements['convert-btn'].click();
  await waitFor(() => ctx.elements['status-message'].textContent.includes('Conversion complete'), 're-run complete');
  assert(ctx.urlState.revoked.includes(finishedUrl), 'previous round URL revoked before new conversion');
  assert(ctx.elements['results-grid'].children.length === 3, 'new conversion produced fresh cards');
}

async function testReselectInvalidatesOldSession() {
  console.log('\n[3] Re-selecting a file mid-conversion invalidates the old session');
  const ctx = setup();
  const docA = makeDoc(3, { autoRender: false });
  selectFile(ctx, makeFile('first.ai', 1024), docA);
  await waitFor(() => ctx.elements['file-details'].textContent.includes('3 artboards'), 'parse A');

  ctx.elements['convert-btn'].click();
  await waitFor(() => docA.renderTasks.length === 1, 'A render 1 started');
  docA.renderTasks[0].deferred.resolve();
  await waitFor(() => docA.renderTasks.length === 2, 'A render 2 pending');
  await flush();

  const staleUrl = ctx.urlState.created[0];
  assert(ctx.elements['results-grid'].children.length === 1, 'session A produced one card');

  // User picks another file while session A is stuck on artboard 2.
  const docB = makeDoc(2);
  selectFile(ctx, makeFile('second.ai', 2048), docB);
  await waitFor(() => ctx.elements['file-details'].textContent.includes('2 artboards'), 'parse B');
  await flush();

  assert(docA.destroyed, 'old PDF document destroyed on re-select');
  assert(ctx.urlState.revoked.includes(staleUrl), 'old session object URL revoked on re-select');
  assert(ctx.elements['results-grid'].children.length === 0, 'old session cards removed');
  assert(ctx.elements['status-message'].textContent.includes('File parsed successfully'), 'status belongs to new file');

  // Late resolution of session A's in-flight render must be discarded.
  docA.renderTasks[1].deferred.resolve();
  await flush();
  assert(ctx.elements['results-grid'].children.length === 0, 'stale session cannot append cards');
  assert(ctx.elements['status-message'].textContent.includes('File parsed successfully'),
    'stale session does not overwrite status');
  assert(ctx.elements['progress-text'].textContent === '0 / 0 artboards'
    || !ctx.elements['progress-text'].textContent.includes('/ 3'),
    'stale session does not overwrite progress');
}

async function testRemoveAndResetReleaseResources() {
  console.log('\n[4] Remove file / reset release URLs and the document');
  const ctx = setup();
  const doc = makeDoc(2);
  selectFile(ctx, makeFile('design.ai', 1024), doc);
  await waitFor(() => ctx.elements['file-details'].textContent.includes('2 artboards'), 'parse');

  ctx.elements['convert-btn'].click();
  await waitFor(() => ctx.elements['status-message'].textContent.includes('Conversion complete'), 'complete');
  const urls = ctx.urlState.created.slice();
  assert(urls.length === 2, 'two URLs created');

  ctx.elements['reset-btn'].click();
  assert(urls.every((u) => ctx.urlState.revoked.includes(u)), 'reset revokes all object URLs');
  assert(doc.destroyed, 'reset destroys the PDF document');
  assert(ctx.elements['results-grid'].children.length === 0, 'reset clears result cards');
  assert(ctx.elements['file-card'].classList.contains('hidden'), 'file card hidden after reset');
  assert(ctx.elements['convert-btn'].disabled === true, 'convert disabled after reset');

  // Remove button mid-conversion also invalidates the session.
  const doc2 = makeDoc(3, { autoRender: false });
  selectFile(ctx, makeFile('again.ai', 1024), doc2);
  await waitFor(() => ctx.elements['file-details'].textContent.includes('3 artboards'), 'parse 2');
  ctx.elements['convert-btn'].click();
  await waitFor(() => doc2.renderTasks.length === 1, 'render pending');
  ctx.elements['remove-btn'].click();
  await flush();
  assert(doc2.destroyed, 'remove destroys the PDF document');
  assert(ctx.elements['results-grid'].children.length === 0, 'remove leaves no cards');
  assert(!ctx.elements['status-message'].textContent.includes('Conversion'), 'no stale completion status after remove');
}

async function testResolutionLockedAtStart() {
  console.log('\n[5] Resolution is locked when conversion starts');
  const ctx = setup();
  const doc = makeDoc(3, { autoRender: false });
  ctx.elements['resolution-select'].value = '3';
  selectFile(ctx, makeFile('design.ai', 1024), doc);
  await waitFor(() => ctx.elements['file-details'].textContent.includes('3 artboards'), 'parse');

  ctx.elements['convert-btn'].click();
  await waitFor(() => doc.renderTasks.length === 1, 'render 1');
  ctx.elements['resolution-select'].value = '1'; // user changes dropdown mid-run
  doc.renderTasks[0].deferred.resolve();
  await waitFor(() => doc.renderTasks.length === 2, 'render 2');
  doc.renderTasks[1].deferred.resolve();
  await waitFor(() => doc.renderTasks.length === 3, 'render 3');
  doc.renderTasks[2].deferred.resolve();
  await waitFor(() => ctx.elements['status-message'].textContent.includes('Conversion complete'), 'complete');

  assert(doc.viewportScales.length === 3 && doc.viewportScales.every((s) => s === 3),
    'every artboard used the 3x scale locked at start');
}

async function testErrorCardsAndSizeGuard() {
  console.log('\n[6] Error cards and 50 MB guard');
  const ctx = setup();

  // Oversized file is rejected before parsing.
  selectFile(ctx, makeFile('huge.ai', 51 * 1024 * 1024), makeDoc(1));
  await flush();
  assert(ctx.elements['status-message'].textContent.includes('50 MB'), 'oversized file rejected with 50 MB message');
  assert(ctx.pdfjsState.getDocumentCalls === 0, 'oversized file never reaches the parser');

  // A failing artboard produces a failure card but the run completes.
  const doc = makeDoc(3, { failPages: [2] });
  selectFile(ctx, makeFile('flaky.ai', 1024), doc);
  await waitFor(() => ctx.elements['file-details'].textContent.includes('3 artboards'), 'parse');
  ctx.elements['convert-btn'].click();
  await waitFor(() => ctx.elements['status-message'].textContent.includes('Conversion complete'), 'complete');

  const grid = ctx.elements['results-grid'];
  assert(grid.children.length === 3, 'two images plus one failure card');
  assert(grid.children[1].innerHTML.includes('failed to render'), 'failure card for artboard 2');
  assert(ctx.elements['status-message'].textContent.includes('2 PNG images'), 'status counts only successful images');
}

async function testZipDownload() {
  console.log('\n[7] ZIP download packs all converted images');
  const ctx = setup();
  const doc = makeDoc(2);
  selectFile(ctx, makeFile('pack.ai', 1024), doc);
  await waitFor(() => ctx.elements['file-details'].textContent.includes('2 artboards'), 'parse');
  ctx.elements['convert-btn'].click();
  await waitFor(() => ctx.elements['status-message'].textContent.includes('Conversion complete'), 'complete');

  ctx.elements['download-all-btn'].click();
  await waitFor(() => ctx.zipState.generated, 'zip generated');
  assert(Object.keys(ctx.zipState.files).length === 2, 'ZIP contains both PNGs');
  assert(ctx.zipState.files['pack_artboard_1.png'], 'ZIP entry named pack_artboard_1.png');
  assert(ctx.anchorClicks.some((a) => a.download === 'pack-png.zip'), 'ZIP download link triggered');
}

/* ------------------------------ runner ------------------------------ */

(async () => {
  const tests = [
    testMultiArtboardComplete,
    testCancelFlow,
    testReselectInvalidatesOldSession,
    testRemoveAndResetReleaseResources,
    testResolutionLockedAtStart,
    testErrorCardsAndSizeGuard,
    testZipDownload
  ];

  for (const test of tests) {
    try {
      await test();
    } catch (error) {
      failures += 1;
      console.error(`  ✗ ${test.name} threw: ${error.stack}`);
    }
  }

  console.log(failures === 0 ? '\nAll tests passed.' : `\n${failures} assertion(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
})();
