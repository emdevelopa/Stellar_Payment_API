import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const connect = vi.fn();
const request = vi.fn();
const disconnect = vi.fn();
const init = vi.fn(async () => ({ connect, request, disconnect }));

vi.mock("@walletconnect/sign-client", () => ({ SignClient: { init } }));

/** The module reads the project id and holds the session, so reload it per test. */
async function load(projectId: string) {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID", projectId);
  return import("./wallet-walletconnect");
}

function approveWith(accounts: string[]) {
  connect.mockResolvedValue({
    uri: "wc:pairing",
    approval: async () => ({ topic: "topic-1", namespaces: { stellar: { accounts } } }),
  });
}

describe("WalletConnect v2 Stellar session bridge (#2046)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is disabled without a real project id", async () => {
    for (const id of ["", "your-project-id-here"]) {
      const bridge = await load(id);
      expect(await bridge.walletConnectProvider.isAvailable()).toBe(false);
      await expect(bridge.connectWalletConnect("Test SDF Network ; September 2015")).rejects.toThrow(
        /disabled/,
      );
    }
    expect(init).not.toHaveBeenCalled();
  });

  it.each([
    ["Test SDF Network ; September 2015", "stellar:testnet"],
    ["Public Global Stellar Network ; September 2015", "stellar:pubnet"],
  ])("requests the right chain for %s", async (passphrase, chain) => {
    const bridge = await load("project");
    approveWith([`${chain}:GKEY`]);

    const { uri, approval } = await bridge.connectWalletConnect(passphrase);
    await approval;

    expect(uri).toBe("wc:pairing");
    expect(connect.mock.calls[0][0].requiredNamespaces.stellar.chains).toEqual([chain]);
    expect(await bridge.walletConnectProvider.getPublicKey()).toBe("GKEY");
  });

  it("rejects an approval that returns no Stellar account", async () => {
    const bridge = await load("project");
    approveWith([]);

    const { approval } = await bridge.connectWalletConnect("Test");

    await expect(approval).rejects.toThrow(/No Stellar accounts/);
  });

  it("signs through the session, then forgets it on disconnect", async () => {
    const bridge = await load("project");
    approveWith(["stellar:testnet:GKEY"]);
    await (await bridge.connectWalletConnect("Test")).approval;
    request.mockResolvedValue({ signedXDR: "signed" });

    expect(await bridge.walletConnectProvider.signTransaction("xdr", "Test")).toBe("signed");
    expect(request).toHaveBeenCalledWith({
      topic: "topic-1",
      chainId: "stellar:testnet",
      request: { method: "stellar_signXDR", params: { xdr: "xdr" } },
    });

    disconnect.mockRejectedValue(new Error("relay down"));
    await bridge.walletConnectProvider.disconnect();

    await expect(bridge.walletConnectProvider.getPublicKey()).rejects.toThrow(/not established/);
  });
});
