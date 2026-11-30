use anchor_lang::prelude::*;
use anchor_spl::memo::Memo;
use anchor_spl::token::Token;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{self, Approve, Mint, Revoke, TokenAccount};
use raydium_clmm_cpi::{
    cpi,
    states::{AmmConfig, ObservationState, PoolState},
};

use crate::VaultState;

/// Состояние торговой стратегии хранилища (Strategy PDA).
/// seeds: [b"strategy", vault_state.key().as_ref()]
#[account]
#[derive(Default)]
pub struct StrategyState {
    /// Ссылка на VaultState
    pub vault: Pubkey,       // 32
    /// Фиксированный пул Raydium CLMM
    pub pool: Pubkey,        // 32
    /// Целевой токен обмена (например, tUSD / stablecoin)
    pub target_mint: Pubkey, // 32
    /// Бамп PDA
    pub bump: u8,            // 1
}

impl StrategyState {
    pub const LEN: usize = 8 + 32 + 32 + 32 + 1;
}

#[derive(Accounts)]
pub struct InitializeStrategy<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        seeds = [b"vault", vault_state.token_mint.as_ref()],
        bump = vault_state.bump,
        constraint = vault_state.admin == admin.key() @ crate::VaultError::Unauthorized,
    )]
    pub vault_state: Account<'info, VaultState>,

    /// Strategy PDA: [b"strategy", vault_state]
    #[account(
        init,
        payer = admin,
        space = StrategyState::LEN,
        seeds = [b"strategy", vault_state.key().as_ref()],
        bump,
    )]
    pub strategy_state: Account<'info, StrategyState>,

    /// Целевой токен (например, tUSD)
    pub target_mint: InterfaceAccount<'info, Mint>,

    /// Пул Raydium CLMM
    pub pool_state: AccountLoader<'info, PoolState>,

    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct SwapTokens<'info> {
    /// Админ или авторизованный исполнитель стратегии
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [b"vault", vault_state.token_mint.as_ref()],
        bump = vault_state.bump,
        constraint = vault_state.admin == admin.key() @ crate::VaultError::Unauthorized,
    )]
    pub vault_state: Account<'info, VaultState>,

    /// Strategy PDA — проверяем привязку к пулу и целевому активу
    #[account(
        seeds = [b"strategy", vault_state.key().as_ref()],
        bump = strategy_state.bump,
        constraint = strategy_state.vault == vault_state.key() @ crate::VaultError::InvalidStrategy,
        constraint = strategy_state.pool == pool_state.key() @ crate::VaultError::InvalidStrategyPool,
    )]
    pub strategy_state: Account<'info, StrategyState>,

    /// Токен-аккаунт хранилища (исходный токен, который отдаем)
    #[account(
        mut,
        token::authority = vault_state,
    )]
    pub vault_source_token_account: InterfaceAccount<'info, TokenAccount>,

    /// Токен-аккаунт хранилища для целевого токена (куда получаем tUSD)
    #[account(
        mut,
        token::mint = strategy_state.target_mint,
        token::authority = vault_state,
    )]
    pub vault_destination_token_account: InterfaceAccount<'info, TokenAccount>,

    // ─── Raydium CLMM CPI Accounts ───────────────────────────────────────
    pub amm_config: Box<Account<'info, AmmConfig>>,

    #[account(mut)]
    pub pool_state: AccountLoader<'info, PoolState>,

    /// Токен-аккаунт пула для input токена
    #[account(mut)]
    pub input_vault: InterfaceAccount<'info, TokenAccount>,

    /// Токен-аккаунт пула для output токена
    #[account(mut)]
    pub output_vault: InterfaceAccount<'info, TokenAccount>,

    #[account(mut)]
    pub observation_state: AccountLoader<'info, ObservationState>,

    /// Входной токен минт
    pub input_vault_mint: InterfaceAccount<'info, Mint>,

    /// Выходной токен минт
    pub output_vault_mint: InterfaceAccount<'info, Mint>,

    /// Raydium CLMM Program
    #[account(address = raydium_clmm_cpi::id())]
    pub clmm_program: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
    pub token_program_2022: Program<'info, Token2022>,
    pub memo_program: Program<'info, Memo>,
}

