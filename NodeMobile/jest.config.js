const path = require('path');

module.exports = {
  preset: 'react-native',
  testEnvironment: 'allure-jest/node',
  testEnvironmentOptions: {
    resultsDir: path.join(__dirname, 'allure-results'),
  },
  globalSetup: './jest.globalSetup.js',

  // Ignore Android build outputs and the packaged nodejs-assets copy
  modulePathIgnorePatterns: [
    '<rootDir>/android/build/',
    '<rootDir>/android/app/build/',
    '<rootDir>/ios/build/',
    '<rootDir>/nodejs-assets/',            // we test the RN app here, not the embedded node bundle
  ],

  testPathIgnorePatterns: [
    '<rootDir>/node_modules/',
    '<rootDir>/__tests__/setup.js',
    '<rootDir>/__tests__/helpers/',         // shared fixtures, not suites
    '<rootDir>/e2e/',                      // Detox specs run only via `npx detox test`
    '<rootDir>/__tests__/report.test.js',
  ],

  reporters: process.env.CI
    ? ['default', ['jest-junit', { outputDirectory: 'reports/junit', outputName: 'unit-results.xml' }]]
    : ['default'],

  // Stable defaults for RN + Jest
  transformIgnorePatterns: [
    'node_modules/(?!(react-native|@react-native|react-clone-referenced-element|@react-navigation)/)',
  ],


  moduleNameMapper: {
    '^nodejs-mobile-react-native$': '<rootDir>/__mocks__/nodejs-mobile-react-native.js',
  },
};
