# Simple Vault — Week 14: Capstone Build Week (Liquidity Vault Web dApp)

Полнофункциональный DeFi-протокол на **Solana / Anchor 0.31.1** с интеграцией **Raydium CLMM** и веб-интерфейсом **Capstone dApp** (TypeScript + Vite + Phantom Wallet + Devnet RPC).

---

## Неделя 14: Веб-приложение Liquidity Vault dApp

На 14-й неделе проект объединен в полноценное клиентское веб-приложение (`app/`) поверх смарт-контракта `simple_vault`:

### Возможности интерфейса
1. **Подключение кошелька и режим чтения Devnet:**
   - Интеграция с **Phantom / Solflare** (`window.solana`), отображение подключенного адреса и балансов токенов / shares.
   - Автоматическое чтение состояния протокола с Solana Devnet без обязательного подключения кошелька.
2. **Панель метрик протокола (On-Chain Telemetry):**
   - Отображение `totalTokens` (TVL), `totalShares`, динамического курса 1 Share (`total_tokens / total_shares`), статуса паузы (`paused`), Strategy Pool и активной позиции CLMM (`PositionGuard`).
3. **Модуль пользователя (`UserCard PDA`, `Deposit`, `Withdraw`):**
   - Создание персональной карточки `UserCard PDA` (`[b"user_card", vault, user]`) в 1 клик.
   - Живой калькулятор выпускаемых долей при депозите и возвращаемых токенов при выводе (точные `BigInt` вычисления, идентичные контракту на Rust).
   - Автоматическое создание недостающих ATA (`ensureAtaInstructions`), отправка транзакций и ссылки на Solana Explorer.
4. **Консоль администратора и CLMM-стратегии (`app/src/admin.ts`):**
   - Проверка прав администратора (`vaultState.admin`).
   - Калькулятор свопа с настраиваемым **Slippage Control** (50 / 100 / 200 bps $\rightarrow$ `other_amount_threshold: min_amount_out`).
   - Калькулятор диапазона ликвидности **±10%** с выравниванием по `tickSpacing = 60` и деривацией TickArrays.
   - Управление паузой (`set_paused`) и жизненным циклом позиции (`open`, `collect_fees`, `close`).
5. **Единый Anchor IDL и браузерные полифилы:**
   - Синхронизированный IDL [`idl/simple_vault.json`](idl/simple_vault.json) со всеми 13 инструкциями и 4 структурами аккаунтов (`VaultState`, `UserCard`, `StrategyState`, `PositionGuard`).
   - Полифил `Buffer` (`app/src/polyfills.ts`) для совместимости `@solana/web3.js` и `@solana/spl-token` в браузере.

---

## Быстрый запуск веб-приложения и тестов

```bash
# 1. Установка зависимостей
npm install

# 2. Запуск модульных тестов (PDA, математика долей, Borsh-декодеры, CLMM тики, IDL)
npm run web:test

# 3. Проверка типов TypeScript и production-сборка Vite
npm run web:build

# 4. Запуск локального dev-сервера (http://localhost:5173)
npm run web:dev
```

---

## Структура проекта (Недели 8–14)

| Неделя | Тема | Ключевые файлы и изменения |
|---|---|---|
| **8** | Каркас Vault и UserCard PDA | `programs/simple_vault/src/lib.rs` (`initialize_vault`, `create_user_card`), `tests/vault.ts` |
| **9** | Депозит и Share-токены (CPI) | `deposit` (`token::transfer`, `token::mint_to` с подписью PDA), формула 1:1 и пропорций |
| **10** | Вывод и сжигание долей (CPI) | `withdraw` (`token::burn`, `token::transfer` с подписью PDA), Inner Instructions |
| **11** | AMM и Raydium CLMM пул | `raydium.json`, `scripts/create-tokens-and-pool.ts`, `scripts/open-position.ts`, Q64.64 & ±10% |
| **12** | Strategy Swap через Raydium CLMM | `instructions/swap.rs` (`StrategyState` PDA, `swap_v2` CPI, Slippage Control), `scripts/week12_swap.ts`, `tests/swap.test.ts` |
| **13** | Позиция Vault в CLMM-пуле | `instructions/position_lifecycle.rs` (`PositionGuard`, 2-step open, `collect_vault_fees`, `increase`, `close`, `set_paused`), `scripts/week13_position.ts`, `tests/position.test.ts` |
| **14** | Capstone Web dApp | `app/index.html`, `app/src/main.ts`, `app/src/admin.ts`, `app/src/lib/vault.ts`, `app/src/lib/vault.test.ts`, `idl/simple_vault.json` |
