import { describe, expect, it } from "vitest";
import type { Transaction } from "@stellar/stellar-sdk";
import { NotLanded, sendAndWait, SignatureRefused, type Chain } from "./chain";

const hash = "ab".repeat(32);
const tx = {} as Transaction;

function chain(sent: unknown, got?: () => unknown): Pick<Chain, "server"> {
  return {
    server: {
      sendTransaction: async () => sent,
      getTransaction: async () => got!(),
    } as unknown as Chain["server"],
  };
}

async function failure(c: Pick<Chain, "server">): Promise<unknown> {
  return sendAndWait(c, tx).then(
    () => undefined,
    (err: unknown) => err,
  );
}

describe("whether a submitted transaction can still land", () => {
  it("cannot when the network refused it or was too busy to take it", async () => {
    expect(await failure(chain({ status: "ERROR", hash }))).toBeInstanceOf(NotLanded);
    expect(await failure(chain({ status: "TRY_AGAIN_LATER", hash }))).toBeInstanceOf(NotLanded);
  });

  it("cannot once it landed and failed", async () => {
    const err = await failure(chain({ status: "PENDING", hash }, () => ({ status: "FAILED" })));
    expect(err).toBeInstanceOf(NotLanded);
  });

  it("cannot when the account refused its signature in simulation", () => {
    expect(new SignatureRefused("bad signature")).toBeInstanceOf(NotLanded);
  });

  it("still can when the network took it and the wait for its result broke", async () => {
    const err = await failure(
      chain({ status: "PENDING", hash }, () => {
        throw new Error("rpc down");
      }),
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(NotLanded);
  });

  it("still can when the network had already seen it", async () => {
    const err = await failure(chain({ status: "DUPLICATE", hash }));
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(NotLanded);
  });

  it("still can when sending it threw", async () => {
    const c = {
      server: {
        sendTransaction: async () => {
          throw new Error("network");
        },
      } as unknown as Chain["server"],
    };
    const err = await failure(c);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(NotLanded);
  });
});
