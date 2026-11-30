use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::memo::Memo;
use anchor_spl::token::Token;
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{Mint, TokenAccount};
use raydium_clmm_cpi::{
    cpi,
    states::{PersonalPositionState, PoolState, TickArrayState},
};

use crate::{StrategyState, VaultError, VaultState};

/// Guard / состояние активной CLMM-позиции хранилища.
/// seeds: [b"position_guard", vault_state.key().as_ref()]
#[account]
#[derive(Default)]
pub struct PositionGuard {
    /// Vault, которому принадлежит позиция
    pub vault: Pubkey,             // 32
    /// Пул Raydium CLMM (фиксируется стратегией)
    pub pool: Pubkey,              // 32
    /// Mint активного Position NFT (Token-2022)
    pub position_nft_mint: Pubkey, // 32
    /// Нижняя граница тиков позиции
    pub tick_lower: i32,           // 4
    /// Верхняя граница тиков позиции
    pub tick_upper: i32,           // 4
    /// Есть ли в данный момент открытая позиция
    pub is_open: bool,             // 1
    /// Накопленные собранные комиссии в token_0
    pub total_fees_0: u64,         // 8
    /// Накопленные собранные комиссии в token_1
    pub total_fees_1: u64,         // 8
    /// Bump сид PDA
    pub bump: u8,                  // 1
}

impl PositionGuard {
    pub const LEN: usize = 8 + 32 + 32 + 32 + 4 + 4 + 1 + 8 + 8 + 1;
}

/// Открыть CLMM-позицию от имени vault в два шага CPI:
/// 1) open_position_with_token22_nft (liquidity = 0, ренту платит admin, NFT у vault_state PDA)
/// 2) increase_liquidity_v2 (ликвидность вносится напрямую из хранилищ vault с подписью vault PDA)
#[derive(Accounts)]
pub struct OpenVaultPosition<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [b"vault", vault_state.token_mint.as_ref()],
        bump = vault_state.bump,
        constraint = vault_state.admin == admin.key() @ VaultError::Unauthorized,
    )]
    pub vault_state: Account<'info, VaultState>,

    #[account(
        seeds = [b"strategy", vault_state.key().as_ref()],
        bump = strategy_state.bump,
        constraint = strategy_state.vault == vault_state.key() @ VaultError::InvalidStrategy,
        constraint = strategy_state.pool == pool_state.key() @ VaultError::WrongPool,
    )]
    pub strategy_state: Account<'info, StrategyState>,

    #[account(
        init_if_needed,
        payer = admin,
        space = PositionGuard::LEN,
        seeds = [b"position_guard", vault_state.key().as_ref()],
        bump,
        constraint = !position_guard.is_open @ VaultError::PositionAlreadyOpen,
    )]
    pub position_guard: Account<'info, PositionGuard>,

    /// Хранилище token_0 (должно принадлежать vault_state PDA)
    #[account(
        mut,
        token::authority = vault_state,
    )]
    pub vault_token_account_0: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Хранилище token_1 (должно принадлежать vault_state PDA)
    #[account(
        mut,
        token::authority = vault_state,
    )]
    pub vault_token_account_1: Box<InterfaceAccount<'info, TokenAccount>>,

    // ─── Raydium CLMM Accounts ────────────────────────────────────────────
    #[account(mut)]
    pub pool_state: AccountLoader<'info, PoolState>,

    #[account(mut)]
    pub position_nft_mint: Signer<'info>,

    /// CHECK: создаётся внутри Raydium CPI
    #[account(mut)]
    pub position_nft_account: UncheckedAccount<'info>,

    /// CHECK: создаётся и валидируется Raydium CPI
    #[account(mut)]
    pub personal_position: UncheckedAccount<'info>,

    /// CHECK: валидируется Raydium CPI
    #[account(mut)]
    pub tick_array_lower: UncheckedAccount<'info>,

    /// CHECK: валидируется Raydium CPI
    #[account(mut)]
    pub tick_array_upper: UncheckedAccount<'info>,

    #[account(mut)]
    pub token_vault_0: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut)]
    pub token_vault_1: Box<InterfaceAccount<'info, TokenAccount>>,

    pub vault_0_mint: Box<InterfaceAccount<'info, Mint>>,
    pub vault_1_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(address = raydium_clmm_cpi::id())]
    pub clmm_program: UncheckedAccount<'info>,

    pub rent: Sysvar<'info, Rent>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub token_program_2022: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
}

