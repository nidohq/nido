// world root:component/root
import type * as NidoRegistryStamper from './interfaces/nido-registry-stamper.js'; // nido:registry/stamper@0.2.0
import type * as NidoRegistryStore from './interfaces/nido-registry-store.js'; // nido:registry/store@0.2.0
import type * as NidoRegistryTypes from './interfaces/nido-registry-types.js'; // nido:registry/types@0.2.0
import type * as NidoRegistryVerifier from './interfaces/nido-registry-verifier.js'; // nido:registry/verifier@0.2.0
import type * as NidoRegistryCommandsExports from './interfaces/exports/nido-registry-commands.js'; // nido:registry/commands@0.2.0
export interface ImportObject {
  "nido:registry/stamper@0.2.0": typeof NidoRegistryStamper,
  "nido:registry/store@0.2.0": typeof NidoRegistryStore,
  "nido:registry/types@0.2.0": typeof NidoRegistryTypes,
  "nido:registry/verifier@0.2.0": typeof NidoRegistryVerifier,
}
export interface Root {
  "nido:registry/commands@0.2.0": typeof NidoRegistryCommandsExports,
  commands: typeof NidoRegistryCommandsExports,
  /** Permanently stop this instance and dispose guest-owned host resources. */
  readonly _util: { stop(): void; whenIdle(): Promise<void>; };
}

/**
* Options accepted by `instantiate`.
*/
export interface InstantiateOptions {
  /**
  * Whether this instance logs debugging information with `console.debug`.
  * Bindings contain the statements that log only when they were generated
  * with the `debug` runtime profile.
  * Defaults to whether the JCO_DEBUG environment variable is set when
  * instantiation begins. Later changes to the options or to the
  * environment do not affect the instance.
  */
  debug?: boolean;
  /**
  * Called with each trap of this instance as it happens, in whichever
  * task: including one a guest left running, which no call of the host's
  * would otherwise fail for. Not called for stopping the instance, which
  * it may do itself.
  */
  onTrap?: (error: WebAssembly.RuntimeError) => void;
  /** Runtime overrides for this instance. */
  shim?: {
    /** Platform globals used instead of those on `globalThis`. */
    globals?: {
      /**
      * The WebAssembly implementation used by this instance,
      * including by the default `instantiateCore`. Defaults to
      * `globalThis.WebAssembly`.
      */
      WebAssembly?: typeof WebAssembly;
    };
  };
}


/**
* Instantiates this component with the provided imports and
* returns a map of all the exports of the component.
*
* This function is intended to be similar to the
* `WebAssembly.Instantiate` constructor. The second `imports`
* argument is the "import object" for wasm, except here it
* uses component-model-layer types instead of core wasm
* integers/numbers/etc.
*
* The first argument to this function, `getCoreModule`, is
* used to compile core wasm modules within the component.
* Components are composed of core wasm modules and this callback
* will be invoked per core wasm module. The caller of this
* function is responsible for reading the core wasm module
* identified by `path` and returning its compiled
* `WebAssembly.Module` object. This would use the
* `WebAssembly.Module` constructor on the web, for example.
*
* The optional `options` argument configures instantiation; see
* `InstantiateOptions`.
*/
export function instantiate(
getCoreModule: (path: string) => WebAssembly.Module,
imports: ImportObject,
instantiateCore?: (module: WebAssembly.Module, imports: Record<string, any>) => WebAssembly.Instance,
options?: InstantiateOptions
): Root;
export function instantiate(
getCoreModule: (path: string) => WebAssembly.Module | Promise<WebAssembly.Module>,
imports: ImportObject,
instantiateCore?: (module: WebAssembly.Module, imports: Record<string, any>) => WebAssembly.Instance | Promise<WebAssembly.Instance>,
options?: InstantiateOptions
): Root | Promise<Root>;

