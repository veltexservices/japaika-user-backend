import { sequelize } from '../config/db.js';
import { User, BirthChart, UserReport, CreditPack, Coupon } from '../models/index.js';
import { resolveUserChart } from './reportService.js';
import { vedicAstrologyService } from './vedicAstrologyService.js';
import { formatCatalogPack } from './billingService.js';
import { extractAstrologicalSummary } from '../ai/reportPrompts.js';
import {
  FORECAST_YEAR,
  getYearMonthWindows,
  extractYearMonthDashas,
  condenseMonthGocharaRange,
  generateQuarterMonthsBatch,
  generateAnnualOverviewFromMonths
} from '../ai/yearlyForecastPrompts.js';
import { AppError } from '../utils/appError.js';

export const YEARLY_FORECAST_SLUG = `yearly-forecast-${FORECAST_YEAR}`;
export const YEARLY_FORECAST_TYPE = 'yearly_forecast';
const STALE_GENERATION_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Safely recovers a single interrupted `generating` yearly forecast that exceeded STALE_GENERATION_MS
 * (e.g., due to a server restart mid-generation) and atomically restores 1 yearly_forecast_credits.
 */
export const recoverStaleYearlyForecast = async (reportId, { force = false } = {}) => {
  return sequelize.transaction(async (t) => {
    const lockedReport = await UserReport.findByPk(reportId, {
      lock: t.LOCK.UPDATE,
      transaction: t
    });

    if (
      !lockedReport ||
      lockedReport.report_type !== YEARLY_FORECAST_TYPE ||
      (lockedReport.status !== 'generating' && lockedReport.status !== 'pending')
    ) {
      return lockedReport;
    }

    const updatedAtMs = new Date(lockedReport.updated_at || lockedReport.updatedAt || 0).getTime();
    if (!force && Date.now() - updatedAtMs < STALE_GENERATION_MS) {
      return lockedReport;
    }

    const lockedUser = await User.findByPk(lockedReport.user_id, {
      lock: t.LOCK.UPDATE,
      transaction: t
    });

    if (lockedUser) {
      lockedUser.yearly_forecast_credits += 1;
      await lockedUser.save({ transaction: t });
    }

    lockedReport.status = 'failed';
    lockedReport.progress_percent = 0;
    lockedReport.current_stage = 'Generation was interrupted. Your yearly forecast credit has been restored.';
    lockedReport.error_message = 'Generation interrupted before completion. Credit refunded.';
    await lockedReport.save({ transaction: t });

    console.log(
      `[Yearly Forecast Recovery] Marked interrupted report ${lockedReport.id} as failed and restored 1 credit to user ${lockedReport.user_id}.`
    );

    return lockedReport;
  });
};

/**
 * Runs on server startup to immediately recover any in-flight yearly forecast generations
 * that were interrupted by a previous process shutdown or crash.
 */
export const recoverInterruptedYearlyForecastsOnStartup = async () => {
  const stuckReports = await UserReport.findAll({
    where: {
      report_type: YEARLY_FORECAST_TYPE,
      status: ['pending', 'generating']
    },
    attributes: ['id']
  });

  for (const r of stuckReports) {
    await recoverStaleYearlyForecast(r.id, { force: true });
  }
};

/**
 * 1. GET /api/v1/yearly-forecast/status
 * Returns lock/generation status for the user's 2027 forecast, credit balance, and active pack info.
 */