/// Управление открытой позицией: increase_liquidity, collect_fees, close_position.
/// Гарантирует, что все операции и возврат токенов/комиссий проходят только через хранилища vault.
#[derive(Accounts)]
pub struct ManageVaultPosition<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,

    #[account(
        mut,
        seeds = [b"vault", vault_state.token_mint.as_ref()],
        bump = vault_state.bump,
        constraint = vault_state.admin == admin.key() @ VaultError::Unauthorized,
    )]
    pub vault_state: Account<'info, VaultState>,

    #[account(
        seeds = [b"strategy", vault_state.key().as_ref()],
        bump = strategy_state.bump,
        constraint = strategy_state.vault == vault_state.key() @ VaultError::InvalidStrategy,
        constraint = strategy_state.pool == pool_state.key() @ VaultError::WrongPool,
    )]
    pub strategy_state: Account<'info, StrategyState>,

    #[account(
        mut,
        seeds = [b"position_guard", vault_state.key().as_ref()],
        bump = position_guard.bump,
        constraint = position_guard.is_open @ VaultError::NoOpenPosition,
        constraint = position_guard.position_nft_mint == position_nft_mint.key() @ VaultError::PositionMintMismatch,
    )]
    pub position_guard: Account<'info, PositionGuard>,

    /// Хранилище token_0 (должно принадлежать vault_state PDA)
    #[account(
        mut,
        token::authority = vault_state,
    )]
    pub vault_token_account_0: Box<InterfaceAccount<'info, TokenAccount>>,

    /// Хранилище token_1 (должно принадлежать vault_state PDA)
    #[account(
        mut,
        token::authority = vault_state,
    )]
    pub vault_token_account_1: Box<InterfaceAccount<'info, TokenAccount>>,

    // ─── Raydium CLMM Accounts ────────────────────────────────────────────
    #[account(mut)]
    pub pool_state: AccountLoader<'info, PoolState>,

    #[account(mut)]
    pub position_nft_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(
        mut,
        token::mint = position_nft_mint,
        token::authority = vault_state,
    )]
    pub position_nft_account: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        constraint = personal_position.pool_id == pool_state.key(),
        constraint = personal_position.nft_mint == position_nft_mint.key(),
    )]
    pub personal_position: Box<Account<'info, PersonalPositionState>>,

    #[account(mut)]
    pub token_vault_0: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut)]
    pub token_vault_1: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(mut)]
    pub tick_array_lower: AccountLoader<'info, TickArrayState>,

    #[account(mut)]
    pub tick_array_upper: AccountLoader<'info, TickArrayState>,

    pub vault_0_mint: Box<InterfaceAccount<'info, Mint>>,
    pub vault_1_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(address = raydium_clmm_cpi::id())]
    pub clmm_program: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
    pub token_program_2022: Program<'info, Token2022>,
    pub memo_program: Program<'info, Memo>,
    pub system_program: Program<'info, System>,
}

/// Проверяем, что оба переданных токен-аккаунта принадлежат vault_state PDA
/// и соответствуют паре [vault.token_mint, strategy.target_mint] (в любом порядке пула).
fn validate_vault_storages(
    vault: &VaultState,
    strategy: &StrategyState,
    acc_0: &InterfaceAccount<TokenAccount>,
    acc_1: &InterfaceAccount<TokenAccount>,
) -> Result<()> {
    require!(acc_0.key() != acc_1.key(), VaultError::NotVaultStorage);
    require!(
        acc_0.owner == vault.key() && acc_1.owner == vault.key(),
        VaultError::NotVaultStorage
    );
    let mints = [vault.token_mint, strategy.target_mint];
    require!(
        mints.contains(&acc_0.mint) && mints.contains(&acc_1.mint) && acc_0.mint != acc_1.mint,
        VaultError::NotVaultStorage
    );
    Ok(())
}

