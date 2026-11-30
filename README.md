# Simple Vault — Week 13: Позиция Vault в CLMM-пуле Raydium (Position Lifecycle via CPI)

Учебный смарт-контракт на фреймворке **Anchor 0.31.1** для блокчейна **Solana**.
Проект реализует децентрализованное хранилище (Vault) с выпуском share-токенов, автоматическими свопами и полным циклом управления позициями концентрированной ликвидности в **Raydium CLMM**.

---

## Неделя 13: Полный жизненный цикл CLMM-позиции от имени Vault PDA

На 13-й неделе реализуется полный цикл управления ликвидностью хранилища в пуле Raydium CLMM через CPI:
1. **`PositionGuard` PDA** (`[b"position_guard", vault_state]`) — учет активной позиции, границ тиков, NFT-минта и накопленных комиссий (`total_fees_0`, `total_fees_1`).
2. **Двухшаговое открытие позиции `open_vault_position`:**
   - Шаг 1: `open_position_with_token22_nft` с нулевой ликвидностью (ренту за новые аккаунты оплачивает `admin`, так как `vault_state` PDA хранит данные и не может платить lamports; владельцем Position NFT назначается `vault_state` PDA).
   - Шаг 2: `increase_liquidity_v2` с подписью `vault_state` PDA (`vault_seeds`) — внесение активов происходит напрямую из хранилищ vault без делегирования средств админу.
3. **Увеличение ликвидности `increase_vault_liquidity`** — долив средств в активную позицию напрямую со счетов vault PDA.
4. **Сбор комиссий `collect_vault_fees`** — вызов `decrease_liquidity_v2` с `liquidity = 0`, переводящий заработанные торговые комиссии в токенах A и B прямо в хранилища vault.
5. **Закрытие и ребалансировка `close_vault_position`** — вывод всей ликвидности с защитой от проскальзывания (`amount_0_min`, `amount_1_min`) + вызов `close_position` (сжигание Token-2022 Position NFT и возврат rent).
6. **Пауза протокола `set_paused`** — блокировка новых депозитов и карточек на время ребалансировки.

---

## Архитектура безопасности (PositionGuard & Vault Storage Constraints)

### 1. PositionGuard PDA
```rust
#[account]
#[derive(Default)]
pub struct PositionGuard {
    pub vault: Pubkey,             // 32 — ссылка на VaultState
    pub pool: Pubkey,              // 32 — пул стратегии
    pub position_nft_mint: Pubkey, // 32 — Token-2022 NFT активной позиции
    pub tick_lower: i32,           // 4  — нижний тик диапазона
    pub tick_upper: i32,           // 4  — верхний тик диапазона
    pub is_open: bool,             // 1  — флаг активной позиции
    pub total_fees_0: u64,         // 8  — сумма собранных комиссий token_0
    pub total_fees_1: u64,         // 8  — сумма собранных комиссий token_1
    pub bump: u8,                  // 1  — bump сид
}
```
- Сиды: `seeds = [b"position_guard", vault_state.key().as_ref()]`.
- Исключает открытие дублирующих позиций (`PositionAlreadyOpen`) и защищает операции закрытия/сбора от несуществующих позиций (`NoOpenPosition`).

### 2. Защита хранилищ (`NotVaultStorage`) и пула (`WrongPool`)
Все операции над позицией проверяют:
1. `vault_state.admin == admin.key()` (`Unauthorized`) — управлять позицией может только администратор.
2. `strategy_state.pool == pool_state.key()` (`WrongPool`) — позиция открывается и закрывается только в утвержденном пуле стратегии.
3. `validate_vault_storages`: оба токен-аккаунта (`vault_token_account_0`, `vault_token_account_1`) **обязаны** принадлежать `vault_state` PDA и соответствовать паре минта `[vault.token_mint, strategy.target_mint]`. Это полностью исключает риск вывода комиссий или ликвидности на личный кошелек админа.

---

## Сценарий ребалансировки на Devnet

```
1. Открытие позиции (open):
   Вычисляется диапазон ±10% вокруг текущей цены, выровненный по tick_spacing = 60.
   CPI: open_position_with_token22_nft(liquidity=0) -> increase_liquidity_v2(signed by vault PDA).

2. Начисление комиссий:
   Сторонние трейдеры или скрипт swap совершают обмены внутри [tick_lower, tick_upper].

3. Сбор комиссий (collect):
   CPI: decrease_liquidity_v2(liquidity=0, amount_0_min=0, amount_1_min=0).
   Комиссии поступают на vault_token_account_0/1, обновляются total_fees_0/1 (рост цены 1 share).

4. Выход цены за границы и ребалансировка (rebalance):
   close_vault_position -> забирает ликвидность + остаток комиссий, сжигает Position NFT ->
   open_vault_position -> открывает новый центрированный диапазон ±10%.
```

---

## Обзор прогресса курса (Недели 8–13)

```
Week 8:  [PDA Skeleton]       → VaultState [b"vault", token_mint] и UserCard [b"user_card", vault, user]
Week 9:  [Deposit & CPI]      → Математика долей 1:1 и пропорций, CPI transfer и mint_to с подписью PDA
Week 10: [Withdraw & CPI]     → Сжигание shares через CPI burn, возврат токенов, Inner Instructions
Week 11: [Raydium CLMM]       → Концентрированная ликвидность, тики 1.0001^i, Q64.64, ±10% диапазон, Position NFT
Week 12: [Strategy Swap]      → Strategy PDA [b"strategy", vault_state], CPI swap_v2, Slippage Control
Week 13: [Position Lifecycle] → PositionGuard PDA, 2-step open, collect_fees (liq=0), increase, close & rebalance
```

---

## Файлы и тесты недели 13

| Файл | Назначение |
|---|---|
| `programs/simple_vault/src/instructions/position_lifecycle.rs` | `PositionGuard`, 2-шаговое открытие, `increase_vault_liquidity`, `collect_vault_fees`, `close_vault_position` |
| `programs/simple_vault/src/lib.rs` | Экспорт инструкций Недели 13, `set_paused`, исправления валидации и ошибки безопасности |
| `programs/simple_vault/src/instructions/swap.rs` | Корректные поля `SwapSingleV2` (`amm_config`, `observation_state`, `memo_program`) |
| `scripts/week13_position.ts` | CLI управления позицией (`open`, `increase`, `collect`, `rebalance`, `close`) |
| `tests/position.test.ts` | Тесты деривации `PositionGuard`, выравнивания тиков, `Unauthorized` и `NotVaultStorage` |
