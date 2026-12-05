// Minimal react-native shim for the session-layer unit tests.
// The session layer and its tests exercise the native boundary through the
// same module replacement pattern as __tests__/BleManager.js; the shim only
// needs Platform plus the NativeModules/NativeEventEmitter entry points so
// that the real react-native package (and its Flow-typed sources) is never
// loaded by the hermetic session test config.
const { EventEmitter } = require('events')

class MockNativeEventEmitter extends EventEmitter {
  addListener(eventName, listener) {
    super.on(eventName, listener)
    return {
      remove: () => {
        super.removeListener(eventName, listener)
      }
    }
  }
}

const NativeModules = {
  BlePlx: {}
}

const Platform = {
  OS: 'android',
  select: obj => obj.android ?? obj.default
}

module.exports = {
  NativeModules,
  NativeEventEmitter: MockNativeEventEmitter,
  Platform
}
