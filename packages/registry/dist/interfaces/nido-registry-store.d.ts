/** @module Interface nido:registry/store@0.2.0 **/
/**
 * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function load(): Uint8Array | undefined;
/**
 * @throws {string} To return the error of the result, throw it, or an `Error` that has it as its `payload`.
 */
export function swap(expected: Uint8Array | undefined, next: Uint8Array): boolean;
