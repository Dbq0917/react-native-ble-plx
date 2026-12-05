// @flow
'use strict'

import { fullUUID } from '../Utils'

/**
 * Canonical 128-bit lowercase UUID used as part of every registry key so that
 * `180d`, `180D` and the full UUID all address the same characteristic.
 *
 * @param {string} uuid Short or full UUID.
 * @returns {string} Canonical UUID.
 */
export function canonicalUuid(uuid: string): string {
  return fullUUID(String(uuid))
}

/**
 * Stable identity of a subscribed characteristic: the triple
 * (device id, service UUID, characteristic UUID). One native notification
 * subscription exists per key; every page listener is fanned out from it.
 *
 * @param {string} deviceId Device identifier (MAC on Android, UUID on iOS).
 * @param {string} serviceUUID Service UUID.
 * @param {string} characteristicUUID Characteristic UUID.
 * @returns {string} Composite key.
 */
export function characteristicKey(deviceId: string, serviceUUID: string, characteristicUUID: string): string {
  return `${deviceId}::${canonicalUuid(serviceUUID)}::${canonicalUuid(characteristicUUID)}`
}

/**
 * Stable identity of a known service on a device.
 *
 * @param {string} deviceId Device identifier.
 * @param {string} serviceUUID Service UUID.
 * @returns {string} Composite service key.
 */
export function serviceKey(deviceId: string, serviceUUID: string): string {
  return `${deviceId}::${canonicalUuid(serviceUUID)}`
}

/**
 * Splits a {@link characteristicKey} back into its three parts.
 *
 * @param {string} key Composite key.
 * @returns {{ deviceId: string, serviceUUID: string, characteristicUUID: string }} Parts.
 */
export function parseCharacteristicKey(key: string): {
  deviceId: string,
  serviceUUID: string,
  characteristicUUID: string
} {
  const parts = String(key).split('::')
  return {
    deviceId: parts[0] || '',
    serviceUUID: parts[1] || '',
    characteristicUUID: parts[2] || ''
  }
}
