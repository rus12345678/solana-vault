import { Connection, PublicKey } from "@solana/web3.js";
import {
  DEFAULT_PROGRAM_ID,
  PhantomLikeProvider,
  VaultSnapshot,
  buildSetPausedIx,
  calculateClmmRangeTicks,
  calculateMinAmountOut,
  explorerTxUrl,
  formatTokenAmount,
  parseTokenAmount,
  sendWithWallet,
} from "./lib/vault";

export interface AdminElements {
  adminGateBanner: HTMLElement;
  swapAmountInput: HTMLInputElement;
  swapSlippageSelect: HTMLSelectElement;
  swapPreview: HTMLElement;
  swapBtn: HTMLButtonElement;
  clmmPriceInput: HTMLInputElement;
  clmmRangePreview: HTMLElement;
  pauseToggleBtn: HTMLButtonElement;
  collectFeesBtn: HTMLButtonElement;
  openPosBtn: HTMLButtonElement;
  closePosBtn: HTMLButtonElement;
  adminLogBox: HTMLElement;
}

export function bindAdminConsole(
  els: AdminElements,
  getContext: () => {
    connection: Connection;
    tokenMint: PublicKey;
    wallet: PhantomLikeProvider | null;
    snapshot: VaultSnapshot | null;
    onRefresh: () => Promise<void>;
  }
) {
  function setAdminLog(html: string) {
    els.adminLogBox.innerHTML = html;
    els.adminLogBox.classList.remove("hidden");
  }

  function updatePreviews() {
    // 1. Slippage swap preview (1 token -> 0.01 target reference rate)
    try {
      const amountRaw = parseTokenAmount(els.swapAmountInput.value || "0", 6);
      const expectedOut = (amountRaw * 10_000n) / 1_000_000n;
      const bps = Number(els.swapSlippageSelect.value || "100");
      const minOut = calculateMinAmountOut(expectedOut, bps);
      els.swapPreview.innerHTML = `
        Ожидаемый выход (ориентир 0.01): <strong>${formatTokenAmount(expectedOut, 6)}</strong><br/>
        Slippage защита (<code>other_amount_threshold</code>, ${bps} bps):
        <strong>${formatTokenAmount(minOut, 6)}</strong>
      `;
    } catch {
      els.swapPreview.textContent = "Введите корректную сумму для расчета slippage.";
    }

    // 2. CLMM ±10% tick range preview
    const price = Number(els.clmmPriceInput.value || "0.01");
    if (price > 0) {
      const r = calculateClmmRangeTicks(price, 60, 10);
      els.clmmRangePreview.innerHTML = `
        Диапазон <strong>±10%</strong> (tickSpacing=60):
        <code>[${r.tickLower}, ${r.tickUpper}]</code><br/>
        Ценовой коридор: <code>${r.priceLower.toFixed(6)} .. ${r.priceUpper.toFixed(6)}</code><br/>
        TickArrays: <code>${r.tickArrayLowerStart}</code> / <code>${r.tickArrayUpperStart}</code>
      `;
    }
  }

  els.swapAmountInput.addEventListener("input", updatePreviews);
  els.swapSlippageSelect.addEventListener("change", updatePreviews);
  els.clmmPriceInput.addEventListener("input", updatePreviews);
  updatePreviews();

  els.pauseToggleBtn.addEventListener("click", async () => {
    const { connection, tokenMint, wallet, snapshot, onRefresh } = getContext();
    if (!wallet?.publicKey) {
      setAdminLog("Подключите кошелёк администратора для управления паузой.");
      return;
    }
    const nextPaused = !(snapshot?.vaultState?.paused ?? false);
    try {
      els.pauseToggleBtn.disabled = true;
      const ix = buildSetPausedIx(
        wallet.publicKey,
        tokenMint,
        nextPaused,
        DEFAULT_PROGRAM_ID
      );
      const sig = await sendWithWallet(connection, wallet, [ix]);
      setAdminLog(
        `Состояние паузы обновлено (${nextPaused}). <a class="link" target="_blank" href="${explorerTxUrl(sig)}">Открыть в Explorer</a>`
      );
      await onRefresh();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setAdminLog(`Ошибка set_paused: ${msg}`);
    } finally {
      els.pauseToggleBtn.disabled = false;
    }
  });

  els.swapBtn.addEventListener("click", () => {
    const { snapshot } = getContext();
    const pool = snapshot?.strategyState?.pool.toBase58() ?? "Strategy PDA не инициализирован в Devnet";
    setAdminLog(
      `Своп через Raydium CLMM swap_v2 выполняется от имени Vault PDA для пула <code>${pool}</code>. Используйте CLI <code>npx ts-node scripts/week12_swap.ts</code> или подключите подписанные аккаунты TickArray.`
    );
  });

  els.openPosBtn.addEventListener("click", () => {
    setAdminLog(
      `Открытие позиции (Week 13) выполняет 2 CPI: <code>open_position_with_token22_nft(liquidity=0)</code> + <code>increase_liquidity_v2</code> с подписью Vault PDA. Для полной генерации Position NFT выполните <code>npx ts-node scripts/week13_position.ts open</code>.`
    );
  });

  els.collectFeesBtn.addEventListener("click", () => {
    setAdminLog(
      `Сбор комиссий вызывает CPI <code>decrease_liquidity_v2(liquidity=0)</code> с проверкой <code>NotVaultStorage</code>. Для запуска используйте <code>npx ts-node scripts/week13_position.ts collect</code>.`
    );
  });

  els.closePosBtn.addEventListener("click", () => {
    setAdminLog(
      `Закрытие позиции выводит всю ликвидность со slippage-контролем и сжигает Token-2022 NFT (<code>close_position</code>). Запуск: <code>npx ts-node scripts/week13_position.ts close</code>.`
    );
  });

  return {
    syncSnapshot(snapshot: VaultSnapshot | null, connectedKey: PublicKey | null) {
      updatePreviews();
      const vs = snapshot?.vaultState ?? null;
      const adminKey = vs?.admin ?? null;
      const isAdmin =
        Boolean(adminKey && connectedKey && adminKey.equals(connectedKey));
      els.pauseToggleBtn.textContent = vs?.paused
        ? "Снять паузу (Unpause)"
        : "Поставить на паузу (Pause)";

      if (!adminKey) {
        els.adminGateBanner.innerHTML =
          "<span>Vault ещё не инициализирован для указанного Token Mint на Devnet (активен режим предпросмотра).</span>";
      } else if (isAdmin && connectedKey) {
        els.adminGateBanner.innerHTML =
          `<span class="badge">Admin подтверждён: ${connectedKey.toBase58()}</span>`;
      } else {
        els.adminGateBanner.innerHTML = `<span class="badge badge-warn">Режим чтения: Admin vault — ${adminKey.toBase58()}</span>`;
      }
    },
  };
}