pub fn handle_open_vault_position<'a, 'b, 'c: 'info, 'info>(
    ctx: Context<'a, 'b, 'c, 'info, OpenVaultPosition<'info>>,
    tick_lower_index: i32,
    tick_upper_index: i32,
    tick_array_lower_start_index: i32,
    tick_array_upper_start_index: i32,
    liquidity: u128,
    amount_0_max: u64,
    amount_1_max: u64,
) -> Result<()> {
    require!(tick_lower_index < tick_upper_index, VaultError::InvalidTickRange);
    require!(amount_0_max > 0 || amount_1_max > 0, VaultError::ZeroAmount);

    validate_vault_storages(
        &ctx.accounts.vault_state,
        &ctx.accounts.strategy_state,
        &ctx.accounts.vault_token_account_0,
        &ctx.accounts.vault_token_account_1,
    )?;

    let remaining = ctx.remaining_accounts.to_vec();
    let token_mint_key = ctx.accounts.vault_state.token_mint;
    let vault_bump = ctx.accounts.vault_state.bump;
    let vault_seeds: &[&[&[u8]]] = &[&[b"vault", token_mint_key.as_ref(), &[vault_bump]]];

    // Шаг 1: открываем пустую позицию (liquidity = 0), чтобы ренту оплатил admin, а NFT получил vault PDA
    let open_accounts = cpi::accounts::OpenPositionWithToken22Nft {
        payer: ctx.accounts.admin.to_account_info(),
        position_nft_owner: ctx.accounts.vault_state.to_account_info(),
        position_nft_mint: ctx.accounts.position_nft_mint.to_account_info(),
        position_nft_account: ctx.accounts.position_nft_account.to_account_info(),
        pool_state: ctx.accounts.pool_state.to_account_info(),
        protocol_position: ctx.accounts.personal_position.to_account_info(),
        tick_array_lower: ctx.accounts.tick_array_lower.to_account_info(),
        tick_array_upper: ctx.accounts.tick_array_upper.to_account_info(),
        personal_position: ctx.accounts.personal_position.to_account_info(),
        token_account_0: ctx.accounts.vault_token_account_0.to_account_info(),
        token_account_1: ctx.accounts.vault_token_account_1.to_account_info(),
        token_vault_0: ctx.accounts.token_vault_0.to_account_info(),
        token_vault_1: ctx.accounts.token_vault_1.to_account_info(),
        rent: ctx.accounts.rent.to_account_info(),
        system_program: ctx.accounts.system_program.to_account_info(),
        token_program: ctx.accounts.token_program.to_account_info(),
        associated_token_program: ctx.accounts.associated_token_program.to_account_info(),
        token_program_2022: ctx.accounts.token_program_2022.to_account_info(),
        vault_0_mint: ctx.accounts.vault_0_mint.to_account_info(),
        vault_1_mint: ctx.accounts.vault_1_mint.to_account_info(),
    };

    cpi::open_position_with_token22_nft(
        CpiContext::new(ctx.accounts.clmm_program.to_account_info(), open_accounts)
            .with_remaining_accounts(remaining.clone()),
        tick_lower_index,
        tick_upper_index,
        tick_array_lower_start_index,
        tick_array_upper_start_index,
        0, // пустая позиция
        0,
        0,
        true,
        None,
    )?;

    // Шаг 2: добавляем ликвидность со счетов хранилища с подписью vault_state PDA
    let increase_accounts = cpi::accounts::IncreaseLiquidityV2 {
        nft_owner: ctx.accounts.vault_state.to_account_info(),
        nft_account: ctx.accounts.position_nft_account.to_account_info(),
        pool_state: ctx.accounts.pool_state.to_account_info(),
        protocol_position: ctx.accounts.personal_position.to_account_info(),
        personal_position: ctx.accounts.personal_position.to_account_info(),
        tick_array_lower: ctx.accounts.tick_array_lower.to_account_info(),
        tick_array_upper: ctx.accounts.tick_array_upper.to_account_info(),
        token_account_0: ctx.accounts.vault_token_account_0.to_account_info(),
        token_account_1: ctx.accounts.vault_token_account_1.to_account_info(),
        token_vault_0: ctx.accounts.token_vault_0.to_account_info(),
        token_vault_1: ctx.accounts.token_vault_1.to_account_info(),
        token_program: ctx.accounts.token_program.to_account_info(),
        token_program_2022: ctx.accounts.token_program_2022.to_account_info(),
        vault_0_mint: ctx.accounts.vault_0_mint.to_account_info(),
        vault_1_mint: ctx.accounts.vault_1_mint.to_account_info(),
    };

    let base_flag = if liquidity == 0 { Some(true) } else { None };
    cpi::increase_liquidity_v2(
        CpiContext::new_with_signer(
            ctx.accounts.clmm_program.to_account_info(),
            increase_accounts,
            vault_seeds,
        )
        .with_remaining_accounts(remaining),
        liquidity,
        amount_0_max,
        amount_1_max,
        base_flag,
    )?;

    let guard = &mut ctx.accounts.position_guard;
    guard.vault = ctx.accounts.vault_state.key();
    guard.pool = ctx.accounts.pool_state.key();
    guard.position_nft_mint = ctx.accounts.position_nft_mint.key();
    guard.tick_lower = tick_lower_index;
    guard.tick_upper = tick_upper_index;
    guard.is_open = true;
    guard.bump = ctx.bumps.position_guard;

    msg!(
        "Vault CLMM position opened: ticks=[{}, {}], nft={}",
        tick_lower_index,
        tick_upper_index,
        guard.position_nft_mint
    );
    Ok(())
}

