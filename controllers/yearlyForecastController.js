import {
  getYearlyForecastStatus,
  unlockYearlyForecast,
  getYearlyForecast
} from '../services/yearlyForecastService.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * 1. GET /api/v1/yearly-forecast/status?currency=INR
 * Protected - Returns 2027 forecast lock/generation status, progress, credits & active pack info
 */
export const getYearlyForecastStatusHandler = asyncHandler(async (req, res) => {
  const data = await getYearlyForecastStatus(req.user.id, req.query.currency || 'INR');
  res.status(200).json({
    success: true,
    message: 'Yearly forecast status fetched successfully.',
    data
  });
});

/**
 * 2. POST /api/v1/yearly-forecast/unlock
 * Protected - Consumes 1 yearly_forecast_credits (idempotent) and triggers async generation
 */
export const unlockYearlyForecastHandler = asyncHandler(async (req, res) => {
  const { chartId } = req.body || {};
  const result = await unlockYearlyForecast({
    userId: req.user.id,
    chartId
  });

  const statusCode = result.isAlreadyUnlocked && result.status === 'completed' ? 200 : 202;

  res.status(statusCode).json({
    success: true,
    message: result.message,
    data: result
  });
});

/**
 * 3. GET /api/v1/yearly-forecast
 * Protected - Returns the user's completed 2027 Personalized Yearly Forecast (0 credits consumed)
 */
export const getYearlyForecastHandler = asyncHandler(async (req, res) => {
  const data = await getYearlyForecast(req.user.id);
  res.status(200).json({
    success: true,
    message: 'Personalized 2027 yearly forecast retrieved successfully.',
    data
  });
});