pub fn handle_initialize_strategy(
    ctx: Context<InitializeStrategy>,
) -> Result<()> {
    let strategy = &mut ctx.accounts.strategy_state;
    strategy.vault = ctx.accounts.vault_state.key();
    strategy.pool = ctx.accounts.pool_state.key();
    strategy.target_mint = ctx.accounts.target_mint.key();
    strategy.bump = ctx.bumps.strategy_state;

    msg!(
        "Strategy initialized for vault: {}, pool: {}, target_mint: {}",
        strategy.vault,
        strategy.pool,
        strategy.target_mint
    );
    Ok(())
}

pub fn handle_swap_tokens<'a, 'b, 'c: 'info, 'info>(
    ctx: Context<'a, 'b, 'c, 'info, SwapTokens<'info>>,
    amount_in: u64,
    min_amount_out: u64,
    sqrt_price_limit_x64: Option<u128>,
) -> Result<()> {
    require!(amount_in > 0, crate::VaultError::ZeroAmount);
    require!(min_amount_out > 0, crate::VaultError::ZeroAmount);

    let token_mint_key = ctx.accounts.vault_state.token_mint;
    let bump = ctx.accounts.vault_state.bump;
    let vault_seeds: &[&[&[u8]]] = &[&[b"vault", token_mint_key.as_ref(), &[bump]]];

    // 1. Делегируем право списания токенов админу для передачи через CPI
    token_interface::approve(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            Approve {
                to: ctx.accounts.vault_source_token_account.to_account_info(),
                delegate: ctx.accounts.admin.to_account_info(),
                authority: ctx.accounts.vault_state.to_account_info(),
            },
            vault_seeds,
        ),
        amount_in,
    )?;

    let remaining = ctx.remaining_accounts.to_vec();

    // 2. Формируем структуру аккаунтов для CPI в Raydium CLMM swap_v2
    let cpi_accounts = cpi::accounts::SwapSingleV2 {
        payer: ctx.accounts.admin.to_account_info(),
        amm_config: ctx.accounts.amm_config.to_account_info(),
        pool_state: ctx.accounts.pool_state.to_account_info(),
        input_token_account: ctx.accounts.vault_source_token_account.to_account_info(),
        output_token_account: ctx.accounts.vault_destination_token_account.to_account_info(),
        input_vault: ctx.accounts.input_vault.to_account_info(),
        output_vault: ctx.accounts.output_vault.to_account_info(),
        observation_state: ctx.accounts.observation_state.to_account_info(),
        token_program: ctx.accounts.token_program.to_account_info(),
        token_program_2022: ctx.accounts.token_program_2022.to_account_info(),
        memo_program: ctx.accounts.memo_program.to_account_info(),
        input_vault_mint: ctx.accounts.input_vault_mint.to_account_info(),
        output_vault_mint: ctx.accounts.output_vault_mint.to_account_info(),
    };

    let cpi_ctx = CpiContext::new_with_signer(
        ctx.accounts.clmm_program.to_account_info(),
        cpi_accounts,
        vault_seeds,
    )
    .with_remaining_accounts(remaining);

    // 3. Вызов CPI swap_v2 с защитой от проскальзывания:
    // other_amount_threshold выступает порогом min_amount_out.
    // Если реальный output < min_amount_out, транзакция откатится.
    let price_limit = sqrt_price_limit_x64.unwrap_or(0);
    cpi::swap_v2(
        cpi_ctx,
        amount_in,
        min_amount_out,
        price_limit,
        true, // is_base_input = true
    )?;

    // 4. Снимаем делегирование
    token_interface::revoke(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            Revoke {
                source: ctx.accounts.vault_source_token_account.to_account_info(),
                authority: ctx.accounts.vault_state.to_account_info(),
            },
            vault_seeds,
        ),
    )?;

    msg!(
        "Strategy swap executed: amount_in={}, min_amount_out={}",
        amount_in,
        min_amount_out
    );
    Ok(())
}
