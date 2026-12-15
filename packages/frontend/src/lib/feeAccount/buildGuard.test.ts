import { describe, expect, it } from "vitest";
import { feeAccountBuildProblem } from "./buildGuard";

describe("the fee account's build guard", () => {
  it("refuses a mainnet build that sets the flag", () => {
    expect(feeAccountBuildProblem({ PUBLIC_STELLAR_NETWORK: "mainnet", PUBLIC_FEE_ACCOUNT: "true" })).toMatch(
      /PUBLIC_FEE_ACCOUNT=true.*mainnet/,
    );
    expect(feeAccountBuildProblem({ PUBLIC_STELLAR_NETWORK: " Mainnet ", PUBLIC_FEE_ACCOUNT: "true" })).not.toBeNull();
  });

  it("lets every other build through", () => {
    expect(feeAccountBuildProblem({ PUBLIC_STELLAR_NETWORK: "mainnet" })).toBeNull();
    expect(feeAccountBuildProblem({ PUBLIC_STELLAR_NETWORK: "mainnet", PUBLIC_FEE_ACCOUNT: "false" })).toBeNull();
    expect(feeAccountBuildProblem({ PUBLIC_STELLAR_NETWORK: "testnet", PUBLIC_FEE_ACCOUNT: "true" })).toBeNull();
    expect(feeAccountBuildProblem({ PUBLIC_STELLAR_NETWORK: "local", PUBLIC_FEE_ACCOUNT: "true" })).toBeNull();
  });
});
