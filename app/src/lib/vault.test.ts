import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  DEFAULT_PROGRAM_ID,
  DEFAULT_TOKEN_MINT,
  SIMPLE_VAULT_IDL,
  alignTick,
  buildCreateUserCardIx,
  buildDepositIx,
  buildSetPausedIx,
  buildWithdrawIx,
  calculateClmmRangeTicks,
  calculateMinAmountOut,
  calculateSharePrice,
  calculateSharesForDeposit,
  calculateTokensForWithdraw,
  decodePositionGuardAccount,
  decodeStrategyStateAccount,
  decodeUserCardAccount,
  decodeVaultStateAccount,
  deriveAllVaultPdas,
  derivePositionGuardPda,
  deriveStrategyPda,
  deriveUserCardPda,
  deriveVaultStatePda,
  formatTokenAmount,
  getTickArrayStartIndex,
  parseTokenAmount,
} from "./vault";

test("1. PDA derivation matches Rust seeds for vault, strategy, position_guard, and user_card", () => {
  const user = Keypair.generate().publicKey;
  const bundle = deriveAllVaultPdas(DEFAULT_TOKEN_MINT, DEFAULT_PROGRAM_ID);

  const [expectedVault] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), DEFAULT_TOKEN_MINT.toBuffer()],
    DEFAULT_PROGRAM_ID
  );
  const [expectedStrategy] = deriveStrategyPda(expectedVault, DEFAULT_PROGRAM_ID);
  const [expectedGuard] = derivePositionGuardPda(expectedVault, DEFAULT_PROGRAM_ID);
  const [expectedCard] = deriveUserCardPda(expectedVault, user, DEFAULT_PROGRAM_ID);

  assert.equal(bundle.vaultState.toBase58(), expectedVault.toBase58());
  assert.equal(bundle.strategyState.toBase58(), expectedStrategy.toBase58());
  assert.equal(bundle.positionGuard.toBase58(), expectedGuard.toBase58());
  assert.notEqual(bundle.vaultState.toBase58(), bundle.strategyState.toBase58());
  assert.notEqual(bundle.strategyState.toBase58(), expectedCard.toBase58());
});

test("2. Deposit share math: 1:1 on first deposit and late depositor protection on yield", () => {
  // First deposit: 100 tokens -> 100 shares (1:1)
  const firstShares = calculateSharesForDeposit(100_000_000n, 0n, 0n);
  assert.equal(firstShares, 100_000_000n);

  // Vault earned 50 tokens profit -> 150 tokens / 100 shares (share price = 1.5)
  assert.equal(calculateSharePrice(150_000_000n, 100_000_000n), 1.5);

  // Late depositor brings 60 tokens -> gets 40 shares (not 60!)
  const lateShares = calculateSharesForDeposit(60_000_000n, 150_000_000n, 100_000_000n);
  assert.equal(lateShares, 40_000_000n);

  assert.throws(() => calculateSharesForDeposit(0n, 100n, 100n));
  assert.throws(() => calculateSharesForDeposit(1n, 1_000_000n, 100n));
});

test("3. Withdraw token math rounds down in favor of vault and guards empty pool", () => {
  // 40 shares out of 140 shares in a 210-token vault -> 60 tokens
  const tokensOut = calculateTokensForWithdraw(40_000_000n, 210_000_000n, 140_000_000n);
  assert.equal(tokensOut, 60_000_000n);

  // Floor rounding protects vault liquidity
  const floored = calculateTokensForWithdraw(1n, 10n, 3n);
  assert.equal(floored, 3n);

  assert.throws(() => calculateTokensForWithdraw(0n, 100n, 100n));
  assert.throws(() => calculateTokensForWithdraw(10n, 0n, 0n));
});

test("4. Slippage protection computes exact minAmountOut threshold", () => {
  // 100 bps = 1% slippage -> 99% of expected output
  assert.equal(calculateMinAmountOut(1_000_000n, 100), 990_000n);
  // 50 bps = 0.5% slippage
  assert.equal(calculateMinAmountOut(1_000_000n, 50), 995_000n);
  // 0 bps = 0% slippage
  assert.equal(calculateMinAmountOut(1_000_000n, 0), 1_000_000n);

  assert.throws(() => calculateMinAmountOut(1_000_000n, -1));
  assert.throws(() => calculateMinAmountOut(1_000_000n, 10_001));
});

test("5. CLMM ±10% range ticks align strictly to tickSpacing = 60", () => {
  const range = calculateClmmRangeTicks(0.01, 60, 10);
  assert.ok(range.tickLower < range.tickUpper);
  assert.equal(Math.abs(range.tickLower % 60), 0);
  assert.equal(Math.abs(range.tickUpper % 60), 0);
  assert.equal(alignTick(-46085, 60), -46080);
  assert.equal(getTickArrayStartIndex(-47160, 60), -50400);
  assert.ok(range.tickArrayLowerStart <= range.tickLower);
});

test("6. Token amount formatting and parsing handle 6-decimal SPL precision", () => {
  assert.equal(parseTokenAmount("12.345", 6), 12_345_000n);
  assert.equal(parseTokenAmount("100", 6), 100_000_000n);
  assert.equal(formatTokenAmount(12_345_000n, 6), "12.345");
  assert.equal(formatTokenAmount(100_000_000n, 6), "100");
  assert.throws(() => parseTokenAmount("1.1234567", 6));
  assert.throws(() => parseTokenAmount("abc", 6));
});

