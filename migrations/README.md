# Database Migrations (`japaika_db`)

All schema migrations for the shared `japaika_db` MySQL database are owned exclusively by `user-backend/` via **Sequelize CLI**. Automatic runtime `sequelize.sync({ alter: true })` is disabled.

## Commands (run inside `user-backend/`)

- Check migration status:
  ```bash
  npm run db:migrate:status
  ```
- Apply pending migrations:
  ```bash
  npm run db:migrate
  ```
- Revert the most recent migration:
  ```bash
  npm run db:migrate:undo
  ```
- Generate a new migration file:
  ```bash
  npm run db:migrate:create -- add-your-change-name
  ```
  > **ESM Note:** Because `user-backend/package.json` uses `"type": "module"`, rename any newly generated migration file from `.js` to `.cjs` before running `npm run db:migrate`.

## Baseline Safety

`20261214000000-baseline-existing-schema.cjs` verifies that all 20 existing tables are present in `japaika_db` without creating, altering, or dropping any tables, and records the baseline in `SequelizeMeta`. Its `down()` hook is locked to prevent accidental table drops.
