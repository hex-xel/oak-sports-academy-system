import { describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} }));
vi.mock("expo-secure-store", () => ({}));
import { createProfilePhotoState } from "../../../mobile/features/profile/profile-photo-state.js";
import { ApiClientError, createApiClient } from "../../../mobile/lib/api.js";

describe("own profile avatar", () => {
  it("distinguishes a missing upload from a successful private image", async () => {
    const controller = createProfilePhotoState(vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("data:image/png;base64,YQ=="));
    controller.setAccount("alice"); await controller.load(); expect(controller.getSnapshot().status).toBe("missing");
    await controller.load(); expect(controller.getSnapshot()).toMatchObject({ status: "ready", uri: "data:image/png;base64,YQ==" });
    controller.imageFailed(); expect(controller.getSnapshot()).toMatchObject({ status: "error", uri: null });
  });
  it("discards another account's late image and clears bytes on logout", async () => {
    let resolve!: (value: string | null) => void;
    const controller = createProfilePhotoState(() => new Promise(done => { resolve = done; }));
    controller.setAccount("alice"); const pending = controller.load(); await Promise.resolve();
    controller.setAccount("bob"); resolve("data:image/png;base64,YQ=="); await pending;
    expect(controller.getSnapshot().uri).toBeNull(); controller.setAccount(null);
    expect(controller.getSnapshot().uri).toBeNull();
  });
  it("refreshes the same account after save without accepting its older pending photo", async () => {
    let older!: (value: string | null) => void;
    let newer!: (value: string | null) => void;
    const loader = vi.fn().mockImplementationOnce(() => new Promise<string | null>(done => { older = done; }))
      .mockImplementationOnce(() => new Promise<string | null>(done => { newer = done; }));
    const controller = createProfilePhotoState(loader);
    controller.setAccount("alice"); const first = controller.load(); await Promise.resolve();
    controller.setAccount("alice"); const refreshed = controller.load(); await Promise.resolve();
    newer("data:image/png;base64,Yg=="); await refreshed;
    older("data:image/png;base64,YQ=="); await first;
    expect(controller.getSnapshot()).toMatchObject({ status: "ready", uri: "data:image/png;base64,Yg==" });
    expect(loader).toHaveBeenCalledTimes(2);
  });
  it("preserves an explicit retry after failure and respects rate limits", async () => {
    vi.useFakeTimers();
    try {
    const loader = vi.fn().mockRejectedValueOnce(new ApiClientError("RATE_LIMITED", 429, "2")).mockResolvedValue(null);
    const controller = createProfilePhotoState(loader); controller.setAccount("alice");
    await controller.load(); await controller.load(); expect(loader).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().status).toBe("error");
    await vi.advanceTimersByTimeAsync(2000); await controller.load();
    expect(loader).toHaveBeenCalledTimes(2); expect(controller.getSnapshot().status).toBe("missing");
    } finally { vi.useRealTimers(); }
  });
  it("uses a fixed authenticated binary endpoint and accepts 204 for legacy accounts", async () => {
    const transport = vi.fn<typeof fetch>().mockImplementationOnce(async () => new Response(null, { status: 204 }))
      .mockImplementationOnce(async () => new Response(new Uint8Array(5120), { headers: { "Content-Type": "image/png" } }));
    const client = createApiClient({ baseUrl: () => "https://synthetic.example.test/api/v1", fetch: transport, readToken: async () => "synthetic" });
    expect(await client.profilePhoto()).toBeNull(); expect((await client.profilePhoto())?.size).toBe(5120);
    expect(transport.mock.calls[1]?.[0]).toBe("https://synthetic.example.test/api/v1/student/profile/photo");
    expect(transport.mock.calls[1]?.[1]?.headers).toMatchObject({ Authorization: "Bearer synthetic" });
    await expect(client.request("/student/profile/photo?studentId=foreign", "GET")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
  });
});
