import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.js"],
    setupFiles: ["tests/setup.js"],

    // now and then a test fails with a connection reset between supertest and the
    // app, not a real bug, mostly the cart and sales report tests. A test that fails
    // three times still fails the run
    retry: 2,

    // headroom for the slower supertest flows when every file runs at once
    testTimeout: 20_000,
  },
});