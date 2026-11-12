# Simple Vault — Week 12: Своп токенов хранилища через Raydium CLMM via CPI

Учебный смарт-контракт на фреймворке **Anchor 0.31.1** для блокчейна **Solana**.
Проект реализует децентрализованное хранилище (Vault) с выпуском share-токенов, концентрированной ликвидностью и автоматизированными торговыми стратегиями обмена через Raydium CLMM.

---

## Неделя 12: Архитектура Strategy PDA и защита от проскальзывания при свопах

На финальной 12-й неделе курса реализуется модуль исполнения стратегий:
1. Архитектура учетной записи стратегии **Strategy PDA** (`[b"strategy", vault_state]`).
2. Межпрограммный вызов (CPI) в инструкцию Raydium CLMM `swap_v2` (`SwapSingleV2`) с подписью `vault_state` PDA.
3. Механизм строгого контроля проскальзывания (**Slippage Control**) через параметр `other_amount_threshold: min_amount_out`.
4. Защита от сэндвич-атак (MEV protection) и откат транзакции при неблагоприятном сдвиге рыночной цены.
5. Исполняемый скрипт обмена: `scripts/week12_swap.ts`.
6. Интеграционные тесты стратегии: `tests/swap.test.ts`.

---

## Архитектура Strategy PDA

### 1. Назначение и сиды (Seeds)
Для безопасного проведения обменов создается специальный PDA-аккаунт стратегии:
- **Сиды:**
  ```rust
  seeds = [b"strategy", vault_state.key().as_ref()]
  ```
- **Почему PDA от `vault_state`:** это гарантирует отношение 1-к-1 между хранилищем и его активной стратегией. Никакая внешняя учетная запись не может подменить параметры стратегии для конкретного Vault.

### 2. Фиксация разрешенных активов и пула
Структура `StrategyState` защищает протокол от атак злоумышленников (arbitrary token drain):
```rust
#[account]
#[derive(Default)]
pub struct StrategyState {
    pub vault: Pubkey,       // 32 байта — ссылка на канонический VaultState
    pub pool: Pubkey,        // 32 байта — строго зафиксированный адрес пула Raydium CLMM
    pub target_mint: Pubkey, // 32 байта — целевой разрешенный токен (например, tUSD / USDC)
    pub bump: u8,            // 1 байт  — bump сид PDA
}
```

**Безопасность архитектуры:**
- Своп возможен **исключительно** через пул, записанный в `strategy.pool`.
- Получаемые токены отправляются **исключительно** на канонический токен-аккаунт хранилища `vault_destination_token_account` с минтом `strategy.target_mint`.
- Попытка передать произвольный пул или чужой токен отклоняется на уровне Anchor constraints:
  ```rust
  constraint = strategy_state.vault == vault_state.key() @ VaultError::InvalidStrategy,
  constraint = strategy_state.pool == pool_state.key() @ VaultError::InvalidStrategyPool,
  ```

---

## Межпрограммный вызов (CPI) в Raydium CLMM `swap_v2`

### Поток исполнения:
1. Хранилище хранит задепонированные пользователями базовые токены на `vault_source_token_account`.
2. Так как владельцем аккаунта является `vault_state` PDA (без приватного ключа), вызов CPI требует подписи через seeds:
   ```rust
   let token_mint_key = ctx.accounts.vault_state.token_mint;
   let bump = ctx.accounts.vault_state.bump;
   let vault_seeds: &[&[&[u8]]] = &[&[b"vault", token_mint_key.as_ref(), &[bump]]];
   ```
3. Контракт делегирует точное количество токенов `amount_in` исполнителю (`token_interface::approve`).
4. Формируется вызов `cpi::swap_v2` с контекстом `CpiContext::new_with_signer`:
   ```rust
   cpi::swap_v2(
       cpi_ctx,
       amount_in,              // точное количество входного токена
       min_amount_out,         // минимальный гарантированный порог выхода (other_amount_threshold)
       price_limit,            // sqrt_price_limit_x64 (0 = без жесткого лимита по тикам)
       true,                   // is_base_input = true (фиксируем вход)
   )?;
   ```
5. После успешного обмена делегирование немедленно отзывается (`token_interface::revoke`).

---

## Защита от проскальзывания (Slippage Control)

### 1. Механика параметра `other_amount_threshold`
В AMM концентрированной ликвидности Raydium CLMM при обмене с фиксированным входом (`is_base_input = true`):
- Параметр `amount` задает точное количество списываемого токена $A$.
- Параметр `other_amount_threshold` задает **минимально допустимое количество получаемого токена $B$**:
  $$\text{other\_amount\_threshold} = \text{min\_amount\_out}$$

### 2. Расчет порога проскальзывания:
Если ожидаемая расчетная цена дает выход $\text{ExpectedOut}$, а допустимый допуск по проскальзыванию составляет $S$ (например, $1\% = 100\text{ bps}$):
$$\text{min\_amount\_out} = \left\lfloor \text{ExpectedOut} \times \left(1 - \frac{S}{10000}\right) \right\rfloor$$

### 3. Откат транзакции при сильном сдвиге цены:
- Если во время прохождения транзакции в мемпуле или блоке произошла крупная сделка, либо сработал арбитражный/сэндвич-бот (Sandwich MEV attack), фактическая цена ухудшается.
- В момент исполнения инструкция Raydium CLMM вычисляет фактический объем выходного токена $\text{ActualOut}$.
- Если $\text{ActualOut} < \text{other\_amount\_threshold}$, ядро Raydium немедленно прерывает выполнение с кодовой ошибкой:
  `Error: SlippageExceeded / PriceSlippedPastTolerance`
- Вся цепочка инструкций Solana откатывается (`atomic revert`): токены хранилища остаются нетронутыми, защищая средства вкладчиков от потери стоимости.

---

## Полный обзор всех 12 недель курса

```
Week 8:  [PDA Skeleton]   → Инициализация VaultState, сиды [b"vault", token_mint] и UserCard [b"user_card", vault, user]
Week 9:  [Deposit & CPI]  → Математика долей 1:1 и пропорций, CPI token::transfer и token::mint_to с подписью PDA
Week 10: [Withdraw & CPI] → Сжигание shares через CPI token::burn, возврат токенов, анализ Inner Instructions
Week 11: [Raydium CLMM]   → Концентрированная ликвидность, тики 1.0001^i, формат цены Q64.64, ±10% диапазон, Position NFT (Token-2022)
Week 12: [Strategy Swap]  → Strategy PDA [b"strategy", vault_state], CPI swap_v2, Slippage Control и защита от MEV
```

---

## Файлы и тесты недели 12

| Файл | Назначение |
|---|---|
| `programs/simple_vault/src/instructions/swap.rs` | Логика Strategy PDA, аккаунты SwapTokens и вызов `raydium_clmm_cpi::cpi::swap_v2` |
| `scripts/week12_swap.ts` | Скрипт обмена токенов с расчетом допустимого слиппейджа 100 bps (1%) |
| `tests/swap.test.ts` | Автоматизированные тесты деривации Strategy PDA, защиты от неавторизованного доступа и валидации Slippage |