export const getYearlyForecastStatus = async (userId, currency = 'INR') => {
  const user = await User.findByPk(userId);
  if (!user) {
    throw new AppError('User not found.', 404);
  }

  const normalizedCurrency = String(currency || 'INR').trim().toUpperCase();
  const activePack = await CreditPack.findOne({
    where: { pack_type: 'yearly_forecast', is_active: true },
    include: [{ model: Coupon, as: 'default_coupon', required: false }],
    order: [['sort_order', 'ASC'], ['credits', 'ASC']]
  });

  const chart = await resolveUserChart(userId);
  if (!chart) {
    return {
      year: FORECAST_YEAR,
      slug: YEARLY_FORECAST_SLUG,
      status: 'locked',
      isUnlocked: false,
      hasBirthChart: false,
      progressPercent: 0,
      currentStage: null,
      reportId: null,
      error: null,
      yearlyForecastCredits: user.yearly_forecast_credits,
      pack: activePack ? formatCatalogPack(activePack, normalizedCurrency) : null
    };
  }

  let report = await UserReport.findOne({
    where: {
      user_id: user.id,
      chart_id: chart.id,
      report_slug: YEARLY_FORECAST_SLUG
    }
  });

  if (report && (report.status === 'generating' || report.status === 'pending')) {
    report = await recoverStaleYearlyForecast(report.id);
    await user.reload();
  }

  if (!report) {
    return {
      year: FORECAST_YEAR,
      slug: YEARLY_FORECAST_SLUG,
      status: 'locked',
      isUnlocked: false,
      hasBirthChart: true,
      progressPercent: 0,
      currentStage: null,
      reportId: null,
      error: null,
      yearlyForecastCredits: user.yearly_forecast_credits,
      pack: activePack ? formatCatalogPack(activePack, normalizedCurrency) : null
    };
  }

  return {
    year: FORECAST_YEAR,
    slug: YEARLY_FORECAST_SLUG,
    status: report.status,
    isUnlocked: report.status === 'completed',
    hasBirthChart: true,
    progressPercent: report.progress_percent,
    currentStage: report.current_stage,
    reportId: report.id,
    error: report.error_message,
    yearlyForecastCredits: user.yearly_forecast_credits,
    pack: activePack ? formatCatalogPack(activePack, normalizedCurrency) : null
  };
};

/**
 * 2. POST /api/v1/yearly-forecast/unlock
 * Atomically consumes 1 yearly_forecast_credits and triggers async 2027 forecast generation.
 * Idempotent: returns existing completed or generating forecast with 0 credits deducted.
 */
