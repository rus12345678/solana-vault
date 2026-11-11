# Simple Vault — Week 10: Вывод средств (Withdraw) и сжигание долей через CPI

Учебный смарт-контракт на фреймворке **Anchor 0.31.1** для блокчейна **Solana**.
Проект реализует децентрализованное хранилище (Vault) с выпуском share-токенов и интеграцией с AMM Raydium CLMM.

---

## Неделя 10: Механика вывода (Withdraw) и аудит CPI

На 10-й неделе реализуется обратная операция к депозиту — вывод базовых активов из хранилища:
1. Инструкция `withdraw` — возврат долей (shares) в обмен на причитающуюся часть активов пула.
2. Сжигание share-токенов через `token::burn`.
3. Перевод токенов из хранилища пользователю через `token::transfer` с подписью `vault_state` PDA.
4. Архитектурный разбор **Inner Instructions (Внутренних инструкций)** в экосистеме Solana и их отображение в Explorer.

---

## Математика вывода средств

При выводе пользователь погашает `shares_amount` долей и получает базовые токены по формуле:

$$\text{tokens\_out} = \left\lfloor \frac{\text{shares\_amount} \times \text{total\_tokens}}{\text{total\_shares}} \right\rfloor$$

### Ключевые свойства формулы:
- Если хранилище не имело прибыли (цена 1:1), 1 share возвращает ровно 1 токен.
- Если хранилище получило доходность (`total_tokens > total_shares`), каждая доля стоит дороже 1 токена. Вкладчик забирает свое первоначальное тело депозита плюс пропорциональную долю заработанной прибыли.
- Защита от деления на ноль: контракт проверяет `require!(vault.total_shares > 0, VaultError::VaultEmpty)`.
- Защита от нулевого вывода: `require!(tokens_out > 0, VaultError::WithdrawTooSmall)`.

---

## Межпрограммные вызовы (CPI) в инструкции `withdraw`

Операция вывода состоит из двух атомарных межпрограммных вызовов в программу `spl-token`:

### 1. Сжигание share-токенов пользователя (`token::burn`)
Пользователь сжигает свои доли.
- **Подписант:** сам пользователь (`user`), так как он является владельцем `user_share_account`.
- **Код Anchor:**
  ```rust
  token::burn(
      CpiContext::new(
          ctx.accounts.token_program.to_account_info(),
          Burn {
              mint: ctx.accounts.share_mint.to_account_info(),
              from: ctx.accounts.user_share_account.to_account_info(),
              authority: ctx.accounts.user.to_account_info(),
          },
      ),
      shares_amount,
  )?;
  ```

### 2. Перевод базовых токенов из Vault пользователю (`token::transfer`)
Токены переводятся из `vault_token_account` на адрес `user_token_account`.
- **Подписант:** `vault_state` PDA. У него нет закрытого ключа, поэтому подписание выполняется смарт-контрактом с помощью seeds (`invoke_signed` / `new_with_signer`):
  ```rust
  let token_mint_key = ctx.accounts.vault_state.token_mint;
  let seeds = &[
      b"vault".as_ref(),
      token_mint_key.as_ref(),
      &[ctx.accounts.vault_state.bump],
  ];
  let signer = &[&seeds[..]];

  token::transfer(
      CpiContext::new_with_signer(
          ctx.accounts.token_program.to_account_info(),
          Transfer {
              from: ctx.accounts.vault_token_account.to_account_info(),
              to: ctx.accounts.user_token_account.to_account_info(),
              authority: ctx.accounts.vault_state.to_account_info(),
          },
          signer,
      ),
      tokens_out,
  )?;
  ```

### 3. Обновление состояния
- `vault.total_tokens = vault.total_tokens - tokens_out`
- `vault.total_shares = vault.total_shares - shares_amount`
- В карточке пользователя `UserCard` значения уменьшаются с использованием безопасного `saturating_sub`, что предотвращает панику при частичной передаче долей третьим лицам.

---

## Что такое Inner Instructions в Solana Explorer?

### Концепция и механизм работы
В отличие от EVM-сетей (где внутренние вызовы контрактов не всегда явно структурированы в базовых транзакциях), в архитектуре Solana каждый вызов **CPI (Cross-Program Invocation)** строго протоколируется рантаймом:

1. **Top-Level Instruction (Инструкция верхнего уровня):**
   Это инструкция, отправленная клиентом (кошельком). В нашем случае:
   `Program: SimpleVault -> Instruction: Withdraw`
2. **Inner Instructions (Внутренние / Вложенные инструкции):**
   Когда контракт `SimpleVault` внутри вызова `withdraw` вызывает `Token Program` через CPI, эти дочерние вызовы регистрируются в метаданных транзакции как `innerInstructions`.

### Как это выглядит в Solana Explorer:
```
#1 SimpleVault: withdraw
  ├── #1.1 Token Program: burn (User сжигает 50 Shares)
  └── #1.2 Token Program: transfer (Vault PDA отправляет 50 Tokens пользователю)
```

### Практическое значение Inner Instructions:
- **Полная прозрачность и аудит:** в обозревателе блоков (Solana Explorer, Solscan) любой пользователь может развернуть дерево транзакции и увидеть, какие именно программы вызывались, какие аккаунты дебетовались/кредитовались и с какими параметрами.
- **Индексация данных:** индексаторы (Helius, Triton, The Graph) разбирают Inner Instructions для фиксации трансферов токенов, сжиганий и изменений балансов.
- **Атомарность:** если хотя бы одна из внутренних инструкций завершится с ошибкой (например, у пользователя недостаточно токенов для сжигания или у хранилища не хватает ликвидности), вся транзакция, включая инструкцию верхнего уровня, откатывается (`revert`).

---

## Тестирование вывода (`tests/vault.ts`)

Набор тестов проверяет:
- Вкладчик A выводит 50 shares $\implies$ баланс токенов увеличивается на 50, в vault остается 100 токенов и 100 shares.
- Вкладчик B выводит все свои доли $\implies$ доли полностью сжигаются (0 shares), токены возвращаются в полном объеме.
- Попытка вывести нулевую сумму (`shares == 0`) отклоняется (`VaultError::ZeroAmount`).
- Попытка вывести больше долей, чем есть на балансе, отклоняется программой токенов (`insufficient funds`).
- Попытка вывода пользователем без карточки отклоняется.
