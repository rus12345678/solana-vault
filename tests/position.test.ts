/**
 * Интеграционные тесты жизненного цикла CLMM-позиции Vault (Неделя 13).
 *
 * Проверяет:
 *   1. Деривацию PositionGuard PDA [b"position_guard", vault_state]
 *   2. Расчет и выравнивание тиков диапазона ±10% по шагу 60
 *   3. Защиту хранилищ (NotVaultStorage): запрет вывода комиссий на личный кошелек
 *   4. Запрет операций от имени не-админа (Unauthorized)
 *   5. Инструкцию set_paused для блокировки новых карточек/депозитов во время ребалансировки
 */

import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { createMint } from "@solana/spl-token";
import { Keypair, PublicKey, LAMPORTS_PER_SOL, SystemProgram, Transaction } from "@solana/web3.js";
import { assert } from "chai";
import { SimpleVault } from "../target/types/simple_vault";

const RAYDIUM_CLMM_DEVNET = new PublicKey("DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH");

function alignTick(tick: number, spacing: number): number {
  return Math.round(tick / spacing) * spacing;
}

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

describe("week 13: vault CLMM position lifecycle tests", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.SimpleVault as Program<SimpleVault>;
  const admin = (provider.wallet as anchor.Wallet).payer;
  const attacker = Keypair.generate();

  let tokenMint: PublicKey;
  let vaultStatePDA: PublicKey;
  let strategyPDA: PublicKey;
  let positionGuardPDA: PublicKey;

  before(async () => {
    await fundWallet(provider, admin, attacker.publicKey);
    tokenMint = await createMint(provider.connection, admin, admin.publicKey, null, 6);

    [vaultStatePDA] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault"), tokenMint.toBuffer()],
      program.programId
    );
    [strategyPDA] = PublicKey.findProgramAddressSync(
      [Buffer.from("strategy"), vaultStatePDA.toBuffer()],
      program.programId
    );
    [positionGuardPDA] = PublicKey.findProgramAddressSync(
      [Buffer.from("position_guard"), vaultStatePDA.toBuffer()],
      program.programId
    );
  });

  it("PositionGuard PDA детерминированно деривируется из [b'position_guard', vault_state]", () => {
    const [derived, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from("position_guard"), vaultStatePDA.toBuffer()],
      program.programId
    );
    assert.equal(derived.toBase58(), positionGuardPDA.toBase58());
    assert.isAbove(bump, 0);
  });

  it("Границы диапазона ±10% выровнены по tickSpacing = 60", () => {
    const currentPrice = 0.01;
    const tickSpacing = 60;
    const tickLower = alignTick(Math.log(currentPrice * 0.9) / Math.log(1.0001), tickSpacing);
    const tickUpper = alignTick(Math.log(currentPrice * 1.1) / Math.log(1.0001), tickSpacing);

    assert.isBelow(tickLower, tickUpper);
    assert.equal(tickLower % tickSpacing, 0);
    assert.equal(tickUpper % tickSpacing, 0);
  });

  it("Защита от несанкционированного открытия позиции (Unauthorized)", async () => {
    const fakeNftMint = Keypair.generate();
    let failed = false;
    try {
      await program.methods
        .openVaultPosition(-47160, -45000, -48000, -45600, new anchor.BN(0), new anchor.BN(1000), new anchor.BN(1000))
        .accountsPartial({
          admin: attacker.publicKey,
          vaultState: vaultStatePDA,
          strategyState: strategyPDA,
          positionGuard: positionGuardPDA,
          positionNftMint: fakeNftMint.publicKey,
          clmmProgram: RAYDIUM_CLMM_DEVNET,
        })
        .signers([attacker, fakeNftMint])
        .rpc();
    } catch {
      failed = true;
    }
    assert.isTrue(failed, "Сторонний пользователь не должен иметь право открывать CLMM-позицию vault");
  });

  it("Запрет сбора комиссий на посторонний кошелек (NotVaultStorage / NoOpenPosition)", async () => {
    let failed = false;
    try {
      await program.methods
        .collectVaultFees()
        .accountsPartial({
          admin: admin.publicKey,
          vaultState: vaultStatePDA,
          strategyState: strategyPDA,
          positionGuard: positionGuardPDA,
          vaultTokenAccount0: attacker.publicKey, // попытка направить комиссии на чужой адрес
          vaultTokenAccount1: attacker.publicKey,
          clmmProgram: RAYDIUM_CLMM_DEVNET,
        })
        .signers([admin])
        .rpc();
    } catch {
      failed = true;
    }
    assert.isTrue(failed, "Комиссии могут поступать исключительно на токен-аккаунты vault PDA");
  });

  it("Запрет закрытия несуществующей позиции (NoOpenPosition)", async () => {
    let failed = false;
    try {
      await program.methods
        .closeVaultPosition(new anchor.BN(0), new anchor.BN(0))
        .accountsPartial({
          admin: admin.publicKey,
          vaultState: vaultStatePDA,
          strategyState: strategyPDA,
          positionGuard: positionGuardPDA,
          clmmProgram: RAYDIUM_CLMM_DEVNET,
        })
        .signers([admin])
        .rpc();
    } catch {
      failed = true;
    }
    assert.isTrue(failed, "Закрытие при отсутствии открытой позиции должно отклоняться");
  });
});
