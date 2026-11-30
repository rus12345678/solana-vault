import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import idlJson from "../../../idl/simple_vault.json";

export const DEFAULT_PROGRAM_ID = new PublicKey(idlJson.address);
export const RAYDIUM_CLMM_DEVNET_ID = new PublicKey(
  "DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH"
);
export const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);
export const DEFAULT_DEVNET_RPC = "https://api.devnet.solana.com";
export const DEFAULT_TOKEN_MINT = new PublicKey(
  "4T9jq581kFSNE4aAtgzsAAVAy6Cfvq9M4dkBtahD4JSa"
);
export const DEFAULT_TARGET_MINT = new PublicKey(
  "So11111111111111111111111111111111111111112"
);
export const DEFAULT_POOL_ID = new PublicKey(
  "7ZVMVG2fa1chZVqGDuiofgqq6R5puZJJNGgjFd4EkXpu"
);
export const TICK_ARRAY_SIZE = 60;

export const SIMPLE_VAULT_IDL = idlJson;

export interface VaultStateDecoded {
  admin: PublicKey;
  tokenMint: PublicKey;
  vaultTokenAccount: PublicKey;
  shareMint: PublicKey;
  totalTokens: bigint;
  totalShares: bigint;
  paused: boolean;
  bump: number;
}

export interface UserCardDecoded {
  vault: PublicKey;
  owner: PublicKey;
  deposited: bigint;
  shares: bigint;
  bump: number;
}

export interface StrategyStateDecoded {
  vault: PublicKey;
  pool: PublicKey;
  targetMint: PublicKey;
  bump: number;
}

export interface PositionGuardDecoded {
  vault: PublicKey;
  pool: PublicKey;
  positionNftMint: PublicKey;
  tickLower: number;
  tickUpper: number;
  isOpen: boolean;
  totalFees0: bigint;
  totalFees1: bigint;
  bump: number;
}

export interface VaultPdaBundle {
  vaultState: PublicKey;
  vaultTokenAccount: PublicKey;
  shareMint: PublicKey;
  strategyState: PublicKey;
  positionGuard: PublicKey;
}

export interface ClmmRangeResult {
  tickLower: number;
  tickUpper: number;
  tickArrayLowerStart: number;
  tickArrayUpperStart: number;
  priceLower: number;
  priceUpper: number;
}

export interface VaultSnapshot {
  pdas: VaultPdaBundle;
  vaultState: VaultStateDecoded | null;
  strategyState: StrategyStateDecoded | null;
  positionGuard: PositionGuardDecoded | null;
  vaultTokenBalance: bigint;
  userCard: UserCardDecoded | null;
  userTokenBalance: bigint;
  userShareBalance: bigint;
}

export interface PhantomLikeProvider {
  publicKey?: PublicKey | null;
  isConnected?: boolean;
  connect: () => Promise<{ publicKey: PublicKey }>;
  disconnect: () => Promise<void>;
  signAndSendTransaction: (
    tx: Transaction
  ) => Promise<{ signature: string } | string>;
}

// ─────────────────────────────────────────────────────────────────────────────
// PDA Derivation (matching Rust seeds 1-to-1)
// ─────────────────────────────────────────────────────────────────────────────

export function deriveVaultStatePda(
  tokenMint: PublicKey,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), tokenMint.toBuffer()],
    programId
  );
}

export function deriveVaultTokenAccountPda(
  tokenMint: PublicKey,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("vault_tokens"), tokenMint.toBuffer()],
    programId
  );
}

export function deriveShareMintPda(
  tokenMint: PublicKey,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("share_mint"), tokenMint.toBuffer()],
    programId
  );
}

export function deriveUserCardPda(
  vaultState: PublicKey,
  user: PublicKey,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("user_card"), vaultState.toBuffer(), user.toBuffer()],
    programId
  );
}

export function deriveStrategyPda(
  vaultState: PublicKey,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("strategy"), vaultState.toBuffer()],
    programId
  );
}

export function derivePositionGuardPda(
  vaultState: PublicKey,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("position_guard"), vaultState.toBuffer()],
    programId
  );
}

