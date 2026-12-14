import { DataTypes } from 'sequelize';
import { sequelize } from '../config/db.js';

/**
 * CreditPack Model (`credit_packs` table)
 * ---------------------------------------
 * Unified credit pack catalog supporting Questions, Deep Reports, and Yearly Forecast packs
 * using a single basePrice + optional default_coupon_id pricing strategy.
 */
export const CreditPack = sequelize.define('CreditPack', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
    allowNull: false
  },
  pack_type: {
    type: DataTypes.ENUM('questions', 'report_pack', 'yearly_forecast'),
    allowNull: false
  },
  code: {
    type: DataTypes.STRING(50),
    allowNull: false
  },
  name: {
    type: DataTypes.STRING(100),
    allowNull: false
  },
  title: {
    type: DataTypes.STRING(150),
    allowNull: true
  },
  tier: {
    type: DataTypes.ENUM('silver', 'gold', 'diamond', 'custom'),
    allowNull: false,
    defaultValue: 'silver'
  },
  credits: {
    type: DataTypes.INTEGER,
    allowNull: false
  },
  prices: {
    type: DataTypes.JSON,
    allowNull: false,
    defaultValue: {},
    get() {
      const rawValue = this.getDataValue('prices');
      if (typeof rawValue === 'string') {
        try {
          return JSON.parse(rawValue);
        } catch {
          return {};
        }
      }
      return rawValue || {};
    },
    set(val) {
      this.setDataValue('prices', typeof val === 'object' ? val : JSON.parse(val));
    }
  },
  default_coupon_id: {
    type: DataTypes.UUID,
    allowNull: true,
    defaultValue: null,
    references: {
      model: 'coupons',
      key: 'id'
    }
  },
  is_active: {
    type: DataTypes.BOOLEAN,
    allowNull: false,
    defaultValue: true
  },
  sort_order: {
    type: DataTypes.INTEGER,
    allowNull: false,
    defaultValue: 0
  }
}, {
  tableName: 'credit_packs',
  timestamps: true,
  paranoid: true,
  underscored: true,
  indexes: [
    { name: 'idx_credit_packs_code', unique: true, fields: ['code'] },
    { name: 'idx_credit_packs_type_active', fields: ['pack_type', 'is_active'] },
    { name: 'idx_credit_packs_default_coupon', fields: ['default_coupon_id'] }
  ]
});
