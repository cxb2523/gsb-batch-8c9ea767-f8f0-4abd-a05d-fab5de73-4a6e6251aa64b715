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

/**
 * The exports of the freestanding WebAssembly module compiled from
 * src/wasm/filters.cpp (see the build instructions in that file).
 */
export interface WasmFilterInstance {
    memory: WebAssembly.Memory;
    _malloc: ( size: number ) => number;
    _free: ( memory: number ) => void;
    _filter: ( ...args: any[] ) => void;
};

type ProcessFn = ( memory: number, length: number ) => void;

/**
 * Instantiates the WASM module from its raw binary contents. The module is
 * freestanding (no Emscripten runtime) and therefore has no imports.
 */
export const instantiateWasmFilters = async ( bytes: ArrayBuffer ): Promise<WasmFilterInstance> => {
    const result = await WebAssembly.instantiate( bytes, {} );
    const exports = result.instance.exports as unknown as WasmFilterInstance;
    return {
        memory: exports.memory,
        _malloc: exports._malloc,
        _free  : exports._free,
        _filter: exports._filter,
    };
};

/**
 * Runs given fn (WASM function) on given pixel data, where the pixels are
 * treated as float64 (doubles) inside WASM. Float64 is used (rather than
 * float32) so the WASM arithmetic is bit-for-bit equal to the JavaScript
 * reference implementation, yielding identical output images.
 *
 * Memory is allocated and freed accordingly.
 *
 * @param {Uint8ClampedArray} input pixel data (RGBA)
 * @param {WasmFilterInstance} wasmInstance
 * @param {ProcessFn} fn function to execute with the created WASM memory
 * @return {Uint8ClampedArray} processed pixel data
 */
export const imageDataAsDouble = ( input: Uint8ClampedArray, wasmInstance: WasmFilterInstance,
    fn: ProcessFn ): Uint8ClampedArray => {

    const { length } = input;
    const sizeofDouble = Float64Array.BYTES_PER_ELEMENT;
    const memorySize  = length * sizeofDouble;

    // allocate WASM memory (this can grow the WASM memory, invalidating any
    // previously created typed array views, hence we obtain fresh views below)

    const memory = wasmInstance._malloc( memorySize );
    if ( !memory ) {
        throw new Error( "Unable to allocate WASM memory" );
    }
    const offset = memory / sizeofDouble;

    new Float64Array( wasmInstance.memory.buffer, memory, length ).set( input );

    // run WASM operations on float64 data

    fn( memory, length );

    // retrieve the operation result (obtain a fresh view as fn may have grown memory)
    // note the typed array constructor applies the same Uint8ClampedArray
    // conversion (clamp + round-half-to-even) as the JavaScript reference path

    const processed = new Uint8ClampedArray(
        new Float64Array( wasmInstance.memory.buffer, memory, length )
    );

    wasmInstance._free( memory ); // ...and free WASM memory

    return processed;
};
