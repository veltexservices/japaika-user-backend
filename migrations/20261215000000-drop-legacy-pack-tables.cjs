'use strict';

/**
 * Migration: Drop Legacy `question_packs` & `report_packs` Tables
 * ---------------------------------------------------------------
 * Safely drops the deprecated `question_packs` and `report_packs` tables after
 * verifying that `credit_packs` exists and contains 100% of migrated records.
 */
module.exports = {
  async up(queryInterface) {
    const { sequelize } = queryInterface;

    const rawTables = await queryInterface.showAllTables();
    const existingTables = new Set(
      rawTables.map((t) => (typeof t === 'string' ? t : Object.values(t)[0]).toLowerCase())
    );

    if (!existingTables.has('credit_packs')) {
      throw new Error(
        'Cannot drop legacy pack tables: `credit_packs` table does not exist.'
      );
    }

    if (existingTables.has('question_packs')) {
      const [[missingQ]] = await sequelize.query(
        'SELECT COUNT(*) AS cnt FROM question_packs WHERE id NOT IN (SELECT id FROM credit_packs)'
      );
      if (Number(missingQ.cnt) > 0) {
        throw new Error(
          `Cannot drop question_packs: ${missingQ.cnt} row(s) are missing from credit_packs.`
        );
      }
      await queryInterface.dropTable('question_packs');
      console.log('[Cleanup] Verified 100% parity and dropped legacy table `question_packs`.');
    }

    if (existingTables.has('report_packs')) {
      const [[missingR]] = await sequelize.query(
        'SELECT COUNT(*) AS cnt FROM report_packs WHERE id NOT IN (SELECT id FROM credit_packs)'
      );
      if (Number(missingR.cnt) > 0) {
        throw new Error(
          `Cannot drop report_packs: ${missingR.cnt} row(s) are missing from credit_packs.`
        );
      }
      await queryInterface.dropTable('report_packs');
      console.log('[Cleanup] Verified 100% parity and dropped legacy table `report_packs`.');
    }
  },

  async down() {
    throw new Error(
      'Reverting drop-legacy-pack-tables is intentionally disabled. All pack data is unified in `credit_packs`.'
    );
  }
};
