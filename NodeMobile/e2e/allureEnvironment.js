const DetoxCircusEnvironment = require('detox/runners/jest/testEnvironment');
const { createJestEnvironment } = require('allure-jest/factory');

module.exports = createJestEnvironment(DetoxCircusEnvironment);
