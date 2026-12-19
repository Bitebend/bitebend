import { afterEach, describe, expect, it, vi } from "vitest";
import { chatApi } from "../lib/api";

describe("chatApi error normalization", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("normalizes non-JSON Cloudflare/proxy HTML 403 responses to UPSTREAM_PROXY_ERROR without leaking HTML", async () => {
    const cloudflareHtml =
      "<!DOCTYPE html><html><head><title>DNS points to prohibited IP | chat-api.bitebend.in | Cloudflare</title></head><body>error code: 1000</body></html>";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(cloudflareHtml, {
          status: 403,
          headers: { "content-type": "text/html; charset=UTF-8" },
        }),
      ),
    );

    await expect(
      chatApi.loginChallenge({ mobileNumber: "9999900000", knownDevices: [] }),
    ).rejects.toMatchObject({
      status: 403,
      code: "UPSTREAM_PROXY_ERROR",
      message: "Unable to reach Bitebend Chat service (HTTP 403). Please try again shortly.",
    });
  });

  it("normalizes non-JSON 403 on hotel invite preview without returning a definitive invite code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html>error code: 1000</html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        }),
      ),
    );

    await expect(chatApi.getHotelInvitePreview("dummy_probe_token_12345")).rejects.toMatchObject({
      status: 403,
      code: "UPSTREAM_PROXY_ERROR",
    });
  });

  it("preserves structured JSON error code and message from backend responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            valid: false,
            status: 404,
            code: "INVITE_INVALID",
            error: "Activation link is invalid or not found.",
          }),
          {
            status: 404,
            headers: { "content-type": "application/json; charset=utf-8" },
          },
        ),
      ),
    );

    await expect(chatApi.getHotelInvitePreview("dummy_probe_token_12345")).rejects.toMatchObject({
      status: 404,
      code: "INVITE_INVALID",
      message: "Activation link is invalid or not found.",
    });
  });

  it("preserves backend JSON 403 code and message when present", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            code: "ORIGIN_FORBIDDEN",
            error: "Request origin is not allowed.",
          }),
          {
            status: 403,
            headers: { "content-type": "application/json" },
          },
        ),
      ),
    );

    await expect(chatApi.bootstrap()).rejects.toMatchObject({
      status: 403,
      code: "ORIGIN_FORBIDDEN",
      message: "Request origin is not allowed.",
    });
  });

  it("returns parsed JSON payload on successful responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ state: "NO_HANDOFF" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(chatApi.bootstrap()).resolves.toEqual({ state: "NO_HANDOFF" });
  });
});
