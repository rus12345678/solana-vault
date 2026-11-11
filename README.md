# Simple Vault — Week 9: Депозит и выпуск share-токенов через CPI

Учебный смарт-контракт на фреймворке **Anchor 0.31.1** для блокчейна **Solana**.
Проект реализует децентрализованное хранилище (Vault) с выпуском share-токенов и интеграцией с AMM Raydium CLMM.

---

## Неделя 9: Механика депозита и выпуск долей (Share Tokens)

На 9-й неделе в контракт добавляется ключевой функционал приема пользовательских средств:
1. Инструкция `deposit` — внесение SPL-токенов в хранилище.
2. Математика расчета долей (Shares) в зависимости от текущего состояния пула.
3. Межпрограммные вызовы (Cross-Program Invocation, CPI) в стандартную программу токенов `spl-token` (`transfer` и `mint_to`).

---

## Математическая модель распределения долей

### Формула расчета Shares
Хранилище функционирует по модели взаимного фонда (tokenized vault / ERC-4626 standard concept). При внесении `amount` базовых токенов пользователь получает взамен share-токены:

1. **Первый депозит (First Deposit):**
   Когда хранилище пусто (`total_shares == 0 || total_tokens == 0`), устанавливается базовое соотношение 1:1:
   $$\text{shares} = \text{amount}$$

2. **Последующие депозиты (Subsequent Deposits):**
   Доля пользователя рассчитывается строго пропорционально его вкладу относительно текущего пула:
   $$\text{shares} = \left\lfloor \frac{\text{amount} \times \text{total\_shares}}{\text{total\_tokens}} \right\rfloor$$

Вычисления выполняются с предварительным приведением типов к `u128` во избежание переполнения (`checked_mul`, `checked_div`).

---

## Почему поздний вкладчик получает меньше shares при наличии прибыли?

### Экономика стоимости доли (Share Price)
Стоимость одной доли в базовых токенах определяется как:
$$\text{Share Price} = \frac{\text{total\_tokens}}{\text{total\_shares}}$$

- **Стартовое состояние:**
  - Вкладчик A вносит 100 токенов в пустой vault.
  - Ему выпускается 100 shares.
  - Баланс vault: `total_tokens = 100`, `total_shares = 100`.
  - Цена 1 share = $100 / 100 = 1.0$ токена.

- **Vault зарабатывает прибыль (Yield / Trading Fees):**
  - Например, хранилище заработало 50 токенов (комиссии AMM, арбитраж, доход стратегии).
  - Теперь в vault: `total_tokens = 150`, а количество выпущенных долей не изменилось: `total_shares = 100`.
  - Новая цена 1 share:
    $$\text{Share Price} = \frac{150}{100} = 1.5 \text{ токена}$$

- **Приходит поздний вкладчик B с депозитом 60 токенов:**
  - По формуле:
    $$\text{shares}_B = \frac{60 \times 100}{150} = 40 \text{ shares}$$
  - Если бы вкладчик B получил 60 shares (1:1), он мгновенно размыл бы накопленную прибыль вкладчика A!
  - При честном расчете:
    - Всего токенов становится: $150 + 60 = 210$.
    - Всего долей становится: $100 + 40 = 140$.
    - Доля вкладчика A: $100 / 140 = 71.43\% \implies 0.7143 \times 210 = 150$ токенов (его стартовые $100$ + заработанные $50$).
    - Доля вкладчика B: $40 / 140 = 28.57\% \implies 0.2857 \times 210 = 60$ токенов (ровно то, что он внес).

**Вывод:** рост стоимости доли отражает капитализацию прибыли внутри хранилища. Поздний вкладчик «покупает» долю по возросшей цене, что гарантирует полную защиту капитала и дохода ранних инвесторов.

---

## Межпрограммные вызовы (CPI) в инструкции `deposit`

Депозит включает два последовательных атомарных CPI-вызова:

### 1. Перевод токенов от пользователя в Vault (`token::transfer`)
Пользователь переводит свои токены на адрес `vault_token_account`.
- **Программа:** `spl-token`
- **Подписант:** сам пользователь (`user`), выступающий authority для `user_token_account`.
- **Код Anchor:**
  ```rust
  token::transfer(
      CpiContext::new(
          ctx.accounts.token_program.to_account_info(),
          Transfer {
              from: ctx.accounts.user_token_account.to_account_info(),
              to: ctx.accounts.vault_token_account.to_account_info(),
              authority: ctx.accounts.user.to_account_info(),
          },
      ),
      amount,
  )?;
  ```

### 2. Чеканка share-токенов (`token::mint_to`) с подписью PDA сидами
Поскольку `mint_authority` для `share_mint` принадлежит `vault_state` PDA (у которого нет приватного ключа), вызов осуществляется «с подписью сидами» (`invoke_signed`):
- **Сиды:**
  ```rust
  let token_mint_key = ctx.accounts.vault_state.token_mint;
  let seeds = &[
      b"vault".as_ref(),
      token_mint_key.as_ref(),
      &[ctx.accounts.vault_state.bump],
  ];
  let signer = &[&seeds[..]];
  ```
- **Код Anchor:**
  ```rust
  token::mint_to(
      CpiContext::new_with_signer(
          ctx.accounts.token_program.to_account_info(),
          MintTo {
              mint: ctx.accounts.share_mint.to_account_info(),
              to: ctx.accounts.user_share_account.to_account_info(),
              authority: ctx.accounts.vault_state.to_account_info(),
          },
          signer,
      ),
      shares,
  )?;
  ```

### 3. Обновление состояния
После успешных переводов обновляются глобальные счетчики `total_tokens` и `total_shares` в `VaultState`, а также персональные показатели `deposited` и `shares` в `UserCard`.

---

## Тестирование депозита (`tests/vault.ts`)

Тесты покрывают следующие сценарии:
- Вкладчик A вносит 100 токенов $\implies$ получает 100 shares (1:1).
- Вкладчик B вносит 50 токенов $\implies$ получает 50 shares.
- Проверка суммарного баланса хранилища (150 токенов и 150 shares).
- Попытка внести депозит без предварительного создания карточки (`create_user_card`) отклоняется.
- Попытка внести нулевой депозит (`amount == 0`) отклоняется с ошибкой `VaultError::ZeroAmount`.
