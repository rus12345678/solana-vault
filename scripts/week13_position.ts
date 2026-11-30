/**
 * CLI-скрипт управления жизненным циклом CLMM-позиции Vault в Raydium (Неделя 13).
 *
 * Поддерживаемые команды:
 *   - open      : открывает позицию в диапазоне ±10% (2 CPI: open empty NFT + increase_liquidity_v2)
 *   - increase  : добавляет ликвидность в открытую позицию из хранилищ vault
 *   - collect   : собирает накопленные комиссии (decrease_liquidity_v2 с liquidity = 0)
 *   - rebalance : собирает комиссии -> закрывает старую позицию -> открывает новый диапазон ±10%
 *   - close     : выводит всю ликвидность (с slippage) и сжигает Token-2022 Position NFT
 *
 * Запуск:
 *   npx ts-node scripts/week13_position.ts <open|increase|collect|rebalance|close>
 */

import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, Program, BN } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddress,
} from "@solana/spl-token";
import Decimal from "decimal.js";
import * as fs from "fs";
import * as path from "path";
import { SimpleVault } from "../target/types/simple_vault";

const RAYDIUM_CLMM_DEVNET = new PublicKey("DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH");
const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const TICK_ARRAY_SIZE = 60;

function loadWallet(): Keypair {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const keyPath = path.join(home, ".config", "solana", "id.json");
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Файл ключа кошелька не найден: ${keyPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(keyPath, "utf-8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

export function alignTick(tick: number, tickSpacing: number): number {
  return Math.round(tick / tickSpacing) * tickSpacing;
}

export function getTickArrayStartIndex(tick: number, tickSpacing: number): number {
  const ticksInArray = TICK_ARRAY_SIZE * tickSpacing;
  return Math.floor(tick / ticksInArray) * ticksInArray;
}

export function computeRangeTicks(currentPrice: number, tickSpacing = 60, rangePercent = 10) {
  const factor = rangePercent / 100;
  const priceLower = currentPrice * (1 - factor);
  const priceUpper = currentPrice * (1 + factor);
  const rawLower = Math.log(priceLower) / Math.log(1.0001);
  const rawUpper = Math.log(priceUpper) / Math.log(1.0001);
  const tickLower = alignTick(rawLower, tickSpacing);
  const tickUpper = alignTick(rawUpper, tickSpacing);
  return {
    tickLower,
    tickUpper,
    tickArrayLowerStart: getTickArrayStartIndex(tickLower, tickSpacing),
    tickArrayUpperStart: getTickArrayStartIndex(tickUpper, tickSpacing),
  };
}

export function deriveTickArrayPda(poolState: PublicKey, startIndex: number): PublicKey {
  const buf = Buffer.alloc(4);
  buf.writeInt32BE(startIndex, 0);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("tick_array"), poolState.toBuffer(), buf],
    RAYDIUM_CLMM_DEVNET
  )[0];
}

export function deriveVaultPositionPdas(
  programId: PublicKey,
  tokenMint: PublicKey,
  poolState: PublicKey,
  positionNftMint: PublicKey
) {
  const [vaultStatePDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), tokenMint.toBuffer()],
    programId
  );
  const [strategyPDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("strategy"), vaultStatePDA.toBuffer()],
    programId
  );
  const [positionGuardPDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("position_guard"), vaultStatePDA.toBuffer()],
    programId
  );
  const [vaultTokenAccountPDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault_tokens"), tokenMint.toBuffer()],
    programId
  );
  const [personalPositionPDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("position"), positionNftMint.toBuffer()],
    RAYDIUM_CLMM_DEVNET
  );
  const [tickArrayBitmapPDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("pool_tick_array_bitmap_extension"), poolState.toBuffer()],
    RAYDIUM_CLMM_DEVNET
  );

  return {
    vaultStatePDA,
    strategyPDA,
    positionGuardPDA,
    vaultTokenAccountPDA,
    personalPositionPDA,
    tickArrayBitmapPDA,
  };
}