export const unlockYearlyForecast = async ({ userId, chartId = null }) => {
  const user = await User.findByPk(userId);
  if (!user) {
    throw new AppError('User not found.', 404);
  }
  if (user.is_blocked) {
    throw new AppError('Your account has been suspended. Please contact support.', 403);
  }

  const chart = await resolveUserChart(userId, chartId);
  if (!chart || !chart.chart_data) {
    throw new AppError(
      'No birth chart found. Please complete your birth details onboarding before unlocking your 2027 Personalized Yearly Forecast.',
      400
    );
  }

  // Idempotency check (also recovers stale interrupted runs before deciding)
  let existing = await UserReport.findOne({
    where: {
      user_id: user.id,
      chart_id: chart.id,
      report_slug: YEARLY_FORECAST_SLUG
    }
  });

  if (existing && (existing.status === 'generating' || existing.status === 'pending')) {
    existing = await recoverStaleYearlyForecast(existing.id);
    await user.reload();
  }

  if (existing) {
    if (existing.status === 'completed') {
      return {
        isAlreadyUnlocked: true,
        year: FORECAST_YEAR,
        reportId: existing.id,
        status: 'completed',
        progressPercent: 100,
        yearlyForecastCreditsRemaining: user.yearly_forecast_credits,
        message: `Your ${FORECAST_YEAR} Personalized Yearly Forecast is already unlocked and ready.`
      };
    }

    if (existing.status === 'generating' || existing.status === 'pending') {
      return {
        isAlreadyUnlocked: true,
        year: FORECAST_YEAR,
        reportId: existing.id,
        status: 'generating',
        progressPercent: existing.progress_percent,
        yearlyForecastCreditsRemaining: user.yearly_forecast_credits,
        message: `Your ${FORECAST_YEAR} Personalized Yearly Forecast is currently being generated.`
      };
    }
  }

  if (user.yearly_forecast_credits < 1) {
    throw new AppError(
      'Insufficient yearly forecast credits. Please purchase a Yearly Forecast pack to unlock your 2027 forecast.',
      402
    );
  }

  let reportRecord = null;
  let creditsAfter = user.yearly_forecast_credits;

  try {
    await sequelize.transaction(async (t) => {
      const lockedUser = await User.findByPk(userId, {
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      if (lockedUser.yearly_forecast_credits < 1) {
        throw new AppError('Insufficient yearly forecast credits.', 402);
      }

      // Re-check inside transaction for concurrent unlock protection
      const lockedExisting = await UserReport.findOne({
        where: {
          user_id: user.id,
          chart_id: chart.id,
          report_slug: YEARLY_FORECAST_SLUG
        },
        lock: t.LOCK.UPDATE,
        transaction: t
      });

      if (lockedExisting && lockedExisting.status !== 'failed') {
        reportRecord = lockedExisting;
        creditsAfter = lockedUser.yearly_forecast_credits;
        return;
      }

      lockedUser.yearly_forecast_credits -= 1;
      await lockedUser.save({ transaction: t });
      creditsAfter = lockedUser.yearly_forecast_credits;

      if (lockedExisting && lockedExisting.status === 'failed') {
        lockedExisting.status = 'generating';
        lockedExisting.progress_percent = 10;
        lockedExisting.current_stage = `Initializing your ${FORECAST_YEAR} Personalized Yearly Forecast...`;
        lockedExisting.error_message = null;
        await lockedExisting.save({ transaction: t });
        reportRecord = lockedExisting;
      } else {
        reportRecord = await UserReport.create(
          {
            user_id: user.id,
            chart_id: chart.id,
            report_slug: YEARLY_FORECAST_SLUG,
            report_type: YEARLY_FORECAST_TYPE,
            title: `${FORECAST_YEAR} Personalized Yearly Forecast`,
            subtitle: `Complete Month-by-Month Vedic Astrology Forecast (January – December ${FORECAST_YEAR})`,
            status: 'generating',
            progress_percent: 10,
            current_stage: `Initializing your ${FORECAST_YEAR} Personalized Yearly Forecast...`
          },
          { transaction: t }
        );
      }
    });
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') {
      const raceReport = await UserReport.findOne({
        where: {
          user_id: user.id,
          chart_id: chart.id,
          report_slug: YEARLY_FORECAST_SLUG
        }
      });
      const latestUser = await User.findByPk(userId);
      if (raceReport) {
        return {
          isAlreadyUnlocked: true,
          year: FORECAST_YEAR,
          reportId: raceReport.id,
          status: raceReport.status,
          progressPercent: raceReport.progress_percent,
          yearlyForecastCreditsRemaining: latestUser?.yearly_forecast_credits ?? user.yearly_forecast_credits,
          message: 'Your 2027 Personalized Yearly Forecast is already in progress or unlocked.'
        };
      }
    }
    throw err;
  }

  // If concurrent transaction returned an already-completed/generating row without charging
  if (reportRecord.status === 'completed') {
    return {
      isAlreadyUnlocked: true,
      year: FORECAST_YEAR,
      reportId: reportRecord.id,
      status: 'completed',
      progressPercent: 100,
      yearlyForecastCreditsRemaining: creditsAfter,
      message: `Your ${FORECAST_YEAR} Personalized Yearly Forecast is already unlocked and ready.`
    };
  }

  setImmediate(() => {
    generateYearlyForecastInBackground(reportRecord.id).catch((err) => {
      console.error(`[Yearly Forecast Worker] Unhandled error for ${reportRecord.id}:`, err);
    });
  });

  return {
    isAlreadyUnlocked: false,
    year: FORECAST_YEAR,
    reportId: reportRecord.id,
    status: 'generating',
    progressPercent: 10,
    yearlyForecastCreditsRemaining: creditsAfter,
    message: `Your ${FORECAST_YEAR} Personalized Yearly Forecast is now being generated.`
  };
};

/**
 * 3. Background Worker: Fetches all 365 days of 2027 via 12 parallel `/gochara/range` calls,
 * condenses whole-month transits + Dashas, runs 4 parallel quarterly LLM batches,
 * then synthesizes the Annual Overview across all 12 generated months.
 */
export const generateYearlyForecastInBackground = async (reportId) => {
  const startTime = Date.now();

  const report = await UserReport.findByPk(reportId, {
    include: [
      { model: User, as: 'user' },
      { model: BirthChart, as: 'chart' }
    ]
  });

  if (!report || report.status === 'completed') return;

  try {
    // Stage 1: Fetch Complete 365-Day 2027 Transit Data from Jagannatha Hora (25%)
    report.progress_percent = 25;
    report.current_stage = `Fetching personalized planetary transits for all 12 months of ${FORECAST_YEAR}...`;
    await report.save();

    const chart = report.chart;
    const birthParams = {
      date: chart.date_of_birth,
      time: chart.time_of_birth,
      place: chart.birth_city || '',
      latitude: Number(chart.latitude),
      longitude: Number(chart.longitude),
      timezone: Number(chart.timezone),
      gender: chart.gender === 'male' || chart.gender === 'female' ? chart.gender : undefined
    };

    const monthWindows = getYearMonthWindows(FORECAST_YEAR);
    const dashasByMonth = extractYearMonthDashas(chart.chart_data, chart.date_of_birth, FORECAST_YEAR);
    const natalSummary = extractAstrologicalSummary(chart.chart_data, 'yearly_forecast', chart);

    // 12 parallel `/gochara/range` calls (each covers the entire month, 365 days total)
    const rawMonthlyRanges = await Promise.all(
      monthWindows.map((w) =>
        vedicAstrologyService.getGocharaRange(
          {
            ...birthParams,
            from_date: w.fromDate,
            to_date: w.toDate,
            include: ['planets']
          }
        )
      )
    );

    const condensedMonths = monthWindows.map((w, idx) => ({
      ...condenseMonthGocharaRange(rawMonthlyRanges[idx], w),
      activeDashas: dashasByMonth[w.periodKey] || []
    }));

    // Stage 2: Parallel Quarterly Forecast Generation (50%)
    report.progress_percent = 50;
    report.current_stage = `Synthesizing month-by-month guidance for January – December ${FORECAST_YEAR}...`;
    await report.save();

    const userName = chart.person_name || report.user?.email?.split('@')[0] || 'Seeker';

    const quarters = [
      { label: 'Q1 (Jan–Mar)', months: condensedMonths.slice(0, 3) },
      { label: 'Q2 (Apr–Jun)', months: condensedMonths.slice(3, 6) },
      { label: 'Q3 (Jul–Sep)', months: condensedMonths.slice(6, 9) },
      { label: 'Q4 (Oct–Dec)', months: condensedMonths.slice(9, 12) }
    ];

    const quarterResults = await Promise.all(
      quarters.map((q) =>
        generateQuarterMonthsBatch({
          userName,
          year: FORECAST_YEAR,
          natalSummary,
          quarterLabel: q.label,
          monthsData: q.months
        })
      )
    );

    const allMonths = quarterResults
      .flat()
      .sort((a, b) => Number(a.monthIndex) - Number(b.monthIndex));

    if (allMonths.length !== 12) {
      throw new Error(`Expected 12 monthly forecasts, received ${allMonths.length}.`);
    }

    // Stage 3: Annual Overview Synthesized Across ALL 12 Months (85%)
    report.progress_percent = 85;
    report.current_stage = `Compiling your ${FORECAST_YEAR} Annual Overview across all 12 months...`;
    await report.save();

    const annualOverview = await generateAnnualOverviewFromMonths({
      userName,
      year: FORECAST_YEAR,
      natalSummary,
      monthlyForecasts: allMonths
    });

    const tableOfContents = allMonths.map((m) => ({
      monthIndex: m.monthIndex,
      month: m.month,
      periodKey: m.periodKey,
      headline: m.headline,
      overallScore: m.overallScore
    }));

    // Stage 4: Final Persistence (100%)
    const generationTimeMs = Date.now() - startTime;
    report.status = 'completed';
    report.progress_percent = 100;
    report.current_stage = 'Forecast generation complete.';
    report.summary = annualOverview;
    report.table_of_contents = tableOfContents;
    report.sections = allMonths;
    report.astrological_factors = {
      year: FORECAST_YEAR,
      ascendantSign: natalSummary.ascendantSign,
      moonSign: natalSummary.moonSign,
      sunSign: natalSummary.sunSign,
      monthlyTransits: condensedMonths
    };
    report.generation_time_ms = generationTimeMs;
    report.error_message = null;
    await report.save();

    console.log(
      `[Yearly Forecast Worker] Generated ${FORECAST_YEAR} forecast ${report.id} in ${generationTimeMs}ms.`
    );
  } catch (error) {
    console.error(`[Yearly Forecast Worker] Failed for report ${report.id}:`, error);

    // Atomically mark failed & restore 1 yearly_forecast_credits (guarded so never double-refunded)
    try {
      await sequelize.transaction(async (t) => {
        const lockedReport = await UserReport.findByPk(report.id, {
          lock: t.LOCK.UPDATE,
          transaction: t
        });
        if (!lockedReport || lockedReport.status === 'failed' || lockedReport.status === 'completed') {
          return;
        }

        const lockedUser = await User.findByPk(lockedReport.user_id, {
          lock: t.LOCK.UPDATE,
          transaction: t
        });
        if (lockedUser) {
          lockedUser.yearly_forecast_credits += 1;
          await lockedUser.save({ transaction: t });
          console.log(
            `[Yearly Forecast Worker] Restored 1 yearly_forecast_credits to user ${lockedUser.id} due to failure.`
          );
        }

        lockedReport.status = 'failed';
        lockedReport.progress_percent = 0;
        lockedReport.current_stage = 'Generation failed. Your yearly forecast credit has been restored.';
        lockedReport.error_message = String(error.message || 'AI generation failed').slice(0, 250);
        await lockedReport.save({ transaction: t });
      });
    } catch (refundError) {
      console.error(`[Yearly Forecast Worker] Refund error for ${report.id}:`, refundError);
    }
  }
};

/**
 * 4. GET /api/v1/yearly-forecast
 * Returns the user's completed 2027 Personalized Yearly Forecast (0 credits consumed).
 */
export const getYearlyForecast = async (userId) => {
  const chart = await resolveUserChart(userId);
  if (!chart) {
    throw new AppError('No birth chart found for this account.', 404);
  }

  let report = await UserReport.findOne({
    where: {
      user_id: userId,
      chart_id: chart.id,
      report_slug: YEARLY_FORECAST_SLUG
    },
    include: [
      {
        model: BirthChart,
        as: 'chart',
        attributes: [
          'person_name',
          'gender',
          'date_of_birth',
          'time_of_birth',
          'birth_city',
          'ascendant_sign',
          'moon_sign',
          'sun_sign',
          'nakshatra'
        ]
      }
    ]
  });

  if (!report) {
    throw new AppError(`Your ${FORECAST_YEAR} Personalized Yearly Forecast has not been unlocked yet.`, 404);
  }

  if (report.status === 'generating' || report.status === 'pending') {
    await recoverStaleYearlyForecast(report.id);
    await report.reload();
  }

  if (report.status !== 'completed') {
    throw new AppError(
      report.status === 'generating'
        ? `Your ${FORECAST_YEAR} Personalized Yearly Forecast is still being generated.`
        : `Your ${FORECAST_YEAR} Personalized Yearly Forecast is not ready yet.`,
      409
    );
  }

  return {
    id: report.id,
    year: FORECAST_YEAR,
    slug: report.report_slug,
    title: report.title,
    subtitle: report.subtitle,
    status: report.status,
    annualOverview: report.summary,
    tableOfContents: report.table_of_contents,
    months: report.sections,
    chart: report.chart,
    generationTimeMs: report.generation_time_ms,
    createdAt: report.created_at
  };
};