export function deriveAllVaultPdas(
  tokenMint: PublicKey,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): VaultPdaBundle {
  const [vaultState] = deriveVaultStatePda(tokenMint, programId);
  const [vaultTokenAccount] = deriveVaultTokenAccountPda(tokenMint, programId);
  const [shareMint] = deriveShareMintPda(tokenMint, programId);
  const [strategyState] = deriveStrategyPda(vaultState, programId);
  const [positionGuard] = derivePositionGuardPda(vaultState, programId);
  return {
    vaultState,
    vaultTokenAccount,
    shareMint,
    strategyState,
    positionGuard,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure Math (matching Rust u128 checked arithmetic & Raydium CLMM ticks)
// ─────────────────────────────────────────────────────────────────────────────

export function calculateSharesForDeposit(
  amount: bigint,
  totalTokens: bigint,
  totalShares: bigint
): bigint {
  if (amount <= 0n) {
    throw new Error("Deposit amount must be greater than zero");
  }
  if (totalShares === 0n || totalTokens === 0n) {
    return amount; // First deposit: 1 share = 1 token
  }
  const shares = (amount * totalShares) / totalTokens;
  if (shares === 0n) {
    throw new Error("Deposit too small: shares would round down to zero");
  }
  return shares;
}

export function calculateTokensForWithdraw(
  sharesAmount: bigint,
  totalTokens: bigint,
  totalShares: bigint
): bigint {
  if (sharesAmount <= 0n) {
    throw new Error("Withdraw shares amount must be greater than zero");
  }
  if (totalShares === 0n) {
    throw new Error("Vault is empty");
  }
  const tokensOut = (sharesAmount * totalTokens) / totalShares;
  if (tokensOut === 0n) {
    throw new Error("Withdraw too small: tokens out would round down to zero");
  }
  return tokensOut;
}

export function calculateSharePrice(
  totalTokens: bigint,
  totalShares: bigint
): number {
  if (totalShares === 0n || totalTokens === 0n) {
    return 1.0;
  }
  // Scale by 1e6 for precise division in JS number space
  const scaled = (totalTokens * 1_000_000n) / totalShares;
  return Number(scaled) / 1_000_000;
}

export function calculateMinAmountOut(
  expectedOut: bigint,
  slippageBps: number
): bigint {
  if (expectedOut < 0n) {
    throw new Error("expectedOut must be non-negative");
  }
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    throw new Error("slippageBps must be an integer between 0 and 10000");
  }
  return (expectedOut * BigInt(10_000 - slippageBps)) / 10_000n;
}

export function alignTick(tick: number, tickSpacing: number): number {
  if (tickSpacing <= 0) {
    throw new Error("tickSpacing must be positive");
  }
  const aligned = Math.round(tick / tickSpacing) * tickSpacing;
  return aligned === 0 ? 0 : aligned;
}

export function getTickArrayStartIndex(tick: number, tickSpacing: number): number {
  const ticksInArray = TICK_ARRAY_SIZE * tickSpacing;
  const start = Math.floor(tick / ticksInArray) * ticksInArray;
  return start === 0 ? 0 : start;
}

export function calculateClmmRangeTicks(
  currentPrice: number,
  tickSpacing = 60,
  rangePercent = 10
): ClmmRangeResult {
  if (currentPrice <= 0) {
    throw new Error("currentPrice must be positive");
  }
  if (rangePercent <= 0 || rangePercent >= 100) {
    throw new Error("rangePercent must be between 0 and 100");
  }
  const factor = rangePercent / 100;
  const priceLower = currentPrice * (1 - factor);
  const priceUpper = currentPrice * (1 + factor);
  const lnBase = Math.log(1.0001);
  const tickLower = alignTick(Math.log(priceLower) / lnBase, tickSpacing);
  const tickUpper = alignTick(Math.log(priceUpper) / lnBase, tickSpacing);

  return {
    tickLower,
    tickUpper,
    tickArrayLowerStart: getTickArrayStartIndex(tickLower, tickSpacing),
    tickArrayUpperStart: getTickArrayStartIndex(tickUpper, tickSpacing),
    priceLower,
    priceUpper,
  };
}

export function formatTokenAmount(raw: bigint, decimals = 6): string {
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = abs % base;
  const fracStr = frac.toString().padStart(decimals, "0").replace(/0+$/, "");
  const formatted = fracStr.length > 0 ? `${whole}.${fracStr}` : whole.toString();
  return negative ? `-${formatted}` : formatted;
}

export function parseTokenAmount(display: string, decimals = 6): bigint {
  const cleaned = display.trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) {
    throw new Error(`Invalid token amount: "${display}"`);
  }
  const [wholePart, fracPart = ""] = cleaned.split(".");
  if (fracPart.length > decimals) {
    throw new Error(`Too many decimal places (max ${decimals})`);
  }
  const paddedFrac = fracPart.padEnd(decimals, "0");
  return BigInt(wholePart) * 10n ** BigInt(decimals) + BigInt(paddedFrac || "0");
}

// ─────────────────────────────────────────────────────────────────────────────
// Binary Account Decoders (Borsh layout matching Rust structs)
// ─────────────────────────────────────────────────────────────────────────────

