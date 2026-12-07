import { readFileSync } from "node:fs";
import { resolve } from "node:path";import { beforeAll, describe, expect, it } from "vitest";
import FiltersFactory from "@/model/factories/filters-factory";
import { type Filters } from "@/model/types/filters";
import { getAdjustmentFlags } from "@/rendering/filters/adjustments";
import { renderFilters, renderFiltersWasm } from "@/rendering/filters/pipeline";
import { type WasmFilterInstance, instantiateWasmFilters } from "@/utils/wasm-util";

/**
 * Creates an ImageData-like Object from raw RGBA bytes
 * (jsdom does not implement ImageData sizing, so we construct a plain Object)
 */
const createImageData = ( data: Uint8ClampedArray, width: number, height: number ): ImageData =>
    ({ data, width, height } as unknown as ImageData );

/**
 * Generates deterministic pixel data covering opaque, transparent and
 * boundary (0/255) channel values.
 */
const createPixels = ( width = 8, height = 8 ): Uint8ClampedArray => {
    const data = new Uint8ClampedArray( width * height * 4 );
    let seed = 1234567;
    const next = (): number => ( seed = ( seed * 1103515245 + 12345 ) & 0x7fffffff );
    for ( let i = 0; i < data.length; i += 4 ) {
        data[ i ]     = next() % 256;
        data[ i + 1 ] = next() % 256;
        data[ i + 2 ] = next() % 256;
        // exercise fully transparent pixels as well as opaque ones
        data[ i + 3 ] = ( i % 40 === 0 ) ? 0 : ( 100 + next() % 156 );
    }
    return data;
};

describe( "Filter pipeline", () => {
    const width = 8;
    const height = 8;

    let wasmInstance: WasmFilterInstance;

    beforeAll( async () => {
        const binaryPath = resolve( process.cwd(), "src/wasm/bin/filters.wasm" );
        // note: Vite rewrites/imports asset files as module paths; reading the
        // raw binary from disk ensures we get the actual WASM bytes here
        const bytes = readFileSync( binaryPath );
        wasmInstance = await instantiateWasmFilters( new Uint8Array( bytes ).buffer as ArrayBuffer );
    });

    /**
     * Runs both the JavaScript and WebAssembly pipeline on identical input and
     * asserts the resulting pixels are identical.
     */
    const expectIdenticalResults = ( filters: Filters, pixels = createPixels( width, height )): void => {
        const jsInput    = createImageData( new Uint8ClampedArray( pixels ), width, height );
        // seed the output buffer with the source (as the render service does)
        // so transparent pixels (whose RGB is intentionally left untouched) match
        const jsOutput   = createImageData( new Uint8ClampedArray( pixels ), width, height );

        const jsResult = renderFilters( jsInput, jsOutput, filters );

        const wasmOutput = new Uint8ClampedArray( pixels.length );
        wasmOutput.set( pixels );
        const wasmResult = renderFiltersWasm(
            new Uint8ClampedArray( pixels ), wasmOutput, width, height, filters, wasmInstance
        );

        expect( Array.from( wasmResult )).toEqual( Array.from( jsResult ));
    };

    describe( "when using WebAssembly, should produce results identical to the JavaScript reference for", () => {
        it( "exposure", () => {
            expectIdenticalResults( FiltersFactory.create({ exposure: 0.85 }));
            expectIdenticalResults( FiltersFactory.create({ exposure: 0.15 }));
        });

        it( "invert", () => {
            expectIdenticalResults( FiltersFactory.create({ quick: { invert: true }}));
        });

        it( "threshold", () => {
            expectIdenticalResults( FiltersFactory.create({ threshold: 100 }));
            expectIdenticalResults( FiltersFactory.create({ threshold: 240 }));
        });

        it( "white balance", () => {
            expectIdenticalResults( FiltersFactory.create({ quick: { whiteBalance: true }}));
        });

        it( "duotone", () => {
            expectIdenticalResults( FiltersFactory.create({
                duotone: { enabled: true, color1: "#FF5500", color2: "#0033AA" }
            }));
        });

        it( "HSL", () => {
            expectIdenticalResults( FiltersFactory.create({ hsl: { hue: 0.8, sat: 0.2, lightness: 0.7 }}));
        });

        it( "blur", () => {
            expectIdenticalResults( FiltersFactory.create({ blur: 15 }));
        });

        it( "the pre-existing adjustments (gamma, brightness, contrast, vibrance, desaturate)", () => {
            expectIdenticalResults( FiltersFactory.create({
                gamma: 0.7, brightness: 0.6, contrast: 0.3, vibrance: 0.8, quick: { desaturate: true }
            }));
        });

        it( "all filters at once, in the expected order", () => {
            expectIdenticalResults( FiltersFactory.create({
                exposure: 0.8, gamma: 0.65, brightness: 0.55, contrast: 0.8, vibrance: 0.65,
                threshold: 64, quick: { invert: true, desaturate: true, whiteBalance: true },
                duotone: { enabled: true, color1: "#9C27B0", color2: "#FFEE00" },
                hsl: { hue: 0.7, sat: 0.6, lightness: 0.8 },
                blur: 10,
            }));
        });
    });

    describe( "when determining the active adjustment flags", () => {
        it( "should report no flags for a neutral configuration", () => {
            expect( getAdjustmentFlags( FiltersFactory.create() )).toEqual( 0 );
        });

        it( "should report a flag for every deviation from the neutral configuration", () => {
            expect( getAdjustmentFlags( FiltersFactory.create({ exposure: 0.8 }))).not.toEqual( 0 );
            expect( getAdjustmentFlags( FiltersFactory.create({ threshold: 10 }))).not.toEqual( 0 );
            expect( getAdjustmentFlags( FiltersFactory.create({ quick: { invert: true }}))).not.toEqual( 0 );
        });
    });

    it( "should reject buffers of incompatible sizes", () => {
        const filters = FiltersFactory.create();
        expect(() => renderFilters(
            createImageData( new Uint8ClampedArray( 4 * 4 * 4 ), 4, 4 ),
            createImageData( new Uint8ClampedArray( 8 * 8 * 4 ), 8, 8 ),
            filters,
        )).toThrow( "Incompatible input and output buffer sizes" );
    });
});
