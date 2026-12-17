module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  testMatch: ["<rootDir>/tests/**/*.test.ts"],
  clearMocks: true,
  collectCoverageFrom: ["src/api/**/*.ts", "!src/api/server.ts"],
  coverageDirectory: "coverage",
  coverageReporters: ["text", "lcov"]
};
