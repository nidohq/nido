import { Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, rpc } from "@stellar/stellar-sdk";

/** Sends XLM to a new account's fee account (F) for a funded invitation
 *  (nidohq/nido#453). The secret stays on this service: a funded key in the
 *  invitation link itself could be swept by anyone who saw the link. */
export interface FeeFunder {
  /** Fund `feeAccount` with `amountXlm` and wait for it to land. Returns the
   *  transaction hash. Throws `FundingNotSent` when nothing reached the
   *  network, so the caller may let the code try again. */
  fund(feeAccount: string, amountXlm: string): Promise<string>;
}

/** Nothing was sent: the funder's submission was refused, or the
 *  transaction failed on chain. Any other error leaves the outcome unknown. */
export class FundingNotSent extends Error {}

/** The RPC calls `chainFunder` makes; tests pass a fake. */
export type FunderRpc = Pick<rpc.Server, "getAccount" | "sendTransaction" | "pollTransaction">;

/** Funds from `secret`'s account over Soroban RPC: `createAccount` when F
 *  doesn't exist yet (the usual case, as F is new), a payment when it does. */
export function chainFunder(
  secret: string,
  rpcUrl: string,
  networkPassphrase: string = Networks.TESTNET,
  server: FunderRpc = new rpc.Server(rpcUrl),
): FeeFunder {
  const keypair = Keypair.fromSecret(secret);

  return {
    async fund(feeAccount, amountXlm) {
      // Everything before sendTransaction sends nothing, so a failure here
      // (the RPC server unreachable, say) lets the code try again.
      let tx;
      try {
        const exists = await server.getAccount(feeAccount).then(
          () => true,
          (err: unknown) => {
            // rpc.Server.getAccount's own message for a missing account.
            if (/Account not found/.test(String(err))) return false;
            throw err;
          },
        );
        const op = exists
          ? Operation.payment({ destination: feeAccount, asset: Asset.native(), amount: amountXlm })
          : Operation.createAccount({ destination: feeAccount, startingBalance: amountXlm });

        const source = await server.getAccount(keypair.publicKey());
        tx = new TransactionBuilder(source, { fee: "10000", networkPassphrase })
          .addOperation(op)
          .setTimeout(60)
          .build();
        tx.sign(keypair);
      } catch (err) {
        throw new FundingNotSent(`funding not sent: ${err instanceof Error ? err.message : String(err)}`);
      }

      // From here the transaction may have reached the network: only a
      // refusal or an on-chain failure is known not to have paid.
      const sent = await server.sendTransaction(tx);
      if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
        throw new FundingNotSent(`funding refused: ${sent.status}`);
      }
      const done = await server.pollTransaction(sent.hash, { attempts: 30 });
      if (done.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new FundingNotSent(`funding failed on chain: ${sent.hash}`);
      }
      if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
        throw new Error(`funding not confirmed yet: ${sent.hash}`);
      }
      return sent.hash;
    },
  };
}

/** Startup check for the funder's settings. Funding is optional: without
 *  `FUNDER_SECRET` the fund route answers `funding_disabled`. */
export function checkFunderConfig(env: NodeJS.ProcessEnv = process.env): string[] {
  const errors: string[] = [];
  if (env.FUNDER_SECRET && !StrKey.isValidEd25519SecretSeed(env.FUNDER_SECRET)) {
    errors.push("FUNDER_SECRET is not a valid Stellar secret key (S…)");
  }
  const amount = env.FUND_AMOUNT_XLM;
  if (amount !== undefined && (!/^\d+(\.\d{1,7})?$/.test(amount) || Number(amount) <= 0)) {
    errors.push("FUND_AMOUNT_XLM must be a positive XLM amount, e.g. 12");
  }
  return errors;
}

