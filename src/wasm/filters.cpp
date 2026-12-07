/**
 * The MIT License (MIT)
 *
 * Igor Zinken 2021 - https://www.igorski.nl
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
 *
 * NOTE: this source is compiled into a freestanding WASM module (no libc, no
 * emscripten runtime) using LLVM/clang:
 *
 *   clang --target=wasm32-unknown-unknown -O3 -nostdlib -fno-exceptions -fno-rtti \
 *         -ffp-contract=off -Wl,--no-entry -Wl,--export-memory \
 *         -o src/wasm/bin/filters.wasm src/wasm/filters.cpp
 *
 * The exported entry point deliberately uses doubles (f64) for every value and
 * for the pixel buffer. This makes the WASM arithmetic bit-for-bit equal to the
 * JavaScript reference implementation in src/rendering/filters/adjustments.ts,
 * which is the requirement for WASM and JS rendering the same image.
 */

// flags shared with the TypeScript caller (see FILTER_FLAG_* in wasm-util.ts)

enum FilterFlags {
    FLAG_GAMMA       = 1 << 0,
    FLAG_DESATURATE  = 1 << 1,
    FLAG_BRIGHTNESS  = 1 << 2,
    FLAG_CONTRAST    = 1 << 3,
    FLAG_VIBRANCE    = 1 << 4,
    FLAG_THRESHOLD   = 1 << 5,
    FLAG_EXPOSURE    = 1 << 6,
    FLAG_INVERT      = 1 << 7
};

static const double MAX_8BIT     = 255.0;
static const double HALF_MAX8BIT = 2.0 / MAX_8BIT;
static const double HALF         = 0.5;
static const double ONE_THIRD    = 1.0 / 3.0;

/* freestanding bump allocator (a single allocation is live at any time) */

typedef unsigned long uintptr;

extern unsigned char __heap_base;

static uintptr heapBase    = 0;
static uintptr heapPointer = 0;

static void ensureHeapInitialised() {
    if ( heapBase == 0 ) {
        heapBase = heapPointer = ((uintptr)( &__heap_base ) + 15) & ~(uintptr) 15; // 16 byte aligned
    }
}

