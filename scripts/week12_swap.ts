/**
 * Скрипт обмена токенов хранилища через Raydium CLMM via CPI (Неделя 12).
 *
 * Архитектура:
 *   Script -> SimpleVault::swap_tokens -> Raydium CLMM::swap_v2 (CPI)
 *
 * Безопасность:
 *   - Strategy PDA [b"strategy", vault_state] фиксирует пул и целевой токен (tUSD)
 *   - Slippage control (other_amount_threshold: min_amount_out) защищает от sandwich/MEV атак
 *   - Подпись Vault PDA через signer seeds для перемещения токенов
 *
 * Запуск:
 *   npx ts-node scripts/week12_swap.ts
 */

import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, Program, BN } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  getAssociatedTokenAddress,
} from "@solana/spl-token";
import * as fs from "fs";
import * as path from "path";
import Decimal from "decimal.js";
import { SimpleVault } from "../target/types/simple_vault";

const RAYDIUM_CLMM_DEVNET = new PublicKey("DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH");
const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

function loadWallet(): Keypair {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  const keyPath = path.join(home, ".config", "solana", "id.json");
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Файл ключа кошелька не найден: ${keyPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(keyPath, "utf-8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const wallet = loadWallet();
  const provider = new AnchorProvider(connection, new anchor.Wallet(wallet), {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);

  console.log("=== Своп токенов хранилища через Raydium CLMM (Неделя 12) ===");
  console.log(`Кошелек админа: ${wallet.publicKey.toBase58()}`);

  // Загрузка raydium.json
  const configPath = path.join(__dirname, "..", "raydium.json");
  if (!fs.existsSync(configPath)) {
    throw new Error("Файл raydium.json не найден. Сначала запустите Неделю 11.");
  }
  const raydiumConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));

  const program = anchor.workspace.SimpleVault as Program<SimpleVault>;
  const tokenMint = new PublicKey(raydiumConfig.tokens?.mintB || raydiumConfig.pool?.mintB);
  const targetMint = new PublicKey(raydiumConfig.tokens?.mintA || raydiumConfig.pool?.mintA);
  const poolState = new PublicKey(raydiumConfig.pool?.id || "7ZVMVG2fa1chZVqGDuiofgqq6R5puZJJNGgjFd4EkXpu");
  const poolVaultIn = new PublicKey(raydiumConfig.pool?.vaultB || tokenMint.toBase58());
  const poolVaultOut = new PublicKey(raydiumConfig.pool?.vaultA || targetMint.toBase58());

  // 1. Деривация PDA
  const [vaultStatePDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), tokenMint.toBuffer()],
    program.programId
  );
  const [strategyPDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("strategy"), vaultStatePDA.toBuffer()],
    program.programId
  );
  const [vaultSourceTokenAccount] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault_tokens"), tokenMint.toBuffer()],
    program.programId
  );

  const ammConfigIndex = Buffer.alloc(2);
  ammConfigIndex.writeUInt16BE(Number(raydiumConfig.ammConfig?.index ?? 0), 0);
  const [ammConfigPDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("amm_config"), ammConfigIndex],
    RAYDIUM_CLMM_DEVNET
  );
  const [observationStatePDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("observation"), poolState.toBuffer()],
    RAYDIUM_CLMM_DEVNET
  );

  console.log(`Vault State PDA: ${vaultStatePDA.toBase58()}`);
  console.log(`Strategy PDA: ${strategyPDA.toBase58()}`);

  // 2. Расчет сумм обмена и защиты от проскальзывания (Slippage Control)
  const amountIn = new BN(10 * 1e6); // 10 MyToken (6 decimals)
  const expectedRate = new Decimal(0.01); // 1 MyToken = 0.01 tUSD / SOL
  const slippageBps = 100; // 1% допустимого проскальзывания (100 bps)

  const rawExpectedOut = new Decimal(amountIn.toString()).mul(expectedRate);
  const slippageMultiplier = new Decimal(10000 - slippageBps).div(10000);
  const minAmountOutDecimal = rawExpectedOut.mul(slippageMultiplier).floor();
  const minAmountOut = new BN(minAmountOutDecimal.toString());

  console.log(`Сумма входа (amountIn): ${amountIn.toString()} (10 MyToken)`);
  console.log(`Минимально на выходе (minAmountOut, 1% slippage): ${minAmountOut.toString()}`);

  // 3. Целевой токен-аккаунт хранилища (destination ATA для Vault PDA)
  const vaultDestinationTokenAccount = await getAssociatedTokenAddress(
    targetMint,
    vaultStatePDA,
    true
  );

  console.log(`\nОтправка транзакции swap_tokens...`);
  try {
    const tx = await program.methods
      .swapTokens(amountIn, minAmountOut, null)
      .accountsPartial({
        admin: wallet.publicKey,
        vaultState: vaultStatePDA,
        strategyState: strategyPDA,
        vaultSourceTokenAccount: vaultSourceTokenAccount,
        vaultDestinationTokenAccount: vaultDestinationTokenAccount,
        ammConfig: ammConfigPDA,
        poolState: poolState,
        inputVault: poolVaultIn,
        outputVault: poolVaultOut,
        observationState: observationStatePDA,
        inputVaultMint: tokenMint,
        outputVaultMint: targetMint,
        clmmProgram: RAYDIUM_CLMM_DEVNET,
        tokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram2022: TOKEN_2022_PROGRAM_ID,
        memoProgram: MEMO_PROGRAM_ID,
      })
      .signers([wallet])
      .rpc();

    console.log(`✅ Своп успешно совершен!`);
    console.log(`   TX Signature: ${tx}`);
    console.log(`   Solana Explorer: https://explorer.solana.com/tx/${tx}?cluster=devnet`);
  } catch (err: any) {
    console.error("Ошибка при выполнении свопа:", err.message);
    if (err.logs) {
      console.error("\nProgram Logs:");
      err.logs.forEach((log: string) => console.error("  ", log));
    }
  }
}

if (require.main === module) {
  main().catch(console.error);
}
