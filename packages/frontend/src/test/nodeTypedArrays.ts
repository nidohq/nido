// jsdom gives the test window its own typed-array constructors, while Node's
// `Buffer` and `TextEncoder` make Node's. stellar-sdk 17 checks byte inputs
// with `instanceof Uint8Array` (and @noble/hashes by constructor), so a
// Node-made `Buffer` or encoded string is refused as "not a Uint8Array" under
// jsdom. A browser has one realm; give the tests one too, Node's.
const NodeUint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as typeof Uint8Array;
globalThis.Uint8Array = NodeUint8Array;
