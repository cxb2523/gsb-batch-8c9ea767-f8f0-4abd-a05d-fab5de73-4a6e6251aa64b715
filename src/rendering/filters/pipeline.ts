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
import { denormalise } from "@/definitions/filter-ranges";
import { type Filters } from "@/model/types/filters";
import { type WasmFilterInstance, imageDataAsDouble } from "@/utils/wasm-util";
import { applyAdjustments, getAdjustmentFlags } from "@/rendering/filters/adjustments";
import { applyBlur } from "@/rendering/filters/blur";
import { applyDuotone } from "@/rendering/filters/duotone";
import { applyHSL } from "@/rendering/filters/hsl";
import { applyWhiteBalance } from "@/rendering/filters/white-balance";

/**
 * Whether the HSL balancing stage should run. Note this deliberately mirrors
 * the check used by the original render pipeline (and therefore also runs for
 * value-less neutral HSL configurations).
 */
const hasHSL = ( filters: Filters ): boolean =>
    filters.hsl.hue !== 0 || filters.hsl.sat !== 0 || filters.hsl.lightness !== 0;

/**
 * Runs the filter pipeline in JavaScript. This is the reference implementation
 * that the WebAssembly variant must produce identical output for.
 *
 * Filter order is fixed: white balance -> adjustments -> HSL -> duotone -> blur.
 * Note that blur must run last so it operates on the fully color-graded pixels.
 *
 * @param {ImageData} inputData source pixels (must have the same dimensions as outputData)
 * @param {ImageData} outputData destination buffer (can be a pooled/scratch buffer)
 * @return {Uint8ClampedArray} the filtered pixels (the outputData buffer)
 */
export const renderFilters = ( inputData: ImageData, outputData: ImageData, filters: Filters ): Uint8ClampedArray => {
    if ( inputData.width !== outputData.width || inputData.height !== outputData.height ) {
        throw new Error( "Incompatible input and output buffer sizes" );
    }
    let input = inputData.data;
    const output = outputData.data;

    // white balance comes first

    if ( filters.quick.whiteBalance ) {
        applyWhiteBalance( input, output );
        input = output; // as a filter has been applied, subsequent filters will use the filtered output as input
    }

    // adjustments are always executed, even when the filter configurations makes
    // the effect application a no-op, it will sync the input and output buffers cheaply
    // without needing a clone operation on filtering start (necessary in case alpha values were adjusted
    // in a previous run, for instance by the more extreme blur settings)

    applyAdjustments( input, output, filters );
    input = output; // from this point on, all filters will take affected output as input

    if ( hasHSL( filters )) {
        applyHSL( input, output, filters.hsl.hue, filters.hsl.sat, filters.hsl.lightness );
    }

    if ( filters.duotone.enabled ) {
        applyDuotone( input, output, filters.duotone.color1!, filters.duotone.color2! );
    }

    if ( filters.blur > 0 ) {
        applyBlur( input, output, outputData.width, outputData.height, filters.blur );
    }
    return output;
};

/**
 * Runs the same filter pipeline as renderFilters(), but performs the
 * adjustments (exposure, gamma, invert, desaturate, brightness, contrast,
 * vibrance and threshold) inside WebAssembly. The remaining stages (HSL,
 * duotone, blur) reuse the JavaScript implementations, guaranteeing the
 * WASM and JS paths yield the same image for the same filter configuration.
 *
 * Filter order is identical: white balance -> adjustments -> HSL -> duotone -> blur.
 *
 * @param {Uint8ClampedArray} input source pixels
 * @param {Uint8ClampedArray} output destination scratch buffer (same length as input)
 * @return {Uint8ClampedArray} the filtered pixels (the output buffer)
 */
export const renderFiltersWasm = (
    input: Uint8ClampedArray, output: Uint8ClampedArray,
    width: number, height: number, filters: Filters, wasmInstance: WasmFilterInstance
): Uint8ClampedArray => {
    if ( input.length !== output.length ) {
        throw new Error( "Incompatible input and output buffer sizes" );
    }
    let source = input;

    // white balance comes first (implemented in JavaScript, as in the reference path)

    if ( filters.quick.whiteBalance ) {
        applyWhiteBalance( input, output );
        source = output;
    }

    // adjustments are always executed (in WebAssembly)

    const adjusted = renderAdjustmentsWasm( source, filters, wasmInstance );

    // from this point on all filters operate on, and write into, the same buffer
    // so subsequent (in-place) stages behave exactly like the reference pipeline

    output.set( adjusted );

    if ( hasHSL( filters )) {
        applyHSL( output, output, filters.hsl.hue, filters.hsl.sat, filters.hsl.lightness );
    }

    if ( filters.duotone.enabled ) {
        applyDuotone( output, output, filters.duotone.color1!, filters.duotone.color2! );
    }

    if ( filters.blur > 0 ) {
        applyBlur( output, output, width, height, filters.blur );
    }
    return output;
};

/* internal methods */

/**
 * Runs the per-pixel adjustments inside WebAssembly, mirroring the calculations
 * (and filter order) of applyAdjustments() exactly. The exposure scale factor is
 * computed in JavaScript so both paths construct an identical lookup table.
 */
function renderAdjustmentsWasm(
    input: Uint8ClampedArray, filters: Filters, wasmInstance: WasmFilterInstance
): Uint8ClampedArray {
    const flags = getAdjustmentFlags( filters );

    const gamma      = denormalise( filters, "gamma" );
    const brightness = denormalise( filters, "brightness" );
    const contrast   = denormalise( filters, "contrast" );
    const vibrance   = denormalise( filters, "vibrance" );
    const exposureFactor = Math.pow( 2, denormalise( filters, "exposure" ));
    const { threshold } = filters;

    return imageDataAsDouble( input, wasmInstance, ( pointer: number, length: number ): void => {
        wasmInstance._filter(
            pointer, length,
            gamma, brightness, contrast, vibrance, threshold, exposureFactor, flags
        );
    });
}
