import "./polyfills";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  DEFAULT_DEVNET_RPC,
  DEFAULT_PROGRAM_ID,
  DEFAULT_TOKEN_MINT,
  PhantomLikeProvider,
  VaultSnapshot,
  buildCreateUserCardIx,
  buildDepositIx,
  buildWithdrawIx,
  calculateSharePrice,
  calculateSharesForDeposit,
  calculateTokensForWithdraw,
  deriveUserCardPda,
  ensureAtaInstructions,
  explorerAddressUrl,
  explorerTxUrl,
  fetchVaultSnapshot,
  formatTokenAmount,
  parseTokenAmount,
  sendWithWallet,
} from "./lib/vault";
import { bindAdminConsole } from "./admin";

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Element #${id} not found`);
  return el as T;
}

function getInjectedWallet(): PhantomLikeProvider | null {
  const w = window as unknown as {
    solana?: PhantomLikeProvider;
    phantom?: { solana?: PhantomLikeProvider };
  };
  return w.phantom?.solana ?? w.solana ?? null;
}

const connection = new Connection(DEFAULT_DEVNET_RPC, "confirmed");
let currentTokenMint = DEFAULT_TOKEN_MINT;
let connectedWallet: PhantomLikeProvider | null = null;
let currentSnapshot: VaultSnapshot | null = null;

// UI Elements
const connectBtn = getEl<HTMLButtonElement>("connect-wallet-btn");
const refreshBtn = getEl<HTMLButtonElement>("refresh-btn");
const mintInput = getEl<HTMLInputElement>("token-mint-input");
const applyMintBtn = getEl<HTMLButtonElement>("apply-mint-btn");
const walletStatus = getEl<HTMLElement>("wallet-status");
const txBanner = getEl<HTMLElement>("tx-banner");

const tabUserBtn = getEl<HTMLButtonElement>("tab-user-btn");
const tabAdminBtn = getEl<HTMLButtonElement>("tab-admin-btn");
const tabUserPanel = getEl<HTMLElement>("tab-user-panel");
const tabAdminPanel = getEl<HTMLElement>("tab-admin-panel");

const tvlValue = getEl<HTMLElement>("metric-tvl");
const sharesValue = getEl<HTMLElement>("metric-shares");
const priceValue = getEl<HTMLElement>("metric-price");
const statusValue = getEl<HTMLElement>("metric-status");

const userCardStatus = getEl<HTMLElement>("user-card-status");
const createCardBtn = getEl<HTMLButtonElement>("create-card-btn");
const depositInput = getEl<HTMLInputElement>("deposit-amount-input");
const depositPreview = getEl<HTMLElement>("deposit-preview");
const depositBtn = getEl<HTMLButtonElement>("deposit-btn");

const withdrawInput = getEl<HTMLInputElement>("withdraw-shares-input");
const withdrawPreview = getEl<HTMLElement>("withdraw-preview");
const withdrawBtn = getEl<HTMLButtonElement>("withdraw-btn");
const pdaTableBody = getEl<HTMLElement>("pda-table-body");

const adminController = bindAdminConsole(
  {
    adminGateBanner: getEl("admin-gate-banner"),
    swapAmountInput: getEl("swap-amount-input"),
    swapSlippageSelect: getEl("swap-slippage-select"),
    swapPreview: getEl("swap-preview"),
    swapBtn: getEl("swap-btn"),
    clmmPriceInput: getEl("clmm-price-input"),
    clmmRangePreview: getEl("clmm-range-preview"),
    pauseToggleBtn: getEl("pause-toggle-btn"),
    collectFeesBtn: getEl("collect-fees-btn"),
    openPosBtn: getEl("open-pos-btn"),
    closePosBtn: getEl("close-pos-btn"),
    adminLogBox: getEl("admin-log-box"),
  },
  () => ({
    connection,
    tokenMint: currentTokenMint,
    wallet: connectedWallet,
    snapshot: currentSnapshot,
    onRefresh: refreshState,
  })
);

function showTxStatus(html: string) {
  txBanner.innerHTML = html;
  txBanner.classList.remove("hidden");
}

function updateCalculators() {
  const totalTokens = currentSnapshot?.vaultState?.totalTokens ?? 0n;
  const totalShares = currentSnapshot?.vaultState?.totalShares ?? 0n;

  try {
    const depRaw = parseTokenAmount(depositInput.value || "0", 6);
    if (depRaw > 0n) {
      const sharesOut = calculateSharesForDeposit(depRaw, totalTokens, totalShares);
      depositPreview.innerHTML = `Вы получите: <strong>${formatTokenAmount(sharesOut, 6)}</strong> shares`;
    } else {
      depositPreview.textContent = "Введите сумму депозита > 0";
    }
  } catch {
    depositPreview.textContent = "Введите корректное число (до 6 знаков после запятой)";
  }

  try {
    const wdRaw = parseTokenAmount(withdrawInput.value || "0", 6);
    if (wdRaw > 0n && totalShares > 0n) {
      const tokensOut = calculateTokensForWithdraw(wdRaw, totalTokens, totalShares);
      withdrawPreview.innerHTML = `Вы получите обратно: <strong>${formatTokenAmount(tokensOut, 6)}</strong> токенов`;
    } else if (wdRaw > 0n) {
      withdrawPreview.innerHTML = `Расчётный возврат (1:1 при пустом пуле): <strong>${formatTokenAmount(wdRaw, 6)}</strong> токенов`;
    } else {
      withdrawPreview.textContent = "Введите количество shares > 0";
    }
  } catch {
    withdrawPreview.textContent = "Введите корректное количество shares";
  }
}

