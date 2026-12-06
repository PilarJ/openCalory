// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decideTestingGate } from "../testing-gate";

const creds = { APP_INSTANCE: "testing", BASIC_AUTH_USER: "pilartest", BASIC_AUTH_PASSWORD: "s3cret:with:colons" };
const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

describe("decideTestingGate", () => {
  it("is a no-op outside the testing instance", () => {
    expect(decideTestingGate({}, null)).toEqual({ action: "pass", headers: {} });
    expect(decideTestingGate({ ...creds, APP_INSTANCE: "main" }, null).action).toBe("pass");
  });

  it("fails closed (503) when testing has no credentials", () => {
    expect(decideTestingGate({ APP_INSTANCE: "testing" }, null).action).toBe("unavailable");
    expect(decideTestingGate({ APP_INSTANCE: "testing", BASIC_AUTH_USER: "u" }, basic("u", "")).action).toBe("unavailable");
  });

  it("challenges without or with bad credentials", () => {
    for (const header of [null, "Bearer x", "Basic !!!", basic("pilartest", "wrong"), basic("other", creds.BASIC_AUTH_PASSWORD), `Basic ${Buffer.from("nocolon").toString("base64")}`]) {
      const decision = decideTestingGate(creds, header);
      expect(decision.action).toBe("challenge");
      expect(decision.headers["WWW-Authenticate"]).toContain("Basic");
    }
  });

  it("passes with the right credentials (password may contain colons) and sets noindex", () => {
    const decision = decideTestingGate(creds, basic("pilartest", creds.BASIC_AUTH_PASSWORD));
    expect(decision.action).toBe("pass");
    expect(decision.headers["X-Robots-Tag"]).toBe("noindex, nofollow");
  });
});