test("7. Binary Borsh decoders round-trip VaultState, UserCard, StrategyState, PositionGuard", () => {
  const admin = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const vaultToken = Keypair.generate().publicKey;
  const shareMint = Keypair.generate().publicKey;

  // VaultState: 8 + 32*4 + 8 + 8 + 1 + 1 = 154 bytes
  const vaultBuf = Buffer.alloc(154);
  admin.toBuffer().copy(vaultBuf, 8);
  mint.toBuffer().copy(vaultBuf, 40);
  vaultToken.toBuffer().copy(vaultBuf, 72);
  shareMint.toBuffer().copy(vaultBuf, 104);
  vaultBuf.writeBigUInt64LE(500_000_000n, 136);
  vaultBuf.writeBigUInt64LE(450_000_000n, 144);
  vaultBuf[152] = 1; // paused = true
  vaultBuf[153] = 253; // bump

  const decodedVault = decodeVaultStateAccount(vaultBuf);
  assert.ok(decodedVault);
  assert.equal(decodedVault.admin.toBase58(), admin.toBase58());
  assert.equal(decodedVault.totalTokens, 500_000_000n);
  assert.equal(decodedVault.totalShares, 450_000_000n);
  assert.equal(decodedVault.paused, true);
  assert.equal(decodedVault.bump, 253);

  // UserCard: 8 + 32 + 32 + 8 + 8 + 1 = 89 bytes
  const cardBuf = Buffer.alloc(89);
  vaultToken.toBuffer().copy(cardBuf, 8);
  admin.toBuffer().copy(cardBuf, 40);
  cardBuf.writeBigUInt64LE(120_000_000n, 72);
  cardBuf.writeBigUInt64LE(100_000_000n, 80);
  cardBuf[88] = 251;
  const decodedCard = decodeUserCardAccount(cardBuf);
  assert.ok(decodedCard);
  assert.equal(decodedCard.deposited, 120_000_000n);
  assert.equal(decodedCard.shares, 100_000_000n);
  assert.equal(decodedCard.bump, 251);

  // StrategyState: 8 + 32*3 + 1 = 105 bytes
  const stratBuf = Buffer.alloc(105);
  vaultToken.toBuffer().copy(stratBuf, 8);
  mint.toBuffer().copy(stratBuf, 40);
  shareMint.toBuffer().copy(stratBuf, 72);
  stratBuf[104] = 250;
  const decodedStrat = decodeStrategyStateAccount(stratBuf);
  assert.ok(decodedStrat);
  assert.equal(decodedStrat.pool.toBase58(), mint.toBase58());
  assert.equal(decodedStrat.bump, 250);

  // PositionGuard: 8 + 32*3 + 4 + 4 + 1 + 8 + 8 + 1 = 130 bytes
  const guardBuf = Buffer.alloc(130);
  vaultToken.toBuffer().copy(guardBuf, 8);
  mint.toBuffer().copy(guardBuf, 40);
  shareMint.toBuffer().copy(guardBuf, 72);
  guardBuf.writeInt32LE(-47160, 104);
  guardBuf.writeInt32LE(-45000, 108);
  guardBuf[112] = 1; // is_open
  guardBuf.writeBigUInt64LE(12_345n, 113);
  guardBuf.writeBigUInt64LE(67_890n, 121);
  guardBuf[129] = 249;
  const decodedGuard = decodePositionGuardAccount(guardBuf);
  assert.ok(decodedGuard);
  assert.equal(decodedGuard.tickLower, -47160);
  assert.equal(decodedGuard.tickUpper, -45000);
  assert.equal(decodedGuard.isOpen, true);
  assert.equal(decodedGuard.totalFees0, 12_345n);
  assert.equal(decodedGuard.totalFees1, 67_890n);
});

test("8. IDL and instruction builders encode Anchor instructions cleanly", () => {
  const expectedIxs = [
    "initialize_vault",
    "set_paused",
    "create_user_card",
    "deposit",
    "withdraw",
    "initialize_strategy",
    "swap_tokens",
    "open_vault_position",
    "increase_vault_liquidity",
    "collect_vault_fees",
    "close_vault_position",
  ];
  for (const name of expectedIxs) {
    assert.ok(
      SIMPLE_VAULT_IDL.instructions.some((ix) => ix.name === name),
      `IDL missing instruction ${name}`
    );
  }

  const user = Keypair.generate().publicKey;
  const [vaultPda] = deriveVaultStatePda(DEFAULT_TOKEN_MINT);
  const cardIx = buildCreateUserCardIx(user, DEFAULT_TOKEN_MINT);
  assert.equal(cardIx.keys[0].pubkey.toBase58(), vaultPda.toBase58());
  assert.equal(cardIx.data.length, 8);

  const depIx = buildDepositIx(user, DEFAULT_TOKEN_MINT, 25_000_000n);
  assert.equal(depIx.data.length, 16);
  assert.equal(depIx.data.readBigUInt64LE(8), 25_000_000n);

  const wdIx = buildWithdrawIx(user, DEFAULT_TOKEN_MINT, 10_000_000n);
  assert.equal(wdIx.data.length, 16);
  assert.equal(wdIx.data.readBigUInt64LE(8), 10_000_000n);

  const pauseIx = buildSetPausedIx(user, DEFAULT_TOKEN_MINT, true);
  assert.equal(pauseIx.data.length, 9);
  assert.equal(pauseIx.data[8], 1);
});
