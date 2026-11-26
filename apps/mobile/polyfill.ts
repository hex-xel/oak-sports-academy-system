/**
 * @file apps/mobile/polyfill.ts
 * Self-contained polyfill for Expo runtime globals in Expo Go and React Native environments.
 *
 * Prevents fatal startup error:
 * `Uncaught Error: [runtime not ready]: TypeError: Cannot read property 'EventEmitter' of undefined`
 * which occurs in Expo Go when JavaScript bundles start evaluation before native
 * TurboModule bindings finish attaching `globalThis.expo`.
 */

class PolyfillEventEmitter {
  private listeners = new Map<string, Set<Function>>();

  addListener(eventName: string, listener: Function) {
    if (!this.listeners.has(eventName)) {
      this.listeners.set(eventName, new Set());
    }
    this.listeners.get(eventName)!.add(listener);
    return {
      remove: () => {
        this.removeListener(eventName, listener);
      },
    };
  }

  removeListener(eventName: string, listener: Function) {
    this.listeners.get(eventName)?.delete(listener);
  }

  removeAllListeners(eventName: string) {
    this.listeners.get(eventName)?.clear();
  }

  emit(eventName: string, ...args: unknown[]) {
    const list = this.listeners.get(eventName);
    if (list) {
      list.forEach((fn) => {
        try {
          fn(...args);
        } catch (e) {
          console.error(e);
        }
      });
    }
  }

  listenerCount(eventName: string): number {
    return this.listeners.get(eventName)?.size ?? 0;
  }

  startObserving(_eventName: string) {}
  stopObserving(_eventName: string) {}
}

class PolyfillNativeModule extends PolyfillEventEmitter {
  ViewPrototypes: unknown;
  __expo_module_name__: string | undefined;
}

class PolyfillSharedObject extends PolyfillEventEmitter {
  release() {}
}

class PolyfillSharedRef extends PolyfillSharedObject {
  nativeRefType = "unknown";
}

if (typeof globalThis !== "undefined") {
  const g = globalThis as unknown as {
    expo?: {
      EventEmitter?: typeof PolyfillEventEmitter;
      NativeModule?: typeof PolyfillNativeModule;
      SharedObject?: typeof PolyfillSharedObject;
      SharedRef?: typeof PolyfillSharedRef;
      modules?: Record<string, unknown>;
    };
  };

  if (!g.expo) {
    g.expo = {};
  }
  if (!g.expo.EventEmitter) {
    g.expo.EventEmitter = PolyfillEventEmitter;
  }
  if (!g.expo.NativeModule) {
    g.expo.NativeModule = PolyfillNativeModule;
  }
  if (!g.expo.SharedObject) {
    g.expo.SharedObject = PolyfillSharedObject;
  }
  if (!g.expo.SharedRef) {
    g.expo.SharedRef = PolyfillSharedRef;
  }
  if (!g.expo.modules) {
    g.expo.modules = {};
  }
}

export {};
