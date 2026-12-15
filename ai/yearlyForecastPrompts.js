import { ChatOpenAI } from '@langchain/openai';
import { SystemMessage, HumanMessage } from '@langchain/core/messages';
import { normalizeHoroscopeData } from './tools.js';

export const FORECAST_YEAR = 2027;

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const MAJOR_TRANSIT_PLANETS = ['Sun', 'Mars', 'Mercury', 'Jupiter', 'Venus', 'Saturn', 'Rahu', 'Ketu'];

const normalizePlanetName = (name) =>
  String(name || '')
    .replace(/Raagu/gi, 'Rahu')
    .replace(/Kethu/gi, 'Ketu');

/**
 * Returns the 12 calendar month windows for FORECAST_YEAR (2027-01-01..2027-12-31).
 */
export const getYearMonthWindows = (year = FORECAST_YEAR) =>
  MONTH_NAMES.map((monthName, idx) => {
    const m = String(idx + 1).padStart(2, '0');
    const lastDay = new Date(Date.UTC(year, idx + 1, 0)).getUTCDate();
    return {
      monthIndex: idx + 1,
      month: monthName,
      periodKey: `${year}-${m}`,
      fromDate: `${year}-${m}-01`,
      toDate: `${year}-${m}-${String(lastDay).padStart(2, '0')}`
    };
  });

/**
 * Extracts exact overlapping Vimshottari Mahadasha-Antardasha-Pratyantardasha
 * periods for each month (Jan..Dec) of the target year using interval overlap.
 */
export const extractYearMonthDashas = (chartData, dob = '1900-01-01', year = FORECAST_YEAR) => {
  const horoscope = normalizeHoroscopeData(chartData);
  const vimsottariList =
    horoscope.graha_dashas?.vimsottari ||
    horoscope.dashas?.vimsottari ||
    [];

  const windows = getYearMonthWindows(year);
  const byMonth = {};
  for (const w of windows) byMonth[w.periodKey] = [];

  if (!Array.isArray(vimsottariList) || vimsottariList.length === 0) {
    return byMonth;
  }

  for (let i = 0; i < vimsottariList.length; i++) {
    const [rawPeriod, endStr] = vimsottariList[i];
    if (!rawPeriod || !endStr) continue;

    const startStr = i > 0 ? String(vimsottariList[i - 1][1]).slice(0, 10) : String(dob || '1900-01-01').slice(0, 10);
    const cleanEnd = String(endStr).slice(0, 10);

    // Skip periods completely outside the target year
    if (cleanEnd < `${year}-01-01` || startStr > `${year}-12-31`) continue;

    const period = normalizePlanetName(rawPeriod);
    for (const w of windows) {
      if (startStr <= w.toDate && cleanEnd >= w.fromDate) {
        const effectiveStart = startStr < w.fromDate ? w.fromDate : startStr;
        const effectiveEnd = cleanEnd > w.toDate ? w.toDate : cleanEnd;
        byMonth[w.periodKey].push({
          period,
          from: effectiveStart,
          to: effectiveEnd
        });
      }
    }
  }

  return byMonth;
};

/**
 * Pure data condenser (zero custom astrological math):
 * Groups Jagannatha Hora's daily `/gochara/range` records for a full calendar month
 * into compact whole-month planetary spans, retrograde/combust/Vedha windows,
 * exact Chandrashtama dates, and peak favourable vs. caution dates.
 */