function renderSnapshot(snapshot: VaultSnapshot) {
  const userPubkey = connectedWallet?.publicKey ?? null;
  const vs = snapshot.vaultState;

  if (vs) {
    tvlValue.textContent = `${formatTokenAmount(vs.totalTokens, 6)} tokens`;
    sharesValue.textContent = `${formatTokenAmount(vs.totalShares, 6)} shares`;
    priceValue.textContent = `${calculateSharePrice(vs.totalTokens, vs.totalShares).toFixed(6)}`;
    statusValue.innerHTML = vs.paused
      ? '<span class="badge badge-danger">PAUSED</span>'
      : '<span class="badge">ACTIVE</span>';
  } else {
    tvlValue.textContent = `${formatTokenAmount(snapshot.vaultTokenBalance, 6)} tokens`;
    sharesValue.textContent = "—";
    priceValue.textContent = "1.000000";
    statusValue.innerHTML = '<span class="badge badge-warn">NOT INITIALIZED</span>';
  }

  // UserCard & balances
  if (!userPubkey) {
    userCardStatus.innerHTML =
      '<span class="muted">Подключите Phantom / Solflare (Devnet), чтобы увидеть баланс и карточку UserCard PDA.</span>';
    createCardBtn.disabled = true;
    depositBtn.disabled = true;
    withdrawBtn.disabled = true;
  } else {
    const [cardPda] = deriveUserCardPda(snapshot.pdas.vaultState, userPubkey);
    const cardHtml = snapshot.userCard
      ? `<span class="badge">Карточка активна</span> Внесено: <strong>${formatTokenAmount(snapshot.userCard.deposited, 6)}</strong> | Shares в карточке: <strong>${formatTokenAmount(snapshot.userCard.shares, 6)}</strong>`
      : '<span class="badge badge-warn">Карточка не создана</span> Нажмите «Создать UserCard PDA».';
    userCardStatus.innerHTML = `
      <div>${cardHtml}</div>
      <div class="muted mono" style="margin-top:6px;">
        UserCard PDA: <a class="link" target="_blank" href="${explorerAddressUrl(cardPda)}">${cardPda.toBase58()}</a><br/>
        Баланс токенов: ${formatTokenAmount(snapshot.userTokenBalance, 6)} | Баланс shares: ${formatTokenAmount(snapshot.userShareBalance, 6)}
      </div>
    `;
    createCardBtn.disabled = Boolean(snapshot.userCard);
    depositBtn.disabled = !snapshot.userCard;
    withdrawBtn.disabled = !snapshot.userCard;
  }

  // PDA Registry Table
  const guard = snapshot.positionGuard;
  const rows = [
    ["Program ID", DEFAULT_PROGRAM_ID.toBase58(), "Smart Contract (Anchor 0.31.1)"],
    ["VaultState PDA", snapshot.pdas.vaultState.toBase58(), '[b"vault", token_mint]'],
    ["Vault Token Storage", snapshot.pdas.vaultTokenAccount.toBase58(), '[b"vault_tokens", token_mint]'],
    ["Share Mint PDA", snapshot.pdas.shareMint.toBase58(), '[b"share_mint", token_mint]'],
    ["Strategy PDA (W12)", snapshot.pdas.strategyState.toBase58(), snapshot.strategyState ? `Pool: ${snapshot.strategyState.pool.toBase58()}` : '[b"strategy", vault_state]'],
    ["PositionGuard PDA (W13)", snapshot.pdas.positionGuard.toBase58(), guard?.isOpen ? `Ticks [${guard.tickLower}, ${guard.tickUpper}] | Fees: ${guard.totalFees0}/${guard.totalFees1}` : '[b"position_guard", vault_state]'],
  ];

  pdaTableBody.innerHTML = rows
    .map(
      ([label, addr, info]) => `
    <tr>
      <td><strong>${label}</strong></td>
      <td class="mono"><a class="link" target="_blank" href="${explorerAddressUrl(addr)}">${addr}</a></td>
      <td class="muted">${info}</td>
    </tr>`
    )
    .join("");

  adminController.syncSnapshot(snapshot, userPubkey);
  updateCalculators();
}

