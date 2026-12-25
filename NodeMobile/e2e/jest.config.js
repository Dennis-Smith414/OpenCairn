const path = require('path');

/** @type {import('@jest/types').Config.InitialOptions} */
module.exports = {
  rootDir: '..',
  testMatch: ['<rootDir>/e2e/**/*.test.js'],
  testSequencer: '<rootDir>/e2e/warmupFirstSequencer.js',
  testTimeout: 120000,
  maxWorkers: 1,
  globalSetup: 'detox/runners/jest/globalSetup',
  globalTeardown: 'detox/runners/jest/globalTeardown',
  reporters: [
    'detox/runners/jest/reporter',
    ['jest-junit', { outputDirectory: 'reports/junit', outputName: 'e2e-results.xml' }],
  ],
  testEnvironment: '<rootDir>/e2e/allureEnvironment.js',
  testEnvironmentOptions: {
    resultsDir: path.join(__dirname, '..', 'allure-results'),
  },
  setupFiles: ['<rootDir>/e2e/setup-env.js'],
  setupFilesAfterEnv: ['<rootDir>/e2e/setup-after-env.js'],
  verbose: true,
};