export const condenseMonthGocharaRange = (rawRangeResponse, monthWindow) => {
  const rangeData = rawRangeResponse?.gochara_range || rawRangeResponse || {};
  const days = Array.isArray(rangeData.days) ? rangeData.days : [];

  const planetSpans = {};
  const chandrashtamaDates = [];
  const dailyFavourableCounts = [];

  for (const planetName of MAJOR_TRANSIT_PLANETS) {
    const spans = [];
    const retrogradeDates = [];
    const combustDates = [];
    const vedhaDates = [];

    for (const day of days) {
      const dateStr = day.date;
      const p = (day.planets || []).find((item) => item.planet === planetName);
      if (!p) continue;

      if (p.retrograde) retrogradeDates.push(dateStr);
      if (p.combust) combustDates.push(dateStr);
      if (p.gochara?.vedha_obstructed) vedhaDates.push(dateStr);

      const lastSpan = spans[spans.length - 1];
      if (
        lastSpan &&
        lastSpan.sign === p.sign &&
        lastSpan.houseFromLagna === p.house_from_lagna &&
        lastSpan.houseFromMoon === p.house_from_moon
      ) {
        lastSpan.to = dateStr;
      } else {
        spans.push({
          sign: p.sign,
          houseFromLagna: p.house_from_lagna,
          houseFromMoon: p.house_from_moon,
          savBindus: p.sav_bindus ?? null,
          bavBindus: p.bav_bindus ?? null,
          favourable: Boolean(p.gochara?.effective_favourable),
          from: dateStr,
          to: dateStr
        });
      }
    }

    const entry = { spans };
    if (retrogradeDates.length > 0) {
      entry.retrogradeWindow = `${retrogradeDates[0]} to ${retrogradeDates[retrogradeDates.length - 1]}`;
    }
    if (combustDates.length > 0) {
      entry.combustWindow = `${combustDates[0]} to ${combustDates[combustDates.length - 1]}`;
    }
    if (vedhaDates.length > 0) {
      entry.vedhaObstructedDays = vedhaDates.length;
    }

    planetSpans[planetName] = entry;
  }

  for (const day of days) {
    const planets = day.planets || [];
    const moon = planets.find((p) => p.planet === 'Moon');
    if (moon && moon.house_from_moon === 8) {
      chandrashtamaDates.push(day.date);
    }

    const favCount = planets.filter((p) => p.gochara?.effective_favourable).length;
    dailyFavourableCounts.push({ date: day.date, favCount });
  }

  const sortedByFav = [...dailyFavourableCounts].sort((a, b) => b.favCount - a.favCount);
  const peakFavourableDates = sortedByFav.slice(0, 5).map((d) => d.date).sort();
  const lowFavourableDates = sortedByFav.slice(-4).map((d) => d.date).sort();

  // Derive Saturn phase label directly from Jagannatha Hora's native Saturn house_from_moon
  const saturnHouse = planetSpans.Saturn?.spans?.[0]?.houseFromMoon ?? null;
  let saturnPhase = 'Normal Transit';
  if (saturnHouse === 12) saturnPhase = 'Sade Sati (Rising — 12th from Moon)';
  else if (saturnHouse === 1) saturnPhase = 'Sade Sati (Peak — 1st on Moon)';
  else if (saturnHouse === 2) saturnPhase = 'Sade Sati (Setting — 2nd from Moon)';
  else if (saturnHouse === 4) saturnPhase = 'Kantaka Shani / Dhaiya (4th from Moon)';
  else if (saturnHouse === 8) saturnPhase = 'Ashtama Shani / Dhaiya (8th from Moon)';

  return {
    monthIndex: monthWindow.monthIndex,
    month: monthWindow.month,
    periodKey: monthWindow.periodKey,
    dateRange: `${monthWindow.fromDate} to ${monthWindow.toDate}`,
    daysAnalyzed: days.length,
    saturnPhase,
    chandrashtamaDates,
    peakFavourableDates,
    lowFavourableDates,
    planets: planetSpans
  };
};

const createReportLLM = () => {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured on the server.');
  }
  const modelName = process.env.OPENAI_REPORT_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini';
  return new ChatOpenAI({
    openAIApiKey: apiKey,
    modelName,
    temperature: 0.35,
    modelKwargs: {
      response_format: { type: 'json_object' }
    }
  });
};

/**
 * Generates 3 full-month personalized forecasts (one quarter) in structured JSON.
 */
