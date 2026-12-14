'use strict';

/**
 * Baseline Migration — Existing `japaika_db` Schema
 * -------------------------------------------------
 * Establishes the starting migration point for the existing MySQL database
 * without recreating, dropping, or altering any existing tables or data.
 */
const REQUIRED_BASELINE_TABLES = [
  'users',
  'admins',
  'otps',
  'refresh_tokens',
  'birth_charts',
  'birth_details',
  'chat_threads',
  'chat_messages',
  'orders',
  'invoices',
  'coupons',
  'horoscope_forecasts',
  'question_packs',
  'report_packs',
  'user_reports',
  'blogs',
  'faqs',
  'legal_pages',
  'doshas',
  'reviews'
];

module.exports = {
  async up(queryInterface) {
    const rawTables = await queryInterface.showAllTables();
    const existingTables = new Set(
      rawTables.map((t) => (typeof t === 'string' ? t : Object.values(t)[0]).toLowerCase())
    );

    const missing = REQUIRED_BASELINE_TABLES.filter((table) => !existingTables.has(table));

    if (missing.length > 0) {
      throw new Error(
        `Baseline verification failed: missing expected tables [${missing.join(', ')}]. ` +
        'Ensure the existing japaika_db baseline schema is present before running migrations.'
      );
    }

    console.log(
      `[Baseline Migration] Verified all ${REQUIRED_BASELINE_TABLES.length} existing tables in japaika_db. No tables recreated or altered.`
    );
  },

  async down() {
    throw new Error(
      'Reverting the baseline migration is intentionally disabled to protect existing tables and data.'
    );
  }
};
