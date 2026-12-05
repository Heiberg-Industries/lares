import { describe, expect, it } from "vitest";
import { publicConnectorHost } from "../src/connector-address.js";

describe("publicConnectorHost", () => {
  it("accepts a public https web name", () => {
    expect(publicConnectorHost("https://bookmarks.example.com")).toBe("bookmarks.example.com");
    expect(publicConnectorHost("https://Bookmarks.Example.com/")).toBe("bookmarks.example.com");
  });
  it("keeps private https dotted names direct", () => {
    for (const a of ["https://bookmarks.lan", "https://bookmarks.local", "https://bookmarks.internal", "https://bookmarks"]) {
      expect(publicConnectorHost(a)).toBeUndefined();
    }
  });
  it("keeps private http addresses and private IPs direct", () => {
    for (const a of ["http://bookmarks.lan:3000", "http://192.168.1.5:3000", "https://10.0.0.4", "http://bookmarks.example.com"]) {
      expect(publicConnectorHost(a)).toBeUndefined();
    }
  });
  it("refuses anything the keeper would not classify as public", () => {
    for (const a of ["", "not a url", "https://bookmarks.example.com:8443", "https://u:p@bookmarks.example.com", "https://bookmarks.example.com/x", "https://[::1]"]) {
      expect(publicConnectorHost(a)).toBeUndefined();
    }
  });
});
