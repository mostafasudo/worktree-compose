/** @type {import('jest').Config} */
export default {
  preset: "ts-jest/presets/default-esm",
  testEnvironment: "node",
  extensionsToTreatAsEsm: [".ts"],
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
  transform: {
    "^.+\\.ts$": [
      "ts-jest",
      {
        useESM: true,
        tsconfig: "tsconfig.json",
      },
    ],
  },
  testMatch: ["**/tests/**/*.test.ts"],
  // Many tests run git and a fake container engine as child processes: on a
  // loaded machine one of them can take longer than jest's 5 seconds.
  testTimeout: 30000,
  collectCoverageFrom: ["src/**/*.ts", "!src/cli.ts"],
};