pub fn handle_increase_vault_liquidity<'a, 'b, 'c: 'info, 'info>(
    ctx: Context<'a, 'b, 'c, 'info, ManageVaultPosition<'info>>,
    liquidity: u128,
    amount_0_max: u64,
    amount_1_max: u64,
) -> Result<()> {
    require!(amount_0_max > 0 || amount_1_max > 0, VaultError::ZeroAmount);
    validate_vault_storages(
        &ctx.accounts.vault_state,
        &ctx.accounts.strategy_state,
        &ctx.accounts.vault_token_account_0,
        &ctx.accounts.vault_token_account_1,
    )?;

    let remaining = ctx.remaining_accounts.to_vec();
    let token_mint_key = ctx.accounts.vault_state.token_mint;
    let vault_bump = ctx.accounts.vault_state.bump;
    let vault_seeds: &[&[&[u8]]] = &[&[b"vault", token_mint_key.as_ref(), &[vault_bump]]];

    let increase_accounts = cpi::accounts::IncreaseLiquidityV2 {
        nft_owner: ctx.accounts.vault_state.to_account_info(),
        nft_account: ctx.accounts.position_nft_account.to_account_info(),
        pool_state: ctx.accounts.pool_state.to_account_info(),
        protocol_position: ctx.accounts.personal_position.to_account_info(),
        personal_position: ctx.accounts.personal_position.to_account_info(),
        tick_array_lower: ctx.accounts.tick_array_lower.to_account_info(),
        tick_array_upper: ctx.accounts.tick_array_upper.to_account_info(),
        token_account_0: ctx.accounts.vault_token_account_0.to_account_info(),
        token_account_1: ctx.accounts.vault_token_account_1.to_account_info(),
        token_vault_0: ctx.accounts.token_vault_0.to_account_info(),
        token_vault_1: ctx.accounts.token_vault_1.to_account_info(),
        token_program: ctx.accounts.token_program.to_account_info(),
        token_program_2022: ctx.accounts.token_program_2022.to_account_info(),
        vault_0_mint: ctx.accounts.vault_0_mint.to_account_info(),
        vault_1_mint: ctx.accounts.vault_1_mint.to_account_info(),
    };

    let base_flag = if liquidity == 0 { Some(true) } else { None };
    cpi::increase_liquidity_v2(
        CpiContext::new_with_signer(
            ctx.accounts.clmm_program.to_account_info(),
            increase_accounts,
            vault_seeds,
        )
        .with_remaining_accounts(remaining),
        liquidity,
        amount_0_max,
        amount_1_max,
        base_flag,
    )?;

    msg!(
        "Increased liquidity on NFT {}: liquidity={}, max0={}, max1={}",
        ctx.accounts.position_nft_mint.key(),
        liquidity,
        amount_0_max,
        amount_1_max
    );
    Ok(())
}

/// Вспомогательная функция CPI decrease_liquidity_v2 от имени vault_state PDA.
/// При liquidity == 0 собираются только накопленные комиссии пула.
fn invoke_decrease_liquidity<'a, 'b, 'c: 'info, 'info>(
    ctx: &Context<'a, 'b, 'c, 'info, ManageVaultPosition<'info>>,
    liquidity: u128,
    amount_0_min: u64,
    amount_1_min: u64,
) -> Result<()> {
    validate_vault_storages(
        &ctx.accounts.vault_state,
        &ctx.accounts.strategy_state,
        &ctx.accounts.vault_token_account_0,
        &ctx.accounts.vault_token_account_1,
    )?;

    let remaining = ctx.remaining_accounts.to_vec();
    let token_mint_key = ctx.accounts.vault_state.token_mint;
    let vault_bump = ctx.accounts.vault_state.bump;
    let vault_seeds: &[&[&[u8]]] = &[&[b"vault", token_mint_key.as_ref(), &[vault_bump]]];

    let decrease_accounts = cpi::accounts::DecreaseLiquidityV2 {
        nft_owner: ctx.accounts.vault_state.to_account_info(),
        nft_account: ctx.accounts.position_nft_account.to_account_info(),
        personal_position: ctx.accounts.personal_position.to_account_info(),
        pool_state: ctx.accounts.pool_state.to_account_info(),
        protocol_position: ctx.accounts.personal_position.to_account_info(),
        token_vault_0: ctx.accounts.token_vault_0.to_account_info(),
        token_vault_1: ctx.accounts.token_vault_1.to_account_info(),
        tick_array_lower: ctx.accounts.tick_array_lower.to_account_info(),
        tick_array_upper: ctx.accounts.tick_array_upper.to_account_info(),
        recipient_token_account_0: ctx.accounts.vault_token_account_0.to_account_info(),
        recipient_token_account_1: ctx.accounts.vault_token_account_1.to_account_info(),
        token_program: ctx.accounts.token_program.to_account_info(),
        token_program_2022: ctx.accounts.token_program_2022.to_account_info(),
        memo_program: ctx.accounts.memo_program.to_account_info(),
        vault_0_mint: ctx.accounts.vault_0_mint.to_account_info(),
        vault_1_mint: ctx.accounts.vault_1_mint.to_account_info(),
    };

    cpi::decrease_liquidity_v2(
        CpiContext::new_with_signer(
            ctx.accounts.clmm_program.to_account_info(),
            decrease_accounts,
            vault_seeds,
        )
        .with_remaining_accounts(remaining),
        liquidity,
        amount_0_min,
        amount_1_min,
    )
}

/// Сбор накопленных комиссий CLMM-позиции без вывода основной ликвидности (liquidity = 0).
pub fn handle_collect_vault_fees<'a, 'b, 'c: 'info, 'info>(
    ctx: Context<'a, 'b, 'c, 'info, ManageVaultPosition<'info>>,
) -> Result<()> {
    let before_0 = ctx.accounts.vault_token_account_0.amount;
    let before_1 = ctx.accounts.vault_token_account_1.amount;

    invoke_decrease_liquidity(&ctx, 0, 0, 0)?;

    ctx.accounts.vault_token_account_0.reload()?;
    ctx.accounts.vault_token_account_1.reload()?;

    let fee_0 = ctx.accounts.vault_token_account_0.amount.saturating_sub(before_0);
    let fee_1 = ctx.accounts.vault_token_account_1.amount.saturating_sub(before_1);

    let guard = &mut ctx.accounts.position_guard;
    guard.total_fees_0 = guard.total_fees_0.saturating_add(fee_0);
    guard.total_fees_1 = guard.total_fees_1.saturating_add(fee_1);

    msg!(
        "Collected CLMM fees for NFT {}: fee_0={}, fee_1={}",
        guard.position_nft_mint,
        fee_0,
        fee_1
    );
    Ok(())
}

/// Закрытие позиции: вывод всей ликвидности (с slippage контролем amount_0_min / amount_1_min)
/// и сжигание Token-2022 Position NFT через CPI close_position.
pub fn handle_close_vault_position<'a, 'b, 'c: 'info, 'info>(
    ctx: Context<'a, 'b, 'c, 'info, ManageVaultPosition<'info>>,
    amount_0_min: u64,
    amount_1_min: u64,
) -> Result<()> {
    let liquidity = ctx.accounts.personal_position.liquidity;
    invoke_decrease_liquidity(&ctx, liquidity, amount_0_min, amount_1_min)?;

    let token_mint_key = ctx.accounts.vault_state.token_mint;
    let vault_bump = ctx.accounts.vault_state.bump;
    let vault_seeds: &[&[&[u8]]] = &[&[b"vault", token_mint_key.as_ref(), &[vault_bump]]];

    let close_accounts = cpi::accounts::ClosePosition {
        nft_owner: ctx.accounts.vault_state.to_account_info(),
        position_nft_mint: ctx.accounts.position_nft_mint.to_account_info(),
        position_nft_account: ctx.accounts.position_nft_account.to_account_info(),
        personal_position: ctx.accounts.personal_position.to_account_info(),
        system_program: ctx.accounts.system_program.to_account_info(),
        token_program: ctx.accounts.token_program_2022.to_account_info(),
    };

    cpi::close_position(CpiContext::new_with_signer(
        ctx.accounts.clmm_program.to_account_info(),
        close_accounts,
        vault_seeds,
    ))?;

    let guard = &mut ctx.accounts.position_guard;
    guard.is_open = false;
    guard.position_nft_mint = Pubkey::default();

    msg!(
        "Closed CLMM position: returned liquidity={}, burned NFT",
        liquidity
    );
    Ok(())
}
