import { expect, it } from "vitest";
import { updateNotice } from "../src/sdkUpdate.js";

it("speaks up only when the SDK is well behind", () => {
  expect(updateNotice("0.3.341", "0.3.357")).toContain("0.3.357 is out (you have 0.3.341)");
  expect(updateNotice("0.3.341", "0.4.0")).toContain("0.4.0");
  for (const latest of ["0.3.341", "0.3.350", "0.3.300", "0.2.999", "1.0.0-beta.1", "junk"])
    expect(updateNotice("0.3.341", latest)).toBeUndefined();
});
