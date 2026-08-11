import { readFileSync } from "fs";
import { join } from "path";

// The shared runtime helpers below are duplicated verbatim in each
// self-contained workflow component so both bundles are dependency-free. These
// guards fail if any copy drifts. This test lives in both components because CI
// only runs a component's job when that component changes.
const SHARED_FILES = ["config.ts", "secrets.ts", "errors.ts", "logger.ts", "dispositions.ts"];

const OWN_COMMON = join(__dirname, "..", "src", "common");
const SIBLING_COMMON = join(
  __dirname,
  "..",
  "..",
  "workflow-outboundiq-number-import",
  "src",
  "common",
);

function normalize(contents: string): string {
  return contents.replace(/\r\n/g, "\n");
}

describe("shared common modules (no drift)", () => {
  it.each(SHARED_FILES)("%s stays byte-identical to the number-import copy", (file) => {
    const own = normalize(readFileSync(join(OWN_COMMON, file), "utf8"));
    const sibling = normalize(readFileSync(join(SIBLING_COMMON, file), "utf8"));
    expect(own).toBe(sibling);
  });
});
