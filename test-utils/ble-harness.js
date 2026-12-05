const { EventEmitter } = require('events')
import { BleManager } from '../src/BleManager'
import * as Native from '../src/BleModule'

/**
 * Test double for the react-native-ble-plx native boundary.
 *
 * Mirrors the pattern used by __tests__/BleManager.js: the BleModule namespace
 * object is replaced with jest mocks and the NativeEventEmitter is replaced with
 * a Node EventEmitter whose `emit` is bound onto the mock module so tests can
 * broadcast ReadEvent / DisconnectionEvent payloads.
 */
class HarnessEventEmitter extends EventEmitter {
  constructor(module) {
    super()
    module.emit = this.emit.bind(this)
  }

  addListener(eventName, listener) {
    super.on(eventName, listener)
    return {
      remove: () => {
        super.removeListener(eventName, listener)
      }
    }
  }
}

export const HEART_RATE_SERVICE = '0000180d-0000-1000-8000-00805f9b34fb'
export const HEART_RATE_CHARACTERISTIC = '00002a37-0000-1000-8000-00805f9b34fb'
export const BATTERY_SERVICE = '0000180f-0000-1000-8000-00805f9b34fb'
export const BATTERY_CHARACTERISTIC = '00002a19-0000-1000-8000-00805f9b34fb'
export const DEVICE_ID = 'AA:BB:CC:DD:EE:FF'

export function createBleHarness(overrides = {}) {
  const bleModule = {
    createClient: jest.fn(() => undefined),
    destroyClient: jest.fn(async () => undefined),
    cancelTransaction: jest.fn(async () => undefined),
    setLogLevel: jest.fn(async () => undefined),
    logLevel: jest.fn(async () => 'Verbose'),
    enable: jest.fn(async () => undefined),
    disable: jest.fn(async () => undefined),
    state: jest.fn(async () => 'PoweredOn'),
    startDeviceScan: jest.fn(async () => undefined),
    stopDeviceScan: jest.fn(async () => undefined),
    readRSSIForDevice: jest.fn(async deviceId => ({ id: deviceId })),
    connectToDevice: jest.fn(async deviceId => ({
      id: deviceId,
      name: 'TestBand',
      rssi: -55,
      mtu: 23
    })),
    cancelDeviceConnection: jest.fn(async deviceId => ({ id: deviceId })),
    isDeviceConnected: jest.fn(async () => false),
    discoverAllServicesAndCharacteristicsForDevice: jest.fn(async deviceId => ({
      id: deviceId,
      name: 'TestBand',
      rssi: -55,
      mtu: 23,
      serviceUUIDs: []
    })),
    servicesForDevice: jest.fn(async () => [
      { id: 1, uuid: HEART_RATE_SERVICE },
      { id: 2, uuid: BATTERY_SERVICE }
    ]),
    characteristicsForDevice: jest.fn(async () => []),
    descriptorsForDevice: jest.fn(async () => []),
    readCharacteristicForDevice: jest.fn(async (deviceId, serviceUUID, characteristicUUID) => ({
      id: `char-${characteristicUUID}`,
      uuid: characteristicUUID,
      serviceUUID,
      deviceID: deviceId,
      value: 'AQ=='
    })),
    writeCharacteristicForDevice: jest.fn(async () => ({})),
    monitorCharacteristicForDevice: jest.fn(() => new Promise(() => {})),
    readDescriptorForDevice: jest.fn(async () => ({ value: null })),
    writeDescriptorForDevice: jest.fn(async () => ({})),
    requestMTUForDevice: jest.fn(async deviceId => ({ id: deviceId })),
    requestConnectionPriorityForDevice: jest.fn(async deviceId => ({ id: deviceId })),
    ScanEvent: 'scan_event',
    ReadEvent: 'read_event',
    StateChangeEvent: 'state_change_event',
    DisconnectionEvent: 'disconnection_event',
    RestoreStateEvent: 'restore_event',
    ...overrides
  }

  Native.BleModule = bleModule
  Native.EventEmitter = HarnessEventEmitter

  const restoreStateFunction = jest.fn()
  const bleManager = new BleManager({
    restoreStateIdentifier: 'session-test-restore',
    restoreStateFunction
  })

  return {
    bleManager,
    bleModule,
    restoreStateFunction,
    emit: (eventName, payload) => bleModule.emit(eventName, payload),
    emitRead: (transactionId, characteristic, error = null) => {
      bleModule.emit(bleModule.ReadEvent, [error, characteristic, transactionId])
    },
    emitDisconnect: (deviceId, error = null, nativeDevice) => {
      bleModule.emit(bleModule.DisconnectionEvent, [error, nativeDevice || { id: deviceId }])
    },
    monitorCallFor: (serviceUUID, characteristicUUID) => {
      const matches = bleModule.monitorCharacteristicForDevice.mock.calls.filter(
        call => call[1] === serviceUUID && call[2] === characteristicUUID
      )
      return matches.length > 0 ? matches[matches.length - 1] : null
    },
    txIdFor: (serviceUUID, characteristicUUID) => {
      const matches = bleModule.monitorCharacteristicForDevice.mock.calls.filter(
        candidate => candidate[1] === serviceUUID && candidate[2] === characteristicUUID
      )
      const call = matches.length > 0 ? matches[matches.length - 1] : null
      return call ? call[3] : null
    }
  }
}

export function nativeCharacteristic(characteristicUUID, valueBase64, extra = {}) {
  return {
    id: `native-${characteristicUUID}`,
    uuid: characteristicUUID,
    serviceUUID: extra.serviceUUID || null,
    deviceID: extra.deviceId || DEVICE_ID,
    value: valueBase64,
    ...extra
  }
}

export function tick(times = 5) {
  let chain = Promise.resolve()
  for (let index = 0; index < times; index += 1) {
    chain = chain.then(() => new Promise(resolve => setImmediate(resolve)))
  }
  return chain
}
