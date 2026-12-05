// Dedicated runner for the src/session layer tests.
//
// The canonical jest.config.js uses the react-native preset and loads the real
// react-native package; in a checkout where the hoisted
// @react-native/babel-preset does not match the installed react-native Flow
// syntax that transform fails before tests run. The session tests exercise the
// native boundary through dependency injection and the same module
// replacement pattern as __tests__/BleManager.js, so this config shims
// `react-native` with a tiny Node-side mock and only discovers *.test.js files
// under __tests__/session.
module.exports = {
  rootDir: __dirname,
  roots: ['<rootDir>/__tests__'],
  testMatch: ['<rootDir>/__tests__/session/**/*.test.js'],
  transform: {
    '^.+\\.(js|jsx)$': 'babel-jest'
  },
  moduleNameMapper: {
    '^react-native$': '<rootDir>/test-utils/react-native-mock.js'
  },
  testEnvironment: 'node',
  moduleFileExtensions: ['js', 'json']
}