function readU64LE(buf: Uint8Array, offset: number): bigint {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return view.getBigUint64(offset, true);
}

function readI32LE(buf: Uint8Array, offset: number): number {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return view.getInt32(offset, true);
}

export function decodeVaultStateAccount(
  data: Uint8Array
): VaultStateDecoded | null {
  if (data.length < 154) return null;
  return {
    admin: new PublicKey(data.slice(8, 40)),
    tokenMint: new PublicKey(data.slice(40, 72)),
    vaultTokenAccount: new PublicKey(data.slice(72, 104)),
    shareMint: new PublicKey(data.slice(104, 136)),
    totalTokens: readU64LE(data, 136),
    totalShares: readU64LE(data, 144),
    paused: data[152] !== 0,
    bump: data[153],
  };
}

export function decodeUserCardAccount(data: Uint8Array): UserCardDecoded | null {
  if (data.length < 89) return null;
  return {
    vault: new PublicKey(data.slice(8, 40)),
    owner: new PublicKey(data.slice(40, 72)),
    deposited: readU64LE(data, 72),
    shares: readU64LE(data, 80),
    bump: data[88],
  };
}

export function decodeStrategyStateAccount(
  data: Uint8Array
): StrategyStateDecoded | null {
  if (data.length < 105) return null;
  return {
    vault: new PublicKey(data.slice(8, 40)),
    pool: new PublicKey(data.slice(40, 72)),
    targetMint: new PublicKey(data.slice(72, 104)),
    bump: data[104],
  };
}

export function decodePositionGuardAccount(
  data: Uint8Array
): PositionGuardDecoded | null {
  if (data.length < 130) return null;
  return {
    vault: new PublicKey(data.slice(8, 40)),
    pool: new PublicKey(data.slice(40, 72)),
    positionNftMint: new PublicKey(data.slice(72, 104)),
    tickLower: readI32LE(data, 104),
    tickUpper: readI32LE(data, 108),
    isOpen: data[112] !== 0,
    totalFees0: readU64LE(data, 113),
    totalFees1: readU64LE(data, 121),
    bump: data[129],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Anchor Instruction Discriminators & Transaction Builders
// ─────────────────────────────────────────────────────────────────────────────

function getInstructionDiscriminator(name: string): Buffer {
  const ix = SIMPLE_VAULT_IDL.instructions.find((item) => item.name === name);
  if (!ix) {
    throw new Error(`Instruction "${name}" not found in IDL`);
  }
  return Buffer.from(ix.discriminator);
}

function encodeU64LE(val: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(val, 0);
  return b;
}

function encodeBool(val: boolean): Buffer {
  return Buffer.from([val ? 1 : 0]);
}

export function buildCreateUserCardIx(
  user: PublicKey,
  tokenMint: PublicKey,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): TransactionInstruction {
  const pdas = deriveAllVaultPdas(tokenMint, programId);
  const [userCard] = deriveUserCardPda(pdas.vaultState, user, programId);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: pdas.vaultState, isSigner: false, isWritable: false },
      { pubkey: userCard, isSigner: false, isWritable: true },
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: getInstructionDiscriminator("create_user_card"),
  });
}

export function buildDepositIx(
  user: PublicKey,
  tokenMint: PublicKey,
  amount: bigint,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): TransactionInstruction {
  const pdas = deriveAllVaultPdas(tokenMint, programId);
  const [userCard] = deriveUserCardPda(pdas.vaultState, user, programId);
  const userTokenAccount = getAssociatedTokenAddressSync(tokenMint, user);
  const userShareAccount = getAssociatedTokenAddressSync(pdas.shareMint, user);

  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: pdas.vaultState, isSigner: false, isWritable: true },
      { pubkey: userCard, isSigner: false, isWritable: true },
      { pubkey: pdas.vaultTokenAccount, isSigner: false, isWritable: true },
      { pubkey: pdas.shareMint, isSigner: false, isWritable: true },
      { pubkey: userTokenAccount, isSigner: false, isWritable: true },
      { pubkey: userShareAccount, isSigner: false, isWritable: true },
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      getInstructionDiscriminator("deposit"),
      encodeU64LE(amount),
    ]),
  });
}

