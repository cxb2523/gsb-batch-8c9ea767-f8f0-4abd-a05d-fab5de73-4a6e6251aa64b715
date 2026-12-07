/**
 * The MIT License (MIT)
 *
 * Igor Zinken 2021-2026 - https://www.igorski.nl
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
import { type Filters } from "@/model/types/filters";
import { type FilterWorkerMessageData, type FilterWorkerMessageResult } from "@/rendering/types";
import { type WasmFilterInstance, instantiateWasmFilters } from "@/utils/wasm-util";
import { renderFilters, renderFiltersWasm } from "@/rendering/filters/pipeline";
import {
    getReservedSource, releaseSource, reserveSource
} from "@/rendering/filters/source-cache";

// @todo: should be WorkerGlobalScope
declare const self: WindowOrWorkerGlobalScope & {
    postMessage( message: FilterWorkerMessageResult, options?: StructuredSerializeOptions ): void;
    addEventListener( type: "message", listener: ( event: MessageEvent<FilterWorkerMessageData> ) => void, options?: boolean | AddEventListenerOptions ): void;
};

let wasmInstance: WasmFilterInstance;
let wasmReady: Promise<void> | undefined;

self.addEventListener( "message", async ({ data }: MessageEvent<FilterWorkerMessageData> ): Promise<void> => {
    const { id, cmd } = data;

    switch ( cmd ) {

        // when using WebAssembly this method needs to be invoked first
        // as it will load the WASM binary

        case "initWasm":
            wasmReady = ( async (): Promise<void> => {
                const wasm   = await fetch( data.wasmUrl );
                const bytes  = await wasm.arrayBuffer();
                wasmInstance = await instantiateWasmFilters( bytes );
                self.postMessage({ cmd: "ready" });
            })();
            break;

        // persist an ImageData Object (saves transport overhead on repeated calls)

        case "reserve":
            reserveSource( data.sourceId!, data.imageData! );
            break;

        // release a reserved source when its Layer is deleted (a subsequent
        // render must never reuse the retired source)

        case "release":
            releaseSource( data.sourceId! );
            break;

        // run the filter operation on a {ImageData} object
        // filterWasm to run the filters using WebAssembly, filter to run
        // it as JavaScript. Both instances return a filtered {Uint8ClampedArray}
        // which can be set as onto an ImageData in the main application

        case "filterWasm":
            try {
                await wasmReady; // WASM module must be instantiated before filtering
                const pixelData = renderFiltersWasmJob( data );
                // @ts-expect-error no overload matches this call (on Transferable)
                self.postMessage({ cmd: "complete", id, pixelData }, [ pixelData.buffer ]);
            } catch ( error ) {
                self.postMessage({ cmd: "error", id, error });
            }
            break;

        case "filter":
            try {
                const pixelData = renderFiltersJob( data );
                self.postMessage({ cmd: "complete", id, pixelData }, { transfer: [ pixelData.buffer ] });
            } catch ( error ) {
                self.postMessage({ cmd: "error", id, error });
            }
            break;
    }
}, false );

/* internal methods */

/**
 * Resolves the source pixels for a job. When a source has been reserved for
 * the given Layer id, the reserved (current) source is used as input (so
 * filtering always starts from the original pixels and never from a previous
 * filtered output). When the reservation is missing (e.g. the Layer was
 * deleted) the explicitly provided (fresh) pixels are used instead.
 *
 * Note the provided imageData is the pooled output scratch buffer; it is never
 * used as filter input unless no reserved source exists.
 */
function resolveSource( data: FilterWorkerMessageData ): ImageData {
    return getReservedSource( data.sourceId ) ?? data.imageData!;
}

function renderFiltersJob( data: FilterWorkerMessageData ): Uint8ClampedArray {
    const source = resolveSource( data );
    const output = data.imageData!;
    return renderFilters( source, output, data.filters! );
}

function renderFiltersWasmJob( data: FilterWorkerMessageData ): Uint8ClampedArray {
    // the WASM Worker is shared across Layers and therefore holds no per-Layer
    // reservation: the provided pixels are the (fresh) source, on which we
    // allocate a dedicated output buffer (never reusing prior job results)
    const source = resolveSource( data );
    const output = new Uint8ClampedArray( source.data.length );
    output.set( source.data ); // seed alpha (and any unprocessed channel) correctly
    return renderFiltersWasm(
        source.data, output, source.width, source.height, data.filters!, wasmInstance
    );
}
