import { Router } from 'express';
import {
  getYearlyForecastStatusHandler,
  unlockYearlyForecastHandler,
  getYearlyForecastHandler
} from '../controllers/yearlyForecastController.js';
import { protect } from '../middleware/auth.js';

const router = Router();

// 1. Check 2027 yearly forecast lock/generation status & credit balance
router.get('/status', protect, getYearlyForecastStatusHandler);

// 2. Unlock & generate 2027 yearly forecast (deducts 1 yearly_forecast_credits, idempotent)
router.post('/unlock', protect, unlockYearlyForecastHandler);

// 3. Retrieve completed 2027 yearly forecast (0 additional credits)
router.get('/', protect, getYearlyForecastHandler);

export default router;