export function buildWithdrawIx(
  user: PublicKey,
  tokenMint: PublicKey,
  sharesAmount: bigint,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): TransactionInstruction {
  const pdas = deriveAllVaultPdas(tokenMint, programId);
  const [userCard] = deriveUserCardPda(pdas.vaultState, user, programId);
  const userTokenAccount = getAssociatedTokenAddressSync(tokenMint, user);
  const userShareAccount = getAssociatedTokenAddressSync(pdas.shareMint, user);

  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: pdas.vaultState, isSigner: false, isWritable: true },
      { pubkey: userCard, isSigner: false, isWritable: true },
      { pubkey: pdas.vaultTokenAccount, isSigner: false, isWritable: true },
      { pubkey: pdas.shareMint, isSigner: false, isWritable: true },
      { pubkey: userTokenAccount, isSigner: false, isWritable: true },
      { pubkey: userShareAccount, isSigner: false, isWritable: true },
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      getInstructionDiscriminator("withdraw"),
      encodeU64LE(sharesAmount),
    ]),
  });
}

export function buildSetPausedIx(
  admin: PublicKey,
  tokenMint: PublicKey,
  paused: boolean,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): TransactionInstruction {
  const [vaultState] = deriveVaultStatePda(tokenMint, programId);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: vaultState, isSigner: false, isWritable: true },
      { pubkey: admin, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([
      getInstructionDiscriminator("set_paused"),
      encodeBool(paused),
    ]),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Devnet RPC Snapshot Loader & Transaction Helper
// ─────────────────────────────────────────────────────────────────────────────

async function safeGetTokenBalance(
  connection: Connection,
  account: PublicKey
): Promise<bigint> {
  try {
    const info = await connection.getTokenAccountBalance(account);
    return BigInt(info.value.amount);
  } catch {
    return 0n;
  }
}

export async function fetchVaultSnapshot(
  connection: Connection,
  tokenMint: PublicKey,
  user: PublicKey | null,
  programId: PublicKey = DEFAULT_PROGRAM_ID
): Promise<VaultSnapshot> {
  const pdas = deriveAllVaultPdas(tokenMint, programId);
  const keysToFetch: PublicKey[] = [
    pdas.vaultState,
    pdas.strategyState,
    pdas.positionGuard,
  ];
  let userCardKey: PublicKey | null = null;
  if (user) {
    [userCardKey] = deriveUserCardPda(pdas.vaultState, user, programId);
    keysToFetch.push(userCardKey);
  }

  const infos = await connection.getMultipleAccountsInfo(keysToFetch);
  const vaultState = infos[0]?.data ? decodeVaultStateAccount(infos[0].data) : null;
  const strategyState = infos[1]?.data
    ? decodeStrategyStateAccount(infos[1].data)
    : null;
  const positionGuard = infos[2]?.data
    ? decodePositionGuardAccount(infos[2].data)
    : null;
  const userCard =
    user && infos[3]?.data ? decodeUserCardAccount(infos[3].data) : null;

  const vaultTokenBalance = await safeGetTokenBalance(
    connection,
    pdas.vaultTokenAccount
  );

  let userTokenBalance = 0n;
  let userShareBalance = 0n;
  if (user) {
    const userTokenAta = getAssociatedTokenAddressSync(tokenMint, user);
    const userShareAta = getAssociatedTokenAddressSync(pdas.shareMint, user);
    [userTokenBalance, userShareBalance] = await Promise.all([
      safeGetTokenBalance(connection, userTokenAta),
      safeGetTokenBalance(connection, userShareAta),
    ]);
  }

  return {
    pdas,
    vaultState,
    strategyState,
    positionGuard,
    vaultTokenBalance,
    userCard,
    userTokenBalance,
    userShareBalance,
  };
}

export async function ensureAtaInstructions(
  connection: Connection,
  payer: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
  tokenProgramId: PublicKey = TOKEN_PROGRAM_ID
): Promise<TransactionInstruction[]> {
  const ata = getAssociatedTokenAddressSync(
    mint,
    owner,
    false,
    tokenProgramId,
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  const info = await connection.getAccountInfo(ata);
  if (info) return [];
  return [
    createAssociatedTokenAccountInstruction(
      payer,
      ata,
      owner,
      mint,
      tokenProgramId,
      ASSOCIATED_TOKEN_PROGRAM_ID
    ),
  ];
}

export async function sendWithWallet(
  connection: Connection,
  wallet: PhantomLikeProvider,
  instructions: TransactionInstruction[]
): Promise<string> {
  if (!wallet.publicKey) {
    throw new Error("Wallet is not connected");
  }
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: wallet.publicKey,
    blockhash,
    lastValidBlockHeight,
  }).add(...instructions);

  const res = await wallet.signAndSendTransaction(tx);
  const signature = typeof res === "string" ? res : res.signature;
  await connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight },
    "confirmed"
  );
  return signature;
}

export function explorerTxUrl(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

export function explorerAddressUrl(address: PublicKey | string): string {
  const addr = typeof address === "string" ? address : address.toBase58();
  return `https://explorer.solana.com/address/${addr}?cluster=devnet`;
}

export { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID };
