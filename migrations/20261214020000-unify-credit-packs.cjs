'use strict';

const crypto = require('crypto');

const parseJsonSafe = (val, fallback = {}) => {
  if (val && typeof val === 'object') return val;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }
  return fallback;
};

const normalizeBasePrices = (rawPrices) => {
  const parsed = parseJsonSafe(rawPrices, {});
  const out = {};
  for (const [curr, entry] of Object.entries(parsed)) {
    if (!entry || typeof entry !== 'object') continue;
    const base =
      entry.basePrice !== undefined
        ? Number(entry.basePrice)
        : Number(entry.originalPrice ?? entry.offerPrice ?? 0);
    if (!Number.isNaN(base) && base > 0) {
      out[curr] = { basePrice: base };
    }
  }
  return out;
};

const buildReportCouponCode = (pack) => {
  const tier = String(pack.tier || pack.name || 'pack')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return `REPORT${tier}`;
};

module.exports = {
  async up(queryInterface, Sequelize) {
    const { sequelize } = queryInterface;

    // 1. Create `credit_packs` table if not exists
    const rawTables = await queryInterface.showAllTables();
    const existingTables = new Set(
      rawTables.map((t) => (typeof t === 'string' ? t : Object.values(t)[0]).toLowerCase())
    );

    if (!existingTables.has('credit_packs')) {
      await queryInterface.createTable(
        'credit_packs',
        {
          id: {
            type: Sequelize.UUID,
            defaultValue: Sequelize.UUIDV4,
            primaryKey: true,
            allowNull: false
          },
          pack_type: {
            type: Sequelize.ENUM('questions', 'report_pack', 'yearly_forecast'),
            allowNull: false
          },
          code: {
            type: Sequelize.STRING(50),
            allowNull: false
          },
          name: {
            type: Sequelize.STRING(100),
            allowNull: false
          },
          title: {
            type: Sequelize.STRING(150),
            allowNull: true
          },
          tier: {
            type: Sequelize.ENUM('silver', 'gold', 'diamond', 'custom'),
            allowNull: false,
            defaultValue: 'silver'
          },
          credits: {
            type: Sequelize.INTEGER,
            allowNull: false
          },
          prices: {
            type: Sequelize.JSON,
            allowNull: false
          },
          default_coupon_id: {
            type: Sequelize.UUID,
            allowNull: true,
            defaultValue: null,
            references: {
              model: 'coupons',
              key: 'id'
            },
            onUpdate: 'CASCADE',
            onDelete: 'SET NULL'
          },
          is_active: {
            type: Sequelize.BOOLEAN,
            allowNull: false,
            defaultValue: true
          },
          sort_order: {
            type: Sequelize.INTEGER,
            allowNull: false,
            defaultValue: 0
          },
          created_at: {
            type: Sequelize.DATE,
            allowNull: false
          },
          updated_at: {
            type: Sequelize.DATE,
            allowNull: false
          },
          deleted_at: {
            type: Sequelize.DATE,
            allowNull: true
          }
        },
        {
          charset: 'utf8mb4',
          collate: 'utf8mb4_unicode_ci'
        }
      );

      await queryInterface.addIndex('credit_packs', ['code'], {
        name: 'idx_credit_packs_code',
        unique: true
      });
      await queryInterface.addIndex('credit_packs', ['pack_type', 'is_active'], {
        name: 'idx_credit_packs_type_active'
      });
      await queryInterface.addIndex('credit_packs', ['default_coupon_id'], {
        name: 'idx_credit_packs_default_coupon'
      });
    }

    // 2. Migrate existing `question_packs` -> `credit_packs` (preserving exact UUIDs, codes & default coupons)
    if (existingTables.has('question_packs')) {
      const [qRows] = await sequelize.query('SELECT * FROM question_packs');
      for (const row of qRows) {
        const [exists] = await sequelize.query(
          'SELECT id FROM credit_packs WHERE id = :id OR code = :code LIMIT 1',
          { replacements: { id: row.id, code: row.code } }
        );
        if (exists.length > 0) continue;

        const normalizedPrices = normalizeBasePrices(row.prices);
        await sequelize.query(
          `INSERT INTO credit_packs
            (id, pack_type, code, name, title, tier, credits, prices, default_coupon_id, is_active, sort_order, created_at, updated_at, deleted_at)
           VALUES
            (:id, 'questions', :code, :name, :title, :tier, :credits, :prices, :default_coupon_id, :is_active, :sort_order, :created_at, :updated_at, :deleted_at)`,
          {
            replacements: {
              id: row.id,
              code: row.code,
              name: row.name,
              title: row.title,
              tier: row.tier,
              credits: row.credits,
              prices: JSON.stringify(normalizedPrices),
              default_coupon_id: row.default_coupon_id || null,
              is_active: row.is_active,
              sort_order: row.sort_order ?? 0,
              created_at: row.created_at,
              updated_at: row.updated_at,
              deleted_at: row.deleted_at || null
            }
          }
        );
      }
    }

    // 3. Migrate existing `report_packs` -> `credit_packs`
    //    - Map originalPrice -> basePrice
    //    - Create and link default flat coupons to preserve existing offer prices
    if (existingTables.has('report_packs')) {
      const [rRows] = await sequelize.query('SELECT * FROM report_packs');
      const now = new Date();

      for (const row of rRows) {
        const [exists] = await sequelize.query(
          'SELECT id FROM credit_packs WHERE id = :id OR code = :code LIMIT 1',
          { replacements: { id: row.id, code: row.code } }
        );
        if (exists.length > 0) continue;

        const parsedPrices = parseJsonSafe(row.prices, {});
        const normalizedPrices = normalizeBasePrices(parsedPrices);

        let defaultCouponId = null;
        const inrOrig = Number(parsedPrices.INR?.originalPrice ?? parsedPrices.INR?.basePrice ?? 0);
        const inrOffer = Number(parsedPrices.INR?.offerPrice ?? inrOrig);
        const discountInr = Math.round((inrOrig - inrOffer) * 100) / 100;

        if (discountInr > 0 && !row.deleted_at) {
          const couponCode = buildReportCouponCode(row);
          const [existingCoupon] = await sequelize.query(
            'SELECT id FROM coupons WHERE code = :code LIMIT 1',
            { replacements: { code: couponCode } }
          );

          if (existingCoupon.length > 0) {
            defaultCouponId = existingCoupon[0].id;
          } else {
            defaultCouponId = crypto.randomUUID();
            await sequelize.query(
              `INSERT INTO coupons
                (id, code, description, discount_type, discount_value, applicable_products, is_active, is_hidden, is_special_offer, used_count, created_at, updated_at)
               VALUES
                (:id, :code, :description, 'flat', :discount_value, :applicable_products, 1, 0, 0, 0, :created_at, :updated_at)`,
              {
                replacements: {
                  id: defaultCouponId,
                  code: couponCode,
                  description: `Flat ₹${discountInr} OFF on ${row.name} Report Pack`,
                  discount_value: discountInr,
                  applicable_products: JSON.stringify([row.code]),
                  created_at: now,
                  updated_at: now
                }
              }
            );
          }
        }

        await sequelize.query(
          `INSERT INTO credit_packs
            (id, pack_type, code, name, title, tier, credits, prices, default_coupon_id, is_active, sort_order, created_at, updated_at, deleted_at)
           VALUES
            (:id, 'report_pack', :code, :name, :title, :tier, :credits, :prices, :default_coupon_id, :is_active, :sort_order, :created_at, :updated_at, :deleted_at)`,
          {
            replacements: {
              id: row.id,
              code: row.code,
              name: row.name,
              title: row.title,
              tier: row.tier,
              credits: row.credits,
              prices: JSON.stringify(normalizedPrices),
              default_coupon_id: defaultCouponId,
              is_active: row.is_active,
              sort_order: row.sort_order ?? 0,
              created_at: row.created_at,
              updated_at: row.updated_at,
              deleted_at: row.deleted_at || null
            }
          }
        );
      }
    }

    // 4. Seed initial Yearly Forecast pack as INACTIVE until forecast feature is ready
    const [yfExists] = await sequelize.query(
      "SELECT id FROM credit_packs WHERE code = 'yearly_forecast_1' LIMIT 1"
    );
    if (yfExists.length === 0) {
      const now = new Date();
      await sequelize.query(
        `INSERT INTO credit_packs
          (id, pack_type, code, name, title, tier, credits, prices, default_coupon_id, is_active, sort_order, created_at, updated_at)
         VALUES
          (:id, 'yearly_forecast', 'yearly_forecast_1', 'Yearly Forecast', 'Personalized Yearly Forecast (1 Year)', 'custom', 1, :prices, NULL, 0, 1, :now, :now)`,
        {
          replacements: {
            id: crypto.randomUUID(),
            prices: JSON.stringify({
              INR: { basePrice: 799 },
              USD: { basePrice: 9.99 }
            }),
            now
          }
        }
      );
    }

    // 5. Add `users.yearly_forecast_credits` (preserving existing `credit_balance` & `report_credits`)
    const [yfCol] = await sequelize.query(`
      SELECT COLUMN_NAME
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'users'
        AND COLUMN_NAME = 'yearly_forecast_credits'
    `);
    if (yfCol.length === 0) {
      await queryInterface.addColumn('users', 'yearly_forecast_credits', {
        type: Sequelize.INTEGER,
        allowNull: false,
        defaultValue: 0,
        after: 'report_credits'
      });
    }

    // 6. Extend `orders.product_type` and `invoices.item_type` ENUMs to include 'yearly_forecast'
    await sequelize.query(
      "ALTER TABLE `orders` MODIFY COLUMN `product_type` ENUM('questions', 'report_pack', 'yearly_forecast') NOT NULL"
    );
    await sequelize.query(
      "ALTER TABLE `invoices` MODIFY COLUMN `item_type` ENUM('questions', 'report_pack', 'yearly_forecast') NOT NULL"
    );

    // Note: Legacy `question_packs` and `report_packs` tables are intentionally retained
    // until full cross-system verification is complete.
  },

  async down(queryInterface) {
    const { sequelize } = queryInterface;

    // Safety Guard 1: Prevent rollback if any yearly_forecast orders or invoices exist
    const [[orderCount]] = await sequelize.query(
      "SELECT COUNT(*) AS cnt FROM orders WHERE product_type = 'yearly_forecast'"
    );
    const [[invoiceCount]] = await sequelize.query(
      "SELECT COUNT(*) AS cnt FROM invoices WHERE item_type = 'yearly_forecast'"
    );
    if (Number(orderCount.cnt) > 0 || Number(invoiceCount.cnt) > 0) {
      throw new Error(
        'Cannot rollback credit_packs migration: yearly_forecast orders or invoices already exist.'
      );
    }

    // Safety Guard 2: Prevent rollback if any user holds yearly_forecast_credits
    const [[yfUserCount]] = await sequelize.query(
      'SELECT COUNT(*) AS cnt FROM users WHERE yearly_forecast_credits > 0'
    );
    if (Number(yfUserCount.cnt) > 0) {
      throw new Error(
        'Cannot rollback credit_packs migration: users already hold yearly_forecast_credits.'
      );
    }

    // Safety Guard 3: Prevent rollback if new credit_packs rows were created after migration
    const [[newPackCount]] = await sequelize.query(`
      SELECT COUNT(*) AS cnt
      FROM credit_packs cp
      WHERE cp.code != 'yearly_forecast_1'
        AND cp.id NOT IN (SELECT id FROM question_packs)
        AND cp.id NOT IN (SELECT id FROM report_packs)
    `);
    if (Number(newPackCount.cnt) > 0) {
      throw new Error(
        'Cannot rollback credit_packs migration: newly created credit_packs records would be lost.'
      );
    }

    // Safe rollback when no new data exists
    await sequelize.query(
      "ALTER TABLE `orders` MODIFY COLUMN `product_type` ENUM('questions', 'report_pack') NOT NULL"
    );
    await sequelize.query(
      "ALTER TABLE `invoices` MODIFY COLUMN `item_type` ENUM('questions', 'report_pack') NOT NULL"
    );
    await queryInterface.removeColumn('users', 'yearly_forecast_credits');
    await queryInterface.dropTable('credit_packs');
  }
};
