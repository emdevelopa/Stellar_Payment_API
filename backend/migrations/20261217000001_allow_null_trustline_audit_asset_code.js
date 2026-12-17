/**
 * Allow audit records for failed trustline verifications without a parsed asset.
 * Invalid signatures and malformed transactions may not contain an asset code,
 * but their verification outcomes must still be retained in the security audit.
 */
export async function up(knex) {
    await knex.schema.alterTable('trustline_verifications', (table) => {
        table.text('asset_code').nullable().alter();
    });
}

export async function down(knex) {
    // Preserve the original NOT NULL constraint on rollback without deleting
    // historical audit records created while this migration was active.
    await knex('trustline_verifications')
        .whereNull('asset_code')
        .update({ asset_code: 'UNKNOWN' });

    await knex.schema.alterTable('trustline_verifications', (table) => {
        table.text('asset_code').notNullable().alter();
    });
}
