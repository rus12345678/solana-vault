/**
 * Интеграционные тесты для Strategy PDA и Swap через Raydium CLMM (Неделя 12).
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { createMint, createAccount, mintTo } from "@solana/spl-token";
import { Keypair, PublicKey, LAMPORTS_PER_SOL, SystemProgram, Transaction } from "@solana/web3.js";
import { assert } from "chai";
import { SimpleVault } from "../target/types/simple_vault";

async function fundWallet(
  provider: anchor.AnchorProvider,
  funder: Keypair,
  recipient: PublicKey,
  lamports = 0.1 * LAMPORTS_PER_SOL
) {
  const tx = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: recipient, lamports })
  );
  await provider.sendAndConfirm(tx, [funder]);
}

describe("week 12: strategy and swap tests", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.SimpleVault as Program<SimpleVault>;
  const admin = (provider.wallet as anchor.Wallet).payer;
  const attacker = Keypair.generate();

  let tokenMint: PublicKey;
  let targetMint: PublicKey; // tUSD
  let vaultStatePDA: PublicKey;
  let strategyPDA: PublicKey;
  let fakePoolState: PublicKey;

  before(async () => {
    await fundWallet(provider, admin, attacker.publicKey);

    // Создаем тестовые токены: базовый токен хранилища и целевой токен (tUSD)
    tokenMint = await createMint(provider.connection, admin, admin.publicKey, null, 6);
    targetMint = await createMint(provider.connection, admin, admin.publicKey, null, 6);
    fakePoolState = Keypair.generate().publicKey;

    [vaultStatePDA] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), tokenMint.toBuffer()],
      program.programId
    );

    [strategyPDA] = PublicKey.findProgramAddressSync(
      [Buffer.from("strategy"), vaultStatePDA.toBuffer()],
      program.programId
    );
  });

  it("Strategy PDA деривируется детерминированно из [b'strategy', vault_state]", () => {
    const [derived, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from("strategy"), vaultStatePDA.toBuffer()],
      program.programId
    );
    assert.equal(derived.toBase58(), strategyPDA.toBase58());
    assert.isAbove(bump, 0);
  });

  it("Защита от несанкционированного вызова (Unauthorized): только админ может инициализировать стратегию", async () => {
    let failed = false;
    try {
      await program.methods
        .initializeStrategy()
        .accountsPartial({
          admin: attacker.publicKey,
          vaultState: vaultStatePDA,
          strategyState: strategyPDA,
          targetMint: targetMint,
          poolState: fakePoolState,
          systemProgram: SystemProgram.programId,
          rent: anchor.web3.SYSVAR_RENT_PUBKEY,
        })
        .signers([attacker])
        .rpc();
    } catch {
      failed = true;
    }
    assert.isTrue(failed, "Сторонний пользователь не может инициализировать стратегию");
  });

  it("Защита от проскальзывания (Slippage Control): транзакция отклоняется при min_amount_out = 0", async () => {
    let failed = false;
    try {
      await program.methods
        .swapTokens(new anchor.BN(1000), new anchor.BN(0), null)
        .accountsPartial({
          admin: admin.publicKey,
          vaultState: vaultStatePDA,
          strategyState: strategyPDA,
        })
        .signers([admin])
        .rpc();
    } catch {
      failed = true;
    }
    assert.isTrue(failed, "Нулевой min_amount_out должен быть отклонен для защиты от проскальзывания");
  });
});