async function refreshState() {
  try {
    refreshBtn.disabled = true;
    const userPubkey = connectedWallet?.publicKey ?? null;
    currentSnapshot = await fetchVaultSnapshot(
      connection,
      currentTokenMint,
      userPubkey,
      DEFAULT_PROGRAM_ID
    );
    renderSnapshot(currentSnapshot);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    showTxStatus(`<span>Ошибка чтения Devnet RPC: ${msg}</span>`);
  } finally {
    refreshBtn.disabled = false;
  }
}

// Event Listeners
tabUserBtn.addEventListener("click", () => {
  tabUserBtn.classList.add("active");
  tabAdminBtn.classList.remove("active");
  tabUserPanel.classList.remove("hidden");
  tabAdminPanel.classList.add("hidden");
});

tabAdminBtn.addEventListener("click", () => {
  tabAdminBtn.classList.add("active");
  tabUserBtn.classList.remove("active");
  tabAdminPanel.classList.remove("hidden");
  tabUserPanel.classList.add("hidden");
});

connectBtn.addEventListener("click", async () => {
  const injected = getInjectedWallet();
  if (!injected) {
    showTxStatus(
      '<span>Кошелёк Phantom/Solflare не найден в браузере. Доступен режим чтения Devnet.</span>'
    );
    return;
  }
  try {
    if (connectedWallet?.publicKey) {
      await connectedWallet.disconnect();
      connectedWallet = null;
      connectBtn.textContent = "Подключить Phantom";
      walletStatus.textContent = "Кошелёк отключён";
    } else {
      const res = await injected.connect();
      connectedWallet = injected;
      connectBtn.textContent = "Отключить";
      walletStatus.innerHTML = `Подключён: <span class="mono">${res.publicKey.toBase58()}</span>`;
    }
    await refreshState();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    showTxStatus(`<span>Ошибка подключения кошелька: ${msg}</span>`);
  }
});

applyMintBtn.addEventListener("click", async () => {
  try {
    currentTokenMint = new PublicKey(mintInput.value.trim());
    await refreshState();
  } catch {
    showTxStatus("<span>Некорректный адрес SPL Token Mint.</span>");
  }
});

refreshBtn.addEventListener("click", refreshState);
depositInput.addEventListener("input", updateCalculators);
withdrawInput.addEventListener("input", updateCalculators);

createCardBtn.addEventListener("click", async () => {
  if (!connectedWallet?.publicKey) return;
  try {
    createCardBtn.disabled = true;
    const ix = buildCreateUserCardIx(connectedWallet.publicKey, currentTokenMint);
    const sig = await sendWithWallet(connection, connectedWallet, [ix]);
    showTxStatus(
      `<span>✅ UserCard PDA создана! <a target="_blank" href="${explorerTxUrl(sig)}">Смотреть в Explorer</a></span>`
    );
    await refreshState();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    showTxStatus(`<span>Ошибка create_user_card: ${msg}</span>`);
  } finally {
    createCardBtn.disabled = false;
  }
});

depositBtn.addEventListener("click", async () => {
  if (!connectedWallet?.publicKey || !currentSnapshot) return;
  try {
    depositBtn.disabled = true;
    const rawAmount = parseTokenAmount(depositInput.value, 6);
    const preIxs = await ensureAtaInstructions(
      connection,
      connectedWallet.publicKey,
      connectedWallet.publicKey,
      currentSnapshot.pdas.shareMint
    );
    const ix = buildDepositIx(connectedWallet.publicKey, currentTokenMint, rawAmount);
    const sig = await sendWithWallet(connection, connectedWallet, [...preIxs, ix]);
    showTxStatus(
      `<span>✅ Депозит выполнен! <a target="_blank" href="${explorerTxUrl(sig)}">Смотреть в Explorer</a></span>`
    );
    await refreshState();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    showTxStatus(`<span>Ошибка deposit: ${msg}</span>`);
  } finally {
    depositBtn.disabled = false;
  }
});

withdrawBtn.addEventListener("click", async () => {
  if (!connectedWallet?.publicKey || !currentSnapshot) return;
  try {
    withdrawBtn.disabled = true;
    const rawShares = parseTokenAmount(withdrawInput.value, 6);
    const preIxs = await ensureAtaInstructions(
      connection,
      connectedWallet.publicKey,
      connectedWallet.publicKey,
      currentTokenMint
    );
    const ix = buildWithdrawIx(connectedWallet.publicKey, currentTokenMint, rawShares);
    const sig = await sendWithWallet(connection, connectedWallet, [...preIxs, ix]);
    showTxStatus(
      `<span>✅ Вывод выполнен, shares сожжены! <a target="_blank" href="${explorerTxUrl(sig)}">Смотреть в Explorer</a></span>`
    );
    await refreshState();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    showTxStatus(`<span>Ошибка withdraw: ${msg}</span>`);
  } finally {
    withdrawBtn.disabled = false;
  }
});

mintInput.value = currentTokenMint.toBase58();
void refreshState();
