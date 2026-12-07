import { describe, expect, it } from "vitest";
import { connectedCrmId, CrmNotConnectedError, CrmUnavailableError, NO_CRM_CONNECTED } from "../src/index.js";

describe("which CRM is connected", () => {
  const yes = () => true;
  it("names the CRM when its address is set and its key file is there", () => {
    expect(connectedCrmId({ CRM_KIND: "twenty", CRM_BASE_URL: "https://crm.example.test" }, yes)).toBe("twenty");
  });
  it("says none when the address is missing, blank, or the key file is not there", () => {
    expect(connectedCrmId({}, yes)).toBeNull();
    expect(connectedCrmId({ CRM_KIND: "twenty", CRM_BASE_URL: "  " }, yes)).toBeNull();
    expect(connectedCrmId({ CRM_KIND: "twenty", CRM_BASE_URL: "https://crm.example.test" }, () => false)).toBeNull();
  });
  it("uses a plain sentence and stays a kind of 'unavailable'", () => {
    const error = new CrmNotConnectedError();
    expect(error.message).toBe(NO_CRM_CONNECTED);
    expect(error).toBeInstanceOf(CrmUnavailableError);
  });
});
