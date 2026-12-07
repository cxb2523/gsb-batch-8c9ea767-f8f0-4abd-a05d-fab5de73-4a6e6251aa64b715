import { afterEach, describe, expect, it } from "vitest";
import {
    clearSources, getReservedSource, hasReservedSource, releaseSource, reserveSource
} from "@/rendering/filters/source-cache";

const createImageData = ( value: number, width = 2, height = 2 ): ImageData => {
    const data = new Uint8ClampedArray( width * height * 4 );
    data.fill( value );
    return ({ data, width, height } as unknown as ImageData );
};

describe( "Filter source cache", () => {
    afterEach(() => {
        clearSources();
    });

    it( "should reserve an ImageData source by Layer id", () => {
        const source = createImageData( 10 );
        reserveSource( "layer_1", source );

        expect( hasReservedSource( "layer_1" )).toBe( true );
        expect( getReservedSource( "layer_1" )).toEqual( source );
    });

    it( "should return undefined for an unknown Layer id", () => {
        expect( getReservedSource( "layer_2" )).toBe( undefined );
        expect( getReservedSource( undefined )).toBe( undefined );
    });

    it( "should replace a reserved source when the layer source is replaced", () => {
        const original = createImageData( 10 );
        const replacement = createImageData( 200 );

        reserveSource( "layer_1", original );
        reserveSource( "layer_1", replacement ); // simulates a replaced source

        expect( getReservedSource( "layer_1" )).toEqual( replacement );
    });

    it( "should release a reserved source when the Layer is deleted, so it is never reused", () => {
        const source = createImageData( 10 );
        reserveSource( "layer_1", source );

        releaseSource( "layer_1" );

        expect( hasReservedSource( "layer_1" )).toBe( false );
        expect( getReservedSource( "layer_1" )).toBe( undefined );
    });

    it( "should keep reservations for other Layers when releasing one", () => {
        reserveSource( "layer_1", createImageData( 10 ));
        reserveSource( "layer_2", createImageData( 200 ));

        releaseSource( "layer_1" );

        expect( hasReservedSource( "layer_2" )).toBe( true );
    });

    it( "should clear all reserved sources", () => {
        reserveSource( "layer_1", createImageData( 10 ));
        reserveSource( "layer_2", createImageData( 200 ));

        clearSources();

        expect( hasReservedSource( "layer_1" )).toBe( false );
        expect( hasReservedSource( "layer_2" )).toBe( false );
    });
});
