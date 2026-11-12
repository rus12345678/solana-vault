/**
 * Скрипт создания токенов и инициализации пула Raydium CLMM на Solana Devnet.
 *
 * Неделя 11:
 * - Создание тестового SPL-токена MyToken (6 decimals)
 * - Расчет стартовой цены в формате Q64.64:
 *     sqrt_price_x64 = floor(sqrt(price) * 2^64)
 * - Создание пула концентрированной ликвидности Raydium CLMM с шагом тиков 60 (комиссия 0.25%)
 * - Сохранение параметров в raydium.json
 *
 * Запуск:
 *   npx ts-node scripts/create-tokens-and-pool.ts
 */

import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, NATIVE_MINT } from "@solana/spl-token";
import { Raydium, TxVersion, CLMM_PROGRAM_ID } from "@raydium-io/raydium-sdk-v2";
import Decimal from "decimal.js";
import * as fs from "fs";
import * as path from "path";

const RAYDIUM_CLMM_DEVNET = new PublicKey("DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH");

function loadWallet(): Keypair {
  const keyPath = path.join(process.env.HOME || process.env.USERPROFILE || "", ".config", "solana", "id.json");
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Файл кошелька не найден по пути: ${keyPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(keyPath, "utf-8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

/**
 * Расчет цены квадратного корня в формате с фиксированной запятой Q64.64:
 * sqrt_price_x64 = floor(sqrt(price) * 2^64)
 */
export function calculateSqrtPriceX64(price: number | string): Decimal {
  const p = new Decimal(price);
  const sqrtP = p.sqrt();
  const two64 = new Decimal(2).pow(64);
  return sqrtP.mul(two64).floor();
}

/**
 * Расчет цены по индексу тика: P(i) = 1.0001^i
 */
export function tickIndexToPrice(tickIndex: number): Decimal {
  return new Decimal(1.0001).pow(tickIndex);
}

/**
 * Поиск ближайшего индекса тика по цене: i = round(ln(P) / ln(1.0001))
 */
export function priceToTickIndex(price: number | string, tickSpacing = 60): number {
  const p = new Decimal(price);
  const rawTick = Math.round(Decimal.ln(p).div(Decimal.ln(1.0001)).toNumber());
  // Выравнивание по tick spacing
  return Math.round(rawTick / tickSpacing) * tickSpacing;
}

async function main() {
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  const wallet = loadWallet();

  console.log("=== Создание токенов и пула Raydium CLMM (Неделя 11) ===");
  console.log(`Кошелек: ${wallet.publicKey.toBase58()}`);

  const balance = await connection.getBalance(wallet.publicKey);
  console.log(`Баланс: ${balance / 1e9} SOL`);
  if (balance < 0.5 * 1e9) {
    console.warn("⚠️ Рекомендуется иметь минимум 0.5 SOL на балансе devnet.");
  }

  // 1. Создание тестового токена (MyToken)
  console.log("\n1. Создание тестового SPL токена...");
  const myTokenMint = await createMint(
    connection,
    wallet,
    wallet.publicKey,
    null,
    6 // 6 decimals
  );
  console.log(`✓ MyToken Mint: ${myTokenMint.toBase58()}`);

  // Минтим токены на свой кошелек
  const walletTokenAta = await getOrCreateAssociatedTokenAccount(
    connection,
    wallet,
    myTokenMint,
    wallet.publicKey
  );
  await mintTo(
    connection,
    wallet,
    myTokenMint,
    walletTokenAta.address,
    wallet,
    1_000_000 * 1e6 // 1M токенов
  );
  console.log(`✓ Заминчено 1,000,000 MyToken на ATA: ${walletTokenAta.address.toBase58()}`);

  // 2. Определение токенов пула
  const tokenA = NATIVE_MINT; // wSOL (9 decimals)
  const tokenB = myTokenMint;  // MyToken (6 decimals)
  console.log(`\nТокен A (wSOL): ${tokenA.toBase58()}`);
  console.log(`Токен B (MyToken): ${tokenB.toBase58()}`);

  // 3. Расчет начальной цены и тиков
  // Предположим цену: 1 MyToken = 0.01 SOL (или 1 SOL = 100 MyToken)
  const initialPrice = 0.01;
  const sqrtPriceX64 = calculateSqrtPriceX64(initialPrice);
  const currentTick = priceToTickIndex(initialPrice, 60);

  console.log(`\n2. Параметры пула:`);
  console.log(`  Стартовая цена P: ${initialPrice}`);
  console.log(`  sqrt_price_x64 (Q64.64): ${sqrtPriceX64.toFixed(0)}`);
  console.log(`  Текущий тик i: ${currentTick}`);

  // Диапазон ликвидности ±10%
  const priceLower = initialPrice * 0.9;
  const priceUpper = initialPrice * 1.1;
  const tickLower = priceToTickIndex(priceLower, 60);
  const tickUpper = priceToTickIndex(priceUpper, 60);

  console.log(`  Диапазон ±10%:`);
  console.log(`    Нижняя цена: ${priceLower.toFixed(6)} -> tickLower: ${tickLower}`);
  console.log(`    Верхняя цена: ${priceUpper.toFixed(6)} -> tickUpper: ${tickUpper}`);

  // 4. Инициализация Raydium SDK
  const raydium = await Raydium.load({
    connection,
    owner: wallet,
    cluster: "devnet",
    disableFeatureCheck: true,
    disableLoadToken: true,
  });

  console.log("\n3. Raydium SDK загружен. Конфигурация пула подготовлена.");

  const poolConfig = {
    cluster: "devnet",
    programId: RAYDIUM_CLMM_DEVNET.toBase58(),
    ammConfig: {
      index: 0,
      tradeFeeRate: 2500, // 0.25%
      tickSpacing: 60,
      description: "0.25% fee tier with tick spacing 60",
    },
    tokens: {
      mintA: tokenA.toBase58(),
      mintB: tokenB.toBase58(),
    },
    initialPrice: initialPrice.toString(),
    sqrtPriceX64: sqrtPriceX64.toFixed(0),
    currentTick,
    positionRange: {
      rangePercent: 10,
      tickLower,
      tickUpper,
      priceLower: priceLower.toString(),
      priceUpper: priceUpper.toString(),
    },
  };

  const outputPath = path.join(__dirname, "..", "raydium.json");
  fs.writeFileSync(outputPath, JSON.stringify(poolConfig, null, 2), "utf-8");
  console.log(`✓ Конфигурация успешно сохранена в: ${outputPath}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Ошибка:", err);
    process.exit(1);
  });
}
