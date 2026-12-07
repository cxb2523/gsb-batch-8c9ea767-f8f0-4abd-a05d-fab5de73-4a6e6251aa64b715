import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import FiltersFactory from "@/model/factories/filters-factory";
import { applyAdjustments } from "@/rendering/filters/adjustments";
import { applyBlur } from "@/rendering/filters/blur";
import { renderFilters, renderFiltersWasm } from "@/rendering/filters/pipeline";
import { applyWhiteBalance } from "@/rendering/filters/white-balance";
import { type WasmFilterInstance, instantiateWasmFilters } from "@/utils/wasm-util";

const createImageData = ( data: Uint8ClampedArray, width: number, height: number ): ImageData =>
    ({ data, width, height } as unknown as ImageData);

/**
 * Creates a single fully opaque pixel (with given grey value) surrounded by
 * transparent pixels, so the effect of filter stages is easy to isolate.
 */
const createSpotPixels = ( width = 5, height = 5, value = 255 ): Uint8ClampedArray => {
    const data = new Uint8ClampedArray( width * height * 4 );
    const center = (( Math.floor( height / 2 ) * width ) + Math.floor( width / 2 )) * 4;
    data[ center ] = data[ center + 1 ] = data[ center + 2 ] = value;
    data[ center + 3 ] = 255;
    return data;
};

describe( "Filter blur ordering", () => {
    const width = 5;
    const height = 5;

    let wasmInstance: WasmFilterInstance;

    beforeAll( async () => {
        const bytes = readFileSync( resolve( process.cwd(), "src/wasm/bin/filters.wasm" ));
        wasmInstance = await instantiateWasmFilters( new Uint8Array( bytes ).buffer as ArrayBuffer );
    });

    /**
     * Blur must be applied to the already color graded pixels. When blurring
     * comes last, the result equals: blur( adjustments( source ) ). Were blur
     * to run before the adjustments, the result would instead be
     * adjustments( blur( source ) ) which differs for a non-linear adjustment
     * (such as exposure, which truncates values through its lookup table).
     */
    it( "should apply blur after the adjustments (blurring the graded pixels)", () => {
        const filters = FiltersFactory.create({ exposure: 0.9, blur: 6 });

        const source = createSpotPixels( width, height );

        // manual pipeline: adjustments FIRST...
        const graded = new Uint8ClampedArray( source.length );
        const input  = createImageData( new Uint8ClampedArray( source ), width, height );
        const middle = createImageData( graded, width, height );
        applyAdjustments( input.data, middle.data, filters );

        // ...then blur (note applyBlur's final pass writes into its input buffer,
        // which is the same buffer as the output in the aliased pipeline)
        applyBlur( graded, graded, width, height, filters.blur );

        // the pipeline must produce exactly this ordering
        const output = createImageData( new Uint8ClampedArray( source ), width, height );
        const result = renderFilters(
            createImageData( new Uint8ClampedArray( source ), width, height ), output, filters
        );

        expect( Array.from( result )).toEqual( Array.from( graded ));
    });

    it( "should apply blur after the adjustments in the WebAssembly path too", () => {
        const filters = FiltersFactory.create({ exposure: 0.9, blur: 6 });

        const source = createSpotPixels( width, height );

        // manual reference: adjustments -> blur
        const graded = new Uint8ClampedArray( source.length );
        applyAdjustments( source, graded, filters );
        applyBlur( graded, graded, width, height, filters.blur );

        const wasmOutput = new Uint8ClampedArray( source.length );
        wasmOutput.set( source );
        const result = renderFiltersWasm(
            new Uint8ClampedArray( source ), wasmOutput, width, height, filters, wasmInstance
        );

        expect( Array.from( result )).toEqual( Array.from( graded ));
    });

    it( "should preserve alpha (so opaque pixels stay opaque) when white balance is applied", () => {
        const source = createSpotPixels( width, height, 200 );
        // deliberately start with a zeroed output buffer (as a pooled buffer might be)
        const output = new Uint8ClampedArray( source.length );

        applyWhiteBalance( source, output );

        // the single opaque pixel must remain opaque and all others transparent
        const opacities = Array.from( output ).filter(( _, index ) => index % 4 === 3 );
        expect( opacities.filter( alpha => alpha === 255 )).toHaveLength( 1 );
        expect( opacities.filter( alpha => alpha === 0 )).toHaveLength( width * height - 1 );
    });
});
