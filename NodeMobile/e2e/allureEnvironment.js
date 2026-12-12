const DetoxCircusEnvironment = require('detox/runners/jest/testEnvironment');
const { createJestEnvironment } = require('allure-jest/factory');

const AllureDetoxEnvironment = createJestEnvironment(DetoxCircusEnvironment);

class PatchedAllureDetoxEnvironment extends AllureDetoxEnvironment {
  constructor(config, context) {
    super(config, context);

    let currentExpect = this.global.expect;
    const patch = (value) => {
      if (value && typeof value.getState !== 'function') {
        value.getState = () => ({ suppressedErrors: [] });
      }
      return value;
    };
    currentExpect = patch(currentExpect);

    Object.defineProperty(this.global, 'expect', {
      configurable: true,
      enumerable: true,
      get() {
        return currentExpect;
      },
      set(value) {
        currentExpect = patch(value);
      },
    });
  }
}

module.exports = PatchedAllureDetoxEnvironment;
