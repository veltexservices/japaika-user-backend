'use strict';

/**
 * Migration: Clean Up Duplicate Unique Indexes & Align `users.credit_balance` Default
 * -----------------------------------------------------------------------------------
 * Safely removes bloated duplicate indexes accumulated from historical
 * `sequelize.sync({ alter: true })` runs (e.g., email_2..email_63, code_2..code_54)
 * while preserving exactly ONE canonical UNIQUE index per column and 100% of data.
 *
 * Also sets `users.credit_balance` default to 1 for newly created users without
 * modifying any existing user balances.
 */
const UNIQUE_INDEX_TARGETS = [
  { table: 'users', column: 'email', canonicalName: 'email' },
  { table: 'admins', column: 'email', canonicalName: 'email' },
  { table: 'question_packs', column: 'code', canonicalName: 'idx_question_packs_code' },
  { table: 'report_packs', column: 'code', canonicalName: 'idx_report_packs_code' },
  { table: 'blogs', column: 'slug', canonicalName: 'idx_blogs_slug' },
  { table: 'legal_pages', column: 'slug', canonicalName: 'idx_legal_pages_slug' },
  { table: 'doshas', column: 'slug', canonicalName: 'idx_doshas_slug' }
];

module.exports = {
  async up(queryInterface) {
    const { sequelize } = queryInterface;

    for (const { table, column, canonicalName } of UNIQUE_INDEX_TARGETS) {
      // Find all single-column indexes on (table, column), excluding PRIMARY
      const [rows] = await sequelize.query(
        `
        SELECT INDEX_NAME, NON_UNIQUE, COUNT(*) AS col_count,
               GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
        FROM INFORMATION_SCHEMA.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = :table
          AND INDEX_NAME != 'PRIMARY'
        GROUP BY INDEX_NAME, NON_UNIQUE
        HAVING col_count = 1 AND cols = :column
        ORDER BY INDEX_NAME
        `,
        { replacements: { table, column } }
      );

      if (rows.length === 0) {
        await queryInterface.addIndex(table, [column], {
          name: canonicalName,
          unique: true
        });
        console.log(`[Cleanup] ${table}.${column}: created canonical UNIQUE index ${canonicalName}`);
        continue;
      }

      const canonicalUnique = rows.find(
        (r) => r.INDEX_NAME === canonicalName && Number(r.NON_UNIQUE) === 0
      );

      // Pick 1 existing UNIQUE index to keep temporarily while dropping all extras
      const tempKeeper =
        canonicalUnique ||
        rows.find((r) => Number(r.NON_UNIQUE) === 0) ||
        rows[0];

      let droppedCount = 0;

      // Step 1: Drop all redundant indexes except tempKeeper (frees up MySQL's 64-key limit first)
      for (const idx of rows) {
        if (idx.INDEX_NAME === tempKeeper.INDEX_NAME) continue;
        await queryInterface.removeIndex(table, idx.INDEX_NAME);
        droppedCount += 1;
      }

      // Step 2: Ensure canonicalName exists as a UNIQUE index, then drop tempKeeper if renamed
      if (!canonicalUnique) {
        await queryInterface.addIndex(table, [column], {
          name: canonicalName,
          unique: true
        });
        if (tempKeeper.INDEX_NAME !== canonicalName) {
          await queryInterface.removeIndex(table, tempKeeper.INDEX_NAME);
          droppedCount += 1;
        }
      }

      console.log(
        `[Cleanup] ${table}.${column}: dropped ${droppedCount} duplicate index(es), kept UNIQUE ${canonicalName}`
      );
    }

    // Align `users.credit_balance` default to 1 for new users (does NOT modify existing rows)
    await sequelize.query(
      'ALTER TABLE `users` MODIFY COLUMN `credit_balance` INT NOT NULL DEFAULT 1'
    );
    console.log('[Cleanup] Set users.credit_balance default to 1 for new users (existing rows untouched).');
  },

  async down(queryInterface) {
    // Do not recreate bloated duplicate indexes on rollback; only revert default if needed
    await queryInterface.sequelize.query(
      'ALTER TABLE `users` MODIFY COLUMN `credit_balance` INT NOT NULL DEFAULT 0'
    );
  }
};