export const generateQuarterMonthsBatch = async ({
  userName = 'Seeker',
  year = FORECAST_YEAR,
  natalSummary,
  quarterLabel,
  monthsData = []
}) => {
  const llm = createReportLLM();

  const systemMessage = new SystemMessage(
    `You are the Chief Vedic Astrologer at Japaika, steeped in Brihat Parashara Hora Shastra.
Your task is to author deeply personalized, whole-month Vedic astrology forecasts for ${year}.

CRITICAL RULES:
1. NEVER invent or recalculate planetary signs, houses, bindus, or dates. Ground every insight STRICTLY in the verified natal chart and whole-month Jagannatha Hora transit + Vimshottari Dasha data provided below.
2. Each monthly forecast MUST reflect the ENTIRE calendar month (all planetary sign shifts, retrograde/combust windows, Chandrashtama dates, and Dasha transitions across the full month)—never a single day.
3. Preserve authentic Sanskrit/Vedic terms (Lagna, Rashi, Bhava, Mahadasha, Antardasha, Pratyantardasha, Gochara, Ashtakavarga, Vedha, Chandrashtama, Sade Sati).
4. Tone: empowering, practical, dignified, zero doom-mongering.
5. Every month MUST include ALL 8 required dimensions: career, business, finances, relationships, health, opportunities, challenges, and remedies.
6. Output strictly valid JSON matching the exact schema below.`
  );

  const humanMessage = new HumanMessage(
    `Native's Name: ${userName}
Forecast Year: ${year} (${quarterLabel})

=== NATIVE'S VERIFIED NATAL CHART ===
- Ascendant (Lagna): ${natalSummary.ascendantSign}
- Moon Sign (Rashi): ${natalSummary.moonSign}
- Sun Sign: ${natalSummary.sunSign}
- Natal D-1 Placements: ${JSON.stringify(natalSummary.natalPlacements)}
- Dasamsa (D-10 Career): ${JSON.stringify(natalSummary.d10Placements)}
- Navamsa (D-9 Marriage): ${JSON.stringify(natalSummary.d9Placements)}
- Hora (D-2 Wealth): ${JSON.stringify(natalSummary.d2Placements)}
- Key Yogas: ${JSON.stringify(natalSummary.yogas)}
- Key Doshas: ${JSON.stringify(natalSummary.doshas)}
- Chara Karakas: ${JSON.stringify(natalSummary.charaKarakas)}

=== VERIFIED WHOLE-MONTH TRANSITS & DASHAS (${quarterLabel} ${year}) ===
${JSON.stringify(monthsData)}

OUTPUT JSON SCHEMA:
{
  "months": [
    {
      "monthIndex": number,
      "month": string,
      "periodKey": string,
      "headline": "Short 5-8 word theme capturing the entire month",
      "overallScore": number (integer 45-96 grounded in Gochara favourability & SAV bindus),
      "activeDasha": "Exact MD-AD-PD periods & dates active this month",
      "keyTransits": ["3-4 concise verified transit bullets citing sign shifts, houses, or retrogrades"],
      "overview": "2-3 comprehensive sentences synthesizing the whole month's trajectory.",
      "career": "3-4 sentences on job growth, authority, 10th/6th house transits & Dasha impact.",
      "business": "2-3 sentences on entrepreneurship, clients, partnerships, 7th/11th house & Mercury/Rahu.",
      "finances": "3-4 sentences on income, liquidity, investments, 2nd/11th/12th house transits.",
      "relationships": "3-4 sentences on romance, marriage, family harmony, Venus/7th/4th house dynamics.",
      "health": "2-3 sentences on vitality, stress management, Lagna/Moon/6th/8th transits & Chandrashtama.",
      "opportunities": "Concrete favourable date windows and strategic actions to maximize gains this month.",
      "challenges": "Specific caution dates (including Chandrashtama/Vedha/retrogrades) and pitfalls to avoid.",
      "remedies": ["Specific constructive Vedic remedy 1", "Specific constructive Vedic remedy 2"]
    }
  ]
}`
  );

  const response = await llm.invoke([systemMessage, humanMessage]);
  const parsed = JSON.parse(response.content);

  if (!Array.isArray(parsed.months) || parsed.months.length !== monthsData.length) {
    throw new Error(`Invalid monthly batch output for ${quarterLabel}: expected ${monthsData.length} months.`);
  }

  return parsed.months;
};

/**
 * Synthesizes the Annual Overview from ALL 12 completed monthly forecasts so that
 * bestMonths, cautionMonths, scores, themes, and remedies reflect the complete year.
 */
export const generateAnnualOverviewFromMonths = async ({
  userName = 'Seeker',
  year = FORECAST_YEAR,
  natalSummary,
  monthlyForecasts = []
}) => {
  const llm = createReportLLM();

  const compactYearDigest = monthlyForecasts.map((m) => ({
    monthIndex: m.monthIndex,
    month: m.month,
    overallScore: m.overallScore,
    headline: m.headline,
    activeDasha: m.activeDasha,
    keyTransits: m.keyTransits,
    overview: m.overview,
    opportunities: m.opportunities,
    challenges: m.challenges
  }));

  const systemMessage = new SystemMessage(
    `You are the Chief Vedic Astrologer at Japaika authoring the Executive Annual Overview for ${userName}'s ${year} Personalized Yearly Forecast.
Synthesize ALL 12 months provided below into a cohesive, authoritative annual overview.
CRITICAL RULES:
1. Base bestMonths, cautionMonths, overallScore, activeDashaArc, and majorPlanetaryThemes strictly on the 12 monthly forecasts provided.
2. Ensure complete consistency between this Annual Overview and the 12 individual months.
3. Output strictly valid JSON matching the schema below.`
  );

  const humanMessage = new HumanMessage(
    `Native: ${userName} (${natalSummary.ascendantSign} Lagna, ${natalSummary.moonSign} Moon Sign, ${natalSummary.sunSign} Sun Sign)
Year: ${year}

=== ALL 12 MONTHLY FORECAST SUMMARIES (JAN–DEC ${year}) ===
${JSON.stringify(compactYearDigest)}

OUTPUT JSON SCHEMA:
{
  "year": ${year},
  "headline": "High-impact 6-10 word headline for ${year}",
  "yearTheme": "3-4 sentences synthesizing the entire Jan–Dec ${year} arc across career, wealth, love, and inner growth.",
  "overallScore": number (integer average reflecting all 12 months),
  "activeDashaArc": "Summary of the Vimshottari Mahadasha/Antardasha progression across ${year}",
  "majorPlanetaryThemes": ["4-5 key slow-planet & major transit themes shaping ${year}"],
  "bestMonths": ["Top 3-4 strongest months with brief reason"],
  "cautionMonths": ["2-3 months requiring extra care with brief reason"],
  "annualGuidance": "Actionable 3-4 sentence strategic roadmap for navigating ${year}",
  "annualRemedies": ["3-4 constructive year-long Vedic remedies & spiritual practices"]
}`
  );

  const response = await llm.invoke([systemMessage, humanMessage]);
  return JSON.parse(response.content);
};