extern "C" {

__attribute__(( export_name( "_malloc" )))
void* wasmMalloc( unsigned int numBytes ) {
    ensureHeapInitialised();

    heapPointer = ( heapPointer + 15 ) & ~(uintptr) 15; // align to 16 bytes (f64 safe)

    uintptr result = heapPointer;
    heapPointer += numBytes;

    uintptr memorySize = (uintptr) __builtin_wasm_memory_size( 0 ) * 65536;
    while ( heapPointer > memorySize ) {
        uintptr missing = heapPointer - memorySize;
        unsigned long pages = ( missing + 65535 ) / 65536;
        if ( __builtin_wasm_memory_grow( 0, pages ) == (unsigned long) -1 ) {
            return 0; // out of memory
        }
        memorySize = (uintptr) __builtin_wasm_memory_size( 0 ) * 65536;
    }
    return (void*) result;
}

__attribute__(( export_name( "_free" )))
void wasmFree( void* pointer ) {
    ensureHeapInitialised();
    if ( (uintptr) pointer == heapBase ) {
        heapPointer = heapBase; // reset the single live allocation
    }
}

/**
 * Applies the per-pixel adjustment filters in the exact order used by the
 * JavaScript applyAdjustments() implementation:
 *
 *   exposure -> gamma -> invert -> desaturate -> brightness -> contrast -> vibrance -> threshold
 *
 * Pixels are doubles holding 0-255 channel values. Results are written back
 * unclamped/unrounded so the caller's Uint8ClampedArray conversion applies the
 * same conversion (and rounding) as the JavaScript reference path.
 *
 * @param vExposureFactor precomputed Math.pow( 2, exposure ) value, computed in
 *                        JavaScript and passed in to keep the exposure lookup
 *                        table bit-identical to the reference implementation
 */
__attribute__(( export_name( "_filter" )))
void filter(
    double* pixels, int length,
    double vGamma, double vBrightness, double vContrast, double vVibrance,
    double vThreshold, double vExposureFactor, int flags
) {
    double r, g, b, a, max, avg, amt, grayScale, luma;
    double gammaSquared = vGamma * vGamma;

    // exposure is a lookup table in the JavaScript implementation: values are
    // clamped and truncated into a Uint8Array before being applied per pixel

    unsigned char exposureLut[ 256 ];
    if ( flags & FLAG_EXPOSURE ) {
        for ( int i = 0; i < 256; ++i ) {
            double value = (double) i * vExposureFactor;
            if ( value < 0.0 ) {
                value = 0.0;
            } else if ( value > MAX_8BIT ) {
                value = MAX_8BIT;
            }
            exposureLut[ i ] = (unsigned char) value;
        }
    }

    for ( int i = 0; i < length; i += 4 ) {
        r = pixels[ i ];
        g = pixels[ i + 1 ];
        b = pixels[ i + 2 ];
        a = pixels[ i + 3 ];

        if ( a == 0.0 ) {
            continue; // pixel is transparent (matches JavaScript reference)
        }

        if ( flags & FLAG_EXPOSURE ) {
            int ir = (int) r, ig = (int) g, ib = (int) b;
            if ( ir < 0 ) ir = 0; else if ( ir > 255 ) ir = 255;
            if ( ig < 0 ) ig = 0; else if ( ig > 255 ) ig = 255;
            if ( ib < 0 ) ib = 0; else if ( ib > 255 ) ib = 255;
            r = exposureLut[ ir ];
            g = exposureLut[ ig ];
            b = exposureLut[ ib ];
        }

        if ( flags & FLAG_GAMMA ) {
            r = r * gammaSquared;
            g = g * gammaSquared;
            b = b * gammaSquared;
        }

        if ( flags & FLAG_INVERT ) {
            r = MAX_8BIT - r;
            g = MAX_8BIT - g;
            b = MAX_8BIT - b;
        }

        if ( flags & FLAG_DESATURATE ) {
            grayScale = r * 0.3 + g * 0.59 + b * 0.11;
            r = grayScale;
            g = grayScale;
            b = grayScale;
        }

        if ( flags & FLAG_BRIGHTNESS ) {
            r *= vBrightness;
            g *= vBrightness;
            b *= vBrightness;
        }

        if ( flags & FLAG_CONTRAST ) {
            r = (( r / MAX_8BIT - HALF ) * vContrast + HALF ) * MAX_8BIT;
            g = (( g / MAX_8BIT - HALF ) * vContrast + HALF ) * MAX_8BIT;
            b = (( b / MAX_8BIT - HALF ) * vContrast + HALF ) * MAX_8BIT;
        }

        if ( flags & FLAG_VIBRANCE ) {
            // Math.max( r, g, b ) equivalent, including ties
            max = r;
            if ( g > max ) max = g;
            if ( b > max ) max = b;

            avg = ( r + g + b ) * ONE_THIRD;
            amt = (( __builtin_fabs( max - avg ) * HALF_MAX8BIT ) * vVibrance ) * 0.1; // 0.01;

            if ( r != max ) {
                r += ( max - r ) * amt;
            }
            if ( g != max ) {
                g += ( max - g ) * amt;
            }
            if ( b != max ) {
                b += ( max - b ) * amt;
            }
        }

        if ( flags & FLAG_THRESHOLD ) {
            luma = r * 0.3 + g * 0.59 + b * 0.11;
            luma = luma < vThreshold ? 0.0 : MAX_8BIT;
            r = luma;
            g = luma;
            b = luma;
        }

        pixels[ i ]     = r;
        pixels[ i + 1 ] = g;
        pixels[ i + 2 ] = b;
        // alpha is left untouched (as in the JavaScript reference)
    }
}

}