async function main() {
  const action = (process.argv[2] || "open").toLowerCase();
  const validActions = ["open", "increase", "collect", "rebalance", "close"];
  if (!validActions.includes(action)) {
    throw new Error(`Неизвестная команда '${action}'. Доступно: ${validActions.join(", ")}`);
  }

  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const wallet = loadWallet();
  const provider = new AnchorProvider(connection, new anchor.Wallet(wallet), {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);

  const configPath = path.join(__dirname, "..", "raydium.json");
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  const program = anchor.workspace.SimpleVault as Program<SimpleVault>;

  const mintA = new PublicKey(cfg.tokens?.mintA || cfg.pool?.mintA);
  const mintB = new PublicKey(cfg.tokens?.mintB || cfg.pool?.mintB);
  const poolState = new PublicKey(cfg.pool?.id || "7ZVMVG2fa1chZVqGDuiofgqq6R5puZJJNGgjFd4EkXpu");
  const tokenVault0 = new PublicKey(cfg.pool?.vaultA || mintA.toBase58());
  const tokenVault1 = new PublicKey(cfg.pool?.vaultB || mintB.toBase58());

  const currentPrice = Number(cfg.pool?.currentPrice || cfg.initialPrice || 0.01);
  const tickSpacing = Number(cfg.ammConfig?.tickSpacing || 60);
  const range = computeRangeTicks(currentPrice, tickSpacing, 10);

  const positionNftMint = Keypair.generate();
  const pdas = deriveVaultPositionPdas(
    program.programId,
    mintB,
    poolState,
    positionNftMint.publicKey
  );

  const vaultSecondStorage = await getAssociatedTokenAddress(mintA, pdas.vaultStatePDA, true);
  const positionNftAccount = await getAssociatedTokenAddress(
    positionNftMint.publicKey,
    pdas.vaultStatePDA,
    true,
    TOKEN_2022_PROGRAM_ID
  );

  const tickArrayLower = deriveTickArrayPda(poolState, range.tickArrayLowerStart);
  const tickArrayUpper = deriveTickArrayPda(poolState, range.tickArrayUpperStart);

  console.log(`=== Week 13 Position Lifecycle CLI: action=${action} ===`);
  console.log(`Vault PDA:          ${pdas.vaultStatePDA.toBase58()}`);
  console.log(`Strategy PDA:       ${pdas.strategyPDA.toBase58()}`);
  console.log(`PositionGuard PDA:  ${pdas.positionGuardPDA.toBase58()}`);
  console.log(`Range ticks (±10%): [${range.tickLower}, ${range.tickUpper}] (spacing=${tickSpacing})`);

  async function buildManageAccountsForActivePosition() {
    const guardState = await program.account.positionGuard.fetch(pdas.positionGuardPDA);
    if (!guardState.isOpen) {
      return null;
    }
    const activeNftMint = guardState.positionNftMint;
    const activePersonalPosition = PublicKey.findProgramAddressSync(
      [Buffer.from("position"), activeNftMint.toBuffer()],
      RAYDIUM_CLMM_DEVNET
    )[0];
    const activeNftAccount = await getAssociatedTokenAddress(
      activeNftMint,
      pdas.vaultStatePDA,
      true,
      TOKEN_2022_PROGRAM_ID
    );

    const activeLowerStart = getTickArrayStartIndex(guardState.tickLower, tickSpacing);
    const activeUpperStart = getTickArrayStartIndex(guardState.tickUpper, tickSpacing);

    return {
      admin: wallet.publicKey,
      vaultState: pdas.vaultStatePDA,
      strategyState: pdas.strategyPDA,
      positionGuard: pdas.positionGuardPDA,
      vaultTokenAccount0: vaultSecondStorage,
      vaultTokenAccount1: pdas.vaultTokenAccountPDA,
      poolState,
      positionNftMint: activeNftMint,
      positionNftAccount: activeNftAccount,
      personalPosition: activePersonalPosition,
      tokenVault0,
      tokenVault1,
      tickArrayLower: deriveTickArrayPda(poolState, activeLowerStart),
      tickArrayUpper: deriveTickArrayPda(poolState, activeUpperStart),
      vault0Mint: mintA,
      vault1Mint: mintB,
      clmmProgram: RAYDIUM_CLMM_DEVNET,
      tokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram2022: TOKEN_2022_PROGRAM_ID,
      memoProgram: MEMO_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    };
  }

  if (action === "open" || action === "rebalance") {
    if (action === "rebalance") {
      console.log("1/3 Проверка открытой позиции для сбора комиссий и закрытия...");
      const existingAccounts = await buildManageAccountsForActivePosition();
      if (existingAccounts) {
        const collectTx = await program.methods
          .collectVaultFees()
          .accountsPartial(existingAccounts)
          .signers([wallet])
          .rpc();
        console.log(`   ✓ Комиссии собраны: ${collectTx}`);

        const closeTx = await program.methods
          .closeVaultPosition(new BN(0), new BN(0))
          .accountsPartial(existingAccounts)
          .signers([wallet])
          .rpc();
        console.log(`   ✓ Старая позиция закрыта: ${closeTx}`);
      } else {
        console.log("   Активной позиции не найдено, открываем новый диапазон.");
      }
      console.log("2/3 Открытие новой позиции в диапазоне ±10%...");
    }

    const max0 = new BN(new Decimal(0.05).mul(1e9).floor().toString());
    const max1 = new BN(new Decimal(5).mul(1e6).floor().toString());

    const tx = await program.methods
      .openVaultPosition(
        range.tickLower,
        range.tickUpper,
        range.tickArrayLowerStart,
        range.tickArrayUpperStart,
        new BN(0), // рассчитывается Raydium по base_flag = Some(true)
        max0,
        max1
      )
      .accountsPartial({
        admin: wallet.publicKey,
        vaultState: pdas.vaultStatePDA,
        strategyState: pdas.strategyPDA,
        positionGuard: pdas.positionGuardPDA,
        vaultTokenAccount0: vaultSecondStorage,
        vaultTokenAccount1: pdas.vaultTokenAccountPDA,
        poolState,
        positionNftMint: positionNftMint.publicKey,
        positionNftAccount,
        personalPosition: pdas.personalPositionPDA,
        tickArrayLower,
        tickArrayUpper,
        tokenVault0,
        tokenVault1,
        vault0Mint: mintA,
        vault1Mint: mintB,
        clmmProgram: RAYDIUM_CLMM_DEVNET,
        rent: SYSVAR_RENT_PUBKEY,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram2022: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      })
      .remainingAccounts([
        { pubkey: pdas.tickArrayBitmapPDA, isWritable: true, isSigner: false },
      ])
      .signers([wallet, positionNftMint])
      .rpc();

    console.log(`✅ Позиция открыта: ${tx}`);
    console.log(`   Explorer: https://explorer.solana.com/tx/${tx}?cluster=devnet`);
    return;
  }

  const manageAccounts = await buildManageAccountsForActivePosition();
  if (!manageAccounts) {
    throw new Error("Открытая позиция не найдена в PositionGuard PDA.");
  }

  if (action === "increase") {
    const tx = await program.methods
      .increaseVaultLiquidity(new BN(0), new BN(10_000_000), new BN(1_000_000))
      .accountsPartial(manageAccounts)
      .signers([wallet])
      .rpc();
    console.log(`✅ Ликвидность увеличена: ${tx}`);
  } else if (action === "collect") {
    const tx = await program.methods
      .collectVaultFees()
      .accountsPartial(manageAccounts)
      .signers([wallet])
      .rpc();
    console.log(`✅ Комиссии собраны в хранилища vault: ${tx}`);
  } else if (action === "close") {
    const tx = await program.methods
      .closeVaultPosition(new BN(0), new BN(0))
      .accountsPartial(manageAccounts)
      .signers([wallet])
      .rpc();
    console.log(`✅ Позиция закрыта и Position NFT сожжён: ${tx}`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Ошибка Week 13 CLI:", err);
    process.exit(1);
  });
}
