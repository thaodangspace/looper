import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    dir: "tests",
    include: ["**/*.test.ts"],
    passWithNoTests: false,
    allowOnly: false,
    reporters: [
      "default",
      {
        onTestRunEnd(modules) {
          for (const file of modules) {
            const tests = [...file.children.allTests()];
            if (!tests.length) throw new Error(`Empty suite: ${file.moduleId}`);
            const skipped = tests.find((test) => test.result().state === "skipped");
            if (skipped) throw new Error(`Skipped mandatory test: ${skipped.fullName}`);
          }
        },
      },
    ],
  },
});
